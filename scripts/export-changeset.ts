#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, mkdir, lstat, readlink, realpath } from 'node:fs/promises';
import { resolve, dirname, sep } from 'node:path';
import { validateChangeset } from '../src/lib/changesets';
import type { Changeset, ChangesetCommit, FileChange } from '../src/lib/types';

const exec = promisify(execFile);
const args = process.argv.slice(2);
const help = `Export a git history or working tree to Insite.

  npm run export -- --repo /path/to/repo --output changesets/review.insite.json
  npm run export -- --repo /path/to/repo --range main..feature --output changesets/review.insite.json
  npm run export -- --repo /path/to/repo --all --output changesets/history.insite.json
  npm run export -- --repo /path/to/repo --working-tree --output changesets/proposal.insite.json

Options: --title "Review title"; --range defaults to HEAD (one commit).
Working tree exports include staged, unstaged, and untracked files (except ignored files).
Merge commits are compared against their first parent. Binary files are listed without a text preview.
`;

function option(name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} needs a value.`);
  return value;
}

async function main() {
  if (args.includes('--help') || args.includes('-h')) { console.log(help); return; }
  const known = new Set(['--repo', '--output', '--range', '--title', '--all', '--working-tree']);
  for (let index = 0; index < args.length; index++) {
    if (!known.has(args[index])) throw new Error(`Unknown option: ${args[index]}. Use --help.`);
    if (['--repo', '--output', '--range', '--title'].includes(args[index])) index++;
  }
  const repo = await realpath(resolve(option('--repo') ?? '.'));
  const outputArg = option('--output');
  if (!outputArg) throw new Error('--output is required. Use --help for examples.');
  const output = resolve(outputArg);
  const range = option('--range');
  const all = args.includes('--all');
  const workingTree = args.includes('--working-tree');
  if ([Boolean(range), all, workingTree].filter(Boolean).length > 1) throw new Error('Choose one of --range, --all, or --working-tree.');

  async function git(...gitArgs: string[]) {
    const result = await exec('git', ['-C', repo, ...gitArgs], { maxBuffer: 30_000_000 });
    return result.stdout;
  }
  const repositoryRoot = (await git('rev-parse', '--show-toplevel')).trim();
  if (resolve(repositoryRoot) !== repo) throw new Error(`--repo must point to the repository root: ${repositoryRoot}`);
  const name = repo.split(sep).at(-1) ?? 'Repository';

  function records(raw: string): { status: FileChange['status']; path: string; previousPath?: string }[] {
    const entries = raw.split('\0');
    const result: { status: FileChange['status']; path: string; previousPath?: string }[] = [];
    for (let index = 0; index < entries.length && entries[index];) {
      const kind = entries[index++][0];
      const oldPath = entries[index++];
      const newPath = kind === 'R' || kind === 'C' ? entries[index++] : oldPath;
      if (!newPath) throw new Error('Unable to read a changed filename from git.');
      result.push({ status: kind === 'A' || kind === 'C' ? 'added' : kind === 'D' ? 'deleted' : kind === 'R' ? 'renamed' : 'modified', path: newPath, ...(kind === 'R' ? { previousPath: oldPath } : {}) });
    }
    return result;
  }

  async function sourceAt(ref: string, path: string): Promise<string> {
    return git('show', `${ref}:${path}`);
  }

  async function diskSource(path: string): Promise<string> {
    const target = resolve(repo, path);
    if (!target.startsWith(repo + sep)) throw new Error(`File path leaves the repository: ${path}`);
    const info = await lstat(target);
    if (info.isSymbolicLink()) return readlink(target);
    if (info.isDirectory()) return `(submodule) ${path}\n`;
    return readFile(target, 'utf8');
  }

  async function file(record: ReturnType<typeof records>[number], parent: string | undefined, ref: string | null): Promise<FileChange> {
    const before = record.status === 'added' || !parent ? '' : await sourceAt(parent, record.previousPath ?? record.path);
    const after = record.status === 'deleted' ? '' : ref ? await sourceAt(ref, record.path) : await diskSource(record.path);
    const binary = before.includes('\0') || after.includes('\0') || before.includes('\ufffd') || after.includes('\ufffd');
    return { ...record, before: binary ? '' : before, after: binary ? '' : after, ...(binary ? { note: 'Binary file. A text preview is not available.' } : {}) };
  }

  let commits: ChangesetCommit[] = [];
  if (workingTree) {
    let head: string | undefined;
    try { head = (await git('rev-parse', '--verify', 'HEAD')).trim(); } catch { /* An unborn repository has no baseline. */ }
    const tracked = head ? records(await git('diff', '--name-status', '-z', '-M', 'HEAD', '--')) : [];
    const untracked = (await git('ls-files', '--others', '--exclude-standard', '-z')).split('\0').filter(Boolean).map(path => ({ status: 'added' as const, path }));
    const stagedNew = !head ? (await git('ls-files', '-z')).split('\0').filter(Boolean).map(path => ({ status: 'added' as const, path })) : [];
    const unique = [...new Map([...tracked, ...stagedNew, ...untracked].map(entry => [entry.path, entry])).values()].filter(entry => resolve(repo, entry.path) !== output);
    const files: FileChange[] = [];
    for (const record of unique) files.push(await file(record, head, null));
    if (!files.length) throw new Error('The working tree has no changes to export.');
    let author = '';
    try { author = (await git('config', 'user.name')).trim(); } catch { /* Author is optional for proposals. */ }
    const id = `working-tree-${Date.now().toString(36)}`;
    commits = [{ id, hash: '', message: option('--title') ?? 'Working tree changes', author, date: new Date().toISOString(), files }];
  } else {
    // rev-list resolves user-provided refs, while --end-of-options prevents flags being interpreted.
    const refs = (await git('rev-list', '--reverse', '--topo-order', ...(all ? ['--all'] : range ? ['--end-of-options', range] : ['--max-count=1', 'HEAD']))).trim().split('\n').filter(Boolean);
    if (!refs.length) throw new Error('The selected range contains no commits.');
    for (const hash of refs) {
      const metadata = (await git('show', '-s', '--format=%an%x00%aI%x00%B%x00%P', hash)).split('\0');
      const [author, date, message, parents] = metadata;
      const parent = parents.trim().split(' ')[0] || undefined;
      const raw = parent ? await git('diff', '--name-status', '-z', '-M', parent, hash, '--') : await git('diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', hash, '--');
      const files: FileChange[] = [];
      for (const record of records(raw)) files.push(await file(record, parent, hash));
      if (files.length) commits.push({ id: hash, hash, message: message.trimEnd(), author, date, files });
    }
  }
  const title = option('--title') ?? (workingTree ? `${name} · working tree` : all ? `${name} · full history` : `${name} · ${range ?? 'latest commit'}`);
  const changeset: Changeset = validateChangeset({ version: 1, id: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Date.now().toString(36)}`, title, source: { kind: 'git', label: name }, commits });
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(changeset, null, 2) + '\n', { flag: 'wx' });
  console.log(`Saved ${commits.length} commit${commits.length === 1 ? '' : 's'} and ${commits.reduce((sum, commit) => sum + commit.files.length, 0)} file changes to ${output}`);
}

main().catch((error: unknown) => { console.error(error instanceof Error ? error.message : 'Could not export changeset.'); process.exitCode = 1; });
