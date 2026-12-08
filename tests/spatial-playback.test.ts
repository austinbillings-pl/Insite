import assert from 'node:assert/strict';
import test from 'node:test';
import { collapseChangeset } from '../src/lib/collapse-changeset';
import {
  canPlaybackPlay, createPlaybackModel, frameFor, initialPlaybackState, orderPlaybackModel,
  pendingKeys, playbackStateForModel, playbackStateForOrder, playbackTimerKey, timelineFor, transitionPlayback,
  type PlaybackModel, type PlaybackState,
} from '../src/lib/playback-state';
import type { Changeset, FileChange } from '../src/lib/types';

function edit(path: string, before = 'A', after = 'ABC'): FileChange {
  return { path, before, after, status: 'modified' };
}

function changeset(...commits: FileChange[][]): Changeset {
  return {
    version: 1, id: 'spatial', title: 'Spatial playback',
    commits: commits.map((files, index) => ({
      id: `commit-${index}`, hash: `hash-${index}`, message: `Commit ${index}`, author: 'Author', date: '', files,
    })),
  };
}

function finish(model: PlaybackModel, initial: PlaybackState): PlaybackState {
  let state = transitionPlayback(model, initial, { type: 'play' });
  for (let ticks = 0; state.status === 'playing'; ticks++) {
    assert.ok(ticks < 1000, 'reordering does not stall playback');
    state = transitionPlayback(model, state, { type: 'tick' });
  }
  return state;
}

test('actual card order starts at the leftmost applicable file instead of source or filename order', () => {
  const input = changeset([edit('a-right.ts'), edit('z-left.ts'), edit('m-middle.ts')]);
  const original = structuredClone(input);
  const base = createPlaybackModel(input);
  const model = orderPlaybackModel(base, ['z-left.ts', 'm-middle.ts', 'a-right.ts']);
  assert.deepEqual(model.positions.map(position => position.key), ['0:1', '0:2', '0:0']);
  assert.deepEqual(base.positions.map(position => position.key), ['0:0', '0:1', '0:2']);
  assert.equal(model.byKey, base.byKey);
  assert.equal(model.histories, base.histories);
  assert.equal(model.timelines, base.timelines);
  assert.equal(model.byKey.get('0:1')!.file, input.commits[0].files[1]);
  const state = transitionPlayback(model, initialPlaybackState(model), { type: 'play' });
  assert.equal(state.currentKey, '0:1');
  assert.deepEqual(input, original);
});

test('same-column top-to-bottom order is respected and missing or duplicate IDs preserve remaining files', () => {
  const base = createPlaybackModel(changeset([edit('a.ts'), edit('z.ts'), edit('m.ts')]));
  const sameColumn = orderPlaybackModel(base, ['z.ts', 'a.ts', 'm.ts']);
  assert.deepEqual(sameColumn.positions.map(position => position.file.path), ['z.ts', 'a.ts', 'm.ts']);
  const partial = orderPlaybackModel(base, ['unknown-card', 'z.ts', 'z.ts']);
  assert.deepEqual(partial.positions.map(position => position.file.path), ['z.ts', 'a.ts', 'm.ts']);
  assert.equal(orderPlaybackModel(base), base);
  assert.equal(orderPlaybackModel(base, []), base);
  assert.equal(orderPlaybackModel(base, ['a.ts', 'z.ts', 'm.ts']), base);
});

test('visual ordering filters applicable files within each chronological commit and file histories stay chronological', () => {
  const base = createPlaybackModel(changeset(
    [edit('a-right.ts'), edit('m-middle.ts')],
    [edit('a-right.ts', 'ABC', 'ABCD'), edit('z-left.ts'), edit('m-middle.ts', 'ABC', 'ABCD')],
  ));
  const model = orderPlaybackModel(base, ['z-left.ts', 'm-middle.ts', 'a-right.ts']);
  assert.deepEqual(model.positions.map(position => position.key), ['0:1', '0:0', '1:1', '1:2', '1:0']);
  assert.equal(initialPlaybackState(model).positionKey, '0:1', 'a later commit cannot pull its leftmost file into the current commit');
  assert.deepEqual(model.histories.get('a-right.ts'), ['0:0', '1:0']);
  const done = finish(model, initialPlaybackState(model));
  assert.deepEqual([...done.completedKeys], ['0:1', '0:0', '1:1', '1:2', '1:0']);
  assert.equal(frameFor(model, done, '1:0').frame.code, 'ABCD');
});

test('collapsed before/after changes use the same visual order across former commit boundaries', () => {
  const collapsed = collapseChangeset(changeset([edit('a-right.ts')], [edit('z-left.ts')]));
  const model = orderPlaybackModel(createPlaybackModel(collapsed), ['z-left.ts', 'a-right.ts']);
  assert.deepEqual(model.positions.map(position => position.file.path), ['z-left.ts', 'a-right.ts']);
  assert.ok(model.positions.every(position => position.commitIndex === 0));
  const done = finish(model, initialPlaybackState(model));
  assert.equal(done.status, 'finished');
  for (const position of model.positions) assert.equal(frameFor(model, done, position.key).frame.code, position.file.after);
});

