import assert from 'node:assert/strict';
import test from 'node:test';
import { collapseChangeset } from '../src/lib/collapse-changeset';
import { getFileStats } from '../src/lib/playback';
import type { Changeset, FileChange } from '../src/lib/types';

function file(path: string, before: string, after: string, status: FileChange['status'] = 'modified', previousPath?: string): FileChange {
  return { path, before, after, status, ...(previousPath ? { previousPath } : {}) };
}

function history(...files: FileChange[][]): Changeset {
  return {
    version: 1, id: 'collapse-test', title: 'Review changes', description: 'Original description', source: { kind: 'file', label: 'A proposal' },
    commits: files.map((files, index) => ({ id: String(index), hash: `hash-${index}`, message: `Step ${index}`, author: 'Author', date: '', files })),
  };
}

function collapsedFiles(input: Changeset) {
  const result = collapseChangeset(input);
  assert.equal(result.commits.length, 1);
  assert.equal(result.commits[0].hash, '');
  assert.equal(result.commits[0].author, '');
  assert.equal(result.commits[0].date, '');
  assert.equal(new Set(result.commits[0].files.map(file => file.path)).size, result.commits[0].files.length);
  return result.commits[0].files;
}

test('collapse uses earliest before and latest after, with net byte counts and no history mutation', () => {
  const input = history(
    [{ ...file('a.ts', 'const n = 1;\n', 'const n = 2;\n'), stats: { added: 999, removed: 999 } }],
    [file('a.ts', 'const n = 2;\n', 'const n = 3;\n'), file('b.ts', '', 'new\n', 'added')],
  );
  const snapshot = structuredClone(input);
  const result = collapseChangeset(input);
  assert.equal(result.id, 'collapse-test:collapsed');
  assert.equal(result.title, input.title);
  assert.equal(result.description, input.description);
  assert.deepEqual(result.source, input.source);
  assert.equal(result.commits[0].message, input.title);
  const files = collapsedFiles(input);
  assert.deepEqual(files[0], { ...file('a.ts', 'const n = 1;\n', 'const n = 3;\n'), stats: { added: 1, removed: 1 } });
  assert.deepEqual(files[1], { ...file('b.ts', '', 'new\n', 'added'), stats: { added: 4, removed: 0 } });
  assert.deepEqual(input, snapshot);
});

test('changes which cancel out disappear, including added then deleted files', () => {
  const files = collapsedFiles(history(
    [file('existing.ts', 'original', 'temporary'), file('temporary.ts', '', 'temporary', 'added')],
    [file('existing.ts', 'temporary', 'original'), file('temporary.ts', 'temporary', '', 'deleted')],
  ));
  assert.deepEqual(files, []);
});

test('empty file presence is preserved for additions and deletions', () => {
  assert.deepEqual(collapsedFiles(history([file('new.txt', '', '', 'added'), file('old.txt', '', '', 'deleted')])), [
    { ...file('new.txt', '', '', 'added'), stats: { added: 0, removed: 0 } },
    { ...file('old.txt', '', '', 'deleted'), stats: { added: 0, removed: 0 } },
  ]);
});

test('delete then recreate at the same path is a net modification', () => {
  const files = collapsedFiles(history([file('a.ts', 'old', '', 'deleted')], [file('a.ts', '', 'new', 'added')]));
  assert.deepEqual(files, [{ ...file('a.ts', 'old', 'new'), stats: { added: 3, removed: 3 } }]);
});

test('rename chains retain the original path and pure renames remain visible', () => {
  const files = collapsedFiles(history(
    [file('b.ts', 'original', 'changed', 'renamed', 'a.ts')],
    [file('c.ts', 'changed', 'original', 'renamed', 'b.ts')],
  ));
  assert.deepEqual(files, [{ ...file('c.ts', 'original', 'original', 'renamed', 'a.ts'), stats: { added: 0, removed: 0 } }]);
});

test('deleting a renamed file removes its original path without inventing an intermediate deletion', () => {
  const files = collapsedFiles(history([file('b.ts', 'original', 'changed', 'renamed', 'a.ts')], [file('b.ts', 'changed', '', 'deleted')]));
  assert.deepEqual(files, [{ ...file('a.ts', 'original', '', 'deleted'), stats: { added: 0, removed: 8 } }]);
});

