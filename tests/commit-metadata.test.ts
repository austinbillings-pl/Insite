import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Explorer from '../src/components/Explorer';
import { hasKnownCommits } from '../src/lib/commit-metadata';
import { parseUnifiedDiff } from '../src/lib/changesets';
import type { Changeset } from '../src/lib/types';

function changeset(...hashes: string[]): Changeset {
  return {
    version: 1, id: 'metadata', title: 'Metadata test',
    commits: hashes.map((hash, index) => ({
      id: String(index), hash, message: 'Update a file', author: 'Author', date: '',
      files: [{ path: `src/file-${index}.ts`, status: 'modified', before: 'before', after: 'after' }],
    })),
  };
}

function explorerMarkup(value: Changeset) {
  return renderToStaticMarkup(createElement(Explorer, {
    changeset: value, commitIndex: 0, fileIndex: 0,
    onSelectFile() {}, onSelectCommit() {}, onClose() {},
  }));
}

test('commit metadata requires a known hash, not a synthetic patch commit or author', () => {
  assert.equal(hasKnownCommits(null), false);
  assert.equal(hasKnownCommits(changeset('')), false);
  assert.equal(hasKnownCommits(changeset('   ')), false);
  assert.equal(hasKnownCommits(changeset('', 'abc1234')), true);
});

test('a raw diff opens the file tree and disables the synthetic commit panel', () => {
  const patch = parseUnifiedDiff('--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-before\n+after\n');
  assert.equal(hasKnownCommits(patch), false);
  const markup = explorerMarkup(patch);
  assert.match(markup, /id="commits-tab"[^>]*aria-selected="false"[^>]*aria-disabled="true"[^>]*disabled=""/);
  assert.match(markup, /title="Commit history is unavailable for this diff"/);
  assert.match(markup, /id="files-tab"[^>]*aria-selected="true"/);
  assert.match(markup, /id="files-panel"/);
  assert.doesNotMatch(markup, /id="commits-panel"/);
  assert.doesNotMatch(markup, />1 commit</);
});

test('known commit sources keep the commit panel available and initially selected', () => {
  const markup = explorerMarkup(changeset('abc1234'));
  assert.match(markup, /id="commits-tab"[^>]*aria-selected="true"[^>]*aria-disabled="false"/);
  assert.match(markup, /id="commits-panel"/);
  assert.match(markup, />1 commit</);
});
