import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOperation, buildTimeline, getCharacterOperation, getFileStats, type AnimationFrame } from '../src/lib/playback';

function animateInsertion(before: string, after: string, following: string, characterOperations: boolean | number = false) {
  const timeline = buildTimeline({ before, after });
  let frame: AnimationFrame = { code: before, added: 0, removed: 0 };
  const frames: AnimationFrame[] = [];
  for (const [index, operation] of timeline.operations.entries()) {
    const steps = characterOperations === true || typeof characterOperations === 'number' && index < characterOperations
      ? Array.from(operation.text).map((_, offset) => getCharacterOperation(operation, offset)!)
      : [operation];
    for (const step of steps) {
      if (step.kind === 'remove') assert.equal(frame.code.slice(step.index, step.index + step.text.length), step.text);
      frame = applyOperation(frame, step);
      assert.ok(frame.code.endsWith(following), 'untouched following code stays intact');
      const prefix = frame.code.slice(0, frame.code.length - following.length);
      assert.ok(!prefix || prefix.endsWith('\n'), 'untouched following code stays at the start of its line');
      // Retain only early frames so large insertions do not keep every full-file snapshot.
      if (frames.length < 512) frames.push(frame);
    }
  }
  assert.equal(frame.code, after);
  assert.deepEqual({ added: frame.added, removed: frame.removed }, getFileStats({ before, after }));
  assert.equal(frame.added, timeline.totalAdded);
  assert.equal(frame.removed, timeline.totalRemoved);
  return { frame, frames, timeline };
}

test('inserting above the first line opens a blank line before typing its text', () => {
  for (const characterOperations of [false, true]) {
    const { frames, frame } = animateInsertion('keep\n', 'new\nkeep\n', 'keep\n', characterOperations);
    assert.equal(frames[0].code, '\nkeep\n');
    assert.equal(frames[0].line, 1);
    assert.equal(frames[0].caretColumn, 0);
    assert.equal(frames[1].code, 'n\nkeep\n');
    assert.equal(frames[1].caretColumn, 1);
    assert.equal(frame.added, 4);
  }
});

test('middle insertions and blank added lines leave following code in its own line', () => {
  const { frames } = animateInsertion('one\nkeep\n', 'one\nnew\n\nmore\nkeep\n', 'keep\n', true);
  assert.equal(frames[0].code, 'one\n\nkeep\n');
  assert.equal(frames[0].line, 2);
  assert.equal(frames[0].caretColumn, 0);
  assert.ok(frames.some(frame => frame.code === 'one\nnew\n\nkeep\n'));
  assert.ok(frames.some(frame => frame.code === 'one\nnew\n\n\nkeep\n'));
});

test('insertions preserve an existing final line without a terminal newline', () => {
  const { frames, frame } = animateInsertion('keep', 'new\nkeep', 'keep', true);
  assert.equal(frames[0].code, '\nkeep');
  assert.equal(frames[0].line, 1);
  assert.equal(frames[0].caretColumn, 0);
  assert.equal(frame.code.endsWith('\n'), false);
});

test('CRLF and Unicode additions work as both compact operations and individual characters', () => {
  for (const characterOperations of [false, true]) {
    const text = '😀 café\r\n';
    const { frame, frames } = animateInsertion('keep\r\n', text + 'keep\r\n', 'keep\r\n', characterOperations);
    assert.equal(frames[0].code, '\nkeep\r\n');
    assert.equal(frames[0].line, 1);
    assert.equal(frames[0].caretColumn, 0);
    assert.equal(frames[1].code, '\r\nkeep\r\n');
    assert.equal(frames[1].caretColumn, 0);
    assert.equal(frame.added, Buffer.byteLength(text));
    for (const step of frames) {
      assert.ok(Array.from(step.code).every(point => point.length > 1 || point.charCodeAt(0) < 0xd800 || point.charCodeAt(0) > 0xdfff), 'Unicode code points remain intact');
    }
  }
});

test('an extra inserted line after a replacement opens space before the untouched line', () => {
  const { frames, frame } = animateInsertion('old\nkeep\n', 'new\nextra\nkeep\n', 'keep\n', true);
  const blank = frames.find(step => step.code === 'new\n\nkeep\n');
  assert.ok(blank);
  assert.equal(blank.line, 2);
  assert.equal(blank.caretColumn, 0);
  assert.equal(frame.added, Buffer.byteLength('newextra\n'));
  assert.equal(frame.removed, Buffer.byteLength('old'));
});

test('large inserted lines keep compact storage and the per-character playback path faithful', () => {
  const text = '😀'.repeat(20000) + '\n';
  const { timeline, frames, frame } = animateInsertion('keep\n', text + 'keep\n', 'keep\n', 128);
  assert.ok(timeline.operations.some(operation => Array.from(operation.text).length > 1));
  assert.equal(frames[0].code, '\nkeep\n');
  assert.equal(frames[1].code, '😀\nkeep\n');
  assert.equal(frames[1].added, 5);
  assert.equal(frame.added, Buffer.byteLength(text));
});

test('typing at the end of a file retains its normal text-then-newline order', () => {
  for (const [before, after, firstCode] of [['', 'new\n', 'n'], ['last', 'last\nnew', 'last\n']]) {
    const timeline = buildTimeline({ before, after });
    let frame: AnimationFrame = { code: before, added: 0, removed: 0 };
    const first = getCharacterOperation(timeline.operations[0], 0)!;
    assert.equal(applyOperation(frame, first).code, firstCode);
    for (const operation of timeline.operations) {
      for (const [offset] of Array.from(operation.text).entries()) frame = applyOperation(frame, getCharacterOperation(operation, offset)!);
    }
    assert.equal(frame.code, after);
    assert.deepEqual({ added: frame.added, removed: frame.removed }, getFileStats({ before, after }));
  }
});
