import assert from 'node:assert/strict';
import test from 'node:test';
import { getCharacterOperation, getFileStats } from '../src/lib/playback';
import {
  createPlaybackModel, frameFor, initialPlaybackState, playbackTimerKey, playbackTypingSpeedFactor,
  PLAYBACK_DELAYS, SYMBOL_TYPING_SPEED_FACTOR, timelineFor, transitionPlayback,
  type PlaybackModel, type PlaybackState,
} from '../src/lib/playback-state';
import type { Changeset, FileChange } from '../src/lib/types';

function modelFor(before: string, after: string, path = 'example.ts', otherFiles: FileChange[] = []) {
  const value: Changeset = {
    version: 1, id: 'symbol-speed', title: 'Symbol speed', commits: [{
      id: 'one', hash: '123', message: 'Edit code', author: '', date: '',
      files: [{ path, before, after, status: 'modified' }, ...otherFiles],
    }],
  };
  return createPlaybackModel(value);
}

function currentStep(model: PlaybackModel, state: PlaybackState) {
  if (!state.currentKey) return undefined;
  const saved = frameFor(model, state, state.currentKey);
  const operation = timelineFor(model, state.currentKey).timeline.operations[saved.cursor];
  return operation && getCharacterOperation(operation, saved.offset);
}

function complete(model: PlaybackModel, initial = transitionPlayback(model, initialPlaybackState(model), { type: 'play' })) {
  let state = initial;
  const steps: { text: string; index: number; kind: string; factor: number }[] = [];
  for (let count = 0; !state.completedKeys.has('0:0'); count++) {
    assert.ok(count < 5000, 'the small code fixture completes');
    if (state.phase === 'typing') {
      const step = currentStep(model, state)!;
      steps.push({ text: step.text, index: step.index, kind: step.kind, factor: playbackTypingSpeedFactor(model, state) });
    } else assert.equal(playbackTypingSpeedFactor(model, state), 1, `${state.phase} does not scale fixed delays`);
    state = transitionPlayback(model, state, { type: 'tick' });
  }
  const saved = frameFor(model, state, '0:0');
  const file = model.byKey.get('0:0')!.file;
  assert.equal(saved.frame.code, file.after);
  assert.deepEqual({ added: saved.frame.added, removed: saved.frame.removed }, getFileStats(file));
  assert.equal(saved.characters, timelineFor(model, '0:0').characters);
  return { steps, state };
}

function expectWord(steps: ReturnType<typeof complete>['steps'], code: string, word: string, factor: number, from = 0) {
  const start = code.indexOf(word, from);
  assert.ok(start >= 0, `fixture includes ${word}`);
  const typed = steps.filter(step => step.kind === 'add' && step.index >= start && step.index < start + word.length);
  assert.equal(typed.map(step => step.text).join(''), word, `${word} is typed in full`);
  assert.ok(typed.every(step => step.factor === factor), `${word} uses factor ${factor}`);
  return start + word.length;
}

test('custom function, variable, and type names use 80% speed while built-ins and keywords retain normal speed', () => {
  const after = 'type Result = { total: number };\nfunction calculateTotal(inputValue: number): Result {\n  const runningTotal = Math.max(inputValue, 2);\n  console.log(JSON.stringify("calculateTotal"));\n  return { total: runningTotal };\n}\n';
  const model = modelFor('', after);
  const { steps } = complete(model);
  assert.equal(SYMBOL_TYPING_SPEED_FACTOR, 0.8);
  for (const name of ['Result', 'calculateTotal', 'inputValue', 'runningTotal']) expectWord(steps, after, name, 0.8);
  for (const name of ['type', 'function', 'number', 'const', 'Math', 'max', 'console', 'log', 'JSON', 'stringify', 'return']) expectWord(steps, after, name, 1);
  assert.equal(100 * SYMBOL_TYPING_SPEED_FACTOR, 80);
  assert.equal(1 * SYMBOL_TYPING_SPEED_FACTOR, 0.8, 'a selected speed of one can slow below one');
});

test('comments, string contents, and numbers are not treated as code symbols', () => {
  const after = '// customValue is not code here\nconst customValue = "customValue";\nconst amount = 12345;\n';
  const { steps } = complete(modelFor('', after));
  expectWord(steps, after, 'customValue', 1);
  const declaration = after.indexOf('const customValue');
  const declarationEnd = expectWord(steps, after, 'customValue', 0.8, declaration);
  expectWord(steps, after, 'customValue', 1, declarationEnd);
  expectWord(steps, after, '12345', 1);
  const plain = complete(modelFor('', after, 'notes.md'));
  assert.ok(plain.steps.every(step => step.factor === 1), 'unsupported prose files retain the configured speed');
});

test('Python custom names slow while language keywords and common built-ins stay at the selected rate', () => {
  const after = 'def render_report(records):\n    total_count = len(records)\n    print(str(total_count))\n    return total_count\n';
  const { steps } = complete(modelFor('', after, 'report.py'));
  for (const name of ['render_report', 'records', 'total_count']) expectWord(steps, after, name, 0.8);
  for (const name of ['def', 'len', 'print', 'str', 'return']) expectWord(steps, after, name, 1);
});

