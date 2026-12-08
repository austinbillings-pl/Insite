import assert from 'node:assert/strict';
import test from 'node:test';
import { collapseChangeset } from '../src/lib/collapse-changeset';
import { getFileStats } from '../src/lib/playback';
import {
  createPlaybackModel, frameFor, initialPlaybackState, pendingKeys, transitionPlayback,
  type PlaybackModel, type PlaybackState,
} from '../src/lib/playback-state';
import type { Changeset, FileChange } from '../src/lib/types';

function file(path: string, after: string, before = ''): FileChange {
  return { path, before, after, status: before ? after ? 'modified' : 'deleted' : 'added' };
}

function changeset(...commits: FileChange[][]): Changeset {
  return {
    version: 1, id: 'dependencies', title: 'Dependency playback',
    commits: commits.map((files, index) => ({
      id: `commit-${index}`, hash: `hash-${index}`, message: `Commit ${index}`,
      author: 'Author', date: '', files,
    })),
  };
}

function finish(model: PlaybackModel, initial = initialPlaybackState(model)): PlaybackState {
  let state = transitionPlayback(model, initial, { type: 'play' });
  let ticks = 0;
  while (state.status === 'playing') {
    assert.ok(++ticks < 10_000, 'playback completes without a dependency cycle hanging the queue');
    state = transitionPlayback(model, state, { type: 'tick' });
  }
  return state;
}

test('playback follows a dependency chain while retaining original file identities and contents', () => {
  const source = changeset([
    file('src/page.ts', "import './api.js';\nexport const page = 1;\n"),
    file('src/api.ts', "import './types.js';\nexport const api = 1;\n"),
    file('src/types.ts', 'export type Value = number;\n'),
  ]);
  const original = structuredClone(source);
  const model = createPlaybackModel(source);
  assert.deepEqual(model.positions.map(position => position.key), ['0:2', '0:1', '0:0']);
  assert.equal(model.byKey.get('0:0')!.file, source.commits[0].files[0]);
  assert.equal(model.byKey.get('0:2')!.fileIndex, 2);
  const done = finish(model);
  assert.equal(done.status, 'finished');
  assert.deepEqual([...done.completedKeys], ['0:2', '0:1', '0:0']);
  source.commits[0].files.forEach((changed, index) => {
    const frame = frameFor(model, done, `0:${index}`).frame;
    assert.equal(frame.code, changed.after);
    assert.equal(frame.added, getFileStats(changed).added);
    assert.equal(frame.removed, getFileStats(changed).removed);
  });
  assert.deepEqual(source, original, 'ordering does not mutate the imported changeset');
});

test('dependency ordering stays within each chronological commit', () => {
  const pageBefore = "import './model.ts';\nexport const page = 1;\n";
  const source = changeset([
    file('src/page.ts', pageBefore),
    file('src/model.ts', 'export const model = 1;\n'),
    file('src/early.ts', "import './later.ts';\n"),
  ], [
    file('src/page.ts', pageBefore.replace('1', '2'), pageBefore),
    file('src/model.ts', 'export const model = 2;\n', 'export const model = 1;\n'),
    file('src/later.ts', 'export const later = 1;\n'),
  ]);
  const model = createPlaybackModel(source);
  assert.deepEqual(model.positions.filter(position => position.commitIndex === 0).map(position => position.key), ['0:1', '0:0', '0:2']);
  assert.deepEqual(model.positions.filter(position => position.commitIndex === 1).map(position => position.key), ['1:1', '1:2', '1:0']);
  const done = finish(model);
  const completed = [...done.completedKeys];
  assert.ok(completed.indexOf('0:2') < completed.indexOf('1:2'), 'a later dependency cannot pull playback across commit boundaries');
  assert.deepEqual(completed.slice(0, 3).map(key => key.split(':')[0]), ['0', '0', '0']);
  assert.equal(frameFor(model, done, '1:0').frame.code, source.commits[1].files[0].after);
});

