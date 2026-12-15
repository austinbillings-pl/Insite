import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGitFetcher, fetchGitBlobs, loadGitCommits, loadGitNetFiles, readGitCommits, readGitNetFiles } from '../server/git-import';

const exec = promisify(execFile);

async function fixture(run: (directory: string, git: (...args: string[]) => Promise<string>) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'insite-git-import-'));
  const git = async (...args: string[]) => (await exec('git', ['-C', directory, ...args], { maxBuffer: 8_000_000 })).stdout;
  try {
    await git('init', '--quiet', '--initial-branch=austinbillings-pl/test');
    await git('config', 'user.name', 'Import test');
    await git('config', 'user.email', 'import@example.invalid');
    await run(directory, git);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

async function cachedRemote(directory: string, run: (cacheRoot: string, failNext: string, gate: string) => Promise<void>) {
  const realGit = (await exec('which', ['git'])).stdout.trim();
  const bin = join(directory, 'git-bin');
  await mkdir(bin);
  const failNext = join(directory, 'fail-next-fetch');
  const gate = join(directory, 'hold-fetch');
  const previousPath = process.env.PATH;
  // The wrapper keeps all Git operations real, redirects downloads to this fixture,
  // and makes overlapping writes fail deterministically instead of by chance.
  await writeFile(join(bin, 'git'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
process.env.GIT_ALLOW_PROTOCOL = 'file';
const repository = args[args.indexOf('-C') + 1];
const writing = ['init', 'config', 'fetch'].some(command => args.includes(command));
const fetching = args.includes('fetch');
const marker = path.join(repository, '.insite-test-write');
const failNext = ${JSON.stringify(failNext)};
const gate = ${JSON.stringify(gate)};
const remote = ${JSON.stringify(pathToFileURL(directory).href)};
(async () => {
  if (writing) {
    try { fs.mkdirSync(marker); }
    catch { console.error('Overlapping Git cache mutations'); process.exit(1); }
  }
  try {
    if (fetching && fs.existsSync(failNext)) {
      fs.unlinkSync(failNext); console.error('Fixture fetch failure'); process.exitCode = 1; return;
    }
    if (fetching && repository.endsWith('/blocked.git')) {
      fs.writeFileSync(gate + '.started', '');
      while (fs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
    }
    if (writing) await new Promise(resolve => setTimeout(resolve, 15));
    const config = ['project', 'blocked', 'free'].flatMap(name => ['-c', 'url.' + remote + '.insteadOf=git@github.com:fixture/' + name + '.git']);
    process.exitCode = await new Promise((resolve, reject) => {
      const child = spawn(${JSON.stringify(realGit)}, [...config, ...args], { stdio: 'inherit' });
      child.on('error', reject); child.on('close', code => resolve(code ?? 1));
    });
  } finally { if (writing) fs.rmSync(marker, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
`, { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${previousPath ?? ''}`;
  try { await run(join(directory, 'cache'), failNext, gate); }
  finally {
    await rm(gate, { force: true });
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
  }
}

test('Git imports all 408 requested commits in order with complete before/after source', async () => {
  await fixture(async (directory, git) => {
    let commands = '';
    for (let index = 0; index < 408; index++) {
      const source = `export const step = ${index};\n`;
      const message = `Step ${index}`;
      commands += `blob\nmark :${index * 2 + 1}\ndata ${Buffer.byteLength(source)}\n${source}\n`;
      commands += `commit refs/heads/austinbillings-pl/test\nmark :${index * 2 + 2}\nauthor Import test <import@example.invalid> ${1700000000 + index} +0000\ncommitter Import test <import@example.invalid> ${1700000000 + index} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n`;
      if (index) commands += `from :${index * 2}\n`;
      commands += `M 100644 :${index * 2 + 1} source.ts\n\n`;
    }
    // fast-import builds the real history without hundreds of fixture processes.
    await new Promise<void>((accept, reject) => {
      const child = execFile('git', ['-C', directory, 'fast-import', '--quiet'], error => error ? reject(error) : accept());
      child.stdin!.end(commands);
    });
    const shas = (await git('rev-list', '--reverse', 'HEAD')).trim().split('\n');
    assert.equal(shas.length, 408);
    const progress: number[] = [];
    const commits = await readGitCommits(directory, shas, event => { if (event.message === 'Calculating changes') progress.push(event.completed!); });
    assert.equal(commits.length, 408);
    assert.deepEqual(commits.map(commit => commit.hash), shas);
    assert.equal(commits[0].files[0].before, '');
    for (let index = 0; index < commits.length; index++) {
      assert.equal(commits[index].message, `Step ${index}`);
      assert.equal(commits[index].author, 'Import test');
      assert.equal(commits[index].files[0].after, `export const step = ${index};\n`);
      assert.ok(commits[index].files[0].stats);
      if (index) assert.equal(commits[index].files[0].before, commits[index - 1].files[0].after);
    }
    assert.equal(progress.at(-1), 408);
    assert.equal(await readFile(join(directory, '.git/HEAD'), 'utf8'), 'ref: refs/heads/austinbillings-pl/test\n');
  });
});

test('Git imports preserve renames, Unicode/BOM/CRLF, binary files, and submodule entries', async () => {
  await fixture(async (directory, git) => {
    await mkdir(join(directory, 'src'));
    const before = '\ufeff' + Array.from({ length: 30 }, (_, index) => `const line${index} = "café 😀 \ufffd";\r\n`).join('');
    await writeFile(join(directory, 'src/café old.ts'), before);
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Original source');
    const first = (await git('rev-parse', 'HEAD')).trim();
    await git('mv', 'src/café old.ts', 'src/new name.ts');
    const after = before.replace('const line5', 'const edited5');
    await writeFile(join(directory, 'src/new name.ts'), after);
    await writeFile(join(directory, 'image.png'), Buffer.from([0x89, 0x50, 0, 0xff]));
    await git('add', '.');
    await git('update-index', '--add', '--cacheinfo', `160000,${first},vendor`);
    await git('commit', '--quiet', '-m', 'Rename and add assets');
    const second = (await git('rev-parse', 'HEAD')).trim();
    const commits = await readGitCommits(directory, [first, second]);
    assert.equal(commits[0].files[0].after, before);
    const rename = commits[1].files.find(file => file.path === 'src/new name.ts')!;
    assert.equal(rename.status, 'renamed');
    assert.equal(rename.previousPath, 'src/café old.ts');
    assert.equal(rename.before, before);
    assert.equal(rename.after, after);
    assert.deepEqual(rename.stats, { added: 6, removed: 4 });
    const binary = commits[1].files.find(file => file.path === 'image.png')!;
    assert.equal(binary.before, ''); assert.equal(binary.after, ''); assert.match(binary.note!, /Binary file/);
    assert.deepEqual(binary.stats, { added: 0, removed: 0 });
    assert.match(commits[1].files.find(file => file.path === 'vendor')!.note!, /Submodule/);
  });
});

test('merge commits compare with their first parent and requested order is preserved', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'main.txt'), 'base\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Base');
    await git('switch', '--quiet', '-c', 'austinbillings-pl/side');
    await writeFile(join(directory, 'side.txt'), 'side\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Side');
    const side = (await git('rev-parse', 'HEAD')).trim();
    await git('switch', '--quiet', 'austinbillings-pl/test');
    await writeFile(join(directory, 'main.txt'), 'main\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Main');
    const main = (await git('rev-parse', 'HEAD')).trim();
    await git('merge', '--quiet', '--no-ff', '-m', 'Merge side', 'austinbillings-pl/side');
    const merge = (await git('rev-parse', 'HEAD')).trim();
    const commits = await readGitCommits(directory, [side, main, merge]);
    assert.deepEqual(commits.map(commit => commit.hash), [side, main, merge]);
    assert.deepEqual(commits[2].files, [{ path: 'side.txt', status: 'added', before: '', after: 'side\n', stats: { added: 5, removed: 0 } }]);
  });
});

test('net diffs use the PR base rather than replaying merged upstream and temporary files', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'source.txt'), 'original\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Base');
    await git('switch', '--quiet', '-c', 'austinbillings-pl/feature');
    await writeFile(join(directory, 'temporary.txt'), 'temporary\n');
    await writeFile(join(directory, 'feature.txt'), 'feature\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Start feature');
    await rm(join(directory, 'temporary.txt'));
    await writeFile(join(directory, 'source.txt'), 'final\n');
    await git('add', '-A'); await git('commit', '--quiet', '-m', 'Finish feature');
    await git('switch', '--quiet', 'austinbillings-pl/test');
    await writeFile(join(directory, 'upstream.txt'), 'upstream\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Upstream change');
    const base = (await git('rev-parse', 'HEAD')).trim();
    await git('switch', '--quiet', 'austinbillings-pl/feature');
    await git('merge', '--quiet', '--no-ff', '-m', 'Merge upstream', 'austinbillings-pl/test');
    const head = (await git('rev-parse', 'HEAD')).trim();
    const files = await readGitNetFiles(directory, base, head);
    assert.deepEqual(files.map(file => file.path).sort(), ['feature.txt', 'source.txt']);
    assert.deepEqual(files.find(file => file.path === 'source.txt'), {
      path: 'source.txt', status: 'modified', before: 'original\n', after: 'final\n', stats: { added: 1, removed: 4 },
    });
    assert.equal((await readGitNetFiles(directory, head, head)).length, 0);
    assert.equal((await git('branch', '--show-current')).trim(), 'austinbillings-pl/feature');
  });
});

