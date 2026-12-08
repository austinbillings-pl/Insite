import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOperation, buildTimeline, getCharacterOperation, getFileStats, type AnimationFrame } from '../src/lib/playback';

function animate(before: string, after: string) {
  const timeline = buildTimeline({ before, after });
  let frame: AnimationFrame = { code: before, added: 0, removed: 0 };
  for (const operation of timeline.operations) {
    if (operation.kind === 'remove') assert.equal(frame.code.slice(operation.index, operation.index + operation.text.length), operation.text);
    frame = applyOperation(frame, operation);
  }
  assert.equal(frame.code, after);
  assert.deepEqual({ added: frame.added, removed: frame.removed }, getFileStats({ before, after }));
  assert.equal(frame.added, timeline.totalAdded);
  assert.equal(frame.removed, timeline.totalRemoved);
  return { frame, timeline };
}

test('adjacent removed lines form one whole-block operation without backspace steps', () => {
  const before = 'keep\none\ntwo\nlast\n';
  const { timeline } = animate(before, 'keep\nlast\n');
  assert.equal(timeline.operations.length, 1);
  const operation = timeline.operations[0];
  assert.deepEqual(operation, {
    kind: 'remove', index: 5, text: 'one\ntwo\n', bytes: 8, runStart: 5, atomic: true, lineEnd: true,
  });
  assert.equal(getCharacterOperation(operation, 0), operation);
  assert.equal(getCharacterOperation(operation, 1), undefined);
  assert.equal(getCharacterOperation(operation, -1), undefined);

  const selected: AnimationFrame = {
    code: before, added: 3, removed: 2, line: 2, kind: 'remove', caretColumn: 1,
    highlightStart: 0, highlightEnd: 3, selection: { startLine: 2, endLine: 3 },
  };
  assert.deepEqual(applyOperation(selected, operation), { code: 'keep\nlast\n', added: 3, removed: 10 });
});

test('surplus removed lines are grouped after replacement lines finish typing', () => {
  const before = 'header\nold one\nold two\ndelete one\ndelete two\nfooter\n';
  const after = 'header\nnew one\nnew two\nfooter\n';
  const { timeline } = animate(before, after);
  const blocks = timeline.operations.filter(operation => operation.atomic);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text, 'delete one\ndelete two\n');
  assert.equal(blocks[0].index, 'header\nnew one\nnew two\n'.length);
  assert.ok(timeline.operations.slice(0, -1).every(operation => !operation.atomic), 'paired replacement lines retain their character edits');
  assert.equal(timeline.operations.at(-1), blocks[0]);
});

test('single removed lines and multiline replacements retain ordinary backspacing', () => {
  for (const [before, after] of [
    ['old\nkeep\n', 'keep\n'],
    ['old one\nold two\nkeep\n', 'new one\nnew two\nkeep\n'],
    ['old one\nold two\nold three\nkeep\n', 'new one\nnew two\nkeep\n'],
  ]) {
    const { timeline } = animate(before, after);
    assert.ok(timeline.operations.every(operation => !operation.atomic));
    assert.ok(timeline.operations.some(operation => operation.kind === 'remove'));
  }
});

test('block removals preserve Unicode, CRLF, blank lines, and missing terminal newlines', () => {
  for (const [before, after, removed] of [
    ['café😀\r\nsecondé\r\nkeep\r\n', 'keep\r\n', 'café😀\r\nsecondé\r\n'],
    ['keep\none\ntwo', 'keep\n', 'one\ntwo'],
    ['keep\n\n\nend\n', 'keep\nend\n', '\n\n'],
    ['one\ntwo\n', '', 'one\ntwo\n'],
    ['\n\n', '', '\n\n'],
  ]) {
    const { timeline } = animate(before, after);
    assert.equal(timeline.operations.length, 1);
    assert.equal(timeline.operations[0].atomic, true);
    assert.equal(timeline.operations[0].text, removed);
    assert.equal(timeline.totalRemoved, Buffer.byteLength(removed));
  }
});

test('separate deletion hunks stay separate and use offsets after earlier removals', () => {
  const { timeline } = animate('one\ntwo\nkeep\nthree\nfour\n', 'keep\n');
  assert.equal(timeline.operations.length, 2);
  assert.deepEqual(timeline.operations.map(operation => [operation.index, operation.text, operation.atomic]), [
    [0, 'one\ntwo\n', true],
    [5, 'three\nfour\n', true],
  ]);
});

test('large multiline removals remain a single bounded operation', () => {
  const before = '😀\r\n'.repeat(50_000);
  const { timeline } = animate(before, '');
  assert.equal(timeline.operations.length, 1);
  assert.equal(timeline.operations[0].text, before);
  assert.equal(timeline.totalRemoved, Buffer.byteLength(before));
  assert.equal(getCharacterOperation(timeline.operations[0], 0)?.text, before);
});
