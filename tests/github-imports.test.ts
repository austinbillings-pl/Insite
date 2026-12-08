import assert from 'node:assert/strict';
import test from 'node:test';
import { createGitHubImportManager } from '../server/github-imports';
import type { ImportProgress } from '../server/github';
import type { Changeset } from '../src/lib/types';

const firstUrl = 'https://github.com/owner/project/pull/1';
const secondUrl = 'https://github.com/owner/project/pull/2';
const result = (id: string): Changeset => ({
  version: 1, id, title: id, commits: [{ id, hash: '', message: id, author: '', date: '', files: [] }],
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

test('different URLs import concurrently and receive only their own progress and result', async () => {
  const calls = new Map<string, { gate: ReturnType<typeof deferred<Changeset>>; progress: (value: ImportProgress) => void }>();
  const start = createGitHubImportManager((url, progress) => {
    const gate = deferred<Changeset>();
    calls.set(url, { gate, progress });
    return gate.promise;
  });
  const firstProgress: string[] = [];
  const secondProgress: string[] = [];
  const first = start(firstUrl, progress => firstProgress.push(progress.message));
  const second = start(secondUrl, progress => secondProgress.push(progress.message));
  await Promise.resolve();
  assert.equal(calls.size, 2, 'both loaders start before either completes');
  calls.get(firstUrl)!.progress({ message: 'first' });
  calls.get(secondUrl)!.progress({ message: 'second' });
  calls.get(secondUrl)!.gate.resolve(result('second'));
  assert.equal((await second.result).id, 'second');
  calls.get(firstUrl)!.gate.resolve(result('first'));
  assert.equal((await first.result).id, 'first');
  assert.deepEqual(firstProgress, ['first']);
  assert.deepEqual(secondProgress, ['second']);
});

test('a refreshed request reconnects to the same canonical URL and gets current progress', async () => {
  const gate = deferred<Changeset>();
  let publish!: (value: ImportProgress) => void;
  let calls = 0;
  const start = createGitHubImportManager((_url, progress) => { calls++; publish = progress; return gate.promise; });
  const oldProgress: ImportProgress[] = [];
  const initial = start(firstUrl, progress => oldProgress.push(progress));
  await Promise.resolve();
  publish({ message: 'Reading files', completed: 3, total: 10 });
  initial.unsubscribe();
  publish({ message: 'Reading files', completed: 5, total: 10 });
  const newProgress: ImportProgress[] = [];
  const resumed = start('https://github.com/OWNER/PROJECT/pull/1/files?tab=files#diff', progress => newProgress.push(progress));
  assert.equal(calls, 1);
  assert.equal(resumed.result, initial.result);
  assert.deepEqual(oldProgress, [{ message: 'Reading files', completed: 3, total: 10 }]);
  assert.deepEqual(newProgress, [{ message: 'Reading files', completed: 5, total: 10 }]);
  publish({ message: 'Done', completed: 10, total: 10 });
  assert.equal(newProgress.at(-1)!.message, 'Done');
  assert.equal(oldProgress.length, 1);
  gate.resolve(result('shared'));
  assert.equal(await initial.result, await resumed.result);
});

test('each subscriber can unsubscribe independently even when callbacks are identical', async () => {
  const gate = deferred<Changeset>();
  let publish!: (value: ImportProgress) => void;
  const start = createGitHubImportManager((_url, progress) => { publish = progress; return gate.promise; });
  const received: string[] = [];
  const callback = (progress: ImportProgress) => received.push(progress.message);
  const first = start(firstUrl, callback);
  const second = start(firstUrl, callback);
  await Promise.resolve();
  publish({ message: 'both' });
  first.unsubscribe();
  first.unsubscribe();
  publish({ message: 'second only' });
  assert.deepEqual(received, ['both', 'both', 'second only']);
  gate.resolve(result('shared'));
  await second.result;
});

test('a failed import rejects all attached requests and allows a fresh retry', async () => {
  const gate = deferred<Changeset>();
  let calls = 0;
  const start = createGitHubImportManager(() => ++calls === 1 ? gate.promise : Promise.resolve(result('retry')));
  const first = start(firstUrl);
  const same = start(firstUrl);
  const rejected = Promise.all([assert.rejects(first.result, /Failed download/), assert.rejects(same.result, /Failed download/)]);
  gate.reject(new Error('Failed download'));
  await rejected;
  assert.equal((await start(firstUrl).result).id, 'retry');
  assert.equal(calls, 2);
});

test('subscriber failures and mutations cannot affect other requests or the loader', async () => {
  const gate = deferred<Changeset>();
  let publish!: (value: ImportProgress) => void;
  const start = createGitHubImportManager((_url, progress) => { publish = progress; return gate.promise; });
  start(firstUrl, progress => { progress.message = 'mutated'; throw new Error('Closed response'); });
  const healthyProgress: string[] = [];
  const healthy = start(firstUrl, progress => healthyProgress.push(progress.message));
  await Promise.resolve();
  assert.doesNotThrow(() => publish({ message: 'Original progress' }));
  const replayed: string[] = [];
  start(firstUrl, progress => replayed.push(progress.message));
  assert.deepEqual(healthyProgress, ['Original progress']);
  assert.deepEqual(replayed, ['Original progress']);
  gate.resolve(result('complete'));
  assert.equal((await healthy.result).id, 'complete');
});

test('completed imports are removed rather than cached and invalid URLs never start work', async () => {
  let calls = 0;
  const start = createGitHubImportManager(async () => result(String(++calls)));
  assert.throws(() => start('https://example.com/owner/project/pull/1'), /github.com/);
  assert.equal(calls, 0);
  assert.equal((await start(firstUrl).result).id, '1');
  assert.equal((await start(firstUrl).result).id, '2');
  assert.equal(calls, 2);
});