test('net diffs preserve rename identity and empty-file additions and deletions', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'old.txt'), 'contents\n');
    await writeFile(join(directory, 'empty-old.txt'), '');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Before');
    const base = (await git('rev-parse', 'HEAD')).trim();
    await git('mv', 'old.txt', 'new.txt');
    await rm(join(directory, 'empty-old.txt'));
    await writeFile(join(directory, 'empty-new.txt'), '');
    await git('add', '-A'); await git('commit', '--quiet', '-m', 'After');
    const head = (await git('rev-parse', 'HEAD')).trim();
    const files = await readGitNetFiles(directory, base, head);
    assert.deepEqual(files.find(file => file.path === 'new.txt'), {
      path: 'new.txt', previousPath: 'old.txt', status: 'renamed', before: 'contents\n', after: 'contents\n', stats: { added: 0, removed: 0 },
    });
    // Git may identify an empty-file rename instead of a separate add/delete;
    // either representation retains the empty file's identity change.
    const empty = files.find(file => file.path === 'empty-new.txt')!;
    assert.equal(empty.before, ''); assert.equal(empty.after, '');
    assert.equal(empty.status, 'renamed');
    assert.equal(empty.previousPath, 'empty-old.txt');
  });
});

test('empty commits are skipped and missing commits fail instead of truncating history', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'source.txt'), 'source\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Source');
    const first = (await git('rev-parse', 'HEAD')).trim();
    await git('commit', '--quiet', '--allow-empty', '-m', 'No source change');
    const empty = (await git('rev-parse', 'HEAD')).trim();
    const commits = await readGitCommits(directory, [first, empty]);
    assert.equal(commits.length, 1); assert.equal(commits[0].hash, first);
    await assert.rejects(readGitCommits(directory, [first, '0'.repeat(40)]), /missing object/);
  });
});

