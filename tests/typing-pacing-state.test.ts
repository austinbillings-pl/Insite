import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPlaybackModel, frameFor, initialPlaybackState, playbackTimerKey, PLAYBACK_DELAYS,
  timelineFor, transitionPlayback, type PlaybackModel, type PlaybackState,
} from '../src/lib/playback-state';
import { getFileStats } from '../src/lib/playback';
import type { Changeset, FileChange } from '../src/lib/types';

function modelFor(before: string, after: string, otherFiles: FileChange[] = []) {
  const value: Changeset = {
    version: 1, id: 'typing-pacing', title: 'Typing pacing', commits: [{
      id: 'one', hash: '123', message: 'Edit code', author: '', date: '',
      files: [{ path: 'a.ts', status: 'modified', before, after }, ...otherFiles],
    }],
  };
  return createPlaybackModel(value);
}

function tick(model: PlaybackModel, state: PlaybackState) {
  return transitionPlayback(model, state, { type: 'tick' });
}

function afterLead(model: PlaybackModel) {
  return tick(model, transitionPlayback(model, initialPlaybackState(model), { type: 'play' }));
}

function complete(model: PlaybackModel, initial: PlaybackState) {
  let state = initial;
  for (let count = 0; !state.completedKeys.has('0:0'); count++) {
    assert.ok(count < 500, 'the small fixture finishes');
    state = tick(model, state);
  }
  const saved = frameFor(model, state, '0:0');
  const file = model.byKey.get('0:0')!.file;
  assert.equal(saved.frame.code, file.after);
  assert.deepEqual({ added: saved.frame.added, removed: saved.frame.removed }, getFileStats(file));
  assert.equal(saved.characters, timelineFor(model, '0:0').characters);
  return state;
}

test('leading indentation appears in full before the first typed letter without punctuation pauses', () => {
  const indentation = ' \t  ';
  const model = modelFor('', indentation + 'alpha');
  let state = afterLead(model);
  const indented = frameFor(model, state, '0:0');
  assert.equal(state.phase, 'typing');
  assert.equal(indented.frame.code, indentation);
  assert.equal(indented.frame.added, Buffer.byteLength(indentation));
  assert.equal(indented.characters, indentation.length);
  assert.equal(indented.frame.caretColumn, undefined);
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, indentation + 'a');
  complete(model, state);
});

test('inserted indented lines open above untouched code before their text is typed', () => {
  const model = modelFor('keep\n', '  x;\nkeep\n');
  let state = afterLead(model);
  assert.equal(frameFor(model, state, '0:0').frame.code, 'keep\n');
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, '  \nkeep\n');
  assert.equal(frameFor(model, state, '0:0').frame.added, 3);
  assert.equal(state.phase, 'typing');
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, '  x\nkeep\n');
  assert.equal(state.phase, 'boundary');
  complete(model, state);
});

test('indentation-only changes finish after the camera lead and removed indentation vanishes with the last visible character', () => {
  const reindented = modelFor('\t  alpha();\r\n', '    alpha();\r\n');
  const changed = afterLead(reindented);
  assert.equal(changed.phase, 'hold');
  assert.equal(changed.completedKeys.has('0:0'), true);
  complete(reindented, changed);

  const removed = modelFor(' \t  x\nkeep\n', 'keep\n');
  let state = afterLead(removed);
  assert.equal(frameFor(removed, state, '0:0').frame.code, ' \t  x\nkeep\n');
  state = tick(removed, state);
  assert.equal(frameFor(removed, state, '0:0').frame.code, '\nkeep\n');
  assert.equal(frameFor(removed, state, '0:0').frame.removed, 5);
  assert.equal(state.phase, 'typing', 'the remaining newline does not get a punctuation delay');
  complete(removed, state);
});

test('each typed word separator and punctuation character waits 100 ms before its normal typing step', () => {
  const after = 'alpha beta("x");';
  const model = modelFor('', after);
  let state = afterLead(model);
  const boundaries: string[] = [];
  assert.equal(PLAYBACK_DELAYS.boundary, 100);
  for (let count = 0; !state.completedKeys.has('0:0'); count++) {
    assert.ok(count < 100);
    if (state.phase !== 'boundary') { state = tick(model, state); continue; }
    const before = frameFor(model, state, '0:0');
    const character = after[before.frame.code.length];
    boundaries.push(character);
    state = tick(model, state);
    assert.equal(state.phase, 'typing');
    assert.deepEqual(frameFor(model, state, '0:0').frame, before.frame, 'the fixed pause does not type or count the character');
    state = tick(model, state);
    assert.equal(frameFor(model, state, '0:0').frame.code, before.frame.code + character);
  }
  assert.deepEqual(boundaries, [' ', '(', '"', '"', ')', ';']);
  complete(model, state);
});