test('seeking and start/end use the reordered sequence without changing sidebar keys', () => {
  const model = createPlaybackModel(changeset([
    file('src/page.ts', "import './helper.ts';\n"),
    file('src/helper.ts', 'export const helper = 1;\n'),
  ]));
  const start = initialPlaybackState(model);
  assert.equal(start.positionKey, '0:1');
  const sought = transitionPlayback(model, start, { type: 'seek', key: '0:0' });
  assert.equal(sought.currentKey, '0:0');
  assert.deepEqual([...sought.completedKeys], ['0:1']);
  assert.equal(frameFor(model, sought, '0:1').frame.code, model.byKey.get('0:1')!.file.after);
  assert.equal(frameFor(model, sought, '0:0').frame.code, '');
  const end = transitionPlayback(model, sought, { type: 'end' });
  assert.equal(end.positionKey, '0:0');
  assert.deepEqual([...end.completedKeys], ['0:1', '0:0']);
  const reset = transitionPlayback(model, end, { type: 'start' });
  assert.equal(reset.positionKey, '0:1');
  assert.equal(reset.completedKeys.size, 0);
});

test('commit playback follows transitive dependencies through files unchanged in that commit', () => {
  const page = "import './api.ts';\nexport const page = 1;\n";
  const types = 'export type Value = number;\n';
  const model = createPlaybackModel(changeset([
    file('src/page.ts', page),
    file('src/api.ts', "import './types.ts';\nexport const api = 1;\n"),
    file('src/types.ts', types),
  ], [
    file('src/page.ts', page.replace('1', '2'), page),
    file('src/types.ts', types.replace('number', 'string'), types),
  ]));
  assert.deepEqual(model.positions.map(position => position.key), ['0:2', '0:1', '0:0', '1:1', '1:0']);
  const done = finish(model);
  assert.deepEqual([...done.completedKeys].slice(-2), ['1:1', '1:0']);
  assert.equal(frameFor(model, done, '1:0').frame.code, page.replace('1', '2'));
});

test('filename ambiguity is evaluated across the complete changeset', () => {
  const model = createPlaybackModel(changeset([
    file('src/page.ts', "const filename = 'shared.ts';\n"),
    file('packages/a/shared.ts', 'export const a = 1;\n'),
  ], [
    file('packages/b/shared.ts', 'export const b = 1;\n'),
  ]));
  assert.deepEqual(model.positions.map(position => position.key), ['0:0', '0:1', '1:0']);
});

test('precomputed canvas graphs order playback by shared file-history identities', () => {
  const source = changeset([
    file('src/page.ts', 'export const page = 1;\n'),
    file('src/types.ts', 'export type Value = number;\n'),
  ]);
  const histories = new Map([
    ['page-card', [{ ci: 0, fi: 0 }]],
    ['types-card', [{ ci: 0, fi: 1 }]],
  ]);
  const model = createPlaybackModel(source, histories, {
    nodes: ['page-card', 'intermediate-card', 'types-card'],
    edges: [
      { source: 'types-card', target: 'intermediate-card' },
      { source: 'intermediate-card', target: 'page-card' },
    ],
  });
  assert.deepEqual(model.positions.map(position => position.key), ['0:1', '0:0']);
  assert.equal(model.byKey.get('0:1')!.historyId, 'types-card');
  const unrelated = createPlaybackModel(source, histories, { nodes: ['page-card', 'types-card'], edges: [] });
  assert.deepEqual(unrelated.positions.map(position => position.key), ['0:0', '0:1']);
});

test('selected-file playback still follows its own history and then resumes the dependency queue', () => {
  const before = "import './helper.ts';\nexport const page = 1;\n";
  const model = createPlaybackModel(changeset([
    file('src/page.ts', before),
    file('src/helper.ts', 'export const helper = 1;\n'),
  ], [
    file('src/page.ts', before.replace('1', '2'), before),
    file('src/helper.ts', 'export const helper = 2;\n', 'export const helper = 1;\n'),
  ]));
  const selected = transitionPlayback(model, initialPlaybackState(model), { type: 'select-history', id: 'src/page.ts' });
  assert.deepEqual(pendingKeys(model, selected), ['0:0', '1:0']);
  const done = finish(model, selected);
  assert.deepEqual([...done.completedKeys], ['0:0', '1:0']);
  assert.equal(done.status, 'paused');
  const deselected = transitionPlayback(model, done, { type: 'select-history', id: null });
  assert.deepEqual(pendingKeys(model, deselected), ['0:1', '1:1']);
  const allDone = finish(model, deselected);
  assert.equal(allDone.status, 'finished');
  assert.equal(frameFor(model, allDone, '1:0').frame.code, before.replace('1', '2'));
});