test('partial Git caches fetch missing contents in a batch and reuse them on later imports', async () => {
  await fixture(async (directory, git) => {
    for (let index = 0; index < 12; index++) await writeFile(join(directory, `file-${index}.txt`), `File ${index}\n`);
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Files');
    await git('commit', '--quiet', '--allow-empty', '-m', 'Intermediate history');
    for (let index = 0; index < 12; index++) await writeFile(join(directory, `file-${index}.txt`), `Updated file ${index}\n`);
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Updated files');
    const hash = (await git('rev-parse', 'HEAD')).trim();
    await git('config', 'uploadpack.allowFilter', 'true');
    await git('config', 'uploadpack.allowAnySHA1InWant', 'true');
    const cache = join(directory, 'partial.git');
    await git('clone', '--quiet', '--bare', '--depth=2', '--filter=blob:none', '--no-local', pathToFileURL(directory).href, cache);
    assert.ok((await readFile(join(cache, 'shallow'), 'utf8')).trim(), 'fixture is a shallow partial clone');
    let fetched = 0;
    const commits = await readGitCommits(cache, [hash], undefined, async missing => {
      fetched++;
      assert.equal(missing.length, 24);
      await fetchGitBlobs(cache, missing);
    });
    assert.equal(fetched, 1);
    assert.equal(commits[0].files.length, 12);
    const again = await readGitCommits(cache, [hash], undefined, async () => assert.fail('Already cached file contents must not be fetched again'));
    assert.deepEqual(again, commits);
  });
});

