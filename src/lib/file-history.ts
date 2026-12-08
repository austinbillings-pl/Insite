import type { Changeset, FileChange } from './types';

export interface FilePosition {
  ci: number;
  fi: number;
}

interface History {
  id: string;
  positions: FilePosition[];
  after: string;
}

/**
 * Follow file identities through renames without losing deleted or replaced files.
 * Keys identify canvas cards; a card's displayed path comes from its selected change.
 */
export function buildFileHistories(changeset: Changeset | null): Map<string, FilePosition[]> {
  const histories = new Map<string, History>();
  let live = new Map<string, History>();

  function createHistory(file: FileChange): History {
    const base = file.previousPath ?? file.path;
    let id = base;
    let suffix = 2;
    while (histories.has(id)) id = `${base}#${suffix++}`;
    const history = { id, positions: [], after: file.before };
    histories.set(id, history);
    return history;
  }

  changeset?.commits.forEach((commit, ci) => {
    // All file changes in a commit refer to the tree before that commit. Resolving
    // them from this snapshot makes swaps and rename/recreate order-independent.
    const previous = new Map(live);
    const assignments = commit.files.map((file, fi) => {
      const source = file.previousPath ?? file.path;
      const existing = previous.get(source);
      // Explicit before/after contents also support commits from divergent
      // branches: start a separate card when a file no longer follows this tree.
      const history = file.status !== 'added' && existing?.after === file.before
        ? existing
        : createHistory(file);
      return { file, fi, source, history };
    });

    const next = new Map(previous);
    for (const { file, source } of assignments) {
      if (source !== file.path || file.status === 'deleted') next.delete(source);
    }
    for (const { file, fi, history } of assignments) {
      history.positions.push({ ci, fi });
      history.after = file.after;
      if (file.status !== 'deleted') next.set(file.path, history);
    }
    live = next;
  });

  return new Map([...histories].map(([id, history]) => [id, history.positions]));
}
