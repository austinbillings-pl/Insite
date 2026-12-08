import { diffLines } from 'diff';
import type { FileChange } from './types';

export interface EditOperation {
  kind: 'add' | 'remove';
  /** UTF-16 offset in the code immediately before this operation. */
  index: number;
  text: string;
  bytes: number;
  /** Start of this insertion run, for highlighting the text typed so far. */
  runStart: number;
  /** Keep the caret on the opened line when inserting its line break first. */
  caretIndex?: number;
  highlight?: boolean;
  /** Remove a selected block in one operation instead of character by character. */
  atomic?: boolean;
  /** Apply indentation without a character animation or typing delay. */
  instant?: boolean;
  /** The logical line change is complete after this operation. */
  lineEnd?: boolean;
}

export interface AnimationFrame {
  code: string;
  line?: number;
  kind?: 'add' | 'remove';
  highlightStart?: number;
  highlightEnd?: number;
  /** UTF-16 column of the editing caret, independent of the colored span. */
  caretColumn?: number;
  /** Inclusive one-based lines selected before a grouped removal. */
  selection?: { startLine: number; endLine: number };
  added: number;
  removed: number;
}

export interface Timeline {
  initialCode: string;
  operations: EditOperation[];
  totalAdded: number;
  totalRemoved: number;
}

const encoder = new TextEncoder();
const splitLines = (code: string) => code.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export const MAX_TYPING_SPEED = 100;

export function clampTypingSpeed(value: number): number {
  return Number.isFinite(value) ? Math.max(1, Math.min(MAX_TYPING_SPEED, value)) : 12;
}

/** Time for these Unicode characters at the requested typing speed. */
export function getOperationDelay(operation: Pick<EditOperation, 'text' | 'instant'>, charactersPerSecond: number): number {
  return operation.instant ? 0 : Array.from(operation.text).length * 1000 / clampTypingSpeed(charactersPerSecond);
}

/** Read one keystroke from a compact burst, including right-to-left backspacing. */
export function getCharacterOperation(operation: EditOperation, offset: number): EditOperation | undefined {
  if (operation.atomic || operation.instant) return offset === 0 ? operation : undefined;
  const characters = Array.from(operation.text);
  if (offset < 0 || offset >= characters.length) return undefined;
  const index = operation.kind === 'add' ? offset : characters.length - offset - 1;
  const text = characters[index];
  return { ...operation, text, index: operation.index + characters.slice(0, index).join('').length, bytes: encoder.encode(text).length, lineEnd: Boolean(operation.lineEnd && offset === characters.length - 1) };
}

function changedMiddle(before: string, after: string) {
  const oldPoints = Array.from(before);
  const newPoints = Array.from(after);
  let prefix = 0;
  while (prefix < oldPoints.length && prefix < newPoints.length && oldPoints[prefix] === newPoints[prefix]) prefix++;
  let suffix = 0;
  while (suffix < oldPoints.length - prefix && suffix < newPoints.length - prefix && oldPoints[oldPoints.length - 1 - suffix] === newPoints[newPoints.length - 1 - suffix]) suffix++;
  return {
    sharedPrefix: oldPoints.slice(0, prefix).join(''),
    removed: oldPoints.slice(prefix, oldPoints.length - suffix),
    added: newPoints.slice(prefix, newPoints.length - suffix),
  };
}

function visitChangedLines(changes: ReturnType<typeof diffLines>, replaceLine: (before: string, after: string, index: number) => void, removeBlock?: (text: string, index: number) => void) {
  let offset = 0;
  for (let i = 0; i < changes.length; i++) {
    const part = changes[i];
    if (!part.added && !part.removed) {
      offset += part.value.length;
      continue;
    }
    const removed = part.removed ? splitLines(part.value) : [];
    let added = part.added ? splitLines(part.value) : [];
    if (part.removed && changes[i + 1]?.added) added = splitLines(changes[++i].value);
    for (let line = 0; line < Math.max(removed.length, added.length); line++) {
      if (removeBlock && line >= added.length && removed.length - line >= 2) {
        removeBlock(removed.slice(line).join(''), offset);
        break;
      }
      replaceLine(removed[line] ?? '', added[line] ?? '', offset);
      offset += (added[line] ?? '').length;
    }
  }
}