test('simultaneous imports share a new cache without mixing pinned heads or overlapping Git writes', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'source.txt'), 'base\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Base');
    const base = (await git('rev-parse', 'HEAD')).trim();
    const heads: string[] = [];
    for (const name of ['one', 'two', 'three']) {
      await git('switch', '--quiet', '-c', `austinbillings-pl/${name}`, base);
      await writeFile(join(directory, 'source.txt'), `${name}\n`);
      await git('add', '.'); await git('commit', '--quiet', '-m', name);
      heads.push((await git('rev-parse', 'HEAD')).trim());
    }
    await git('config', 'uploadpack.allowFilter', 'true');
    await git('config', 'uploadpack.allowAnySHA1InWant', 'true');
    await cachedRemote(directory, async cacheRoot => {
      const [one, two, net] = await Promise.all([
        loadGitCommits({ repo: 'fixture/project', headSha: heads[0], commitShas: [heads[0]], cacheRoot }),
        loadGitCommits({ repo: 'fixture/project', headSha: heads[1], commitShas: [heads[1]], cacheRoot }),
        loadGitNetFiles({ repo: 'fixture/project', baseSha: base, headSha: heads[2], cacheRoot }),
      ]);
      assert.equal(one[0].hash, heads[0]);
      assert.equal(one[0].files[0].before, 'base\n');
      assert.equal(one[0].files[0].after, 'one\n');
      assert.equal(two[0].hash, heads[1]);
      assert.equal(two[0].files[0].before, 'base\n');
      assert.equal(two[0].files[0].after, 'two\n');
      assert.equal(net[0].before, 'base\n');
      assert.equal(net[0].after, 'three\n');
      for (const headSha of heads) {
        const ref = await exec('git', ['-C', join(cacheRoot, 'fixture/project.git'), 'rev-parse', `refs/insite/commits/${headSha}`]);
        assert.equal(ref.stdout.trim(), headSha);
      }
    });
  });
});

test('a non-authentication fetch failure releases the queue without retrying over HTTPS', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'source.txt'), 'source\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Source');
    const hash = (await git('rev-parse', 'HEAD')).trim();
    await git('config', 'uploadpack.allowFilter', 'true');
    await git('config', 'uploadpack.allowAnySHA1InWant', 'true');
    await cachedRemote(directory, async (cacheRoot, failNext) => {
      await writeFile(failNext, '');
      const results = await Promise.allSettled([
        loadGitCommits({ repo: 'fixture/project', headSha: hash, commitShas: [hash], cacheRoot }, createGitFetcher('ssh')),
        loadGitCommits({ repo: 'fixture/project', headSha: hash, commitShas: [hash], cacheRoot }, createGitFetcher('ssh')),
      ]);
      const failure = results.find(result => result.status === 'rejected');
      const success = results.find(result => result.status === 'fulfilled');
      assert.equal(failure?.status, 'rejected');
      if (failure?.status === 'rejected') assert.match(failure.reason.message, /Fixture fetch failure/);
      assert.equal(success?.status, 'fulfilled');
      if (success?.status === 'fulfilled') assert.equal(success.value[0].files[0].after, 'source\n');
    });
  });
});

