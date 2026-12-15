import { spawn } from 'node:child_process';
import { access, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChangesetCommit, FileChange } from '../src/lib/types';
import { getFileStats } from '../src/lib/playback';

export interface ImportProgress { message: string; completed?: number; total?: number }
type Progress = (progress: ImportProgress) => void;
interface Options { repo: string; headSha: string; commitShas: string[]; onProgress?: Progress; cacheRoot?: string }
interface NetOptions { repo: string; baseSha: string; headSha: string; onProgress?: Progress; cacheRoot?: string }
interface RawFile { oldMode: string; newMode: string; oldOid: string; newOid: string; status: string; path: string; previousPath?: string }
interface Metadata { hash: string; author: string; date: string; message: string; parent?: string }
interface Preview { text: string; note?: string }

const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const ZERO = /^0+$/;
const MAX_TEXT_LENGTH = 2_000_000;
const MAX_BLOB_BYTES = 8_000_000;
const MAX_UNIQUE_TEXT_BYTES = 200 * 1024 * 1024;
const cacheWrites = new Map<string, Promise<void>>();

/** Git reads can overlap, but a cache's config, shallow state, and refs cannot. */
function writeCache<T>(repository: string, operation: () => Promise<T>): Promise<T> {
  const directory = resolve(repository);
  const key = process.platform === 'darwin' ? directory.toLowerCase() : directory;
  const result = (cacheWrites.get(key) ?? Promise.resolve()).then(operation);
  const pending = result.then(() => undefined, () => undefined);
  cacheWrites.set(key, pending);
  void pending.then(() => { if (cacheWrites.get(key) === pending) cacheWrites.delete(key); });
  return result;
}

function environment(): NodeJS.ProcessEnv {
  return {
    // A terminal's GIT_DIR or object-directory overrides must never redirect
    // these operations into the user's checkout instead of the isolated cache.
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'GH_TOKEN' && !key.startsWith('GH_TOKEN_') && !key.startsWith('GIT_'))),
    // Git's authentication errors are used to decide when to retry over HTTPS.
    LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'false', GH_PROMPT_DISABLED: '1', GIT_NO_LAZY_FETCH: '1',
    GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oConnectTimeout=15',
  };
}

async function git(repository: string, args: string[], input?: string, timeout = 120_000, maximum = 32 * 1024 * 1024): Promise<Buffer> {
  return new Promise((accept, reject) => {
    const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-C', repository, ...args], { env: environment(), stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = []; const errors: Buffer[] = [];
    let length = 0; let failure: Error | undefined;
    const timer = setTimeout(() => { failure = new Error('GitHub repository download timed out. Try loading the pull request again.'); child.kill('SIGTERM'); }, timeout);
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > maximum) { failure = new Error('This repository response is too large to preview.'); child.kill('SIGTERM'); }
      else output.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { if (errors.reduce((sum, part) => sum + part.length, 0) < 64_000) errors.push(chunk); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) { reject(failure); return; }
      if (code !== 0) {
        const detail = Buffer.concat(errors).toString('utf8').trim();
        reject(new Error(`Could not read the GitHub repository${detail ? `: ${detail}` : '.'}`));
      } else accept(Buffer.concat(output));
    });
    child.stdin.on('error', () => { /* A failed Git command may close stdin before its error is reported. */ });
    child.stdin.end(input);
  });
}

function validateShas(shas: string[]) {
  if (!shas.length || shas.some(sha => !SHA.test(sha)) || new Set(shas).size !== shas.length) throw new Error('GitHub returned an invalid commit history. Try loading the pull request again.');
}

async function objectInfo(repository: string, oids: string[]): Promise<Map<string, { type: string; size: number }>> {
  if (!oids.length) return new Map();
  const output = await git(repository, ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], oids.join('\n') + '\n');
  const result = new Map<string, { type: string; size: number }>();
  for (const line of output.toString('ascii').trim().split('\n')) {
    const [oid, type, size] = line.split(' ');
    if (type !== 'missing') result.set(oid, { type, size: Number(size) });
  }
  return result;
}

async function objects(repository: string, oids: string[]): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  if (!oids.length) return result;
  const output = await git(repository, ['cat-file', '--batch'], oids.join('\n') + '\n');
  let offset = 0;
  for (const requested of oids) {
    const end = output.indexOf(10, offset);
    if (end < 0) throw new Error('Git returned an incomplete object response.');
    const [oid, type, rawSize] = output.subarray(offset, end).toString('ascii').split(' ');
    const size = Number(rawSize);
    if (oid !== requested || type === 'missing' || !Number.isSafeInteger(size)) throw new Error(`GitHub history is missing object ${requested.slice(0, 12)}. Try loading it again.`);
    offset = end + 1;
    if (offset + size >= output.length || output[offset + size] !== 10) throw new Error('Git returned a truncated file object.');
    result.set(oid, output.subarray(offset, offset + size));
    offset += size + 1;
  }
  return result;
}

