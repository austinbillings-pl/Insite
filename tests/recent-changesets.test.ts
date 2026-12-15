import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRecentChangesetStore } from '../server/recent-changesets';
import type { Changeset } from '../src/lib/types';

const changeset = (id: string): Changeset => ({
  version: 1, id, title: `Changes ${id}`, source: { kind: 'file', label: `${id}.diff` },
  commits: [{ id: 'one', hash: '', message: 'Edit file', author: '', date: '',
    files: [{ path: 'source.ts', status: 'modified', before: 'before\n', after: 'after\n' }] }],
});

async function fixture(run: (directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'insite-recents-'));
  try { await run(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test('recent snapshots survive a new store and reopening updates recency without changing source', async () => {
  await fixture(async directory => {
    const first = createRecentChangesetStore(directory);
    const one = await first.remember(changeset('one'));
    const two = await first.remember(changeset('two'));
    const reopened = createRecentChangesetStore(directory);
    assert.deepEqual((await reopened.list()).map(item => item.key), [two.key, one.key]);
    assert.deepEqual(await reopened.open(one.key), changeset('one'));
    assert.deepEqual((await first.list()).map(item => item.key), [one.key, two.key]);
    assert.ok(!Number.isNaN(Date.parse((await first.list())[0].openedAt)));
  });
});

test('GitHub aliases deduplicate while keeping the newest complete PR snapshot and net file count', async () => {
  await fixture(async directory => {
    const store = createRecentChangesetStore(directory);
    const original = changeset('original');
    original.source = { kind: 'github-pr', label: 'owner/project #42', url: 'https://github.com/owner/project/pull/42' };
    original.netFiles = Array.from({ length: 83 }, (_, index) => ({ path: `file-${index}.ts`, before: '', after: 'new', status: 'added' }));
    const first = await store.remember(original);
    const updated: Changeset = { ...original, id: 'updated', title: 'Updated PR', source: { ...original.source, url: 'https://github.com/OWNER/PROJECT/pull/42/files?tab=files#diff' } };
    const next = await store.remember(updated);
    assert.equal(next.key, first.key);
    assert.equal(next.files, 83);
    assert.equal(next.source?.label, 'owner/project #42');
    assert.deepEqual(await store.list(), [next]);
    assert.deepEqual(await store.open(next.key), updated);
    assert.equal((await readdir(directory)).filter(name => name.endsWith('.insite.json')).length, 1);
  });
});

test('recent history keeps ten snapshots and prunes only evicted cache files', async () => {
  await fixture(async directory => {
    const store = createRecentChangesetStore(directory);
    await writeFile(join(directory, 'keep.txt'), 'unrelated');
    const first = await store.remember(changeset('0'));
    for (let index = 1; index < 12; index++) await store.remember(changeset(String(index)));
    assert.deepEqual((await store.list()).map(item => item.id), ['11', '10', '9', '8', '7', '6', '5', '4', '3', '2']);
    assert.equal(await store.open(first.key), null);
    assert.equal((await readdir(directory)).filter(name => name.endsWith('.insite.json')).length, 10);
    assert.equal(await readFile(join(directory, 'keep.txt'), 'utf8'), 'unrelated');
  });
});

test('clearing recents removes stored snapshots and preserves unrelated files', async () => {
  await fixture(async directory => {
    const store = createRecentChangesetStore(directory);
    const first = await store.remember(changeset('one'));
    const second = await store.remember(changeset('two'));
    const saved = join(directory, 'saved.insite.json');
    await writeFile(saved, 'unrelated');

    await store.clear();
    const reopened = createRecentChangesetStore(directory);
    assert.deepEqual(await reopened.list(), []);
    assert.equal(await reopened.open(first.key), null);
    assert.equal(await reopened.open(second.key), null);
    assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.insite.json')), ['saved.insite.json']);
    assert.equal(await readFile(saved, 'utf8'), 'unrelated');
  });
});

test('clearing an empty history is safe and queued changes after a clear survive', async () => {
  await fixture(async directory => {
    const root = join(directory, 'recents');
    const first = createRecentChangesetStore(root);
    const second = createRecentChangesetStore(root);
    await first.clear();
    assert.deepEqual(await first.list(), []);
    const [, , next] = await Promise.all([
      first.remember(changeset('before')),
      second.clear(),
      first.remember(changeset('after')),
    ]);
    assert.deepEqual(await second.list(), [next]);
    assert.deepEqual(await second.open(next.key), changeset('after'));
  });
});

test('concurrent updates through separate store handles do not lose recent changesets', async () => {
  await fixture(async directory => {
    const first = createRecentChangesetStore(directory);
    const second = createRecentChangesetStore(directory);
    await Promise.all(Array.from({ length: 10 }, (_, index) => (index % 2 ? first : second).remember(changeset(String(index)))));
    assert.equal((await first.list()).length, 10);
    assert.equal(new Set((await first.list()).map(item => item.id)).size, 10);
    for (const entry of await first.list()) assert.equal((await second.open(entry.key))?.id, entry.id);
  });
});

test('corrupt or missing entries and unsafe keys do not hide other recent snapshots', async () => {
  await fixture(async directory => {
    const store = createRecentChangesetStore(directory);
    const good = await store.remember(changeset('good'));
    const broken = await store.remember(changeset('broken'));
    const missing = await store.remember(changeset('missing'));
    const path = join(directory, 'index.json');
    const index = JSON.parse(await readFile(path, 'utf8'));
    const badFile = index.entries.find((entry: { key: string }) => entry.key === broken.key).snapshot;
    const absentFile = index.entries.find((entry: { key: string }) => entry.key === missing.key).snapshot;
    await writeFile(join(directory, badFile), '{broken');
    await rm(join(directory, absentFile));
    index.entries.unshift({ ...index.entries[0], key: '../outside', snapshot: '../outside.json' });
    await writeFile(path, JSON.stringify(index));
    assert.equal(await store.open('../outside'), null);
    assert.equal(await store.open(missing.key), null);
    assert.equal(await store.open(broken.key), null);
    assert.deepEqual(await store.list(), [good]);
    assert.deepEqual(await store.open(good.key), changeset('good'));
  });
});

test('large histories store shared contents and reopen complete commits plus net files', async () => {
  await fixture(async directory => {
    const store = createRecentChangesetStore(directory);
    const value = changeset('large');
    const file = { ...value.commits[0].files[0], before: 'before\n'.repeat(100000), after: 'after\n'.repeat(100000) };
    value.commits = Array.from({ length: 4 }, (_, index) => ({ ...value.commits[0], id: String(index), files: [file] }));
    value.netFiles = [file];
    const entry = await store.remember(value);
    const index = JSON.parse(await readFile(join(directory, 'index.json'), 'utf8'));
    const packed = JSON.parse(await readFile(join(directory, index.entries[0].snapshot), 'utf8'));
    assert.equal(packed.format, 'insite-packed-v1');
    assert.equal(packed.contents.length, 2);
    assert.deepEqual(await createRecentChangesetStore(directory).open(entry.key), value);
  });
});

test('a rejected snapshot leaves existing recent entries intact and later updates can succeed', async () => {
  await fixture(async directory => {
    const store = createRecentChangesetStore(directory);
    const original = await store.remember(changeset('original'));
    await assert.rejects(store.remember({ ...changeset('bad'), version: 99 } as unknown as Changeset), /Unsupported changeset version/);
    assert.deepEqual(await store.list(), [original]);
    assert.deepEqual(await store.open(original.key), changeset('original'));
    await store.remember(changeset('next'));
    assert.equal((await store.list()).length, 2);
  });
});
