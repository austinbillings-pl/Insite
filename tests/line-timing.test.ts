import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTimeline, getCharacterOperation } from '../src/lib/playback';
import {
  createPlaybackModel, frameFor, initialPlaybackState, playbackTimerKey, PLAYBACK_DELAYS,
  transitionPlayback, type PlaybackModel, type PlaybackPhase, type PlaybackState,
} from '../src/lib/playback-state';
import type { Changeset, FileChange } from '../src/lib/types';

function modelFor(before: string, after: string, otherFiles: FileChange[] = []) {
  const changeset: Changeset = {
    version: 1, id: 'lines', title: 'Lines', commits: [{
      id: 'one', hash: '123', message: 'Edit lines', author: '', date: '',
      files: [{ path: 'a.ts', status: 'modified', before, after }, ...otherFiles],
    }],
  };
  return createPlaybackModel(changeset);
}

function until(model: PlaybackModel, initial: PlaybackState, phase: PlaybackPhase): PlaybackState {
  let state = initial;
  for (let tick = 0; state.phase !== phase; tick++) {
    assert.ok(tick < 1000, `reaches ${phase}`);
    state = transitionPlayback(model, state, { type: 'tick' });
  }
  return state;
}

test('each complete line pauses once after replacement, before touching the next line', () => {
  const model = modelFor('red\nold\n', 'blue\nnew\n');
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'play' });
  state = until(model, state, 'line-hold');
  const first = frameFor(model, state, '0:0');
  assert.equal(first.frame.code, 'blue\nold\n');
  assert.equal(first.frame.added, 4);
  assert.equal(first.frame.removed, 3);
  assert.equal(first.phase, 'line-hold');
  assert.equal(state.completedKeys.size, 0);
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(state.phase, 'typing');
  assert.equal(frameFor(model, state, '0:0').frame, first.frame, 'the line pause does not perform the next edit');
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(frameFor(model, state, '0:0').frame.code, 'blue\nol\n');
  state = until(model, state, 'hold');
  assert.equal(frameFor(model, state, '0:0').frame.code, 'blue\nnew\n');
  assert.equal(state.completedKeys.has('0:0'), true, 'the final line uses the existing file hold');
});

test('line holds, scroll preparation, and file holds have fixed durations', () => {
  assert.equal(PLAYBACK_DELAYS['line-hold'], 500);
  assert.equal(PLAYBACK_DELAYS.scroll, 450);
  assert.equal(PLAYBACK_DELAYS.hold, 3000);
});

test('inserted line breaks, CRLF endings, and replacement backspaces do not add extra line pauses', () => {
  for (const [before, after, count] of [
    ['keep\n', 'new\nkeep\n', 1],
    ['keep\r\n', 'new\r\nkeep\r\n', 1],
    ['old\r\nkeep\r\n', 'new\r\nkeep\r\n', 1],
    ['old\r\nkeep\r\n', 'keep\r\n', 1],
    ['keep\n', '\nnew\nkeep\n', 2],
  ] as const) {
    const timeline = buildTimeline({ before, after });
    assert.equal(timeline.operations.filter(operation => operation.lineEnd).length, count);
    let boundaries = 0;
    for (const operation of timeline.operations) {
      for (const [offset] of Array.from(operation.text).entries()) {
        if (getCharacterOperation(operation, offset)!.lineEnd) boundaries++;
      }
    }
    assert.equal(boundaries, count);
  }
});

test('a compact burst ends its line only after its last Unicode character', () => {
  const timeline = buildTimeline({ before: 'keep\n', after: '😀'.repeat(18000) + '\nkeep\n' });
  const last = timeline.operations.at(-1)!;
  const characters = Array.from(last.text);
  assert.ok(characters.length > 1);
  assert.equal(last.lineEnd, true);
  assert.equal(getCharacterOperation(last, 0)!.lineEnd, false);
  assert.equal(getCharacterOperation(last, characters.length - 1)!.lineEnd, true);
  assert.equal(timeline.operations.filter(operation => operation.lineEnd).length, 1);
});

test('distant changes prepare the next viewport before typing, without changing code or counters', () => {
  const before = Array.from({ length: 90 }, (_, index) => `line ${index + 1}\n`);
  before[1] = 'old\n';
  before[64] = 'old\n';
  const after = [...before];
  after[1] = 'new\n';
  after[64] = 'new\n';
  const model = modelFor(before.join(''), after.join(''));
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'play' });
  assert.equal(state.viewportLine, 2, 'the initial camera lead targets the first change');
  state = until(model, state, 'line-hold');
  const first = frameFor(model, state, '0:0').frame;
  assert.equal(state.viewportLine, 2);
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(state.phase, 'scroll');
  assert.equal(state.viewportLine, 65);
  assert.equal(frameFor(model, state, '0:0').frame, first);
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(state.phase, 'typing');
  assert.equal(frameFor(model, state, '0:0').frame, first, 'scroll preparation leaves the file untouched');
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(frameFor(model, state, '0:0').frame.removed, first.removed + 1);
  assert.equal(frameFor(model, state, '0:0').frame.line, 65);
});

test('pausing and switching file selection preserve a pending line hold and timer identity', () => {
  const model = modelFor('red\nold\n', 'blue\nnew\n', [{ path: 'b.ts', status: 'modified', before: 'x', after: 'xy' }]);
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'select-history', id: 'a.ts' });
  state = transitionPlayback(model, state, { type: 'play' });
  state = until(model, state, 'line-hold');
  const first = frameFor(model, state, '0:0');
  const key = playbackTimerKey(state);
  state = transitionPlayback(model, state, { type: 'pause' });
  assert.equal(transitionPlayback(model, state, { type: 'tick' }), state);
  state = transitionPlayback(model, state, { type: 'select-history', id: 'b.ts' });
  state = transitionPlayback(model, state, { type: 'select-history', id: 'a.ts' });
  assert.equal(state.phase, 'line-hold');
  assert.equal(playbackTimerKey(state), key);
  assert.equal(frameFor(model, state, '0:0'), first);
  state = transitionPlayback(model, state, { type: 'play' });
  assert.equal(state.phase, 'line-hold');
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(state.phase, 'typing');
  assert.equal(frameFor(model, state, '0:0').frame, first.frame);
});

test('deletions pause after their line ending, rather than between backspaces', () => {
  const model = modelFor('delete\nkeep\nremove\n', 'keep\n');
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'play' });
  state = until(model, state, 'line-hold');
  const first = frameFor(model, state, '0:0').frame;
  assert.equal(first.code, 'keep\nremove\n');
  assert.equal(first.removed, 7);
  state = transitionPlayback(model, state, { type: 'tick' });
  assert.equal(state.phase, 'typing');
  assert.equal(state.viewportLine, 2);
  assert.equal(frameFor(model, state, '0:0').frame, first);
});