test('Unicode identifiers and line endings keep normal typing while interior tabs get a boundary pause', () => {
  const word = 'δé\u0301١_$2\r\n';
  const model = modelFor('', word);
  let state = afterLead(model);
  while (!state.completedKeys.has('0:0')) {
    assert.notEqual(state.phase, 'boundary');
    state = tick(model, state);
  }
  complete(model, state);

  const tabbed = modelFor('', 'alpha\tbeta');
  state = afterLead(tabbed);
  let pauses = 0;
  while (!state.completedKeys.has('0:0')) {
    if (state.phase === 'boundary') {
      pauses++;
      assert.equal(frameFor(tabbed, state, '0:0').frame.code, 'alpha');
    }
    state = tick(tabbed, state);
  }
  assert.equal(pauses, 1);
  complete(tabbed, state);
});

test('pausing and switching histories preserve the pending boundary and never repeat its completed delay', () => {
  const model = modelFor('a', 'a b', [{ path: 'b.ts', status: 'modified', before: 'x', after: 'xy' }]);
  let state = afterLead(model);
  assert.equal(state.phase, 'boundary');
  const saved = frameFor(model, state, '0:0');
  const key = playbackTimerKey(state);
  state = transitionPlayback(model, state, { type: 'pause' });
  assert.equal(tick(model, state), state);
  state = transitionPlayback(model, state, { type: 'select-history', id: 'b.ts' });
  state = transitionPlayback(model, state, { type: 'select-history', id: 'a.ts' });
  assert.equal(state.phase, 'boundary');
  assert.equal(playbackTimerKey(state), key);
  assert.equal(frameFor(model, state, '0:0'), saved);
  state = transitionPlayback(model, state, { type: 'play' });
  state = tick(model, state);
  assert.equal(state.phase, 'typing');
  state = transitionPlayback(model, state, { type: 'pause' });
  state = transitionPlayback(model, state, { type: 'play' });
  assert.equal(state.phase, 'typing', 'resuming does not restart a finished boundary pause');
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, 'a ');
  complete(model, state);
});

test('punctuation within a compact operation receives one boundary pause per expanded character', () => {
  const prefix = 'a'.repeat(17000);
  const model = modelFor('', prefix + ';)');
  const { timeline } = timelineFor(model, '0:0');
  const cursor = timeline.operations.length - 1;
  assert.equal(timeline.operations[cursor].text, ';)');
  const saved = { frame: { code: prefix, added: prefix.length, removed: 0 }, cursor, offset: 0, characters: prefix.length, phase: 'line-hold' as const };
  let state: PlaybackState = {
    ...initialPlaybackState(model), currentKey: '0:0', positionKey: '0:0', status: 'playing', phase: 'line-hold',
    leadDone: new Set(['0:0']), fileFrames: new Map([['0:0', saved]]),
  };
  state = tick(model, state);
  for (const suffix of [';', ';)']) {
    assert.equal(state.phase, 'boundary');
    state = tick(model, state);
    assert.equal(state.phase, 'typing');
    state = tick(model, state);
    assert.equal(frameFor(model, state, '0:0').frame.code, prefix + suffix);
  }
  complete(model, state);
});

test('block removals keep their selection phase and later indented code uses instant whitespace plus typed punctuation', () => {
  const model = modelFor('head\nremoveA\nremoveB\nkeep\n', 'head\nkeep\n  new();\n');
  let state = afterLead(model);
  assert.equal(state.phase, 'selection');
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, 'head\nkeep\n');
  assert.equal(state.phase, 'line-hold');
  state = tick(model, state);
  assert.equal(frameFor(model, state, '0:0').frame.code, 'head\nkeep\n  ');
  assert.equal(state.phase, 'typing');
  complete(model, state);

  const crlf = modelFor('\t old(é)\r\n', '  next("é");\r\n');
  complete(crlf, afterLead(crlf));
});