test('a newly added file stays an addition after later renames', () => {
  const files = collapsedFiles(history([file('a.ts', '', 'new', 'added')], [file('b.ts', 'new', 'newer', 'renamed', 'a.ts')]));
  assert.deepEqual(files, [{ ...file('b.ts', '', 'newer', 'added'), stats: { added: 5, removed: 0 } }]);
});

for (const renameFirst of [true, false]) {
  test(`same-commit rename and recreation are independent with rename ${renameFirst ? 'first' : 'last'}`, () => {
    const rename = file('b.ts', 'old', 'moved', 'renamed', 'a.ts');
    const recreate = file('a.ts', '', 'new', 'added');
    const files = collapsedFiles(history(renameFirst ? [rename, recreate] : [recreate, rename]));
    const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
    assert.deepEqual(sorted, [
      { ...file('a.ts', '', 'new', 'added'), stats: { added: 3, removed: 0 } },
      { ...file('b.ts', 'old', 'moved', 'renamed', 'a.ts'), stats: getFileStats({ before: 'old', after: 'moved' }) },
    ]);
  });
}

test('rename swaps preserve both original file identities', () => {
  const files = collapsedFiles(history([
    file('b.ts', 'A', 'A2', 'renamed', 'a.ts'),
    file('a.ts', 'B', 'B2', 'renamed', 'b.ts'),
  ]));
  assert.deepEqual(files, [
    { ...file('b.ts', 'A', 'A2', 'renamed', 'a.ts'), stats: { added: 1, removed: 0 } },
    { ...file('a.ts', 'B', 'B2', 'renamed', 'b.ts'), stats: { added: 1, removed: 0 } },
  ]);
});

test('a rename over an existing destination becomes a modification plus source deletion', () => {
  const files = collapsedFiles(history(
    [file('a.ts', 'A', 'A'), file('b.ts', 'B', 'B')],
    [file('b.ts', 'A', 'A2', 'renamed', 'a.ts')],
  ));
  assert.deepEqual(files, [
    { ...file('b.ts', 'B', 'A2'), stats: { added: 2, removed: 1 } },
    { ...file('a.ts', 'A', '', 'deleted'), stats: { added: 0, removed: 1 } },
  ]);
});

test('deletion and recreation after a rename swap produce unique net file paths', () => {
  const files = collapsedFiles(history(
    [file('b.ts', 'A', 'A', 'renamed', 'a.ts'), file('a.ts', 'B', 'B', 'renamed', 'b.ts'), file('d.ts', 'C', 'C', 'renamed', 'c.ts')],
    [file('a.ts', 'B', '', 'deleted')],
    [file('a.ts', '', 'new', 'added')],
  )).sort((a, b) => a.path.localeCompare(b.path));
  assert.deepEqual(files, [
    { ...file('a.ts', 'A', 'new'), stats: { added: 3, removed: 1 } },
    { ...file('b.ts', 'B', 'A'), stats: { added: 1, removed: 1 } },
    { ...file('d.ts', 'C', 'C', 'renamed', 'c.ts'), stats: { added: 0, removed: 0 } },
  ]);
});

test('generic divergent snapshots collapse by their earliest and latest contents', () => {
  const files = collapsedFiles(history([file('a.ts', 'base', 'branch one')], [file('a.ts', 'base', 'branch two')]));
  assert.deepEqual(files, [{ ...file('a.ts', 'base', 'branch two'), stats: getFileStats({ before: 'base', after: 'branch two' }) }]);
});

test('authoritative net files override intermediate branch history and preserve computed statistics', () => {
  const input = history([file('upstream.ts', 'old', 'temporary')], [file('feature.ts', '', 'feature', 'added')]);
  const netFiles = [{ ...file('feature.ts', '', 'net feature', 'added'), stats: { added: 11, removed: 0 } }];
  const withNet = { ...input, netFiles };
  assert.deepEqual(collapsedFiles(withNet), netFiles);
  assert.equal('netFiles' in collapseChangeset(withNet), false);
  assert.deepEqual(collapsedFiles({ ...input, netFiles: [] }), []);
  assert.deepEqual(input.commits[0].files[0].after, 'temporary');
});

test('unavailable binary previews remain listed when their text snapshots are empty', () => {
  const files = collapsedFiles(history([{ ...file('image.png', '', ''), note: 'Binary file. A text preview is not available.' }]));
  assert.equal(files.length, 1);
  assert.equal(files[0].note, 'Binary file. A text preview is not available.');
  assert.equal(files[0].status, 'modified');
});
