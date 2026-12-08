import type { Changeset } from './types';

/** Raw patches and uncommitted proposals have file changes but no commit history. */
export function hasKnownCommits(changeset: Changeset | null): boolean {
  return changeset?.commits.some(commit => commit.hash.trim().length > 0) ?? false;
}
