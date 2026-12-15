import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canPlaybackPlay, createPlaybackModel, frameFor, initialPlaybackState, pendingKeys, playbackStateForModel,
  transitionPlayback, type PlaybackModel, type PlaybackState,
} from '../src/lib/playback-state';
import { buildTimeline, getCharacterOperation, getOperationDelay } from '../src/lib/playback';
import type { Changeset } from '../src/lib/types';

const changeset: Changeset = {
  version: 1, id: 'selection', title: 'Selection', commits: [
    { id: 'one', hash: '123', message: 'First', author: 'Author', date: '', files: [
      { path: 'a.ts', before: 'A', after: 'ABCD', status: 'modified' },
      { path: 'b.ts', before: 'X', after: 'XY', status: 'modified' },
    ] },
    { id: 'two', hash: '456', message: 'Second', author: 'Author', date: '', files: [
      { path: 'a.ts', before: 'ABCD', after: 'ABCDE', status: 'modified' },
    ] },
  ],
};

function runQueue(model: PlaybackModel, initial: PlaybackState): PlaybackState {
  let state = transitionPlayback(model, initial, { type: 'play' });
  for (let ticks = 0; state.status === 'playing'; ticks++) {
    assert.ok(ticks < 100, 'queue terminates');
    state = transitionPlayback(model, state, { type: 'tick' });
  }
  return state;
}

test('start and end show actual before/after states and clear file selection', () => {
  const model = createPlaybackModel(changeset);
  const start = initialPlaybackState(model);
  assert.equal(start.status, 'idle');
  assert.equal(start.currentKey, null);
  assert.equal(frameFor(model, start, '0:0').frame.code, 'A');
  assert.equal(canPlaybackPlay(model, start), true);
  const selected = transitionPlayback(model, start, { type: 'select-history', id: 'a.ts' });
  const end = transitionPlayback(model, selected, { type: 'end' });
  assert.equal(end.status, 'finished');
  assert.equal(end.selectedFileId, null);
  assert.equal(end.currentKey, null);
  assert.equal(frameFor(model, end, '1:0').frame.code, 'ABCDE');
  assert.equal(frameFor(model, end, '0:1').frame.code, 'XY');
  assert.equal(canPlaybackPlay(model, end), false);
  const reset = transitionPlayback(model, end, { type: 'start' });
  assert.equal(reset.completedKeys.size, 0);
  assert.equal(reset.fileFrames.size, 0);
  assert.equal(reset.selectedFileId, null);
  assert.equal(frameFor(model, reset, '0:0').frame.code, 'A');
});

test('selected playback follows only that file through later commits', () => {
  const model = createPlaybackModel(changeset);
  const selected = transitionPlayback(model, initialPlaybackState(model), { type: 'select-history', id: 'a.ts' });
  const done = runQueue(model, selected);
  assert.equal(done.status, 'paused');
  assert.equal(done.currentKey, null);
  assert.equal(done.selectedFileId, 'a.ts');
  assert.deepEqual([...done.completedKeys], ['0:0', '1:0']);
  assert.equal(frameFor(model, done, '1:0').frame.code, 'ABCDE');
  assert.equal(frameFor(model, done, '0:1').frame.code, 'X');
  assert.equal(canPlaybackPlay(model, done), false);
  assert.equal(transitionPlayback(model, done, { type: 'play' }).currentKey, null);
});

test('switching selected files preserves partial code and counters', () => {
  const model = createPlaybackModel(changeset);
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'select-history', id: 'a.ts' });
  state = transitionPlayback(model, state, { type: 'play' });
  state = transitionPlayback(model, state, { type: 'tick' }); // camera lead-in
  state = transitionPlayback(model, state, { type: 'tick' }); // type B
  const partial = frameFor(model, state, '0:0');
  assert.equal(partial.frame.code, 'AB');
  assert.equal(partial.frame.added, 1);
  state = transitionPlayback(model, state, { type: 'select-history', id: 'b.ts' });
  state = runQueue(model, state);
  assert.equal(frameFor(model, state, '0:0'), partial);
  assert.equal(state.completedKeys.has('0:0'), false);
  state = transitionPlayback(model, state, { type: 'select-history', id: 'a.ts' });
  assert.equal(state.currentKey, '0:0');
  assert.equal(state.phase, 'typing', 'resuming a selected file does not repeat the camera delay');
  assert.equal(frameFor(model, state, '0:0').frame.code, 'AB');
  state = runQueue(model, state);
  assert.equal(frameFor(model, state, '1:0').frame.code, 'ABCDE');
  assert.equal(frameFor(model, state, '0:0').frame.added, 3);
});

test('deselecting resumes the remaining global queue without replaying completed files', () => {
  const model = createPlaybackModel(changeset);
  let state = runQueue(model, transitionPlayback(model, initialPlaybackState(model), { type: 'select-history', id: 'a.ts' }));
  state = transitionPlayback(model, state, { type: 'select-history', id: null });
  assert.deepEqual(pendingKeys(model, state), ['0:1']);
  const original = state.fileFrames.get('0:0');
  state = runQueue(model, state);
  assert.equal(state.status, 'finished');
  assert.equal(state.currentKey, null);
  assert.equal(state.completedKeys.size, 3);
  assert.equal(state.fileFrames.get('0:0'), original);
  assert.equal(canPlaybackPlay(model, state), false);
});