test('dependency ordering preserves a selected file history through a rename', () => {
  const initialPage = "import './old.ts';\n";
  const source = changeset([
    file('src/page.ts', initialPage),
    file('src/old.ts', 'export const helper = 1;\n'),
  ], [
    file('src/page.ts', "import './helper.ts';\n", initialPage),
    {
      ...file('src/helper.ts', 'export const helper = 2;\n', 'export const helper = 1;\n'),
      status: 'renamed', previousPath: 'src/old.ts',
    },
  ]);
  const model = createPlaybackModel(source);
  assert.deepEqual(model.positions.map(position => position.key), ['0:1', '0:0', '1:1', '1:0']);
  assert.equal(model.byKey.get('1:1')!.historyId, 'src/old.ts');
  const selected = transitionPlayback(model, initialPlaybackState(model), { type: 'select-history', id: 'src/old.ts' });
  assert.deepEqual(pendingKeys(model, selected), ['0:1', '1:1']);
  const done = finish(model, selected);
  assert.equal(done.status, 'paused');
  assert.deepEqual([...done.completedKeys], ['0:1', '1:1']);
  assert.equal(frameFor(model, done, '1:1').frame.code, source.commits[1].files[1].after);
});

test('removed imports and deleted dependencies still affect playback ordering', () => {
  const model = createPlaybackModel(changeset([
    file('src/page.ts', 'export const page = 2;\n', "import './obsolete.ts';\nexport const page = 1;\n"),
    file('src/obsolete.ts', '', 'export const obsolete = 1;\n'),
  ]));
  assert.deepEqual(model.positions.map(position => position.key), ['0:1', '0:0']);
  const done = finish(model);
  assert.equal(frameFor(model, done, '0:1').frame.code, '');
  assert.equal(frameFor(model, done, '0:1').frame.removed, getFileStats(model.byKey.get('0:1')!.file).removed);
});

test('cycles stay deterministic and independent or ambiguous files retain their order', () => {
  const model = createPlaybackModel(changeset([
    file('src/page.ts', "import './a.ts';\n"),
    file('src/b.ts', "import './a.ts';\n"),
    file('src/a.ts', "import './b.ts';\n"),
  ]));
  assert.deepEqual(model.positions.map(position => position.key), ['0:1', '0:2', '0:0']);
  assert.equal(finish(model).completedKeys.size, 3);
  const ambiguous = createPlaybackModel(changeset([
    file('src/page.ts', "const filename = 'shared.ts';\n"),
    file('packages/a/shared.ts', 'export const a = 1;\n'),
    file('packages/b/shared.ts', 'export const b = 1;\n'),
  ]));
  assert.deepEqual(ambiguous.positions.map(position => position.key), ['0:0', '0:1', '0:2']);
});

test('collapsed playback orders the overall before/after files across original commit boundaries', () => {
  const source = changeset([
    file('src/page.ts', "import './helper.ts';\nexport const page = 1;\n"),
  ], [
    file('src/helper.ts', 'export const helper = 1;\n'),
  ]);
  const collapsed = collapseChangeset(source);
  const model = createPlaybackModel(collapsed);
  assert.equal(collapsed.commits.length, 1);
  assert.deepEqual(model.positions.map(position => position.file.path), ['src/helper.ts', 'src/page.ts']);
  const done = finish(model);
  assert.equal(done.completedKeys.size, 2);
  assert.equal(done.status, 'finished');
  assert.equal(source.commits.length, 2);
});

test('PR collapsed playback follows authoritative net files and ignores transient history files', () => {
  const source = changeset([
    file('src/transient.ts', 'export const transient = 1;\n'),
  ]);
  source.netFiles = [
    file('src/page.ts', "import './helper.js';\n"),
    file('src/helper.ts', 'export const helper = 2;\n', 'export const helper = 1;\n'),
  ];
  const model = createPlaybackModel(collapseChangeset(source));
  assert.deepEqual(model.positions.map(position => position.file.path), ['src/helper.ts', 'src/page.ts']);
  const done = finish(model);
  assert.equal(frameFor(model, done, '0:1').frame.code, source.netFiles[1].after);
  assert.equal(done.completedKeys.size, 2);
});