test('a fetch in one repository does not block another repository import', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'source.txt'), 'source\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Source');
    const hash = (await git('rev-parse', 'HEAD')).trim();
    await git('config', 'uploadpack.allowFilter', 'true');
    await git('config', 'uploadpack.allowAnySHA1InWant', 'true');
    await cachedRemote(directory, async (cacheRoot, _failNext, gate) => {
      await writeFile(gate, '');
      const blocked = loadGitCommits({ repo: 'fixture/blocked', headSha: hash, commitShas: [hash], cacheRoot });
      try {
        for (let attempt = 0; ; attempt++) {
          try { await readFile(`${gate}.started`); break; }
          catch {
            assert.ok(attempt < 200, 'blocked repository begins its fetch');
            await new Promise(resolve => setTimeout(resolve, 10));
          }
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const free = await Promise.race([
            loadGitCommits({ repo: 'fixture/free', headSha: hash, commitShas: [hash], cacheRoot }),
            new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Unrelated repository was blocked')), 5000); }),
          ]);
          assert.equal(free[0].files[0].after, 'source\n');
        } finally { clearTimeout(timer); }
      } finally { await rm(gate, { force: true }); await blocked; }
    });
  });
});

test('inherited Git directory overrides cannot redirect imports into another checkout', async () => {
  await fixture(async (directory, git) => {
    await writeFile(join(directory, 'source.txt'), 'source\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Source');
    const hash = (await git('rev-parse', 'HEAD')).trim();
    const previous = process.env.GIT_DIR;
    try {
      process.env.GIT_DIR = join(directory, 'unrelated.git');
      const commits = await readGitCommits(directory, [hash]);
      assert.equal(commits[0].files[0].after, 'source\n');
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });
});

test('repeated snapshots are shared rather than counted repeatedly against the text budget', async () => {
  await fixture(async (directory, git) => {
    const sources = ['a'.repeat(600_000) + '\n', 'b'.repeat(600_000) + '\n'];
    let commands = sources.map((source, index) => `blob\nmark :${index + 1}\ndata ${Buffer.byteLength(source)}\n${source}\n`).join('');
    for (let index = 0; index < 180; index++) {
      commands += `commit refs/heads/austinbillings-pl/test\nmark :${index + 3}\ncommitter Import test <import@example.invalid> ${1700000000 + index} +0000\ndata 6\nChange\n`;
      if (index) commands += `from :${index + 2}\n`;
      commands += `M 100644 :${index % 2 + 1} large.txt\n\n`;
    }
    await new Promise<void>((accept, reject) => {
      const child = execFile('git', ['-C', directory, 'fast-import', '--quiet'], error => error ? reject(error) : accept());
      child.stdin!.end(commands);
    });
    const shas = (await git('rev-list', '--reverse', 'HEAD')).trim().split('\n');
    const commits = await readGitCommits(directory, shas);
    const snapshots = commits.flatMap(commit => commit.files.flatMap(file => [file.before, file.after]));
    assert.ok(snapshots.reduce((sum, source) => sum + Buffer.byteLength(source), 0) > 200 * 1024 * 1024);
    assert.equal(new Set(snapshots.filter(Boolean)).size, 2);
    assert.equal(commits.length, 180);
    assert.equal(commits.at(-1)!.files[0].after, sources[1]);
  });
});
