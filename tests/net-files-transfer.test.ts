import assert from 'node:assert/strict';
import test from 'node:test';
import { loadChangesetFile, validateChangeset } from '../src/lib/changesets';
import { packChangeset, type PackedChangeset } from '../src/lib/changeset-transfer';
import type { Changeset, FileChange } from '../src/lib/types';

function fixture(before = 'old\n', after = 'new\n'): Changeset {
  const net: FileChange = {
    path: 'src/new.ts', previousPath: 'src/old.ts', status: 'renamed',
    before, after, language: 'typescript', note: 'Source note', stats: { added: 3, removed: 3 },
  };
  return {
    version: 1, id: 'net-test', title: 'Net changes', source: { kind: 'github-pr', label: 'owner/repo #1' },
    commits: [{ id: 'one', hash: 'abc123', message: 'Update source', author: '', date: '', files: [{ ...net }] }],
    netFiles: [{ ...net }],
  };
}

test('plain net files preserve complete source, rename metadata, notes, and byte counts', () => {
  const original = fixture('\ufeffconst café = "😀";\r\n', 'const café = "tea";\r\n');
  assert.deepEqual(validateChangeset(original), original);
  assert.deepEqual(loadChangesetFile(JSON.stringify(original), 'review.json'), original);
});

test('packed net files share contents with historical snapshots and round-trip all metadata', () => {
  const original = fixture('a'.repeat(1_400_000), 'b'.repeat(1_400_000));
  const packed = packChangeset(original) as PackedChangeset;
  assert.equal(packed.format, 'insite-packed-v1');
  assert.equal(packed.contents.length, 2);
  assert.equal(packed.changeset.netFiles![0].before, packed.changeset.commits[0].files[0].before);
  assert.equal(packed.changeset.netFiles![0].after, packed.changeset.commits[0].files[0].after);
  assert.deepEqual(validateChangeset(packed), original);
  assert.deepEqual(loadChangesetFile(JSON.stringify(packed), 'review.insite.json'), original);
});

test('net files alone can trigger shared-content packing', () => {
  const original = fixture('x'.repeat(1_500_000), 'x'.repeat(1_500_000));
  original.commits[0].files = [];
  original.netFiles!.push({ ...original.netFiles![0], path: 'src/second.ts' });
  const packed = packChangeset(original) as PackedChangeset;
  assert.equal(packed.format, 'insite-packed-v1');
  assert.equal(packed.contents.length, 1);
  assert.deepEqual(validateChangeset(packed), original);
});

test('empty net results and a synthetic empty commit remain valid saved changesets', () => {
  const original = fixture();
  original.commits[0] = { ...original.commits[0], hash: '', files: [] };
  original.netFiles = [];
  assert.deepEqual(validateChangeset(original), original);
  assert.deepEqual(loadChangesetFile(JSON.stringify(packChangeset(original)), 'empty.insite.json'), original);
});

test('net files undergo the same path, status, text, and statistics validation', () => {
  const duplicate = fixture();
  duplicate.netFiles!.push({ ...duplicate.netFiles![0] });
  assert.throws(() => validateChangeset(duplicate), /Duplicate file path in net files/);
  for (const invalid of [
    { status: 'unknown' }, { before: 123 }, { stats: { added: -1, removed: 0 } },
  ]) {
    const input = fixture();
    Object.assign(input.netFiles![0], invalid);
    assert.throws(() => validateChangeset(input));
  }
  assert.throws(() => validateChangeset({ ...fixture(), netFiles: {} }), /must be an array/);
});

test('packed net content references reject missing or malformed indexes', () => {
  for (const reference of [-1, 0.5, 2, '0', null]) {
    const packed = packChangeset(fixture('a'.repeat(1_400_000), 'b'.repeat(1_400_000))) as PackedChangeset;
    (packed.changeset.netFiles![0] as unknown as Record<string, unknown>).before = reference;
    assert.throws(() => validateChangeset(packed), /invalid packed content reference/);
  }
  const packed = packChangeset(fixture('a'.repeat(1_400_000), 'b'.repeat(1_400_000))) as PackedChangeset;
  (packed.changeset as unknown as Record<string, unknown>).netFiles = {};
  assert.throws(() => validateChangeset(packed), /must be an array/);
});