test('clicking a completed selected file disables play without rewinding', () => {
  const model = createPlaybackModel(changeset);
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'end' });
  state = transitionPlayback(model, state, { type: 'select-history', id: 'a.ts' });
  assert.equal(state.positionKey, '1:0');
  assert.equal(state.currentKey, null);
  assert.equal(state.selectedFileId, 'a.ts');
  assert.equal(frameFor(model, state, '1:0').frame.code, 'ABCDE');
  assert.equal(canPlaybackPlay(model, state), false);
  assert.equal(state.completedKeys.size, 3);
});

test('sidebar seeking explicitly restores the timeline before its target and clears selection', () => {
  const model = createPlaybackModel(changeset);
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'end' });
  state = transitionPlayback(model, state, { type: 'select-history', id: 'b.ts' });
  state = transitionPlayback(model, state, { type: 'seek', key: '0:1' });
  assert.equal(state.selectedFileId, null);
  assert.equal(state.currentKey, '0:1');
  assert.deepEqual([...state.completedKeys], ['0:0']);
  assert.equal(frameFor(model, state, '0:1').frame.code, 'X');
  assert.equal(state.fileFrames.size, 0);
});

test('pause freezes a partial step and completed selected holds can stop cleanly', () => {
  const model = createPlaybackModel(changeset);
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'select-history', id: 'b.ts' });
  state = transitionPlayback(model, state, { type: 'play' });
  state = transitionPlayback(model, state, { type: 'tick' });
  const paused = transitionPlayback(model, state, { type: 'pause' });
  assert.equal(transitionPlayback(model, paused, { type: 'tick' }), paused);
  state = transitionPlayback(model, paused, { type: 'play' });
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(state.phase, 'hold');
  assert.equal(state.completedKeys.has('0:1'), true);
  state = transitionPlayback(model, state, { type: 'pause' });
  assert.equal(state.currentKey, null);
  assert.equal(canPlaybackPlay(model, state), false);
});

test('typing speed is clamped to 1–200 Unicode characters per second', () => {
  assert.equal(getOperationDelay({ text: 'x' }, 1), 1000);
  assert.equal(getOperationDelay({ text: '😀' }, 25), 40);
  assert.equal(getOperationDelay({ text: '😀' }, 40), 25);
  assert.equal(getOperationDelay({ text: '😀é' }, 10), 200);
  assert.equal(getOperationDelay({ text: 'x' }, 0), 1000);
  assert.equal(getOperationDelay({ text: '😀' }, 100), 10);
  assert.equal(getOperationDelay({ text: 'x' }, 200), 5);
  assert.equal(getOperationDelay({ text: 'x' }, 201), 5);
  assert.equal(getOperationDelay({ text: 'x' }, NaN), 1000 / 12);
});

test('large compact bursts can still play exactly one Unicode character at a time', () => {
  const timeline = buildTimeline({ before: '😀'.repeat(20000), after: 'é'.repeat(20000) });
  const burst = timeline.operations.find(operation => Array.from(operation.text).length > 1)!;
  assert.ok(burst);
  const first = getCharacterOperation(burst, 0)!;
  const second = getCharacterOperation(burst, 1)!;
  assert.equal(Array.from(first.text).length, 1);
  assert.equal(first.text, '😀');
  assert.equal(first.bytes, 4);
  assert.equal(first.index - second.index, 2, 'backspacing proceeds from the end of a burst');
  assert.equal(getOperationDelay(first, 1), 1000);
});

test('switching changesets during partial playback never exposes old progress to the new model', () => {
  const previousModel = createPlaybackModel({
    ...changeset,
    commits: [{ ...changeset.commits[0], files: [changeset.commits[0].files[0], { path: 'b.ts', before: 'X', after: 'X123456', status: 'modified' }] }],
  });
  let previous = transitionPlayback(previousModel, initialPlaybackState(previousModel), { type: 'seek', key: '0:1' });
  previous = transitionPlayback(previousModel, previous, { type: 'play' });
  previous = transitionPlayback(previousModel, previous, { type: 'tick' });
  previous = transitionPlayback(previousModel, previous, { type: 'tick' });
  assert.equal(previous.fileFrames.has('0:1'), true);
  assert.equal(previous.completedKeys.has('0:1'), false, 'the replaced file still has pending characters');
  assert.equal(previous.fileFrames.get('0:1')!.frame.code, 'X1');
  const nextModel = createPlaybackModel({
    ...changeset, id: 'replacement', commits: [{
      ...changeset.commits[0], files: [{ path: 'fresh.ts', before: 'fresh', after: 'new', status: 'modified' }],
    }],
  });
  assert.equal(nextModel.byKey.has('0:1'), false);
  const stored = { model: previousModel, state: previous };
  const next = playbackStateForModel(nextModel, stored);
  assert.equal(next.status, 'idle');
  assert.equal(next.currentKey, null);
  assert.equal(next.positionKey, '0:0');
  assert.equal(next.fileFrames.size, 0);
  assert.equal(next.completedKeys.size, 0);
  assert.equal(next.selectedFileId, null);
  assert.equal(frameFor(nextModel, next, '0:0').frame.code, 'fresh');
  assert.equal(playbackStateForModel(previousModel, stored), previous, 'the same model preserves its exact progress');
});
