import assert from 'node:assert/strict';
import test from 'node:test';
import { applyOperation, buildTimeline, getCharacterOperation, getFileStats, getOperationDelay, type AnimationFrame, type EditOperation } from '../src/lib/playback';

function animate(before: string, after: string) {
  const timeline = buildTimeline({ before, after });
  let frame: AnimationFrame = { code: before, added: 0, removed: 0 };
  const frames: { operation: EditOperation; frame: AnimationFrame }[] = [];
  for (const operation of timeline.operations) {
    const count = operation.instant || operation.atomic ? 1 : Array.from(operation.text).length;
    for (let offset = 0; offset < count; offset++) {
      const step = getCharacterOperation(operation, offset)!;
      if (step.kind === 'remove') assert.equal(frame.code.slice(step.index, step.index + step.text.length), step.text);
      frame = applyOperation(frame, step);
      frames.push({ operation: step, frame });
    }
  }
  assert.equal(frame.code, after);
  assert.deepEqual({ added: frame.added, removed: frame.removed }, getFileStats({ before, after }));
  assert.equal(frame.added, timeline.totalAdded);
  assert.equal(frame.removed, timeline.totalRemoved);
  return { timeline, frame, frames };
}

test('new line indentation is one instant edit before its first visible character', () => {
  const indentation = ' \t  ';
  const { timeline, frames } = animate('keep\n', `${indentation}const café = "😀";\nkeep\n`);
  assert.equal(frames[0].frame.code, '\nkeep\n', 'the new line still opens before its text');
  const position = frames.findIndex(({ operation }) => operation.instant);
  assert.equal(position, 1);
  assert.equal(frames[position].operation.text, indentation);
  assert.equal(frames[position].frame.code, `${indentation}\nkeep\n`);
  assert.equal(frames[position + 1].frame.code, `${indentation}c\nkeep\n`);
  assert.equal(timeline.operations.filter(operation => operation.instant).length, 1);
});

test('indentation-only changes preserve shared whitespace and the complete code suffix', () => {
  for (const [before, after, expected] of [
    ['  call();\n', '    call();\n', ['  ']],
    ['    call();\n', '  call();\n', ['  ']],
    ['    call();\n', '\tcall();\n', ['    ', '\t']],
    [' \tcall();\n', '\t call();\n', [' \t', '\t ']],
  ] as const) {
    const { timeline, frames } = animate(before, after);
    assert.ok(timeline.operations.every(operation => operation.instant));
    assert.deepEqual(timeline.operations.map(operation => operation.text), expected);
    assert.ok(frames.every(({ frame }) => frame.code.endsWith('call();\n')));
  }
});

test('single-line removal backspaces its code before removing indentation instantly', () => {
  const indentation = ' \t  ';
  const { timeline, frames } = animate(`${indentation}run();\nkeep\n`, 'keep\n');
  const index = timeline.operations.findIndex(operation => operation.instant);
  assert.ok(index > 0);
  assert.ok(timeline.operations.slice(0, index).every(operation => !/[ \t]/.test(operation.text)));
  assert.equal(timeline.operations[index].kind, 'remove');
  assert.equal(timeline.operations[index].text, indentation);
  assert.equal(frames[index - 1].frame.code, `${indentation}\nkeep\n`);
  assert.equal(frames[index].frame.code, '\nkeep\n');
  assert.equal(timeline.operations[index + 1].text, '\n');
});

test('spaces and tabs inside a line retain individual character operations', () => {
  const { timeline, frames } = animate('  call(a b);\n', '  call(a  \tb);\n');
  assert.ok(timeline.operations.every(operation => !operation.instant));
  assert.deepEqual(frames.map(({ operation }) => operation.text), [' ', '\t']);
});

test('blank lines, CRLF, and missing final newlines keep exact source and byte counts', () => {
  for (const [before, after] of [
    ['  \t\nkeep\n', ' \nkeep\n'],
    ['', '\t  café😀\r\n'],
    ['keep\r\n', '\t  café😀\r\nkeep\r\n'],
    ['\t  café😀\r\nkeep\r\n', 'keep\r\n'],
    ['  old', '\tnew'],
    ['', ' \t'],
    [' \t', ''],
  ]) animate(before, after);
  const blank = animate('  \t\nkeep\n', ' \nkeep\n');
  assert.equal(blank.timeline.operations.length, 1);
  assert.equal(blank.timeline.operations[0].instant, true);
  assert.equal(blank.timeline.operations[0].lineEnd, true);
});

test('instant edits have zero delay, stay indivisible, and clear animation metadata', () => {
  const operation = buildTimeline({ before: 'x', after: '\t  x' }).operations[0];
  assert.equal(operation.instant, true);
  assert.equal(getCharacterOperation(operation, 0), operation);
  assert.equal(getCharacterOperation(operation, 1), undefined);
  assert.equal(getCharacterOperation(operation, -1), undefined);
  assert.equal(getOperationDelay(operation, 1), 0);
  const selected: AnimationFrame = {
    code: 'x', added: 0, removed: 0, line: 1, kind: 'remove', caretColumn: 0,
    highlightStart: 0, highlightEnd: 1, selection: { startLine: 1, endLine: 2 },
  };
  assert.deepEqual(applyOperation(selected, operation), { code: '\t  x', added: 3, removed: 0 });
});

test('edits spanning indentation and visible code keep only changed indentation instant', () => {
  const { timeline, frames } = animate('    old value\n', '  new value\n');
  const instant = timeline.operations.filter(operation => operation.instant);
  assert.equal(instant.length, 1);
  assert.equal(instant[0].kind, 'remove');
  assert.equal(instant[0].index, 2);
  assert.equal(instant[0].text, '  ');
  assert.ok(frames.every(({ frame }) => frame.code.startsWith('  ') && frame.code.endsWith(' value\n')));
  assert.deepEqual(frames.filter(({ operation }) => operation.kind === 'add').map(({ operation }) => operation.text), ['n', 'e', 'w']);
});

test('large indentation remains a single bounded edit', () => {
  const indentation = ' '.repeat(100_000);
  const { timeline, frames } = animate('', `${indentation}x\n`);
  const instant = timeline.operations.filter(operation => operation.instant);
  assert.equal(instant.length, 1);
  assert.equal(instant[0].text, indentation);
  assert.equal(frames[0].frame.code, indentation);
  assert.ok(timeline.operations.length < 5);
});
