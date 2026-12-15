import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadGitHubChangeset } from '../server/github';

const exec = promisify(execFile);
const repo = 'fixture/project';

async function fixture(count: number, run: (context: {
  directory: string; base: string; fork: string; head: string; shas: string[];
  responses: Record<string, unknown>; calls: () => Promise<string[]>; authCalls: () => Promise<string[]>;
  saveResponses: () => Promise<void>;
}) => Promise<void>, { protocol = 'https', denySSH = false, denyHTTPS = false }: {
  protocol?: 'https' | 'ssh' | null; denySSH?: boolean; denyHTTPS?: boolean;
} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'insite-pr-git-'));
  const repository = join(directory, 'remote');
  await mkdir(repository);
  const realGit = (await exec('which', ['git'])).stdout.trim();
  const git = async (...args: string[]) => (await exec(realGit, ['-C', repository, ...args], { maxBuffer: 8_000_000 })).stdout.trim();
  const keys = ['PATH', 'INSITE_GIT_CACHE_DIR', 'INSITE_PR_GIT_FIXTURE', 'INSITE_PR_GIT_CALLS'] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    await git('init', '--quiet', '--initial-branch=austinbillings-pl/base');
    await git('config', 'user.name', 'Import test');
    await git('config', 'user.email', 'test@example.invalid');
    await git('config', 'uploadpack.allowFilter', 'true');
    await git('config', 'uploadpack.allowAnySHA1InWant', 'true');
    await writeFile(join(repository, 'a.ts'), 'return 0;\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Fork');
    const fork = await git('rev-parse', 'HEAD');
    let commands = '';
    for (let index = 1; index <= count; index++) {
      const source = `return ${index};\n`;
      const message = `Step ${index}`;
      commands += `blob\nmark :${index * 2 - 1}\ndata ${Buffer.byteLength(source)}\n${source}\n`;
      commands += `commit refs/heads/austinbillings-pl/feature\nmark :${index * 2}\nauthor Import test <test@example.invalid> ${1700000000 + index} +0000\ncommitter Import test <test@example.invalid> ${1700000000 + index} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n`;
      commands += index === 1 ? `from ${fork}\n` : `from :${index * 2 - 2}\n`;
      commands += `M 100644 :${index * 2 - 1} a.ts\n\n`;
    }
    await new Promise<void>((resolve, reject) => {
      const child = execFile(realGit, ['-C', repository, 'fast-import', '--quiet'], error => error ? reject(error) : resolve());
      child.stdin!.end(commands);
    });
    const head = await git('rev-parse', 'austinbillings-pl/feature');
    const shas = (await git('rev-list', '--reverse', `${fork}..${head}`)).split('\n');
    // The current base has advanced independently. The PR's before state is fork.
    await writeFile(join(repository, 'a.ts'), 'upstream advance\n');
    await writeFile(join(repository, 'upstream.ts'), 'unrelated\n');
    await git('add', '.'); await git('commit', '--quiet', '-m', 'Advanced base');
    const base = await git('rev-parse', 'HEAD');
    const responses: Record<string, unknown> = {
      [`repos/${repo}/pulls/42`]: { title: 'Feature', commits: count, changed_files: 1, head: { sha: head }, base: { sha: base }, merge_commit_sha: null },
    };
    for (let offset = 0; offset < shas.length; offset += 100) {
      responses[`repos/${repo}/compare/${base}...${head}?per_page=100&page=${offset / 100 + 1}`] = {
        total_commits: count, commits: shas.slice(offset, offset + 100).map(sha => ({ sha })), merge_base_commit: { sha: fork },
      };
    }
    const responsesPath = join(directory, 'responses.json');
    const callsPath = join(directory, 'calls');
    const authPath = join(directory, 'auth');
    const authCalls = async () => (await readFile(authPath, 'utf8')).trim().split('\n');
    const saveResponses = () => writeFile(responsesPath, JSON.stringify(responses));
    await saveResponses(); await writeFile(callsPath, '');
    const bin = join(directory, 'bin'); await mkdir(bin);
    await writeFile(join(bin, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const command = process.argv.slice(2).join(' ');
if (command === 'config get git_protocol --host github.com') {
  fs.appendFileSync(${JSON.stringify(authPath)}, 'config\\n');
  const protocol = ${JSON.stringify(protocol)};
  if (!protocol) process.exit(1);
  console.log(protocol);
  process.exit(0);
}
if (command === 'auth git-credential get') {
  console.log('username=fixture\\npassword=fixture-only');
  process.exit(0);
}
const endpoint = process.argv[3];
const responses = JSON.parse(fs.readFileSync(process.env.INSITE_PR_GIT_FIXTURE, 'utf8'));
const quota = { limit: 5000, remaining: 4900, reset: Math.floor(Date.now() / 1000) + 3600, used: 100, resource: 'core' };
if (endpoint !== 'rate_limit' && !(endpoint in responses)) { console.error('Unexpected API endpoint: ' + endpoint); process.exit(1); }
fs.appendFileSync(process.env.INSITE_PR_GIT_CALLS, endpoint + '\\n');
if (process.argv.includes('--include')) process.stdout.write('HTTP/2.0 200 OK\\r\\nX-Ratelimit-Limit: 5000\\r\\nX-Ratelimit-Remaining: 4900\\r\\nX-Ratelimit-Reset: ' + quota.reset + '\\r\\nX-Ratelimit-Resource: core\\r\\n\\r\\n');
process.stdout.write(JSON.stringify(endpoint === 'rate_limit' ? { resources: { core: quota }, rate: quota } : responses[endpoint]));
`, { mode: 0o755 });
    await writeFile(join(bin, 'git'), `#!/usr/bin/env node
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const git = ${JSON.stringify(realGit)};
const args = process.argv.slice(2);
Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: 'file' });
if (args.includes('fetch')) {
  // Resolve the app's URL and exercise its helper before redirecting the download to disk.
  const flags = args.slice(0, args.indexOf('fetch'));
  const url = execFileSync(git, [...flags, 'remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim();
  if (url === 'git@github.com:${repo}.git') {
    fs.appendFileSync(${JSON.stringify(authPath)}, 'ssh\\n');
    if (${denySSH}) { console.error('git@github.com: Permission denied (publickey).'); process.exit(1); }
  } else if (url === 'https://github.com/${repo}.git') {
    fs.appendFileSync(${JSON.stringify(authPath)}, 'https\\n');
    const stale = 'credential.helper=!f() { echo quit=true; }; f';
    const credentials = execFileSync(git, ['-c', stale, ...flags, 'credential', 'fill'], { input: 'url=' + url + '\\n\\n', encoding: 'utf8' });
    if (!credentials.includes('password=fixture-only')) throw new Error('Expected credentials from the GitHub CLI');
    if (${denyHTTPS}) { console.error('fatal: Authentication failed for ' + url); process.exit(1); }
  } else throw new Error('Unexpected fetch URL');
}
const child = spawn(git, ['-c', ${JSON.stringify(`url.${pathToFileURL(repository).href}.insteadOf=git@github.com:${repo}.git`)}, ...args], { stdio: 'inherit' });
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('close', code => { process.exitCode = code ?? 1; });
`, { mode: 0o755 });
    process.env.PATH = `${bin}${delimiter}${previous.PATH ?? ''}`;
    process.env.INSITE_GIT_CACHE_DIR = join(directory, 'cache');
    process.env.INSITE_PR_GIT_FIXTURE = responsesPath;
    process.env.INSITE_PR_GIT_CALLS = callsPath;
    await run({ directory, base, fork, head, shas, responses, authCalls, calls: async () => (await readFile(callsPath, 'utf8')).trim().split('\n').filter(path => path.startsWith('repos/')), saveResponses });
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
    await rm(directory, { recursive: true, force: true });
  }
}

test('a 250-commit PR uses only metadata and paginated comparisons, with exact Git snapshots', { timeout: 20000 }, async () => {
  await fixture(250, async ({ base, fork, head, shas, calls }) => {
    const value = await loadGitHubChangeset(`https://github.com/${repo}/pull/42`);
    assert.equal(value.commits.length, 250);
    assert.deepEqual(value.commits.map(commit => commit.hash), shas);
    assert.equal(value.commits[0].files[0].before, 'return 0;\n');
    assert.equal(value.commits[249].files[0].after, 'return 250;\n');
    assert.deepEqual(value.netFiles, [{ path: 'a.ts', status: 'modified', before: 'return 0;\n', after: 'return 250;\n', stats: { added: 2, removed: 0 } }]);
    assert.notEqual(base, fork);
    assert.deepEqual(await calls(), [
      `repos/${repo}/pulls/42`,
      ...[1, 2, 3].map(page => `repos/${repo}/compare/${base}...${head}?per_page=100&page=${page}`),
    ]);
  });
});

