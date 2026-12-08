import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { savedChangesets } from '../server/saved-changesets';

const patch = '--- a/example.ts\n+++ b/example.ts\n@@ -1 +1 @@\n-old\n+new\n';

test('saved library reads JSON/diff/patch, keeps stable patch IDs, and skips individual failures', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insite-library-'));
  const warnings: string[] = [];
  try {
    const demo = await readFile(new URL('../changesets/welcome.insite.json', import.meta.url), 'utf8');
    await writeFile(join(directory, 'welcome.insite.json'), demo);
    await writeFile(join(directory, 'feature.diff'), patch);
    await writeFile(join(directory, 'feature.patch'), patch);
    await writeFile(join(directory, 'broken.json'), '{ broken');
    await writeFile(join(directory, 'broken.diff'), 'This is not a diff');
    await writeFile(join(directory, 'ignored.txt'), patch);
    await mkdir(join(directory, 'directory.json'));
    const first = await savedChangesets(directory, message => warnings.push(message));
    const second = await savedChangesets(directory, () => {});
    assert.deepEqual(first.map(change => change.id), ['saved:feature.diff', 'saved:feature.patch', 'welcome']);
    assert.deepEqual(second.map(change => [change.id, change.commits[0].id]), first.map(change => [change.id, change.commits[0].id]));
    assert.equal(first[0].commits[0].files[0].after, 'new\n');
    assert.equal(warnings.length, 2);
    assert.match(warnings.join('\n'), /broken\.json/);
    assert.match(warnings.join('\n'), /broken\.diff/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('saved library excludes every duplicate ID instead of choosing an ambiguous file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insite-duplicates-'));
  const warnings: string[] = [];
  try {
    const demo = JSON.parse(await readFile(new URL('../changesets/welcome.insite.json', import.meta.url), 'utf8'));
    await writeFile(join(directory, 'first.json'), JSON.stringify(demo));
    await writeFile(join(directory, 'second.json'), JSON.stringify(demo));
    await writeFile(join(directory, 'feature.diff'), patch);
    assert.deepEqual((await savedChangesets(directory, message => warnings.push(message))).map(change => change.id), ['saved:feature.diff']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /duplicate changeset id "welcome"/);
    assert.match(warnings[0], /first\.json, second\.json/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('an absent changesets directory is an empty library', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'insite-no-library-'));
  try { assert.deepEqual(await savedChangesets(join(directory, 'missing')), []); }
  finally { await rm(directory, { recursive: true, force: true }); }
});
