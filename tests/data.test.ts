import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdtemp, rm, rename } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadChangesetFile, parseUnifiedDiff, validateChangeset } from '../src/lib/changesets';
import { parseGitHubUrl, githubEnvironment, decodeGitHubContents } from '../server/github';

test('bundled demo validates, has three commits, and preserves repeated-file continuity', async () => {
  const demo = validateChangeset(JSON.parse(await readFile(new URL('../changesets/welcome.insite.json', import.meta.url), 'utf8')));
  assert.equal(demo.commits.length, 3);
  assert.equal(new Set(demo.commits.flatMap(commit => commit.files.map(file => file.path))).size, 7);
  const hook = demo.commits[0].files.find(file => file.path.endsWith('useWorkspace.ts'))!;
  assert.equal(demo.commits[2].files[0].before, hook.after);
});

test('unified diff keeps context, additions, deletions, and missing final newlines', () => {
  const patch = 'diff --git a/hello.ts b/hello.ts\n--- a/hello.ts\n+++ b/hello.ts\n@@ -1,2 +1,2 @@\n const name = "Ada";\n-console.log(name);\n+console.log(`Hi ${name}`);\n\\ No newline at end of file\n';
  const file = parseUnifiedDiff(patch).commits[0].files[0];
  assert.equal(file.path, 'hello.ts');
  assert.equal(file.before, 'const name = "Ada";\nconsole.log(name);\n');
  assert.equal(file.after, 'const name = "Ada";\nconsole.log(`Hi ${name}`);');
  assert.equal(file.status, 'modified');
  assert.match(file.note!, /excerpt/);
});

test('diff parser handles new/deleted files, multiple hunks, and syntax-looking source headers', () => {
  const patch = 'diff --git a/new.txt b/new.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+hello\n+world\ndiff --git a/old.txt b/old.txt\ndeleted file mode 100644\n--- a/old.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-goodbye\ndiff --git a/code.ts b/code.ts\n--- a/code.ts\n+++ b/code.ts\n@@ -1 +1 @@\n--- not a header\n+++ not a header\n@@ -8 +8 @@\n-last\n+next\n';
  const files = parseUnifiedDiff(patch).commits[0].files;
  assert.equal(files.length, 3);
  assert.deepEqual([files[0].status, files[0].before, files[0].after], ['added', '', 'hello\nworld\n']);
  assert.deepEqual([files[1].status, files[1].before, files[1].after], ['deleted', 'goodbye\n', '']);
  assert.equal(files[2].before, '-- not a header\n…\nlast\n');
  assert.equal(files[2].after, '++ not a header\n…\nnext\n');
});

test('malformed and unrecognized imports report clear errors', () => {
  assert.throws(() => parseUnifiedDiff('hello'), /No file changes/);
  assert.throws(() => parseUnifiedDiff('--- a/a\n+++ b/a\n@@ -1,2 +1 @@\n-one\n+two\n'), /incomplete/);
  assert.throws(() => loadChangesetFile('{ broken', 'bad.json'), /JSON file/);
  assert.throws(() => validateChangeset({ version: 2 }), /Unsupported/);
});

test('patch paths decode git UTF-8 quoting and preserve real a/ and b/ directories in renames', () => {
  const unicode = parseUnifiedDiff('diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"\n--- "a/caf\\303\\251.ts"\n+++ "b/caf\\303\\251.ts"\n@@ -1 +1 @@\n-old\n+new\n').commits[0].files[0];
  assert.equal(unicode.path, 'café.ts');
  const rename = parseUnifiedDiff('diff --git a/a/old.ts b/b/new.ts\nsimilarity index 100%\nrename from a/old.ts\nrename to b/new.ts\n').commits[0].files[0];
  assert.equal(rename.path, 'b/new.ts');
  assert.equal(rename.previousPath, 'a/old.ts');
  assert.equal(rename.status, 'renamed');
});

test('schema rejects duplicate paths and invalid dates, preserving optional fields', async () => {
  const input = JSON.parse(await readFile(new URL('../changesets/welcome.insite.json', import.meta.url), 'utf8'));
  input.commits[0].files.push(input.commits[0].files[0]);
  assert.throws(() => validateChangeset(input), /Duplicate file path/);
  input.commits[0].files.pop();
  input.commits[0].date = 'tomorrow-ish';
  assert.throws(() => validateChangeset(input), /invalid date/);
});

