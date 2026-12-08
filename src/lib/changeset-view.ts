import { buildFileHistories, type FilePosition } from './file-history';
import type { Changeset, ChangesetCommit, FileChange } from './types';

export interface FileHistoryGroup {
  file: FileChange;
  positions: FilePosition[];
}

export interface ChangesetView {
  changeset: Changeset | null;
  histories: Map<string, FilePosition[]>;
  fileGroups?: Map<string, FileHistoryGroup>;
}

/** Scope PR playback to its overall diff without changing the original commits. */
export function createChangesetView(input: Changeset | null): ChangesetView {
  if (input?.source?.kind !== 'github-pr' || input.netFiles === undefined) {
    return { changeset: input, histories: buildFileHistories(input) };
  }

  const groups = new Map(input.netFiles.map(file => [file.path, { file, positions: [] as FilePosition[] }]));
  const canonical = new Set(groups.keys());
  const aliases = new Map<string, Set<string>>();
  let live = new Map<string, string>();
  const owners = new Map<string, string>();

  function remember(path: string, owner: string) {
    const entries = aliases.get(path) ?? new Set<string>();
    entries.add(owner);
    aliases.set(path, entries);
  }
  function alias(path: string): string | undefined {
    const entries = aliases.get(path);
    return entries?.size === 1 ? entries.values().next().value : undefined;
  }
  for (const file of input.netFiles) {
    live.set(file.path, file.path);
    remember(file.path, file.path);
    if (file.previousPath && !canonical.has(file.previousPath)) remember(file.previousPath, file.path);
  }

  // Walk back from the authoritative final paths. Resolve every rename against
  // the same snapshot so swaps and rename/recreate commits work in either order.
  for (let ci = input.commits.length - 1; ci >= 0; ci--) {
    const previous = new Map(live);
    const assignments = input.commits[ci].files.map((file, fi) => {
      const source = file.previousPath ?? file.path;
      const owner = previous.get(file.path)
        ?? (canonical.has(file.path) ? file.path : alias(file.path))
        ?? (file.previousPath ? previous.get(source) ?? (canonical.has(source) ? source : alias(source)) : undefined);
      if (owner) owners.set(`${ci}:${fi}`, owner);
      return { file, source, owner };
    });
    const next = new Map(previous);
    for (const { file, source, owner } of assignments) {
      if (owner && source !== file.path && previous.get(file.path) === owner) next.delete(file.path);
    }
    for (const { file, source, owner } of assignments) {
      if (!owner) continue;
      if (source === file.path) next.set(source, owner);
      remember(source, owner);
      remember(file.path, owner);
    }
    for (const { file, source, owner } of assignments) {
      if (owner && source !== file.path) next.set(source, owner);
    }
    // Keep unambiguous aliases after crossing an addition/deletion or a
    // divergent branch snapshot; those still belong to the same PR file card.
    live = next;
  }

  const commits: ChangesetCommit[] = [];
  for (const [ci, commit] of input.commits.entries()) {
    const files: FileChange[] = [];
    for (const [fi, file] of commit.files.entries()) {
      const owner = owners.get(`${ci}:${fi}`);
      if (!owner) continue;
      groups.get(owner)!.positions.push({ ci: commits.length, fi: files.length });
      files.push(file);
    }
    if (files.length) commits.push({ ...commit, files });
  }

  const missing = [...groups.values()].filter(group => !group.positions.length);
  if (missing.length || !commits.length) {
    let id = `${input.id}:unattributed`;
    while (commits.some(commit => commit.id === id)) id += ':1';
    const files = missing.map((group, fi) => {
      group.positions.push({ ci: commits.length, fi });
      return group.file;
    });
    commits.push({ id, hash: '', message: 'Changes without commit history', author: '', date: '', files });
  }

  return {
    changeset: { ...input, commits },
    histories: new Map([...groups].map(([id, group]) => [id, group.positions])),
    fileGroups: groups,
  };
}
