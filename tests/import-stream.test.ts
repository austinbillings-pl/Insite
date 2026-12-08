import assert from 'node:assert/strict';
import test from 'node:test';
import { readGitHubImport, type ImportProgress } from '../src/lib/import-stream';
import type { Changeset } from '../src/lib/types';

const changeset: Changeset = {
  version: 1, id: 'stream', title: 'Café 😀', commits: [{
    id: 'one', hash: 'abc123', message: 'A change', author: 'Zoë', date: '',
    files: [{ path: 'café.ts', status: 'modified', before: 'const a = 1;\n', after: 'const a = 2;\n' }],
  }],
};

function stream(text: string, chunkSize = 7) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let index = 0; index < bytes.length; index += chunkSize) controller.enqueue(bytes.slice(index, index + chunkSize));
      controller.close();
    },
  }), { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' } });
}

test('GitHub import reads progress and UTF-8 records split across network chunks', async () => {
  const progress: ImportProgress[] = [];
  const records = [
    { type: 'progress', message: 'Loading commits', completed: 100, total: 408 },
    { type: 'progress', message: 'Reading café.ts', completed: 408, total: 408 },
    { type: 'complete', changeset },
  ].map(record => JSON.stringify(record)).join('\n') + '\n';
  assert.deepEqual(await readGitHubImport(stream(records, 1), value => progress.push(value)), changeset);
  assert.deepEqual(progress, [{ message: 'Loading commits', completed: 100, total: 408 }, { message: 'Reading café.ts', completed: 408, total: 408 }]);
});

test('GitHub import accepts a final record without a newline and legacy JSON responses', async () => {
  assert.deepEqual(await readGitHubImport(stream(JSON.stringify({ type: 'complete', changeset })), () => undefined), changeset);
  assert.deepEqual(await readGitHubImport(Response.json(changeset), () => undefined), changeset);
});

test('GitHub import reports server errors before or during a stream', async () => {
  await assert.rejects(readGitHubImport(Response.json({ error: 'An import is already running.' }, { status: 429 }), () => undefined), /An import is already running/);
  await assert.rejects(readGitHubImport(new Response('Bad gateway', { status: 502 }), () => undefined), /502/);
  await assert.rejects(readGitHubImport(stream('{"type":"progress","message":"Loading"}\n{"type":"error","message":"GitHub denied access."}\n'), () => undefined), /GitHub denied access/);
});

test('GitHub import rejects incomplete, malformed, and invalid completed streams', async () => {
  await assert.rejects(readGitHubImport(stream('{"type":"progress","message":"Loading"}\n'), () => undefined), /stopped before it finished/);
  await assert.rejects(readGitHubImport(stream('{broken}\n'), () => undefined), /could not be read/);
  await assert.rejects(readGitHubImport(stream('{"type":"complete","changeset":{"version":2}}\n'), () => undefined), /Unsupported changeset version/);
  await assert.rejects(readGitHubImport(stream('{"type":"unknown"}\n'), () => undefined), /could not be read/);
});

test('API imports are not subject to the saved-file text-size limit', async () => {
  // API validation works directly on objects, without serializing through the
  // large payloads handled by the API parser. This fixture is valid while its JSON is >20 MB.
  const large: Changeset = { ...changeset, commits: [{ ...changeset.commits[0], files: Array.from({ length: 7 }, (_, index) => ({ path: `file-${index}.txt`, status: 'modified' as const, before: 'a'.repeat(1_500_000), after: 'b'.repeat(1_500_000) })) }] };
  const result = await readGitHubImport(Response.json(large), () => undefined);
  assert.equal(result.commits[0].files.length, 7);
  assert.equal(result.commits[0].files[6].after.length, 1_500_000);
});