test('start, end, and sidebar seeking all use the visible ordering without changing file keys', () => {
  const model = orderPlaybackModel(createPlaybackModel(changeset([edit('a-right.ts'), edit('z-left.ts'), edit('m-middle.ts')])), ['z-left.ts', 'm-middle.ts', 'a-right.ts']);
  const sought = transitionPlayback(model, initialPlaybackState(model), { type: 'seek', key: '0:2' });
  assert.equal(sought.currentKey, '0:2');
  assert.deepEqual([...sought.completedKeys], ['0:1']);
  assert.equal(frameFor(model, sought, '0:1').frame.code, 'ABC');
  assert.equal(frameFor(model, sought, '0:2').frame.code, 'A');
  const end = transitionPlayback(model, sought, { type: 'end' });
  assert.equal(end.positionKey, '0:0');
  assert.equal(canPlaybackPlay(model, end), false);
  const start = transitionPlayback(model, end, { type: 'start' });
  assert.equal(start.positionKey, '0:1');
  assert.equal(start.completedKeys.size, 0);
});

test('an idle canvas updates its initial target after layout arrives without replacing a paused target', () => {
  const base = createPlaybackModel(changeset([edit('a-right.ts'), edit('z-left.ts')]));
  const model = orderPlaybackModel(base, ['z-left.ts', 'a-right.ts']);
  const initial = initialPlaybackState(base);
  const arranged = playbackStateForOrder(model, initial);
  assert.equal(arranged.positionKey, '0:1');
  assert.equal(arranged.completedKeys, initial.completedKeys);
  assert.equal(arranged.fileFrames, initial.fileFrames);
  const sought = transitionPlayback(base, initial, { type: 'seek', key: '0:0' });
  assert.equal(playbackStateForOrder(model, sought), sought, 'an explicit paused position must not jump to another card');
});

test('rearranging during partial playback preserves code, counters, active timer, and progress', () => {
  const base = createPlaybackModel(changeset([edit('a-right.ts'), edit('z-left.ts'), edit('m-middle.ts')]));
  let state = transitionPlayback(base, initialPlaybackState(base), { type: 'play' });
  state = transitionPlayback(base, state, { type: 'tick' });
  state = transitionPlayback(base, state, { type: 'tick' });
  assert.equal(frameFor(base, state, '0:0').frame.code, 'AB');
  const timer = playbackTimerKey(state);
  const frame = frameFor(base, state, '0:0');
  const timeline = timelineFor(base, '0:0');
  const model = orderPlaybackModel(base, ['z-left.ts', 'm-middle.ts', 'a-right.ts']);
  assert.equal(playbackStateForOrder(model, playbackStateForModel(base, { model: base, state })), state);
  assert.equal(playbackTimerKey(state), timer);
  assert.equal(frameFor(model, state, '0:0'), frame);
  assert.equal(frameFor(model, state, '0:0').frame.added, 1);
  assert.equal(timelineFor(model, '0:0'), timeline);
  const paused = transitionPlayback(model, state, { type: 'pause' });
  assert.equal(playbackStateForOrder(model, paused), paused);
  assert.equal(frameFor(model, paused, '0:0'), frame);
  const done = finish(model, paused);
  assert.deepEqual([...done.completedKeys], ['0:0', '0:1', '0:2'], 'finish the current file, then use the new spatial order for pending files');
  assert.equal(frameFor(model, done, '0:0').frame.added, 2, 'already typed characters are not replayed');
});

test('completed and selected files keep their state when the canvas order changes', () => {
  const base = createPlaybackModel(changeset([edit('a-right.ts'), edit('z-left.ts')], [edit('a-right.ts', 'ABC', 'ABCD')]));
  const selected = transitionPlayback(base, initialPlaybackState(base), { type: 'select-history', id: 'a-right.ts' });
  const done = finish(base, selected);
  const model = orderPlaybackModel(base, ['z-left.ts', 'a-right.ts']);
  assert.equal(playbackStateForOrder(model, done), done);
  assert.equal(done.selectedFileId, 'a-right.ts');
  assert.deepEqual([...done.completedKeys], ['0:0', '1:0']);
  assert.equal(canPlaybackPlay(model, done), false);
  const cleared = transitionPlayback(model, done, { type: 'select-history', id: null });
  assert.deepEqual(pendingKeys(model, cleared), ['0:1']);
  assert.equal(transitionPlayback(model, cleared, { type: 'play' }).currentKey, '0:1');
});

test('a replacement source resets progress even when its spatial order uses the same file paths', () => {
  const previous = createPlaybackModel(changeset([edit('a-right.ts'), edit('z-left.ts')]));
  const done = finish(previous, initialPlaybackState(previous));
  const next = createPlaybackModel(changeset([edit('a-right.ts', 'X', 'XY'), edit('z-left.ts', 'Z', 'ZY')]));
  const arranged = orderPlaybackModel(next, ['z-left.ts', 'a-right.ts']);
  const reset = playbackStateForOrder(arranged, playbackStateForModel(next, { model: previous, state: done }));
  assert.equal(reset.status, 'idle');
  assert.equal(reset.positionKey, '0:1');
  assert.equal(reset.currentKey, null);
  assert.equal(reset.completedKeys.size, 0);
  assert.equal(reset.fileFrames.size, 0);
  assert.equal(frameFor(arranged, reset, '0:1').frame.code, 'Z');
});
