import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { validateChangeset } from '../src/lib/changesets';
import { packChangeset } from '../src/lib/changeset-transfer';
import type { Changeset, RecentChangesetSummary } from '../src/lib/types';

function changeset(id: string): Changeset {
  const netFile = { path: 'src/café.ts', before: 'return "😀";\n', after: 'return "é";\n', status: 'modified' as const };
  return {
    version: 1, id, title: `Recent ${id}`, description: 'An uploaded preview',
    source: { kind: 'file', label: `${id}.insite.json` },
    commits: [{ id: `${id}:1`, hash: '', message: 'Preview', author: '', date: '', files: [netFile] }],
    netFiles: [netFile],
  };
}

async function fixture(run: (context: { request: (path: string, init?: RequestInit) => Promise<Response>; restart: () => Promise<void> }) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'insite-recent-routes-'));
  let child: ChildProcess | undefined;
  let endpoint = '';
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await Promise.race([exited, delay(1000, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }
  async function start() {
    const reservation = createServer();
    reservation.listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    const port = (reservation.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    endpoint = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts', '--production'], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: { ...process.env, PORT: String(port), INSITE_RECENTS_DIR: join(directory, 'recents') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout!.on('data', chunk => { output += String(chunk); });
    child.stderr!.on('data', chunk => { output += String(chunk); });
    const deadline = Date.now() + 5000;
    while (!output.includes('Insite is ready')) {
      if (child.exitCode !== null || child.signalCode !== null || Date.now() > deadline) throw new Error(`Fixture server failed to start: ${output}`);
      await delay(10);
    }
  }
  try {
    await start();
    await run({
      request: (path, init) => fetch(endpoint + path, { signal: AbortSignal.timeout(5000), ...init }),
      restart: async () => { await stop(); await start(); },
    });
  } finally {
    await stop();
    await rm(directory, { recursive: true, force: true });
  }
}

const upload = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });

test('recent upload routes preserve snapshots, concurrent entries, recency, and history across server restarts', async () => {
  await fixture(async ({ request, restart }) => {
    assert.deepEqual(await (await request('/api/recents')).json(), []);
    const original = changeset('first');
    const before = 'café😀'.repeat(220_000) + '\n';
    const largeFile = { ...original.netFiles![0], before, after: before + 'changed\n' };
    original.commits[0].files = [largeFile];
    original.netFiles = [largeFile];
    const packed = packChangeset(original);
    assert.ok('format' in packed, 'large requests exercise packed Unicode snapshots');
    const response = await request('/api/recents', upload(packed));
    assert.equal(response.status, 201);
    const first = await response.json() as RecentChangesetSummary;
    assert.equal(first.id, original.id);
    assert.equal(first.title, original.title);
    assert.equal(first.files, 1);
    assert.ok(first.key);
    assert.ok(Number.isFinite(Date.parse(first.openedAt)));

    const other = await Promise.all(['second', 'third'].map(id => request('/api/recents', upload(changeset(id)))));
    assert.deepEqual(other.map(result => result.status), [201, 201]);
    const recent = await (await request('/api/recents')).json() as RecentChangesetSummary[];
    assert.deepEqual(recent.map(item => item.id).sort(), ['first', 'second', 'third']);

    const reopened = await request(`/api/recents/${encodeURIComponent(first.key)}`);
    assert.equal(reopened.status, 200);
    assert.deepEqual(validateChangeset(await reopened.json()), original);
    const touched = await (await request('/api/recents')).json() as RecentChangesetSummary[];
    assert.equal(touched[0].id, original.id);
    assert.equal(touched.length, 3);

    const invalid = await request('/api/recents', upload({ version: 1, id: 'broken' }));
    assert.equal(invalid.status, 400);
    assert.equal((await (await request('/api/recents')).json()).length, 3);
    assert.equal((await request('/api/recents/not-a-cache-key')).status, 404);

    await restart();
    const persisted = await (await request('/api/recents')).json() as RecentChangesetSummary[];
    assert.deepEqual(persisted, touched);
    assert.deepEqual(validateChangeset(await (await request(`/api/recents/${first.key}`)).json()), original);
  });
});

test('DELETE /api/recents clears history and old snapshot URLs stay unavailable after restart', async () => {
  await fixture(async ({ request, restart }) => {
    const response = await request('/api/recents', upload(changeset('old')));
    assert.equal(response.status, 201);
    const { key } = await response.json() as RecentChangesetSummary;
    const cleared = await request('/api/recents', { method: 'DELETE' });
    assert.equal(cleared.status, 200);
    assert.deepEqual(await cleared.json(), []);
    assert.deepEqual(await (await request('/api/recents')).json(), []);

    await restart();
    assert.deepEqual(await (await request('/api/recents')).json(), []);
    assert.equal((await request(`/api/recents/${key}`)).status, 404);
    const next = await request('/api/recents', upload(changeset('new')));
    assert.equal(next.status, 201);
    assert.deepEqual(await (await request('/api/recents')).json(), [await next.json()]);
  });
});

test('opening a saved changeset adds it to recents without requiring an upload', async () => {
  await fixture(async ({ request }) => {
    const library = await (await request('/api/changesets')).json() as { id: string }[];
    assert.ok(library.length, 'the fixture repository contains a saved changeset');
    assert.deepEqual(await (await request('/api/recents')).json(), []);
    const opened = await request(`/api/changesets/${encodeURIComponent(library[0].id)}`);
    assert.equal(opened.status, 200);
    const original = validateChangeset(await opened.json());
    const recent = await (await request('/api/recents')).json() as RecentChangesetSummary[];
    assert.equal(recent.length, 1);
    assert.equal(recent[0].id, original.id);
    assert.deepEqual(validateChangeset(await (await request(`/api/recents/${recent[0].key}`)).json()), original);
  });
});
