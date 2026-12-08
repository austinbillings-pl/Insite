import assert from 'node:assert/strict';
import test from 'node:test';
import { getCodeScrollTarget } from '../src/hooks/useCodeViewport';

test('nearby edits remain in the current code viewport', () => {
  assert.equal(getCodeScrollTarget({ scrollTop: 0, viewportHeight: 456, targetLine: 12, lineCount: 200 }), 0);
  assert.equal(getCodeScrollTarget({ scrollTop: 380, viewportHeight: 456, targetLine: 30, lineCount: 200 }), 380);
});

test('distant edits scroll with context above the target line', () => {
  assert.equal(getCodeScrollTarget({ scrollTop: 0, viewportHeight: 456, targetLine: 80, lineCount: 200 }), 71 * 19);
  assert.equal(getCodeScrollTarget({ scrollTop: 1500, viewportHeight: 456, targetLine: 5, lineCount: 200 }), 0);
});

test('the viewport clamps to real source bounds, including short and shrinking files', () => {
  assert.equal(getCodeScrollTarget({ scrollTop: 0, viewportHeight: 456, targetLine: 999, lineCount: 100 }), 100 * 19 - 456);
  assert.equal(getCodeScrollTarget({ scrollTop: 1500, viewportHeight: 456, targetLine: 5, lineCount: 4 }), 0);
  assert.equal(getCodeScrollTarget({ scrollTop: -10, viewportHeight: 456, targetLine: undefined, lineCount: 100 }), 0);
});
