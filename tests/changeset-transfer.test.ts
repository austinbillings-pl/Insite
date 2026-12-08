import assert from 'node:assert/strict';
import test from 'node:test';
import { packChangeset, unpackChangeset, PACKED_CHANGESET_FORMAT, type PackedChangeset } from '../src/lib/changeset-transfer';
import { loadChangesetFile, validateChangeset } from '../src/lib/changesets';
import { readGitHubImport } from '../src/lib/import-stream';
import type { Changeset } from '../src/lib/types';

function fixture(text: string, files = 1): Changeset {
  return {
    version: 1, id: 'packed-test', title: 'Shared source snapshots', description: 'Preserve full source.',
    source: { kind: 'github-pr', label: 'owner/repo #1', url: 'https://github.com/owner/repo/pull/1' },
    commits: [{
      id: 'one', hash: 'abc123', message: 'A change\n\nDetailed message.', author: 'Zoë 😀', date: '2026-11-18T12:00:00Z',
      files: Array.from({ length: files }, (_, index) => ({ path: `src/file-${index}.ts`, previousPath: `old/file-${index}.ts`, status: 'renamed' as const, language: 'typescript', note: 'Preview note.', before: text, after: text })),
    }],
  };
}

function packedFixture(): PackedChangeset {
  return packChangeset(fixture('x'.repeat(1_000_000), 3)) as PackedChangeset;
}

test('small changesets keep the standard agent-friendly v1 format', () => {
  const changeset = fixture('const greeting = "Hello";\n');
  assert.equal(packChangeset(changeset), changeset);
  assert.equal(unpackChangeset(changeset), changeset);
  assert.deepEqual(validateChangeset(changeset), changeset);
});

test('hundreds of repeated full snapshots transfer once and preserve all metadata', () => {
  const text = 'x'.repeat(1_000_000);
  const changeset = fixture(text, 300);
  const packed = packChangeset(changeset) as PackedChangeset;
  assert.equal(packed.format, PACKED_CHANGESET_FORMAT);
  assert.equal(packed.contents.length, 1);
  assert.ok(JSON.stringify(packed).length < 1_100_000, '600 MB of logical snapshots should transfer in about 1 MB');
  const decoded = validateChangeset(packed);
  assert.equal(decoded.commits[0].files.length, 300);
  assert.deepEqual({ ...decoded.commits[0].files[0], before: '', after: '' }, { ...changeset.commits[0].files[0], before: '', after: '' });
  assert.deepEqual({ ...decoded, commits: [] }, { ...changeset, commits: [] });
  assert.deepEqual({ ...decoded.commits[0], files: [] }, { ...changeset.commits[0], files: [] });
  for (const file of decoded.commits[0].files) {
    assert.equal(file.before === text, true);
    assert.equal(file.after === text, true);
  }
});

test('packed saved files and JSON/stream API responses decode full contents', async () => {
  const original = fixture('\ufeffconst café = "😀";\r\n'.repeat(45_000), 3);
  const packed = packChangeset(original) as PackedChangeset;
  assert.equal(packed.format, PACKED_CHANGESET_FORMAT);
  const saved = loadChangesetFile(JSON.stringify(packed), 'review.insite.json');
  assert.deepEqual(saved, original);
  assert.deepEqual(await readGitHubImport(Response.json(packed), () => undefined), original);
  const response = new Response(JSON.stringify({ type: 'complete', changeset: packed }) + '\n', { headers: { 'Content-Type': 'application/x-ndjson' } });
  assert.deepEqual(await readGitHubImport(response, () => undefined), original);
});

test('large packed exports can be imported again past the old 20 MB file limit', () => {
  const original = fixture('', 12);
  for (const [index, file] of original.commits[0].files.entries()) {
    file.before = `${index}:` + 'a'.repeat(1_000_000);
    file.after = `${index}:` + 'b'.repeat(1_000_000);
  }
  const encoded = JSON.stringify(packChangeset(original));
  assert.ok(encoded.length > 20_000_000);
  const decoded = loadChangesetFile(encoded, 'large-review.insite.json');
  assert.equal(decoded.commits[0].files.length, 12);
  assert.equal(decoded.commits[0].files[11].after, original.commits[0].files[11].after);
});

test('packed content references require valid integer indexes into string snapshots', () => {
  for (const reference of [-1, 0.5, 1, '0', null, {}, Number.MAX_SAFE_INTEGER + 1]) {
    const packed = packedFixture();
    (packed.changeset.commits[0].files[0] as unknown as Record<string, unknown>).before = reference;
    assert.throws(() => validateChangeset(packed), /invalid packed content reference/);
  }
  const packed = packedFixture();
  (packed as unknown as Record<string, unknown>).contents = [123];
  assert.throws(() => validateChangeset(packed), /array of strings/);
});

test('packed manifests still undergo normal changeset validation', () => {
  const packed = packedFixture();
  packed.changeset.commits[0].date = 'invalid';
  assert.throws(() => validateChangeset(packed), /invalid date/);
  const broken = packedFixture();
  (broken.changeset as unknown as Record<string, unknown>).commits = null;
  assert.throws(() => validateChangeset(broken), /commits must be an array/);
});
