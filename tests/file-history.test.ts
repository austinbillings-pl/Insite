import assert from 'node:assert/strict';
import test from 'node:test';
import { buildFileHistories } from '../src/lib/file-history';
import type { Changeset, FileChange } from '../src/lib/types';

function file(path: string, before: string, after: string, status: FileChange['status'] = 'modified', previousPath?: string): FileChange {
  return { path, before, after, status, ...(previousPath ? { previousPath } : {}) };
}

function changeset(...files: FileChange[][]): Changeset {
  return {
    version: 1, id: 'history-test', title: 'History test',
    commits: files.map((files, index) => ({ id: String(index), hash: String(index), message: 'Update files', author: 'Test', date: '', files })),
  };
}

function histories(value: Changeset) {
  const result = buildFileHistories(value);
  const positions = [...result.values()].flat().map(({ ci, fi }) => `${ci}:${fi}`).sort();
  const expected = value.commits.flatMap((commit, ci) => commit.files.map((_, fi) => `${ci}:${fi}`)).sort();
  assert.deepEqual(positions, expected, 'every file change belongs to exactly one canvas card');
  return [...result.values()];
}

test('an absent changeset has no histories', () => {
  assert.equal(buildFileHistories(null).size, 0);
});

test('sequential edits stay on one canvas card', () => {
  assert.deepEqual(histories(changeset(
    [file('src/a.ts', 'one', 'two')],
    [file('src/a.ts', 'two', 'three')],
  )), [[{ ci: 0, fi: 0 }, { ci: 1, fi: 0 }]]);
});

test('historical paths remain selectable after multiple renames', () => {
  const value = changeset(
    [file('a.ts', 'one', 'two')],
    [file('b.ts', 'two', 'three', 'renamed', 'a.ts')],
    [file('c.ts', 'three', 'four', 'renamed', 'b.ts')],
  );
  assert.deepEqual(histories(value), [[{ ci: 0, fi: 0 }, { ci: 1, fi: 0 }, { ci: 2, fi: 0 }]]);
  assert.deepEqual([...buildFileHistories(value).keys()], ['a.ts']);
});

for (const renameFirst of [true, false]) {
  test(`rename and recreation in the same commit are independent with rename ${renameFirst ? 'first' : 'last'}`, () => {
    const rename = file('b.ts', 'old', 'moved', 'renamed', 'a.ts');
    const recreate = file('a.ts', '', 'new', 'added');
    const value = changeset([file('a.ts', '', 'old', 'added')], renameFirst ? [rename, recreate] : [recreate, rename]);
    const result = histories(value);
    assert.deepEqual(result[0], [{ ci: 0, fi: 0 }, { ci: 1, fi: renameFirst ? 0 : 1 }]);
    assert.deepEqual(result[1], [{ ci: 1, fi: renameFirst ? 1 : 0 }]);
  });
}

test('a rename swap follows both original identities', () => {
  assert.deepEqual(histories(changeset(
    [file('a.ts', '', 'A', 'added'), file('b.ts', '', 'B', 'added')],
    [file('b.ts', 'A', 'A2', 'renamed', 'a.ts'), file('a.ts', 'B', 'B2', 'renamed', 'b.ts')],
    [file('b.ts', 'A2', 'A3'), file('a.ts', 'B2', 'B3')],
  )), [
    [{ ci: 0, fi: 0 }, { ci: 1, fi: 0 }, { ci: 2, fi: 0 }],
    [{ ci: 0, fi: 1 }, { ci: 1, fi: 1 }, { ci: 2, fi: 1 }],
  ]);
});

test('deleted paths and recreated files retain both histories', () => {
  assert.deepEqual(histories(changeset(
    [file('a.ts', '', 'old', 'added')],
    [file('a.ts', 'old', '', 'deleted')],
    [file('a.ts', '', 'new', 'added')],
    [file('a.ts', 'new', 'newer')],
  )), [
    [{ ci: 0, fi: 0 }, { ci: 1, fi: 0 }],
    [{ ci: 2, fi: 0 }, { ci: 3, fi: 0 }],
  ]);
});

test('renaming onto a historical or occupied target preserves its earlier changes', () => {
  const initial = [file('a.ts', '', 'A', 'added'), file('b.ts', '', 'B', 'added')];
  assert.deepEqual(histories(changeset(
    initial,
    [file('b.ts', 'B', '', 'deleted')],
    [file('b.ts', 'A', 'A2', 'renamed', 'a.ts')],
  )), [
    [{ ci: 0, fi: 0 }, { ci: 2, fi: 0 }],
    [{ ci: 0, fi: 1 }, { ci: 1, fi: 0 }],
  ]);
  assert.deepEqual(histories(changeset(initial, [file('b.ts', 'A', 'A2', 'renamed', 'a.ts')])), [
    [{ ci: 0, fi: 0 }, { ci: 1, fi: 0 }],
    [{ ci: 0, fi: 1 }],
  ]);
});

test('explicitly divergent file contents create separate cards without losing changes', () => {
  assert.deepEqual(histories(changeset(
    [file('a.ts', 'base', 'branch one')],
    [file('a.ts', 'base', 'branch two')],
    [file('a.ts', 'branch two', 'branch two updated')],
  )), [
    [{ ci: 0, fi: 0 }],
    [{ ci: 1, fi: 0 }, { ci: 2, fi: 0 }],
  ]);
});

test('self-renames keep one history and synthetic keys never overwrite literal paths', () => {
  const value = changeset(
    [file('a.ts', '', 'old', 'added'), file('a.ts#2', '', 'literal', 'added')],
    [file('a.ts', 'old', 'same path', 'renamed', 'a.ts')],
    [file('a.ts', 'same path', '', 'deleted')],
    [file('a.ts', '', 'new', 'added')],
  );
  histories(value);
  assert.deepEqual([...buildFileHistories(value).keys()], ['a.ts', 'a.ts#2', 'a.ts#3']);
});