async function metadata(repository: string, shas: string[]): Promise<Metadata[]> {
  const result: Metadata[] = [];
  for (let start = 0; start < shas.length; start += 100) {
    const batch = shas.slice(start, start + 100);
    const data = await objects(repository, batch);
    for (const hash of batch) {
      const raw = data.get(hash)!.toString('utf8');
      const end = raw.indexOf('\n\n');
      const headers = raw.slice(0, end);
      const author = /^author (.*) <[^\n]*> (-?\d+) [+-]\d{4}$/m.exec(headers);
      const date = author ? new Date(Number(author[2]) * 1000).toISOString() : '';
      result.push({ hash, author: author?.[1] ?? '', date, message: raw.slice(end + 2).trimEnd() || `Commit ${hash.slice(0, 7)}`, parent: /^parent ([a-f0-9]+)$/m.exec(headers)?.[1] });
    }
  }
  return result;
}

function parseRaw(output: Buffer): RawFile[] {
  const tokens = output.toString('utf8').split('\0');
  const files: RawFile[] = [];
  for (let index = 0; index < tokens.length && tokens[index];) {
    const header = /^:(\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) ([A-Z])\d*$/.exec(tokens[index++]);
    if (!header) throw new Error('Git returned an unsupported file change.');
    const original = tokens[index++];
    const renamed = header[5] === 'R' || header[5] === 'C';
    const path = renamed ? tokens[index++] : original;
    if (!path) throw new Error('Git returned an incomplete filename.');
    files.push({ oldMode: header[1], newMode: header[2], oldOid: header[3], newOid: header[4], status: header[5], path, ...(renamed ? { previousPath: original } : {}) });
  }
  return files;
}

