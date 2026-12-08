import assert from 'node:assert/strict';
import test from 'node:test';
import { createChangesetView } from '../src/lib/changeset-view';
import { validateChangeset } from '../src/lib/changesets';
import { packChangeset } from '../src/lib/changeset-transfer';
import type { Changeset, FileChange } from '../src/lib/types';

function file(path: string, before: string, after: string, status: FileChange['status'] = 'modified', previousPath?: string): FileChange {
  return { path, before, after, status, ...(previousPath ? { previousPath } : {}) };
}
function pr(netFiles: FileChange[], ...files: FileChange[][]): Changeset {
  return {
    version: 1, id: 'pr-view', title: 'PR view', source: { kind: 'github-pr', label: 'owner/repo #1' }, netFiles,
    commits: files.map((files, index) => ({ id: String(index), hash: String(index), message: `Commit ${index}`, author: 'Author', date: '', files })),
  };
}
function assertMapped(input: Changeset) {
  const view = createChangesetView(input);
  assert.equal(view.histories.size, input.netFiles!.length);
  const mapped = [...view.histories.values()].flat().map(({ ci, fi }) => `${ci}:${fi}`).sort();
  const steps = view.changeset!.commits.flatMap((commit, ci) => commit.files.map((_, fi) => `${ci}:${fi}`)).sort();
  assert.deepEqual(mapped, steps, 'each retained step belongs to exactly one canonical file');
  assert.equal(new Set(mapped).size, mapped.length);
  return view;
}

test('non-PR sources and PRs without a net diff keep their original history', () => {
  assert.equal(createChangesetView(null).changeset, null);
  const input = pr([file('a', '0', '2')], [file('a', '0', '1')], [file('a', '0', '2')]);
  const { netFiles: _, ...legacy } = input;
  assert.equal(createChangesetView(legacy).changeset, legacy);
  assert.equal(createChangesetView(legacy).histories.size, 2);
  const local: Changeset = { ...input, source: { kind: 'git', label: 'Local' } };
  assert.equal(createChangesetView(local).changeset, local);
  assert.equal(createChangesetView(local).histories.size, 2);
});

test('PR scope removes unrelated upstream and reverted files and reindexes remaining commits', () => {
  const a = file('a', '0', '1');
  const input = pr([file('a', '0', '2')],
    [file('upstream', 'old', 'new')],
    [a, file('temporary', '', 'temp', 'added')],
    [file('temporary', 'temp', '', 'deleted')],
    [file('a', '1', '2'), file('upstream', 'new', 'latest')]);
  const original = structuredClone(input);
  const view = assertMapped(input);
  assert.deepEqual(view.changeset!.commits.map(commit => commit.id), ['1', '3']);
  assert.deepEqual(view.histories.get('a'), [{ ci: 0, fi: 0 }, { ci: 1, fi: 0 }]);
  assert.equal(view.changeset!.commits[0].files[0], a);
  assert.deepEqual(input, original);
});

test('divergent snapshots and repeated additions stay on one card with exact commit diffs', () => {
  const steps = [file('a', '', 'one', 'added'), file('a', '', 'two', 'added'), file('a', 'base', 'three')];
  const input = pr([file('a', '', 'three', 'added')], ...steps.map(step => [step]));
  const view = assertMapped(input);
  assert.deepEqual(view.changeset!.commits.map(commit => commit.files[0]), steps);
  assert.equal(view.histories.get('a')!.length, 3);
  assert.equal(view.fileGroups!.get('a')!.file, input.netFiles![0]);
});

test('rename chains follow historical paths without adding extra cards', () => {
  const input = pr([file('final', 'base', 'done', 'renamed', 'original')],
    [file('original', 'base', 'one')],
    [file('middle', 'one', 'two', 'renamed', 'original')],
    [file('final', 'two', 'done', 'renamed', 'middle')]);
  const view = assertMapped(input);
  assert.equal(view.histories.get('final')!.length, 3);
  assert.deepEqual(view.changeset!.commits.map(commit => commit.files[0].path), ['original', 'middle', 'final']);
});

