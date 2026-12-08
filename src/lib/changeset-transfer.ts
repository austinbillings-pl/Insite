import type { Changeset, ChangesetCommit, FileChange } from './types';

export const PACKED_CHANGESET_FORMAT = 'insite-packed-v1';
const PACK_THRESHOLD = 5_000_000;

type PackedFile = Omit<FileChange, 'before' | 'after'> & { before: number; after: number };
type PackedCommit = Omit<ChangesetCommit, 'files'> & { files: PackedFile[] };
export interface PackedChangeset {
  format: typeof PACKED_CHANGESET_FORMAT;
  contents: string[];
  changeset: Omit<Changeset, 'commits' | 'netFiles'> & { commits: PackedCommit[]; netFiles?: PackedFile[] };
}

/** Share repeated snapshots in large API responses and saved files. */
export function packChangeset(changeset: Changeset): Changeset | PackedChangeset {
  let textLength = 0;
  for (const commit of changeset.commits) for (const file of commit.files) textLength += file.before.length + file.after.length;
  for (const file of changeset.netFiles ?? []) textLength += file.before.length + file.after.length;
  if (textLength < PACK_THRESHOLD) return changeset;
  const contents: string[] = [];
  const references = new Map<string, number>();
  const reference = (text: string) => {
    const existing = references.get(text);
    if (existing !== undefined) return existing;
    const index = contents.length;
    contents.push(text);
    references.set(text, index);
    return index;
  };
  const packFile = (file: FileChange): PackedFile => ({ ...file, before: reference(file.before), after: reference(file.after) });
  const { netFiles, ...manifest } = changeset;
  return {
    format: PACKED_CHANGESET_FORMAT,
    contents,
    changeset: { ...manifest, commits: changeset.commits.map(commit => ({
      ...commit,
      files: commit.files.map(packFile),
    })), ...(netFiles !== undefined ? { netFiles: netFiles.map(packFile) } : {}) },
  };
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

/** Expand references without copying snapshot text; ordinary v1 changesets pass through. */
export function unpackChangeset(input: unknown): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const envelope = input as Record<string, unknown>;
  if (envelope.format !== PACKED_CHANGESET_FORMAT) return input;
  if (!Array.isArray(envelope.contents) || !envelope.contents.every(text => typeof text === 'string')) throw new Error('Packed changeset contents must be an array of strings.');
  const contents = envelope.contents as string[];
  const manifest = object(envelope.changeset, 'Packed changeset');
  if (!Array.isArray(manifest.commits)) throw new Error('Packed changeset commits must be an array.');
  const content = (reference: unknown, label: string): string => {
    if (typeof reference !== 'number' || !Number.isSafeInteger(reference) || reference < 0 || reference >= contents.length) throw new Error(`${label} has an invalid packed content reference.`);
    return contents[reference];
  };
  const unpackFiles = (input: unknown, label: string) => {
    if (!Array.isArray(input)) throw new Error(`${label} must be an array.`);
    return input.map((entry, index) => {
      const file = object(entry, `${label}, file ${index + 1}`);
      return { ...file, before: content(file.before, `${label}, file ${index + 1}: before`), after: content(file.after, `${label}, file ${index + 1}: after`) };
    });
  };
  return { ...manifest, commits: manifest.commits.map((value, ci) => {
    const commit = object(value, `Packed commit ${ci + 1}`);
    return { ...commit, files: unpackFiles(commit.files, `Packed commit ${ci + 1} files`) };
  }), ...(manifest.netFiles !== undefined ? { netFiles: unpackFiles(manifest.netFiles, 'Packed net files') } : {}) };
}
