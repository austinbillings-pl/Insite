import assert from 'node:assert/strict';
import test from 'node:test';
import { getCharacterOperation, type EditOperation } from '../src/lib/playback';
import { BOUNDARY_PAUSE_MS, getTypingBoundaryDelay, isTypingBoundary } from '../src/lib/typing-timing';

const step = (text: string, extra: Partial<EditOperation> = {}) => ({ kind: 'add' as const, text, ...extra });

test('typed spaces and punctuation each pause for 100 ms before appearing', () => {
  assert.equal(BOUNDARY_PAUSE_MS, 100);
  for (const character of [' ', '\t', ';', '(', ')', '"', "'", '`', '{', '}', '[', ']', ',', ':', '.', '+', '-', '*', '/', '=', '!', '?', '&', '|', '%', '#', '@', '<', '>', '\\']) {
    assert.equal(isTypingBoundary(step(character)), true, JSON.stringify(character));
    assert.equal(getTypingBoundaryDelay(step(character)), 100, JSON.stringify(character));
  }
});

test('identifier characters and Unicode word characters do not add a boundary pause', () => {
  for (const character of ['a', 'Z', '0', '9', '_', '$', 'é', '字', 'ش', '٣', '\u0301']) {
    assert.equal(isTypingBoundary(step(character)), false, character);
    assert.equal(getTypingBoundaryDelay(step(character)), 0, character);
  }
  for (const character of ['“', '”', '—', '，', '😀']) {
    assert.equal(getTypingBoundaryDelay(step(character)), 100, character);
  }
});

test('backspacing, instant indentation, block edits, and line breaks add no boundary pause', () => {
  for (const operation of [
    step(' ', { kind: 'remove' }), step(';', { kind: 'remove' }),
    step(' ', { instant: true }), step('\t\t', { instant: true }),
    step('!', { atomic: true }), step('\n'), step('\r'), step('\r\n'), step(''),
  ]) {
    assert.equal(getTypingBoundaryDelay(operation), 0, JSON.stringify(operation));
  }
});

test('compact operations apply the boundary pause to each actual typed character', () => {
  const text = 'call("😀", value);';
  const operation: EditOperation = {
    kind: 'add', text, index: 0, runStart: 0, bytes: Buffer.byteLength(text), lineEnd: true,
  };
  const characters = Array.from(text);
  const delays = characters.map((_, offset) => getTypingBoundaryDelay(getCharacterOperation(operation, offset)!));
  assert.deepEqual(delays, [0, 0, 0, 0, 100, 100, 100, 100, 100, 100, 0, 0, 0, 0, 0, 100, 100]);
  assert.equal(getTypingBoundaryDelay(operation), 0, 'classify expanded character steps, not an entire compact string');
});