test('GitHub parser allows only supported HTTPS GitHub routes', () => {
  assert.deepEqual(parseGitHubUrl('https://github.com/owner/repo/pull/42/files?x=1#diff'), { repo: 'owner/repo', kind: 'github-pr', ref: '42', url: 'https://github.com/owner/repo/pull/42' });
  assert.equal(parseGitHubUrl('https://github.com/owner/repo/commit/abc123').kind, 'github-commit');
  for (const value of ['http://github.com/owner/repo/pull/42', 'https://evil.example/owner/repo/pull/42', 'https://github.com@evil.example/owner/repo/pull/42', 'https://github.com/owner/repo/pull/abc', 'https://github.com/owner/repo']) assert.throws(() => parseGitHubUrl(value));
});

test('GitHub environment ignores inherited GH_TOKEN and legacy variants', () => {
  const previous = process.env.GH_TOKEN;
  const legacy = process.env.GH_TOKEN_TEST_INSITE;
  try {
    process.env.GH_TOKEN = 'test-token';
    process.env.GH_TOKEN_TEST_INSITE = 'test-token';
    const environment = githubEnvironment();
    assert.equal(environment.GH_TOKEN, undefined);
    assert.equal(environment.GH_TOKEN_TEST_INSITE, undefined);
    assert.equal(environment.PATH, process.env.PATH);
  } finally {
    if (previous === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = previous;
    if (legacy === undefined) delete process.env.GH_TOKEN_TEST_INSITE; else process.env.GH_TOKEN_TEST_INSITE = legacy;
  }
});

test('GitHub JSON contents preserve text bytes and handle binary and large files explicitly', () => {
  const envelope = (bytes: Buffer) => ({ type: 'file', size: bytes.length, encoding: 'base64', content: bytes.toString('base64') });
  const text = '\ufeffconst café = "\ufffd";\r\n\r\n';
  assert.deepEqual(decodeGitHubContents(envelope(Buffer.from(text)), 'source.ts'), { text });
  const binary = decodeGitHubContents(envelope(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a])), 'image.png');
  assert.equal(binary.text, '');
  assert.match(binary.note!, /Binary file/);
  assert.match(decodeGitHubContents(envelope(Buffer.from([0xff, 0xfe])), 'invalid.txt').note!, /Binary file/);
  assert.throws(() => decodeGitHubContents({ type: 'file', size: 1_000_001, encoding: 'none', content: '' }, 'big.ts'), /big\.ts exceeds the 1 MB/);
  assert.match(decodeGitHubContents({ type: 'submodule' }, 'vendor/library').note!, /Submodule/);
});

test('git exporter preserves full source, renames, history order, and working-tree proposals', async () => {
  const exec = promisify(execFile);
  const directory = await mkdtemp(join(tmpdir(), 'insite-export-'));
  const git = (...args: string[]) => exec('git', ['-C', directory, ...args]);
  const exportFile = async (name: string, flags: string[]) => {
    const output = join(directory, name);
    await exec(process.execPath, ['--import', 'tsx', resolve('scripts/export-changeset.ts'), '--repo', directory, '--output', output, ...flags], { cwd: resolve('.') });
    return validateChangeset(JSON.parse(await readFile(output, 'utf8')));
  };
  try {
    await git('init', '--initial-branch=main');
    await git('config', 'user.name', 'Insite test');
    await git('config', 'user.email', 'insite@example.invalid');
    await writeFile(join(directory, 'old name.ts'), 'export const answer = 42;\n');
    await writeFile(join(directory, '.gitignore'), '*.insite.json\n');
    await git('add', '.');
    await git('commit', '-m', 'Start');
    await rename(join(directory, 'old name.ts'), join(directory, 'new name.ts'));
    await git('add', '-A');
    await git('commit', '-m', 'Rename without content changes');
    const history = await exportFile('history.insite.json', ['--all']);
    assert.deepEqual(history.commits.map(commit => commit.message), ['Start', 'Rename without content changes']);
    const renamed = history.commits[1].files[0];
    assert.equal(renamed.status, 'renamed');
    assert.equal(renamed.previousPath, 'old name.ts');
    assert.equal(renamed.before, 'export const answer = 42;\n');
    assert.equal(renamed.after, renamed.before);

    await writeFile(join(directory, 'new name.ts'), 'export const answer = 43;');
    await writeFile(join(directory, 'proposal.ts'), 'export const idea = true;\n');
    const proposal = await exportFile('proposal.insite.json', ['--working-tree']);
    assert.equal(proposal.commits.length, 1);
    assert.equal(proposal.commits[0].files.length, 2);
    const edited = proposal.commits[0].files.find(file => file.path === 'new name.ts')!;
    assert.equal(edited.before, 'export const answer = 42;\n');
    assert.equal(edited.after, 'export const answer = 43;');
    assert.equal(proposal.commits[0].files.find(file => file.path === 'proposal.ts')!.status, 'added');
  } finally { await rm(directory, { recursive: true, force: true }); }
});
