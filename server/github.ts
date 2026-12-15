import type { Changeset, ChangesetCommit, FileChange } from '../src/lib/types';
import { validateChangeset } from '../src/lib/changesets';
import { createGitFetcher, loadGitCommits, loadGitNetFiles } from './git-import';
import { getFileStats } from '../src/lib/playback';
import { githubGitProtocol, githubJson as json, withGitHubProgress } from './github-api';

export { githubEnvironment } from './github-api';
const MAX_FILE_BYTES = 1_000_000;
const MAX_FILES = 500;

export interface ImportProgress { message: string; completed?: number; total?: number }
type ProgressCallback = (progress: ImportProgress) => void;

interface GitHubCommit {
  sha: string;
  commit: { message: string; author: { name: string; date: string } | null; committer: { name: string; date: string } | null };
  author: { login: string } | null;
  parents: { sha: string }[];
  files?: GitHubFile[];
}
interface GitHubFile { filename: string; previous_filename?: string; status: string; sha: string }

interface CommitComparison {
  total_commits: number;
  commits: { sha: string }[];
  merge_base_commit: { sha: string };
}

/** Compare pagination includes merge commits and is not clipped at 250 entries. */
export async function fetchPullRequestCommitShas(repo: string, number: string, expected: { headSha: string; baseSha: string; commits: number; mergeCommitSha?: string }, onProgress?: ProgressCallback): Promise<string[]> {
  return withGitHubProgress(onProgress, async () => (await fetchPullRequestHistory(repo, number, expected, onProgress)).refs);
}

async function fetchPullRequestHistory(repo: string, number: string, expected: { headSha: string; baseSha: string; commits: number; mergeCommitSha?: string }, onProgress?: ProgressCallback): Promise<{ refs: string[]; mergeBaseSha: string }> {
  async function compare(base: string): Promise<{ refs: string[]; mergeBaseSha: string } | null> {
    const endpoint = `repos/${repo}/compare/${base}...${expected.headSha}?per_page=100&page=`;
    const first = await json<CommitComparison>(endpoint + '1');
    if (first.total_commits !== expected.commits) return null;
    if (!/^[a-f0-9]{40}$/i.test(first.merge_base_commit?.sha)) throw new Error('GitHub returned an invalid comparison base. Try importing the pull request again.');
    const refs: string[] = [];
    const seen = new Set<string>();
    let page = first;
    for (let index = 1; ; index++) {
      if (page.total_commits !== expected.commits) throw new Error('GitHub returned an inconsistent pull request history. Try importing it again.');
      for (const commit of page.commits) {
        if (!/^[a-f0-9]{40}$/i.test(commit.sha) || seen.has(commit.sha)) throw new Error('GitHub returned an inconsistent or duplicate commit history. Try importing the pull request again.');
        seen.add(commit.sha);
        refs.push(commit.sha);
      }
      onProgress?.({ message: 'Loading commits', completed: refs.length, total: expected.commits });
      if (refs.length > expected.commits) throw new Error('GitHub returned an inconsistent pull request history. Try importing it again.');
      if (refs.length === expected.commits) break;
      if (!page.commits.length || page.commits.length < 100) throw new Error('GitHub returned an incomplete pull request history. Try importing it again.');
      page = await json<CommitComparison>(endpoint + String(index + 1));
    }
    if (!seen.has(expected.headSha)) throw new Error('GitHub returned an incomplete pull request history. Try importing it again.');
    return { refs, mergeBaseSha: first.merge_base_commit.sha };
  }
  const refs = await compare(expected.baseSha);
  if (refs) return refs;
  // Some merged PRs point at an advanced base. Compare with the merge's
  // original base parent instead, and require the exact recorded PR count.
  if (expected.mergeCommitSha) {
    const merge = await json<{ parents: { sha: string }[] }>(`repos/${repo}/commits/${expected.mergeCommitSha}`);
    const parent = merge.parents[0]?.sha;
    if (parent && parent !== expected.baseSha) {
      const original = await compare(parent);
      if (original) return original;
    }
  }
  throw new Error(`GitHub could not resolve a consistent history for pull request #${number}. Try importing it again.`);
}

async function mapLimit<T, R>(values: T[], concurrency: number, fn: (value: T, index: number) => Promise<R>): Promise<R[]> {
  const result: R[] = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      result[index] = await fn(values[index], index);
    }
  }));
  return result;
}

function pathSegments(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

interface FileContents { text: string; note?: string }

/** Decode the JSON contents envelope, keeping binary bytes out of CLI text transport. */
export function decodeGitHubContents(value: unknown, path: string): FileContents {
  const data = value as { type?: string; submodule_git_url?: string; target?: string; size?: number; content?: string; encoding?: string };
  if (data?.type === 'submodule' || data?.submodule_git_url) return { text: '', note: 'Submodule. Export its repository separately to view its code history.' };
  if (data?.type === 'symlink' && typeof data.target === 'string') return { text: data.target };
  if (typeof data?.size !== 'number' || data.size > MAX_FILE_BYTES) throw new Error(`${path} exceeds the 1 MB text preview limit.`);
  if (data.encoding !== 'base64' || typeof data.content !== 'string') throw new Error(`${path} does not have a supported text preview.`);
  const bytes = Buffer.from(data.content, 'base64');
  if (bytes.length > MAX_FILE_BYTES) throw new Error(`${path} exceeds the 1 MB text preview limit.`);
  if (bytes.includes(0)) return { text: '', note: 'Binary file. A text preview is not available.' };
  try { return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }; }
  catch { return { text: '', note: 'Binary file. A text preview is not available.' }; }
}

