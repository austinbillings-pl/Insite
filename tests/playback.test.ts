import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOperation, buildTimeline, getFileStats, type AnimationFrame } from '../src/lib/playback';

function animate(before: string, after: string) {
  const timeline = buildTimeline({ before, after });
  let frame: AnimationFrame = { code: before, added: 0, removed: 0 };
  for (const operation of timeline.operations) {
    if (operation.kind === 'remove') assert.equal(frame.code.slice(operation.index, operation.index + operation.text.length), operation.text);
    frame = applyOperation(frame, operation);
    assert.equal(frame.code.includes('\uFFFD'), false);
  }
  assert.equal(frame.code, after);
  assert.equal(frame.added, timeline.totalAdded);
  assert.equal(frame.removed, timeline.totalRemoved);
  assert.deepEqual(getFileStats({ before, after }), { added: frame.added, removed: frame.removed });
  return { frame, timeline };
}

test('changes only the edited middle of a line and preserves surrounding code', () => {
  const { timeline } = animate('const color = "red";\n', 'const color = "green";\n');
  assert.equal(timeline.totalRemoved, 3);
  assert.equal(timeline.totalAdded, 5);
  assert.equal(timeline.operations[0].index, 17);
});

test('the caret backspaces at the actual middle edit while unchanged suffixes stay in place', () => {
  const before = 'const color = "red";\n';
  const timeline = buildTimeline({ before, after: 'const color = "green";\n' });
  let frame: AnimationFrame = { code: before, added: 0, removed: 0 };
  const carets: number[] = [];
  for (const operation of timeline.operations.filter(operation => operation.kind === 'remove')) {
    frame = applyOperation(frame, operation);
    carets.push(frame.caretColumn!);
    assert.equal(frame.line, 1);
    assert.ok(frame.highlightEnd! > frame.caretColumn!, 'the removal highlight and caret have independent bounds');
    assert.ok(frame.code.endsWith('";\n'), 'unchanged suffix is preserved');
  }
  assert.deepEqual(carets, [17, 16, 15]);
  frame = applyOperation(frame, timeline.operations.find(operation => operation.kind === 'add')!);
  assert.equal(frame.caretColumn, 16);
});

test('typing a newline moves the caret to the next line, including at the start of an empty file', () => {
  const operation = buildTimeline({ before: '', after: '\n' }).operations[0];
  const frame = applyOperation({ code: '', added: 0, removed: 0 }, operation);
  assert.equal(frame.line, 2);
  assert.equal(frame.caretColumn, 0);
  const firstCharacter = buildTimeline({ before: '\n', after: 'x\n' }).operations[0];
  const firstLine = applyOperation({ code: '\n', added: 0, removed: 0 }, firstCharacter);
  assert.equal(firstLine.line, 1);
  assert.equal(firstLine.caretColumn, 1);
});

test('plays additions, removals, paired lines and separate diff hunks faithfully', () => {
  animate('import old from "old";\n\nfunction go() {\n  old();\n  return false;\n}\n', 'import next from "next";\n\nfunction go() {\n  next();\n  console.log("ready");\n  return true;\n}\n\ngo();\n');
  animate('one\ntwo\nthree\nfour\nfive\n', 'one\nthree\nfive\n');
  animate('one\nthree\n', 'zero\none\ntwo\nthree\nfour\n');
});

test('counts UTF-8 bytes and never splits surrogate pairs when backspacing', () => {
  const { timeline } = animate('const icon = "😀 café";\n', 'const icon = "🚀 tea";\n');
  assert.equal(timeline.totalRemoved, Buffer.byteLength('😀 café'));
  assert.equal(timeline.totalAdded, Buffer.byteLength('🚀 tea'));
  assert.ok(timeline.operations.some(operation => operation.text === '😀' && operation.bytes === 4));
});

test('supports empty files, missing final newlines and CRLF files', () => {
  animate('', 'first\nsecond\n');
  animate('first\nsecond\n', '');
  animate('first\n', 'first');
  animate('first', 'first\n');
  animate('one\r\ntwo\r\n', 'one\r\nthree\r\n');
  animate('', '');
});

test('no-op changes have no operations or changed bytes', () => {
  const { timeline } = animate('unchanged\n', 'unchanged\n');
  assert.deepEqual(timeline.operations, []);
  assert.equal(timeline.totalAdded + timeline.totalRemoved, 0);
});

test('deletes line contents before the newline without highlighting the following line', () => {
  const timeline = buildTimeline({ before: 'old\nkeep\n', after: 'keep\n' });
  assert.deepEqual(timeline.operations.map(operation => operation.text), ['d', 'l', 'o', '\n']);
  const { frame } = animate('old\nkeep\n', 'keep\n');
  assert.equal(frame.kind, undefined);
  assert.equal(frame.line, undefined);
  assert.equal(frame.caretColumn, undefined);
});

test('large edits use bounded Unicode-safe bursts and retain exact counters', () => {
  const before = '😀'.repeat(100000) + '\n';
  const after = 'é'.repeat(100000) + '\n';
  const { timeline } = animate(before, after);
  assert.ok(timeline.operations.length < 16000);
  assert.equal(timeline.totalRemoved, 400000);
  assert.equal(timeline.totalAdded, 200000);
});
