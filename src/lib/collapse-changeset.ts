import { getFileStats } from './playback';
import type { Changeset, FileChange } from './types';

interface InitialFile {
  exists: boolean;
  before: string;
  file: FileChange;
}

interface CurrentFile {
  origin?: string;
  after: string;
  file: FileChange;
}

function aggregateFiles(input: Changeset): FileChange[] {
  const initial = new Map<string, InitialFile>();
  let current = new Map<string, CurrentFile>();

  for (const commit of input.commits) {
    const previous = new Map(current);
    // Resolve every source against the tree before this commit. A rename and
    // recreation of its old path must work in either file ordering.
    for (const file of commit.files) {
      if (file.status === 'added') continue;
      const source = file.previousPath ?? file.path;
      if (!initial.has(source)) initial.set(source, {
        exists: !previous.has(source),
        before: previous.has(source) ? '' : file.before,
        file,
      });
      if (!previous.has(source)) previous.set(source, {
        ...(initial.get(source)!.exists ? { origin: source } : {}),
        after: file.before,
        file,
      });
    }
    for (const file of commit.files) {
      if (file.status === 'added' && !initial.has(file.path)) initial.set(file.path, { exists: false, before: '', file });
    }

    const assignments = commit.files.map(file => {
      const source = file.status === 'added' ? file.path : file.previousPath ?? file.path;
      return { file, source, origin: file.status === 'added' ? undefined : previous.get(source)?.origin };
    });
    const next = new Map(previous);
    for (const { file, source } of assignments) if (file.status === 'deleted' || source !== file.path) next.delete(source);
    for (const { file, origin } of assignments) {
      if (file.status !== 'deleted') next.set(file.path, { origin, after: file.after, file });
    }
    current = next;
  }

  const remainingOrigins = new Set([...current.values()].flatMap(file => file.origin ? [file.origin] : []));
  const consumed = new Set<string>();
  const files: FileChange[] = [];

  function add(path: string, before: string, after: string, status: FileChange['status'], latest: FileChange, original?: InitialFile, previousPath?: string) {
    const note = latest.note ?? original?.file.note;
    const unknownPreview = note && /^(Binary file|Large file|Submodule)/.test(note);
    if (status === 'modified' && before === after && !unknownPreview) return;
    const file: FileChange = {
      path, before, after, status,
      ...(previousPath && previousPath !== path ? { previousPath } : {}),
      ...(latest.language ? { language: latest.language } : {}),
      ...(note ? { note } : {}),
    };
    files.push({ ...file, stats: getFileStats(file) });
  }

  for (const [path, final] of current) {
    const samePath = initial.get(path);
    // Replacing an existing destination is a modification at that path, unless
    // its original identity moved elsewhere (as in a rename swap).
    if (samePath?.exists && (final.origin === path || !remainingOrigins.has(path))) {
      consumed.add(path);
      add(path, samePath.before, final.after, 'modified', final.file, samePath);
    } else if (final.origin && initial.get(final.origin)?.exists) {
      const original = initial.get(final.origin)!;
      consumed.add(final.origin);
      add(path, original.before, final.after, final.origin === path ? 'modified' : 'renamed', final.file, original, final.origin);
    } else {
      add(path, '', final.after, 'added', final.file);
    }
  }
  for (const [path, original] of initial) {
    if (original.exists && !consumed.has(path)) add(path, original.before, '', 'deleted', original.file, original);
  }
  const paths = new Set<string>();
  const conflicts = new Set<string>();
  for (const file of files) {
    if (paths.has(file.path)) conflicts.add(file.path);
    paths.add(file.path);
  }
  if (conflicts.size) {
    // A deleted identity and a later replacement can occupy opposite sides of
    // a rename cycle. Represent that component by paths instead of emitting
    // both a deletion and an addition with the same destination filename.
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const [path, final] of current) {
        if (!final.origin || !conflicts.has(path) && !conflicts.has(final.origin)) continue;
        if (!conflicts.has(path) || !conflicts.has(final.origin)) expanded = true;
        conflicts.add(path);
        conflicts.add(final.origin);
      }
    }
    const retained = files.filter(file => !conflicts.has(file.path) && (!file.previousPath || !conflicts.has(file.previousPath)));
    files.splice(0, files.length, ...retained);
    for (const path of conflicts) {
      const original = initial.get(path);
      const final = current.get(path);
      if (original?.exists && final) add(path, original.before, final.after, 'modified', final.file, original);
      else if (original?.exists) add(path, original.before, '', 'deleted', original.file, original);
      else if (final) add(path, '', final.after, 'added', final.file);
    }
  }
  return files;
}

/** Return a separate, synthetic before/after view without modifying its history. */
export function collapseChangeset(input: Changeset): Changeset {
  const { netFiles, commits: _commits, ...metadata } = input;
  const files = netFiles !== undefined
    ? netFiles.map(file => ({ ...file, stats: file.stats ? { ...file.stats } : getFileStats(file) }))
    : aggregateFiles(input);
  const id = `${input.id}:collapsed`;
  return {
    ...metadata,
    id,
    commits: [{ id, hash: '', message: input.title, author: '', date: '', files }],
  };
}
