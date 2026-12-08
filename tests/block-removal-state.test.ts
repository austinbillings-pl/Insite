import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPlaybackModel, frameFor, initialPlaybackState, playbackTimerKey, PLAYBACK_DELAYS,
  timelineFor, transitionPlayback, type PlaybackModel, type PlaybackPhase, type PlaybackState,
} from '../src/lib/playback-state';
import type { Changeset, FileChange } from '../src/lib/types';

function modelFor(before: string, after: string, otherFiles: FileChange[] = []) {
  const value: Changeset = {
    version: 1, id: 'block-state', title: 'Grouped removal', commits: [{
      id: 'one', hash: '123', message: 'Remove lines', author: '', date: '',
      files: [{ path: 'a.ts', status: 'modified', before, after }, ...otherFiles],
    }],
  };
  return createPlaybackModel(value);
}

function play(model: PlaybackModel) {
  return transitionPlayback(model, initialPlaybackState(model), { type: 'play' });
}

function tick(model: PlaybackModel, state: PlaybackState) {
  return transitionPlayback(model, state, { type: 'tick' });
}

function until(model: PlaybackModel, initial: PlaybackState, phase: PlaybackPhase) {
  let state = initial;
  for (let count = 0; state.phase !== phase; count++) {
    assert.ok(count < 1000, `reaches ${phase}`);
    assert.equal(state.status, 'playing');
    state = tick(model, state);
  }
  return state;
}

test('a block is highlighted intact for a fixed interval, then removed with one complete byte/progress update', () => {
  const removed = 'one😀\r\n\r\ntwoé\r\n';
  const before = `keep\r\n${removed}tail\r\n`;
  const after = 'keep\r\ntail\r\n';
  const model = modelFor(before, after);
  let state = tick(model, play(model));
  assert.equal(state.phase, 'selection');
  assert.equal(PLAYBACK_DELAYS.selection, 500);
  const selected = frameFor(model, state, '0:0');
  assert.equal(selected.frame.code, before);
  assert.deepEqual(selected.frame.selection, { startLine: 2, endLine: 4 });
  assert.equal(selected.frame.caretColumn, undefined);
  assert.equal(selected.frame.added, 0);
  assert.equal(selected.frame.removed, 0);
  assert.equal(selected.characters, 0);
  assert.equal(state.completedKeys.size, 0);

  state = tick(model, state);
  const deleted = frameFor(model, state, '0:0');
  assert.equal(deleted.frame.code, after);
  assert.equal(deleted.frame.selection, undefined);
  assert.equal(deleted.frame.kind, undefined);
  assert.equal(deleted.frame.line, undefined);
  assert.equal(deleted.frame.removed, Buffer.byteLength(removed));
  assert.equal(deleted.frame.added, 0);
  assert.equal(deleted.characters, Array.from(removed).length);
  assert.equal(deleted.characters, timelineFor(model, '0:0').characters);
  assert.deepEqual([...state.completedKeys], ['0:0']);
  assert.equal(state.phase, 'hold');
  state = tick(model, state);
  assert.equal(state.status, 'finished');
  assert.equal(frameFor(model, state, '0:0').frame.removed, Buffer.byteLength(removed));
});

test('a block ending at EOF selects only its real lines, with or without a final line break', () => {
  for (const before of ['one😀\ntwoé', 'one😀\r\ntwoé\r\n', '\n\n']) {
    const model = modelFor(before, '');
    let state = tick(model, play(model));
    assert.deepEqual(frameFor(model, state, '0:0').frame.selection, { startLine: 1, endLine: 2 });
    state = tick(model, state);
    assert.equal(frameFor(model, state, '0:0').frame.code, '');
    assert.equal(frameFor(model, state, '0:0').frame.removed, Buffer.byteLength(before));
  }
});

test('pause, resume, and switching selected files preserve a pending block selection and timer identity', () => {
  const before = 'keep\none\ntwo\ntail\n';
  const model = modelFor(before, 'keep\ntail\n', [{ path: 'b.ts', status: 'modified', before: 'x', after: 'xy' }]);
  let state = tick(model, play(model));
  const selected = frameFor(model, state, '0:0');
  const timer = playbackTimerKey(state);
  state = transitionPlayback(model, state, { type: 'pause' });
  assert.equal(tick(model, state), state);
  assert.equal(frameFor(model, state, '0:0'), selected);
  state = transitionPlayback(model, state, { type: 'select-history', id: 'b.ts' });
  state = transitionPlayback(model, state, { type: 'select-history', id: 'a.ts' });
  assert.equal(state.phase, 'selection');
  assert.equal(playbackTimerKey(state), timer);
  assert.equal(frameFor(model, state, '0:0'), selected);
  state = transitionPlayback(model, state, { type: 'play' });
  assert.equal(state.phase, 'selection');
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, 'keep\ntail\n');
  assert.equal(frameFor(model, state, '0:1').frame.code, 'x');
});

