import type { EditOperation } from './playback';

export const BOUNDARY_PAUSE_MS = 100;

type TypingStep = Pick<EditOperation, 'kind' | 'text' | 'atomic' | 'instant'>;

/** Classify the next character, after expanding any compact typing operation. */
export function isTypingBoundary(operation: TypingStep): boolean {
  if (operation.kind !== 'add' || operation.atomic || operation.instant) return false;
  const characters = Array.from(operation.text);
  if (characters.length !== 1) return false;
  return !/^[\p{L}\p{N}\p{M}_$\r\n]$/u.test(characters[0]);
}

/** An extra fixed pause, independent of the selected characters-per-second rate. */
export function getTypingBoundaryDelay(operation: TypingStep): number {
  return isTypingBoundary(operation) ? BOUNDARY_PAUSE_MS : 0;
}