test('a small PR keeps its pinned comparison even when the base has advanced', { timeout: 10000 }, async () => {
  await fixture(2, async ({ calls, authCalls, directory }) => {
    const value = await loadGitHubChangeset(`https://github.com/${repo}/pull/42`);
    assert.equal(value.commits.length, 2);
    assert.equal(value.commits[1].files[0].before, 'return 1;\n');
    assert.equal(value.netFiles![0].before, 'return 0;\n');
    assert.equal(value.netFiles![0].after, 'return 2;\n');
    assert.equal((await calls()).length, 2, 'neither per-commit metadata nor per-file contents use REST');
    assert.deepEqual(await authCalls(), ['config', 'https', 'https']);
    const config = await readFile(join(directory, 'cache', repo + '.git', 'config'), 'utf8');
    assert.ok(config.includes(`git@github.com:${repo}.git`));
    assert.doesNotMatch(config, /credential|fixture-only|insteadOf/i);
  });
});

test('a working SSH preference applies to both history and file downloads', { timeout: 10000 }, async () => {
  await fixture(2, async ({ authCalls }) => {
    await loadGitHubChangeset(`https://github.com/${repo}/pull/42`);
    assert.deepEqual(await authCalls(), ['config', 'ssh', 'ssh']);
  }, { protocol: 'ssh' });
});