async function contents(repo: string, path: string, ref: string): Promise<FileContents> {
  return decodeGitHubContents(await json<unknown>(`repos/${repo}/contents/${pathSegments(path)}?ref=${encodeURIComponent(ref)}`), path);
}

async function fileChange(repo: string, file: GitHubFile, parent: string | undefined, head: string): Promise<FileChange> {
  const status: FileChange['status'] = file.status === 'added' || file.status === 'copied' ? 'added' : file.status === 'removed' ? 'deleted' : file.status === 'renamed' ? 'renamed' : 'modified';
  const [before, after] = await Promise.all([
    status === 'added' || !parent ? Promise.resolve<FileContents>({ text: '' }) : contents(repo, file.previous_filename ?? file.filename, parent),
    status === 'deleted' ? Promise.resolve<FileContents>({ text: '' }) : contents(repo, file.filename, head),
  ]);
  const note = before.note ?? after.note;
  const change: FileChange = {
    path: file.filename, status,
    ...(status === 'renamed' && file.previous_filename ? { previousPath: file.previous_filename } : {}),
    before: note ? '' : before.text, after: note ? '' : after.text,
    ...(note ? { note } : {}),
  };
  return { ...change, stats: getFileStats(change) };
}

async function fetchCommit(repo: string, sha: string): Promise<ChangesetCommit> {
  const first = await json<GitHubCommit>(`repos/${repo}/commits/${sha}?per_page=100&page=1`);
  const files = [...(first.files ?? [])];
  for (let page = 2; (page - 1) * 100 <= files.length; page++) {
    if (files.length % 100 !== 0) break;
    const next = await json<GitHubCommit>(`repos/${repo}/commits/${sha}?per_page=100&page=${page}`);
    const entries = next.files ?? [];
    files.push(...entries);
    if (files.length > MAX_FILES) throw new Error(`This commit exceeds the ${MAX_FILES}-file import limit. Export a smaller changeset instead.`);
    if (entries.length < 100) break;
  }
  if (files.length > MAX_FILES) throw new Error(`This commit exceeds the ${MAX_FILES}-file import limit.`);
  const parent = first.parents[0]?.sha;
  const changes = await mapLimit(files, 4, file => fileChange(repo, file, parent, first.sha));
  const author = first.commit.author ?? first.commit.committer;
  return { id: first.sha, hash: first.sha, message: first.commit.message, author: author?.name ?? first.author?.login ?? '', date: author?.date ?? '', files: changes };
}

export function parseGitHubUrl(value: unknown): { repo: string; kind: 'github-pr' | 'github-commit'; ref: string; url: string } {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Enter a GitHub pull request or commit URL.');
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('Enter a complete GitHub URL, including https://.'); }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port || url.username || url.password) throw new Error('Use an https://github.com pull request or commit URL.');
  const match = /^\/([\w.-]+)\/([\w.-]+)\/(pull|commit)\/([\da-f]+)(?:\/(?:files|commits))?\/?$/i.exec(url.pathname);
  if (!match || match[1] === '.' || match[1] === '..' || match[2] === '.' || match[2] === '..') throw new Error('The URL should look like github.com/owner/repo/pull/123 or github.com/owner/repo/commit/abc123.');
  if (match[3] === 'pull' && !/^\d+$/.test(match[4])) throw new Error('A pull request URL needs a numeric pull request number.');
  return { repo: `${match[1]}/${match[2]}`, kind: match[3] === 'pull' ? 'github-pr' : 'github-commit', ref: match[4], url: `https://github.com/${match[1]}/${match[2]}/${match[3]}/${match[4]}` };
}

export function loadGitHubChangeset(value: unknown, onProgress?: ProgressCallback): Promise<Changeset> {
  return withGitHubProgress(onProgress, () => importGitHubChangeset(value, onProgress));
}

async function importGitHubChangeset(value: unknown, onProgress?: ProgressCallback): Promise<Changeset> {
  const { repo, kind, ref, url } = parseGitHubUrl(value);
  let commits: ChangesetCommit[];
  let netFiles: FileChange[];
  let title: string;
  onProgress?.({ message: 'Loading changeset' });
  if (kind === 'github-pr') {
    const pr = await json<{ title: string; commits: number; changed_files: number; head: { sha: string }; base: { sha: string }; merge_commit_sha: string | null }>(`repos/${repo}/pulls/${ref}`);
    const expected = { headSha: pr.head.sha, baseSha: pr.base.sha, commits: pr.commits, ...(pr.merge_commit_sha ? { mergeCommitSha: pr.merge_commit_sha } : {}) };
    const history = await fetchPullRequestHistory(repo, ref, expected, onProgress);
    const fetchFromOrigin = createGitFetcher(await githubGitProtocol());
    commits = await loadGitCommits({ repo, headSha: pr.head.sha, commitShas: history.refs, onProgress }, fetchFromOrigin);
    netFiles = await loadGitNetFiles({ repo, baseSha: history.mergeBaseSha, headSha: pr.head.sha, onProgress }, fetchFromOrigin);
    title = pr.title;
  } else {
    commits = [await fetchCommit(repo, ref)];
    netFiles = commits[0].files;
    title = commits[0].message.split('\n')[0];
  }
  const nonempty = commits.filter(commit => commit.files.length > 0);
  if (!nonempty.length) throw new Error('This changeset has no changed files to show.');
  onProgress?.({ message: 'Preparing changeset', completed: nonempty.length, total: nonempty.length });
  return validateChangeset({ version: 1, id: `${repo.replace('/', '-')}-${ref}`, title, source: { kind, label: kind === 'github-pr' ? `${repo} #${ref}` : `${repo} @ ${ref.slice(0, 7)}`, url }, commits: nonempty, netFiles });
}