async function changedFiles(repository: string, commit: Metadata, detectRenames: boolean): Promise<RawFile[]> {
  return parseRaw(await git(repository, ['diff-tree', '--no-commit-id', '--raw', '-r', '-z', '--no-abbrev', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', detectRenames ? '-M' : '--no-renames', ...(commit.parent ? [commit.parent, commit.hash] : ['--root', commit.hash]), '--']));
}

function blobIds(files: RawFile[]): string[] {
  return files.flatMap(file => [
    ...(file.oldMode !== '160000' && !ZERO.test(file.oldOid) ? [file.oldOid] : []),
    ...(file.newMode !== '160000' && !ZERO.test(file.newOid) ? [file.newOid] : []),
  ]);
}

function preview(bytes: Buffer, path: string): Preview {
  if (bytes.includes(0)) return { text: '', note: 'Binary file. A text preview is not available.' };
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return text.length > MAX_TEXT_LENGTH ? { text: '', note: `Large file. Text preview is unavailable for ${path}.` } : { text };
  } catch { return { text: '', note: 'Binary file. A text preview is not available.' }; }
}

/** Read exact requested commits without checking out or modifying a working tree. */
export async function readGitCommits(repository: string, commitShas: string[], onProgress?: Progress, fetchMissing?: (oids: string[]) => Promise<void>): Promise<ChangesetCommit[]> {
  validateShas(commitShas);
  onProgress?.({ message: 'Reading commit history', completed: 0, total: commitShas.length });
  const commits = await metadata(repository, commitShas);
  return readChanges(repository, commits, onProgress, fetchMissing);
}

/** Read an authoritative base-to-head diff, independent of intermediate commits. */
export async function readGitNetFiles(repository: string, baseSha: string, headSha: string, onProgress?: Progress, fetchMissing?: (oids: string[]) => Promise<void>): Promise<FileChange[]> {
  if (!SHA.test(baseSha) || !SHA.test(headSha)) throw new Error('Invalid GitHub comparison.');
  if (baseSha === headSha) return [];
  const [head] = await metadata(repository, [headSha]);
  const changes = await readChanges(repository, [{ ...head, parent: baseSha }], onProgress, fetchMissing);
  return changes[0]?.files ?? [];
}

async function readChanges(repository: string, commits: Metadata[], onProgress?: Progress, fetchMissing?: (oids: string[]) => Promise<void>): Promise<ChangesetCommit[]> {
  const raw = new Map<string, RawFile[]>();
  const needed = new Set<string>();
  for (const [index, commit] of commits.entries()) {
    const files = await changedFiles(repository, commit, false);
    raw.set(commit.hash, files);
    for (const oid of blobIds(files)) needed.add(oid);
    if (index % 20 === 0 || index + 1 === commits.length) onProgress?.({ message: 'Reading changed files', completed: index + 1, total: commits.length });
  }
  const ids = [...needed];
  let info = await objectInfo(repository, ids);
  const missing = ids.filter(oid => !info.has(oid));
  if (missing.length) {
    if (!fetchMissing) throw new Error('The GitHub repository cache is missing file contents. Try loading the pull request again.');
    await fetchMissing(missing);
    info = await objectInfo(repository, ids);
  }
  const previews = new Map<string, Preview>();
  let previewBytes = 0;
  let batch: string[] = []; let batchBytes = 0;
  const readBatch = async () => {
    for (const [oid, bytes] of await objects(repository, batch)) {
      const source = preview(bytes, 'this file');
      previewBytes += Buffer.byteLength(source.text);
      if (previewBytes > MAX_UNIQUE_TEXT_BYTES) throw new Error('This pull request contains more than 200 MB of unique text content. Load a smaller commit range instead.');
      previews.set(oid, source);
    }
    batch = []; batchBytes = 0;
  };
  for (const oid of ids) {
    const item = info.get(oid);
    if (!item || item.type !== 'blob') throw new Error('The GitHub repository cache has incomplete file contents. Try loading it again.');
    if (item.size > MAX_BLOB_BYTES) { previews.set(oid, { text: '', note: 'Large file. A text preview is not available.' }); continue; }
    if (batchBytes + item.size > 16 * 1024 * 1024 || batch.length >= 100) await readBatch();
    batch.push(oid); batchBytes += item.size;
  }
  await readBatch();
  const result: ChangesetCommit[] = [];
  const statsByContents = new Map<string, ReturnType<typeof getFileStats>>();
  for (const [index, commit] of commits.entries()) {
    // Rename detection is now local: all candidate contents have already been fetched.
    const files = raw.get(commit.hash)!;
    const changes = files.some(file => file.status === 'A') && files.some(file => file.status === 'D') ? await changedFiles(repository, commit, true) : files;
    const transformed: FileChange[] = changes.map(file => {
      const status: FileChange['status'] = file.status === 'A' || file.status === 'C' ? 'added' : file.status === 'D' ? 'deleted' : file.status === 'R' ? 'renamed' : 'modified';
      const submodule = file.oldMode === '160000' || file.newMode === '160000';
      const before = status === 'added' || ZERO.test(file.oldOid) ? { text: '' } : previews.get(file.oldOid)!;
      const after = status === 'deleted' || ZERO.test(file.newOid) ? { text: '' } : previews.get(file.newOid)!;
      const note = submodule ? 'Submodule. Export its repository separately to view its code history.' : before.note ?? after.note;
      const change: FileChange = { path: file.path, status, before: note ? '' : before.text, after: note ? '' : after.text, ...(status === 'renamed' ? { previousPath: file.previousPath } : {}), ...(note ? { note } : {}) };
      const statsKey = `${status === 'added' ? '0' : file.oldOid}:${status === 'deleted' ? '0' : file.newOid}`;
      let stats = statsByContents.get(statsKey);
      if (!stats) {
        stats = note || file.oldOid === file.newOid ? { added: 0, removed: 0 } : getFileStats(change);
        statsByContents.set(statsKey, stats);
      }
      return { ...change, stats };
    });
    if (transformed.length) result.push({ id: commit.hash, hash: commit.hash, message: commit.message, author: commit.author, date: commit.date, files: transformed });
    if (index % 20 === 0 || index + 1 === commits.length) onProgress?.({ message: 'Calculating changes', completed: index + 1, total: commits.length });
  }
  return result;
}

// Keep the cache's SSH origin stable across concurrent imports. Only this Git
// command uses HTTPS and asks gh for credentials instead of other Git helpers.
const httpsConfig = [
  '-c', 'url.https://github.com/.insteadOf=git@github.com:',
  '-c', 'credential.https://github.com.helper=',
  '-c', 'credential.https://github.com.helper=!gh auth git-credential',
];
const sshAccessError = /permission denied \(publickey|git@github\.com: permission denied|could not read from remote|host key verification failed|cannot run ssh|transport 'ssh' not allowed|ssh:|repository not found/i;
const httpsAccessError = /authentication failed|could not read (username|password)|terminal prompts disabled|repository not found|returned error: (401|403)/i;

/** Share the selected protocol across all history and file downloads for one PR. */
export function createGitFetcher(protocol: 'ssh' | 'https' = 'https') {
  return (directory: string, args: string[], input?: string) => writeCache(directory, async () => {
    // A partial clone can have the commits but lack the requested blobs.
    const command = [
      ...(input ? ['-c', 'fetch.negotiationAlgorithm=noop'] : []),
      'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance',
      '--recurse-submodules=no', '--filter=blob:none', ...args,
    ];
    if (protocol === 'ssh') {
      try {
        await git(directory, command, input, 180_000);
        return;
      } catch (error) {
        if (!(error instanceof Error) || !sshAccessError.test(error.message)) throw error;
        protocol = 'https';
      }
    }
    try {
      await git(directory, [...httpsConfig, ...command], input, 180_000);
    } catch (error) {
      if (error instanceof Error && httpsAccessError.test(error.message)) {
        throw new Error('GitHub denied access to the repository. Run gh auth status --hostname github.com and check that your account can read it.');
      }
      throw error;
    }
  });
}

export async function fetchGitBlobs(repository: string, missing: string[], onProgress?: Progress, fetchFromOrigin = createGitFetcher()): Promise<void> {
  for (let start = 0; start < missing.length; start += 100) {
    onProgress?.({ message: 'Downloading file contents', completed: start, total: missing.length });
    await fetchFromOrigin(repository, ['--stdin', 'origin'], missing.slice(start, start + 100).join('\n') + '\n');
  }
  onProgress?.({ message: 'Downloading file contents', completed: missing.length, total: missing.length });
}

async function prepareCache(repo: string, cacheRoot: string): Promise<string> {
  const match = /^([\w.-]+)\/([\w.-]+)$/.exec(repo);
  if (!match || match.slice(1).some(part => part === '.' || part === '..')) throw new Error('Invalid GitHub repository.');
  const directory = resolve(cacheRoot, match[1], `${match[2]}.git`);
  await writeCache(directory, async () => {
    await mkdir(directory, { recursive: true });
    try { await access(join(directory, 'HEAD')); }
    catch { await git(directory, ['init', '--bare', '--quiet', '--initial-branch=austinbillings-pl/insite-cache']); }
    const remote = `git@github.com:${repo}.git`;
    await git(directory, ['config', 'remote.origin.url', remote]);
    await git(directory, ['config', 'remote.origin.promisor', 'true']);
    await git(directory, ['config', 'remote.origin.partialclonefilter', 'blob:none']);
    await git(directory, ['config', 'core.repositoryformatversion', '1']);
    await git(directory, ['config', 'extensions.partialClone', 'origin']);
  });
  return directory;
}

/** Fetch a PR's pinned head into an isolated, reusable partial Git cache. */
export async function loadGitCommits({ repo, headSha, commitShas, onProgress, cacheRoot = process.env.INSITE_GIT_CACHE_DIR ?? resolve(projectRoot, '.insite-cache/github') }: Options, fetchFromOrigin = createGitFetcher()): Promise<ChangesetCommit[]> {
  if (!SHA.test(headSha)) throw new Error('Invalid GitHub commit.');
  validateShas(commitShas);
  const directory = await prepareCache(repo, cacheRoot);
  let available = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    onProgress?.({ message: 'Downloading repository history' });
    await fetchFromOrigin(directory, [`--depth=${(commitShas.length + 1) * 2 ** attempt}`, 'origin', `+${headSha}:refs/insite/commits/${headSha}`]);
    const commits = await objectInfo(directory, commitShas);
    if (commits.size !== commitShas.length) continue;
    const entries = await metadata(directory, commitShas);
    const parents = [...new Set(entries.flatMap(commit => commit.parent ? [commit.parent] : []))];
    if ((await objectInfo(directory, parents)).size === parents.length) { available = true; break; }
  }
  if (!available) throw new Error('GitHub history changed or could not be downloaded completely. Try loading the pull request again.');
  return readGitCommits(directory, commitShas, onProgress, missing => fetchGitBlobs(directory, missing, onProgress, fetchFromOrigin));
}

/** The caller supplies GitHub's merge-base SHA, which is the PR's before state. */
export async function loadGitNetFiles({ repo, baseSha, headSha, onProgress, cacheRoot = process.env.INSITE_GIT_CACHE_DIR ?? resolve(projectRoot, '.insite-cache/github') }: NetOptions, fetchFromOrigin = createGitFetcher()): Promise<FileChange[]> {
  if (!SHA.test(baseSha) || !SHA.test(headSha)) throw new Error('Invalid GitHub comparison.');
  const directory = await prepareCache(repo, cacheRoot);
  if (baseSha === headSha) return [];
  const present = await objectInfo(directory, [baseSha, headSha]);
  const missing = [baseSha, headSha].filter(sha => !present.has(sha));
  if (missing.length) {
    onProgress?.({ message: 'Downloading comparison history' });
    await fetchFromOrigin(directory, ['--depth=1', 'origin', ...missing.map(sha => `+${sha}:refs/insite/commits/${sha}`)]);
  }
  onProgress?.({ message: 'Preparing combined changes' });
  return readGitNetFiles(directory, baseSha, headSha, onProgress, oids => fetchGitBlobs(directory, oids, onProgress, fetchFromOrigin));
}