test('an unavailable SSH key falls back to gh over HTTPS for the rest of the PR', { timeout: 10000 }, async () => {
  await fixture(2, async ({ authCalls }) => {
    const value = await loadGitHubChangeset(`https://github.com/${repo}/pull/42`);
    assert.deepEqual(await authCalls(), ['config', 'ssh', 'https', 'https']);
    assert.equal(value.commits[1].files[0].after, 'return 2;\n');
    assert.equal(value.netFiles![0].before, 'return 0;\n');
  }, { protocol: 'ssh', denySSH: true });
});

test('a missing protocol defaults to HTTPS and authentication failures point to gh', { timeout: 10000 }, async () => {
  await fixture(2, async ({ authCalls }) => {
    await assert.rejects(loadGitHubChangeset(`https://github.com/${repo}/pull/42`), /gh auth/i);
    assert.deepEqual(await authCalls(), ['config', 'https']);
  }, { protocol: null, denyHTTPS: true });
});

test('an incomplete PR comparison fails before downloading Git history', { timeout: 10000 }, async () => {
  await fixture(2, async ({ base, head, responses, saveResponses, calls, directory }) => {
    responses[`repos/${repo}/compare/${base}...${head}?per_page=100&page=1`] = {
      total_commits: 2, commits: [{ sha: head }], merge_base_commit: { sha: base },
    };
    await saveResponses();
    await assert.rejects(loadGitHubChangeset(`https://github.com/${repo}/pull/42`), /incomplete pull request history/);
    assert.equal((await calls()).length, 2);
    await assert.rejects(readFile(join(directory, 'cache/fixture/project.git/HEAD')), /ENOENT/);
  });
});