for (const renameFirst of [true, false]) {
  test(`rename and recreation retain distinct canonical cards with rename ${renameFirst ? 'first' : 'last'}`, () => {
    const rename = file('b', 'old', 'moved', 'renamed', 'a');
    const recreate = file('a', '', 'new', 'added');
    const input = pr([file('b', 'old', 'moved', 'renamed', 'a'), file('a', '', 'new', 'added')],
      [file('a', 'base', 'old')], renameFirst ? [rename, recreate] : [recreate, rename]);
    const view = assertMapped(input);
    assert.deepEqual(view.histories.get('b'), [{ ci: 0, fi: 0 }, { ci: 1, fi: renameFirst ? 0 : 1 }]);
    assert.deepEqual(view.histories.get('a'), [{ ci: 1, fi: renameFirst ? 1 : 0 }]);
  });
}

test('rename swaps resolve from one commit snapshot', () => {
  const input = pr([file('a', 'A', 'B2'), file('b', 'B', 'A2')],
    [file('a', 'A', 'A1'), file('b', 'B', 'B1')],
    [file('b', 'A1', 'A2', 'renamed', 'a'), file('a', 'B1', 'B2', 'renamed', 'b')]);
  const view = assertMapped(input);
  assert.deepEqual(view.histories.get('a'), [{ ci: 0, fi: 1 }, { ci: 1, fi: 1 }]);
  assert.deepEqual(view.histories.get('b'), [{ ci: 0, fi: 0 }, { ci: 1, fi: 0 }]);
});

test('delete and recreate at the same net path remain one file', () => {
  const view = assertMapped(pr([file('a', 'old', 'new')],
    [file('a', 'old', '', 'deleted')],
    [file('a', '', 'new', 'added')]));
  assert.equal(view.histories.get('a')!.length, 2);
});

test('divergent repeated renames retain unambiguous historical aliases', () => {
  const input = pr([file('final', 'base', 'done', 'renamed', 'original')],
    [file('middle', 'base', 'one', 'renamed', 'original')],
    [file('final', 'one', 'two', 'renamed', 'middle')],
    [file('final', 'branch base', 'done', 'renamed', 'middle')]);
  const view = assertMapped(input);
  assert.equal(view.histories.get('final')!.length, 3);
});

test('a missing net-file history gets an explicit synthetic fallback', () => {
  const net = [file('a', '0', '1'), file('missing', '', 'present', 'added')];
  const view = assertMapped(pr(net, [file('a', '0', '1')]));
  assert.deepEqual(view.histories.get('missing'), [{ ci: 1, fi: 0 }]);
  assert.deepEqual(view.changeset!.commits[1], {
    id: 'pr-view:unattributed', hash: '', message: 'Changes without commit history', author: '', date: '', files: [net[1]],
  });
});

test('PR projections export, validate, and project again without changing their steps', () => {
  const input = pr([file('final', 'base', 'done', 'renamed', 'original'), file('missing', '', 'new', 'added')],
    [file('original', 'base', 'one')],
    [file('final', 'one', 'done', 'renamed', 'original')]);
  const first = assertMapped(input);
  const saved = validateChangeset(packChangeset(first.changeset!));
  const second = assertMapped(saved);
  assert.deepEqual(second, first);
});

test('an empty net diff yields a valid empty view and no upstream playback', () => {
  const view = assertMapped(pr([], [file('upstream', 'old', 'new')]));
  assert.equal(view.histories.size, 0);
  assert.equal(view.changeset!.commits.length, 1);
  assert.equal(view.changeset!.commits[0].hash, '');
  assert.deepEqual(view.changeset!.commits[0].files, []);
  assert.deepEqual(validateChangeset(packChangeset(view.changeset!)), view.changeset);
  assert.deepEqual(createChangesetView(view.changeset), view);
});
