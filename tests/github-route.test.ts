import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const first = 'a'.repeat(40);
const second = 'b'.repeat(40);
const parent = 'c'.repeat(40);
const githubUrl = (sha: string) => `https://github.com/example/project/commit/${sha}`;

async function waitFor(predicate: () => Promise<boolean> | boolean, message: string) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(10);
  }
  throw new Error(message);
}

async function fixture(run: (context: { endpoint: string; started: () => Promise<void>; startedAt: () => Promise<number>; release: () => Promise<void>; calls: () => Promise<string[]>; resetAt: number }) => Promise<void>, options: { quotaDelayMs?: number; gateFirst?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'insite-github-route-'));
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const gate = join(directory, 'release');
  const started = join(directory, 'started');
  const calls = join(directory, 'calls');
  const quotaResetAt = options.quotaDelayMs ? Math.ceil((Date.now() + options.quotaDelayMs) / 1000) * 1000 : 0;
  await writeFile(join(directory, 'gh'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const directory = process.env.INSITE_ROUTE_FIXTURE;
const endpoint = process.argv[3];
const first = '${first}', second = '${second}', parent = '${parent}';
const quotaResetAt = ${quotaResetAt};
const gateFirst = ${options.gateFirst ?? true};
const metadata = sha => ({ sha, commit: { message: sha === first ? 'First import' : 'Second import', author: { name: 'Test', date: '2026-11-18T12:00:00Z' } }, author: null, parents: [{ sha: parent }], files: [{ filename: 'a.ts', status: 'modified', sha }] });
async function main() {
  fs.appendFileSync(path.join(directory, 'calls'), endpoint + '\\n');
  let result;
  const remaining = endpoint === 'rate_limit' && quotaResetAt ? 0 : 4900;
  const reset = endpoint === 'rate_limit' && quotaResetAt ? quotaResetAt / 1000 : Math.floor(Date.now() / 1000) + 3600;
  if (endpoint === 'rate_limit') result = { resources: { core: { limit: 5000, remaining, reset } } };
  else if (endpoint === 'repos/example/project/commits/' + first + '?per_page=100&page=1') {
    fs.writeFileSync(path.join(directory, 'started'), String(Date.now()));
    const deadline = Date.now() + 20000;
    while (gateFirst && !fs.existsSync(path.join(directory, 'release'))) {
      if (Date.now() > deadline) throw new Error('Fixture gate timed out');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    result = metadata(first);
  } else if (endpoint === 'repos/example/project/commits/' + second + '?per_page=100&page=1') result = metadata(second);
  else if (endpoint.startsWith('repos/example/project/contents/a.ts?ref=')) {
    const ref = endpoint.split('ref=')[1];
    const text = ref === parent ? 'base\\n' : ref === first ? 'first\\n' : 'second\\n';
    result = { type: 'file', size: Buffer.byteLength(text), encoding: 'base64', content: Buffer.from(text).toString('base64') };
  } else throw new Error('Unexpected endpoint: ' + endpoint);
  process.stdout.write('HTTP/2.0 200 OK\\r\\nDate: ' + new Date().toUTCString() + '\\r\\nX-Ratelimit-Limit: 5000\\r\\nX-Ratelimit-Remaining: ' + remaining + '\\r\\nX-Ratelimit-Reset: ' + reset + '\\r\\nX-Ratelimit-Resource: core\\r\\n\\r\\n' + JSON.stringify(result));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
`, { mode: 0o755 });
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts', '--production'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, PORT: String(port), PATH: `${directory}${delimiter}${process.env.PATH ?? ''}`, INSITE_ROUTE_FIXTURE: directory, INSITE_RECENTS_DIR: join(directory, 'recents') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', chunk => { output += String(chunk); });
  child.stderr.on('data', chunk => { output += String(chunk); });
  try {
    await waitFor(() => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Fixture server exited: ${output}`);
      return output.includes('Insite is ready');
    }, 'Fixture server did not start');
    await run({
      endpoint: `http://127.0.0.1:${port}/api/github`,
      started: () => waitFor(async () => { try { await access(started); return true; } catch { return false; } }, 'First import never started'),
      startedAt: async () => Number(await readFile(started, 'utf8')),
      release: () => writeFile(gate, 'go'),
      calls: async () => (await readFile(calls, 'utf8')).trim().split('\n'),
      resetAt: quotaResetAt,
    });
  } finally {
    await writeFile(gate, 'go');
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await Promise.race([exited, delay(1000, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
}

function request(endpoint: string, sha: string, streaming = false, signal = AbortSignal.timeout(15000)) {
  return fetch(endpoint, {
    method: 'POST', signal,
    headers: { 'Content-Type': 'application/json', Accept: streaming ? 'application/x-ndjson' : 'application/json' },
    body: JSON.stringify({ url: githubUrl(sha) }),
  });
}

test('different imports are accepted while their GitHub API requests share the rate-limit queue', async () => {
  await fixture(async ({ endpoint, started, release }) => {
    const pending = await request(endpoint, first, true);
    assert.equal(pending.status, 200);
    await started();
    const otherPending = request(endpoint, second);
    await release();
    const other = await otherPending;
    assert.equal(other.status, 200);
    const value = await other.json();
    assert.equal(value.commits[0].hash, second);
    assert.equal(value.commits[0].files[0].after, 'second\n');
    const events = (await pending.text()).trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.at(-1).type, 'complete');
    assert.equal(events.at(-1).changeset.commits[0].hash, first);
  });
});

test('an exhausted GitHub quota streams waiting progress and resumes after its reset', async () => {
  await fixture(async ({ endpoint, calls, startedAt, resetAt }) => {
    const response = await request(endpoint, first, true);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let sawWait = false;
    for (;;) {
      const chunk = await reader.read();
      text += decoder.decode(chunk.value, { stream: !chunk.done });
      if (!sawWait && /wait|rate.limit|quota|reset/i.test(text)) {
        sawWait = true;
        assert.deepEqual(await calls(), ['rate_limit'], 'no repository request is sent before the quota reset');
      }
      if (chunk.done) break;
    }
    assert.equal(sawWait, true, 'the import remains visible while waiting');
    const events = text.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.at(-1).type, 'complete');
    assert.equal(events.at(-1).changeset.commits[0].hash, first);
    assert.ok(await startedAt() >= resetAt, 'charged requests start after GitHub resets the quota');
  }, { quotaDelayMs: 1500, gateFirst: false });
});

test('refreshing can reconnect to the same running import without starting another download', async () => {
  await fixture(async ({ endpoint, started, release, calls }) => {
    const controller = new AbortController();
    const abandoned = await request(endpoint, first, true, controller.signal);
    assert.equal(abandoned.status, 200);
    await started();
    controller.abort();
    const retry = await request(endpoint, first, true);
    assert.equal(retry.status, 200);
    const reader = retry.body!.getReader();
    const initial = await reader.read();
    const progress = new TextDecoder().decode(initial.value);
    assert.match(progress, /"type":"progress"/);
    await release();
    let text = progress;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    const events = text.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(events.at(-1).type, 'complete');
    assert.equal(events.at(-1).changeset.commits[0].hash, first);
    const metadata = `repos/example/project/commits/${first}?per_page=100&page=1`;
    assert.equal((await calls()).filter(endpoint => endpoint === metadata).length, 1);
  });
});