/** Store only the edits, rather than a complete file snapshot for every character. */
export function buildTimeline(file: Pick<FileChange, 'before' | 'after'>): Timeline {
  const operations: EditOperation[] = [];
  let totalAdded = 0;
  let totalRemoved = 0;
  let currentLength = file.before.length;
  const changes = diffLines(file.before, file.after);
  const changedUnits = changes.reduce((total, change) => total + (change.added || change.removed ? change.value.length : 0), 0);
  // Large files type in small Unicode-safe bursts, keeping timeline storage bounded.
  const burstSize = Math.max(1, Math.ceil(changedUnits / 16000));

  function replaceLine(before: string, after: string, index: number) {
    const firstOperation = operations.length;
    const opensLine = !before && after.endsWith('\n') && index < currentLength;
    currentLength += after.length - before.length;
    const { sharedPrefix, removed, added } = changedMiddle(before, after);
    const start = index + sharedPrefix.length;
    const lineEnding = !after && before.endsWith('\n') ? before.endsWith('\r\n') ? '\r\n' : '\n' : '';
    const removalPoints = lineEnding ? removed.slice(0, -lineEnding.length) : removed;
    const indentationRemoved = Math.min(removalPoints.length, Math.max(0, /^[ \t]*/.exec(before)![0].length - sharedPrefix.length));
    const visibleRemoval = removalPoints.slice(indentationRemoved);
    let end = start + removalPoints.join('').length;

    // A backspace always removes a whole Unicode code point, including emoji.
    for (let i = visibleRemoval.length; i > 0; i -= burstSize) {
      const text = visibleRemoval.slice(Math.max(0, i - burstSize), i).join('');
      const bytes = encoder.encode(text).length;
      end -= text.length;
      operations.push({ kind: 'remove', index: end, text, bytes, runStart: start });
      totalRemoved += bytes;
    }
    if (indentationRemoved) {
      const text = removalPoints.slice(0, indentationRemoved).join('');
      const bytes = encoder.encode(text).length;
      operations.push({ kind: 'remove', index: start, text, bytes, runStart: start, instant: true });
      totalRemoved += bytes;
    }
    // Clear the text before removing its newline, so the following line is never painted red.
    if (lineEnding) {
      const bytes = encoder.encode(lineEnding).length;
      operations.push({ kind: 'remove', index: start, text: lineEnding, bytes, runStart: start, highlight: false });
      totalRemoved += bytes;
    }
    let insertionPoints = added;
    if (opensLine) {
      const endingLength = after.endsWith('\r\n') ? 2 : 1;
      // Open the blank line first, then type before its break. For CRLF, insert
      // LF before CR so untouched code moves down on the very first keystroke.
      for (const text of endingLength === 2 ? ['\n', '\r'] : ['\n']) {
        const bytes = encoder.encode(text).length;
        operations.push({ kind: 'add', index: start, text, bytes, runStart: start, caretIndex: start });
        totalAdded += bytes;
      }
      insertionPoints = added.slice(0, -endingLength);
    }
    let cursor = start;
    const indentationAdded = Math.min(insertionPoints.length, Math.max(0, /^[ \t]*/.exec(after)![0].length - sharedPrefix.length));
    if (indentationAdded) {
      const text = insertionPoints.slice(0, indentationAdded).join('');
      const bytes = encoder.encode(text).length;
      operations.push({ kind: 'add', index: cursor, text, bytes, runStart: start, instant: true });
      totalAdded += bytes;
      cursor += text.length;
    }
    for (let i = indentationAdded; i < insertionPoints.length; i += burstSize) {
      const text = insertionPoints.slice(i, i + burstSize).join('');
      const bytes = encoder.encode(text).length;
      operations.push({ kind: 'add', index: cursor, text, bytes, runStart: start });
      totalAdded += bytes;
      cursor += text.length;
    }
    if (operations.length > firstOperation) operations[operations.length - 1].lineEnd = true;
  }

  visitChangedLines(changes, replaceLine, (text, index) => {
    const bytes = encoder.encode(text).length;
    operations.push({ kind: 'remove', index, text, bytes, runStart: index, atomic: true, lineEnd: true });
    totalRemoved += bytes;
    currentLength -= text.length;
  });
  return { initialCode: file.before, operations, totalAdded, totalRemoved };
}

export function getFileStats(file: Pick<FileChange, 'before' | 'after'>) {
  let added = 0;
  let removed = 0;
  visitChangedLines(diffLines(file.before, file.after), (before, after) => {
    const middle = changedMiddle(before, after);
    added += encoder.encode(middle.added.join('')).length;
    removed += encoder.encode(middle.removed.join('')).length;
  });
  return { added, removed };
}

export function applyOperation(frame: AnimationFrame, operation: EditOperation): AnimationFrame {
  const { index, text, kind } = operation;
  const code = kind === 'add'
    ? frame.code.slice(0, index) + text + frame.code.slice(index)
    : frame.code.slice(0, index) + frame.code.slice(index + text.length);
  if (operation.atomic || operation.instant) return {
    code,
    added: frame.added + (kind === 'add' ? operation.bytes : 0),
    removed: frame.removed + (kind === 'remove' ? operation.bytes : 0),
  };
  const focus = Math.min(operation.caretIndex ?? (kind === 'add' ? index + text.length : index), code.length);
  const lineStart = focus === 0 ? 0 : code.lastIndexOf('\n', focus - 1) + 1;
  const nextNewline = code.indexOf('\n', lineStart);
  const lineEnd = nextNewline < 0 ? code.length : nextNewline;
  const line = code.slice(0, lineStart).split('\n').length;
  return {
    code,
    line: operation.highlight === false ? undefined : line,
    kind: operation.highlight === false ? undefined : kind,
    highlightStart: kind === 'remove' ? 0 : Math.max(0, operation.runStart - lineStart),
    highlightEnd: kind === 'remove' ? lineEnd - lineStart : Math.min(lineEnd - lineStart, index + text.length - lineStart),
    caretColumn: operation.highlight === false ? undefined : Math.max(0, Math.min(lineEnd - lineStart, focus - lineStart)),
    added: frame.added + (kind === 'add' ? operation.bytes : 0),
    removed: frame.removed + (kind === 'remove' ? operation.bytes : 0),
  };
}