test('start and end clear block selection and restore the actual file boundary states', () => {
  const before = 'top\none\ntwo\nbottom\n';
  const after = 'top\nbottom\n';
  const model = modelFor(before, after);
  const selected = tick(model, play(model));
  assert.equal(selected.phase, 'selection');
  const start = transitionPlayback(model, selected, { type: 'start' });
  assert.equal(start.status, 'idle');
  assert.equal(start.currentKey, null);
  assert.equal(start.fileFrames.size, 0);
  assert.equal(frameFor(model, start, '0:0').frame.code, before);
  assert.equal(frameFor(model, start, '0:0').frame.selection, undefined);
  const end = transitionPlayback(model, selected, { type: 'end' });
  assert.equal(end.status, 'finished');
  assert.equal(end.currentKey, null);
  assert.equal(end.fileFrames.size, 0);
  assert.equal(frameFor(model, end, '0:0').frame.code, after);
  assert.equal(frameFor(model, end, '0:0').frame.selection, undefined);
});

test('distant removals scroll before highlighting, then later edits return to normal typing', () => {
  const lines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}\n`);
  lines[1] = 'old\n';
  lines[90] = 'red\n';
  const changed = [...lines];
  changed[1] = 'new\n';
  changed[90] = 'blue\n';
  const removed = changed.splice(64, 5).join('');
  const model = modelFor(lines.join(''), changed.join(''));
  let state = until(model, play(model), 'scroll');
  const scrolling = frameFor(model, state, '0:0');
  assert.equal(state.viewportLine, 65);
  assert.equal(scrolling.frame.selection, undefined);
  assert.ok(scrolling.frame.code.includes(removed));
  state = tick(model, state);
  const selected = frameFor(model, state, '0:0');
  assert.equal(state.phase, 'selection');
  assert.deepEqual(selected.frame.selection, { startLine: 65, endLine: 69 });
  assert.equal(selected.frame.code, scrolling.frame.code);
  assert.equal(selected.frame.removed, scrolling.frame.removed);
  state = tick(model, state);
  const deleted = frameFor(model, state, '0:0');
  assert.equal(deleted.frame.code.includes(removed), false);
  assert.equal(deleted.frame.removed - selected.frame.removed, Buffer.byteLength(removed));
  assert.equal(deleted.frame.selection, undefined);
  state = tick(model, state);
  assert.equal(state.phase, 'scroll');
  assert.equal(state.viewportLine, 86);
  state = tick(model, state);
  assert.equal(state.phase, 'typing');
  state = tick(model, state);
  const typed = frameFor(model, state, '0:0');
  assert.equal(typed.frame.removed, deleted.frame.removed + 1);
  assert.equal(typed.frame.line, 86);
  state = until(model, state, 'hold');
  const final = frameFor(model, state, '0:0');
  assert.equal(final.frame.code, changed.join(''));
  assert.equal(final.characters, timelineFor(model, '0:0').characters);
});

test('separate blocks are selected and deleted separately using their current line numbers', () => {
  const model = modelFor('top\nA\nB\nmiddle\nC\nD\nbottom\n', 'top\nmiddle\nbottom\n');
  let state = tick(model, play(model));
  assert.deepEqual(frameFor(model, state, '0:0').frame.selection, { startLine: 2, endLine: 3 });
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, 'top\nmiddle\nC\nD\nbottom\n');
  assert.equal(frameFor(model, state, '0:0').frame.removed, 4);
  assert.equal(state.phase, 'line-hold');
  state = tick(model, state);
  assert.equal(state.phase, 'selection');
  assert.deepEqual(frameFor(model, state, '0:0').frame.selection, { startLine: 3, endLine: 4 });
  assert.equal(frameFor(model, state, '0:0').frame.removed, 4);
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, 'top\nmiddle\nbottom\n');
  assert.equal(frameFor(model, state, '0:0').frame.removed, 8);
  assert.equal(state.phase, 'hold');
});

test('replacement lines type normally before their surplus removed lines form a block', () => {
  const before = 'old\nextra-one\nextra-two\nkeep\n';
  const model = modelFor(before, 'new\nkeep\n');
  let state = tick(model, play(model));
  assert.equal(state.phase, 'typing');
  state = until(model, state, 'selection');
  const selected = frameFor(model, state, '0:0');
  assert.equal(selected.frame.code, 'new\nextra-one\nextra-two\nkeep\n');
  assert.equal(selected.frame.added, 3);
  assert.equal(selected.frame.removed, 3);
  assert.deepEqual(selected.frame.selection, { startLine: 2, endLine: 3 });
  state = tick(model, state);
  const final = frameFor(model, state, '0:0');
  assert.equal(final.frame.code, 'new\nkeep\n');
  assert.equal(final.frame.removed, 3 + Buffer.byteLength('extra-one\nextra-two\n'));
  assert.equal(final.characters, timelineFor(model, '0:0').characters);
});