test('partial identifier renames and earlier removed lines use final-file positions without slowing backspacing', () => {
  const before = 'const obsolete = oldValue;\nconst anchor = 1;\nconst oldCustomer = leftValue;\n';
  const after = 'const anchor = 1;\nconst newCustomer = rightValue;\n';
  const { steps } = complete(modelFor(before, after));
  const nameStart = after.indexOf('newCustomer');
  const valueStart = after.indexOf('rightValue');
  const custom = steps.filter(step => step.kind === 'add' && (step.index >= nameStart && step.index < nameStart + 'newCustomer'.length
    || step.index >= valueStart && step.index < valueStart + 'rightValue'.length));
  assert.ok(custom.length > 0);
  assert.ok(custom.every(step => step.factor === 0.8));
  assert.ok(steps.filter(step => step.kind === 'remove').every(step => step.factor === 1));
  assert.ok(steps.filter(step => step.kind === 'add' && /[;= \r\n]/.test(step.text)).every(step => step.factor === 1));
});

test('opening a line above existing code stays normal speed while its new identifier slows', () => {
  const after = '  customName();\nkeep();\n';
  const { steps } = complete(modelFor('keep();\n', after));
  assert.equal(steps[0].text, '\n');
  assert.equal(steps[0].factor, 1, 'an inserted newline can share the final identifier position without being a symbol');
  expectWord(steps, after, 'customName', 0.8);
  assert.ok(steps.filter(step => /[();\r\n]/.test(step.text)).every(step => step.factor === 1));
  assert.equal(PLAYBACK_DELAYS.boundary, 100, 'punctuation keeps its existing fixed pause');

  const removed = modelFor('head\nremoveA\nremoveB\nkeep\n', 'head\nkeep\n  nextName();\n');
  const deletion = transitionPlayback(removed, transitionPlayback(removed, initialPlaybackState(removed), { type: 'play' }), { type: 'tick' });
  assert.equal(deletion.phase, 'selection');
  assert.equal(playbackTypingSpeedFactor(removed, deletion), 1);
  complete(removed, deletion);
});

test('compact additions and non-BMP text preserve Unicode offsets for identifier speed', () => {
  const padding = ('/* ' + '😀'.repeat(200) + ' */\n').repeat(45);
  const after = padding + 'const 𝒜value = otherValue;\n';
  const model = modelFor('', after);
  const cached = timelineFor(model, '0:0');
  assert.ok(cached.timeline.operations.some(operation => Array.from(operation.text).length > 1));
  assert.equal(timelineFor(model, '0:0'), cached, 'the syntax ranges share the lazily cached timeline');
  for (const [text, factor] of [['const', 1], ['𝒜value', 0.8], ['otherValue', 0.8]] as const) {
    const start = after.indexOf(text);
    let relative = 0;
    for (const character of Array.from(text)) {
      const position = start + relative;
      const cursor = cached.timeline.operations.findIndex(operation => operation.kind === 'add' && !operation.instant && position >= operation.index && position < operation.index + operation.text.length);
      assert.ok(cursor >= 0);
      const operation = cached.timeline.operations[cursor];
      const offset = Array.from(operation.text.slice(0, position - operation.index)).length;
      const state: PlaybackState = {
        ...initialPlaybackState(model), currentKey: '0:0', positionKey: '0:0', status: 'playing', phase: 'typing',
        fileFrames: new Map([['0:0', { frame: { code: after.slice(0, position), added: Buffer.byteLength(after.slice(0, position)), removed: 0 }, cursor, offset, characters: Array.from(after.slice(0, position)).length, phase: 'typing' }]]),
      };
      assert.equal(currentStep(model, state)!.text, character);
      assert.equal(playbackTypingSpeedFactor(model, state), factor, `${text}: ${character}`);
      relative += character.length;
    }
  }
});

test('pause and history switching preserve the pending symbol speed and character', () => {
  const after = 'const customName = value;';
  const model = modelFor('', after, 'example.ts', [{ path: 'other.ts', before: 'x', after: 'xy', status: 'modified' }]);
  let state = transitionPlayback(model, initialPlaybackState(model), { type: 'play' });
  const target = after.indexOf('customName') + 1;
  for (let count = 0; state.phase !== 'typing' || currentStep(model, state)?.index !== target; count++) {
    assert.ok(count < 100);
    state = transitionPlayback(model, state, { type: 'tick' });
  }
  const saved = frameFor(model, state, '0:0');
  const timer = playbackTimerKey(state);
  assert.equal(playbackTypingSpeedFactor(model, state), 0.8);
  state = transitionPlayback(model, state, { type: 'pause' });
  assert.equal(playbackTypingSpeedFactor(model, state), 0.8);
  state = transitionPlayback(model, state, { type: 'select-history', id: 'other.ts' });
  state = transitionPlayback(model, state, { type: 'select-history', id: 'example.ts' });
  assert.equal(frameFor(model, state, '0:0'), saved);
  assert.equal(playbackTimerKey(state), timer);
  assert.equal(playbackTypingSpeedFactor(model, state), 0.8);
  state = transitionPlayback(model, state, { type: 'play' });
  assert.equal(playbackTypingSpeedFactor(model, state), 0.8);
  complete(model, state);
});
