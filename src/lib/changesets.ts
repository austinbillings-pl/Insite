import type { Changeset, ChangesetCommit, FileChange } from './types';
import { unpackChangeset } from './changeset-transfer';

const MAX_TEXT_LENGTH = 2_000_000;
export const MAX_IMPORT_FILE_BYTES = 200_000_000;
const MAX_FILES = 100_000;
const sourceKinds = new Set(['demo', 'github-pr', 'github-commit', 'file', 'git']);
const statuses = new Set(['added', 'modified', 'deleted', 'renamed']);

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object.`);
  return value as Record<string, unknown>;
}

function string(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) throw new Error(`${label} must be a ${allowEmpty ? '' : 'non-empty '}string.`);
  if (value.length > MAX_TEXT_LENGTH) throw new Error(`${label} is too large (maximum 2 million characters).`);
  return value;
}

function validateFiles(input: unknown, label: string): FileChange[] {
  if (!Array.isArray(input)) throw new Error(`Files in ${label} must be an array.`);
  if (input.length > MAX_FILES) throw new Error(`${label} can include at most ${MAX_FILES.toLocaleString()} file changes.`);
  const paths = new Set<string>();
  return input.map(entry => {
    const file = object(entry, 'File');
    const path = string(file.path, 'File path');
    if (paths.has(path)) throw new Error(`Duplicate file path in ${label}: ${path}.`);
    paths.add(path);
    if (!statuses.has(String(file.status))) throw new Error(`Invalid status for ${path}. Use added, modified, deleted, or renamed.`);
    let stats: FileChange['stats'];
    if (file.stats !== undefined) {
      const candidate = object(file.stats, 'File statistics');
      if (![candidate.added, candidate.removed].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) throw new Error(`Invalid character counts for ${path}.`);
      stats = { added: candidate.added as number, removed: candidate.removed as number };
    }
    return {
      path,
      status: file.status as FileChange['status'],
      before: string(file.before, `${path}: before`, true),
      after: string(file.after, `${path}: after`, true),
      ...(file.previousPath !== undefined ? { previousPath: string(file.previousPath, 'Previous path') } : {}),
      ...(file.language !== undefined ? { language: string(file.language, 'Language') } : {}),
      ...(file.note !== undefined ? { note: string(file.note, 'File note') } : {}),
      ...(stats ? { stats } : {}),
    };
  });
}

/** Validate and copy untrusted changesets; only declared format fields reach the UI. */
export function validateChangeset(input: unknown): Changeset {
  const data = object(unpackChangeset(input), 'Changeset');
  if (data.version !== 1) throw new Error('Unsupported changeset version. Expected version: 1.');
  if (!Array.isArray(data.commits) || data.commits.length === 0 || data.commits.length > 10_000) throw new Error('A changeset needs between 1 and 10,000 commits.');
  let fileCount = 0;
  const commitIds = new Set<string>();
  const commits: ChangesetCommit[] = data.commits.map((value, index) => {
    const commit = object(value, `Commit ${index + 1}`);
    const id = string(commit.id, 'Commit id');
    if (commitIds.has(id)) throw new Error(`Duplicate commit id: ${id}.`);
    commitIds.add(id);
    const files = validateFiles(commit.files, `commit ${index + 1}`);
    fileCount += files.length;
    if (fileCount > MAX_FILES) throw new Error(`A changeset can include at most ${MAX_FILES.toLocaleString()} file changes.`);
    const date = string(commit.date, 'Commit date', true);
    if (date && Number.isNaN(Date.parse(date))) throw new Error(`Commit ${index + 1} has an invalid date.`);
    return { id, hash: string(commit.hash, 'Commit hash', true), message: string(commit.message, 'Commit message'), author: string(commit.author, 'Commit author', true), date, files };
  });
  const netFiles = data.netFiles === undefined ? undefined : validateFiles(data.netFiles, 'net files');
  let source: Changeset['source'];
  if (data.source !== undefined) {
    const candidate = object(data.source, 'Source');
    if (!sourceKinds.has(String(candidate.kind))) throw new Error('Invalid changeset source kind.');
    source = { kind: candidate.kind as NonNullable<Changeset['source']>['kind'], label: string(candidate.label, 'Source label'), ...(candidate.url !== undefined ? { url: string(candidate.url, 'Source URL') } : {}) };
  }
  return {
    version: 1, id: string(data.id, 'Changeset id'), title: string(data.title, 'Changeset title'), commits,
    ...(data.description !== undefined ? { description: string(data.description, 'Description', true) } : {}),
    ...(source ? { source } : {}),
    ...(netFiles !== undefined ? { netFiles } : {}),
  };
}

function unquotePath(raw: string): string {
  if (!raw.startsWith('"') || !raw.endsWith('"')) return raw;
  // Git uses C-style octal UTF-8 escapes for non-ASCII filenames, unlike JSON.
  const bytes: number[] = [];
  const plain = raw.slice(1, -1);
  for (let index = 0; index < plain.length; index++) {
    if (plain[index] !== '\\') {
      const codepoint = plain.codePointAt(index)!;
      bytes.push(...new TextEncoder().encode(String.fromCodePoint(codepoint)));
      if (codepoint > 0xffff) index++;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(plain.slice(index + 1));
    if (octal) { bytes.push(parseInt(octal[0], 8)); index += octal[0].length; }
    else {
      const escape = plain[++index];
      const value = ({ t: '\t', n: '\n', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07' } as Record<string, string>)[escape] ?? escape;
      bytes.push(...new TextEncoder().encode(value));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function patchPath(raw: string): string {
  return unquotePath(raw.split('\t')[0].trim()).replace(/^[ab]\//, '');
}

interface PatchFile {
  oldPath: string;
  newPath: string;
  before: string[];
  after: string[];
  hunks: number;
  binary: boolean;
  added: boolean;
  deleted: boolean;
  oldNoNewline: boolean;
  newNoNewline: boolean;
}

/** Imports standard unified/git diffs. Full untouched source is not present in patches. */
export function parseUnifiedDiff(text: string, title = 'Imported changes'): Changeset {
  if (text.length > 20_000_000) throw new Error('Diff exceeds the 20 MB import limit.');
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const files: FileChange[] = [];
  let current: PatchFile | null = null;
  let inHunk = false;
  let oldRemaining = 0;
  let newRemaining = 0;
  let lastKind = '';
  const finish = () => {
    if (!current) return;
    if (inHunk && (oldRemaining > 0 || newRemaining > 0)) throw new Error('The diff ends inside an incomplete hunk.');
    const file = current;
    const path = file.newPath === '/dev/null' ? file.oldPath : file.newPath;
    if (!path || path === '/dev/null') throw new Error('Could not read a file path from the diff.');
    const content = (parts: string[], noNewline: boolean) => parts.join('\n') + (parts.length && !noNewline ? '\n' : '');
    files.push({
      path,
      ...(file.oldPath && file.oldPath !== path && file.oldPath !== '/dev/null' ? { previousPath: file.oldPath } : {}),
      before: content(file.before, file.oldNoNewline), after: content(file.after, file.newNoNewline),
      status: file.added || file.oldPath === '/dev/null' ? 'added' : file.deleted || file.newPath === '/dev/null' ? 'deleted' : file.oldPath !== file.newPath ? 'renamed' : 'modified',
      note: file.binary ? 'Binary file. A text preview is not available.' : 'Patch excerpt. Only lines included in the diff are available.',
    });
    current = null;
    inHunk = false;
  };
  const make = (oldPath = '', newPath = ''): PatchFile => ({ oldPath, newPath, before: [], after: [], hunks: 0, binary: false, added: false, deleted: false, oldNoNewline: false, newNoNewline: false });
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      finish();
      // Actual ---/+++ headers replace this fallback, including paths with spaces.
      const match = /^diff --git (".*?"|a\/.*?) (".*?"|b\/.*)$/.exec(line);
      current = make(match ? patchPath(match[1]) : '', match ? patchPath(match[2]) : '');
      continue;
    }
    if (inHunk && (oldRemaining > 0 || newRemaining > 0)) {
      if (line.startsWith('\\ No newline at end of file')) {
        if (lastKind !== '+') current!.oldNoNewline = true;
        if (lastKind !== '-') current!.newNoNewline = true;
        continue;
      }
      const kind = line[0];
      if (![' ', '+', '-'].includes(kind)) throw new Error('Invalid or incomplete unified diff hunk.');
      const value = line.slice(1);
      if (kind !== '+') { current!.before.push(value); oldRemaining--; }
      if (kind !== '-') { current!.after.push(value); newRemaining--; }
      if (oldRemaining < 0 || newRemaining < 0) throw new Error('The diff hunk line counts do not match its header.');
      lastKind = kind;
      continue;
    }
    if (line.startsWith('\\ No newline at end of file') && current) {
      if (lastKind !== '+') current.oldNoNewline = true;
      if (lastKind !== '-') current.newNoNewline = true;
      continue;
    }
    if (line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) {
      if (current?.hunks) finish();
      current ??= make();
      current.oldPath = patchPath(line.slice(4));
      current.newPath = patchPath(lines[++i].slice(4));
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      if (!current) throw new Error('A diff hunk is missing its file headers.');
      if (current.hunks) { current.before.push('…'); current.after.push('…'); }
      oldRemaining = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newRemaining = hunk[4] === undefined ? 1 : Number(hunk[4]);
      current.hunks++;
      inHunk = true;
      continue;
    }
    if (current) {
      if (line.startsWith('new file mode')) current.added = true;
      if (line.startsWith('deleted file mode')) current.deleted = true;
      if (line.startsWith('rename from ')) current.oldPath = unquotePath(line.slice(12));
      if (line.startsWith('rename to ')) current.newPath = unquotePath(line.slice(10));
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') current.binary = true;
    }
  }
  finish();
  if (!files.length) throw new Error('No file changes found. Choose an Insite JSON changeset or a standard .diff/.patch file.');
  const id = `import-${Date.now().toString(36)}`;
  return validateChangeset({ version: 1, id, title, source: { kind: 'file', label: title }, commits: [{ id: `${id}-1`, hash: '', message: title, author: '', date: '', files }] });
}

export function loadChangesetFile(text: string, name: string): Changeset {
  if (text.length > MAX_IMPORT_FILE_BYTES) throw new Error('Changeset exceeds the 200 MB import limit.');
  if (name.toLowerCase().endsWith('.json') || text.trimStart().startsWith('{')) {
    let data: unknown;
    try { data = JSON.parse(text); } catch { throw new Error('This JSON file could not be read. Check its syntax and try again.'); }
    return validateChangeset(data);
  }
  return parseUnifiedDiff(text, name.replace(/\.(diff|patch)$/i, '').replaceAll('-', ' '));
}
