import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packChangeset } from '../src/lib/changeset-transfer';
import { validateChangeset } from '../src/lib/changesets';
import type { Changeset, RecentChangesetSummary } from '../src/lib/types';
import { parseGitHubUrl } from './github';

const LIMIT = 10;
const KEY = /^[a-f0-9]{64}$/;
const SNAPSHOT = /^([a-f0-9]{64})-[a-f0-9-]{36}\.insite\.json$/;
const sourceKinds = new Set(['demo', 'github-pr', 'github-commit', 'file', 'git']);
const writes = new Map<string, Promise<void>>();
interface StoredRecent extends RecentChangesetSummary { snapshot: string }

function keyFor(changeset: Changeset): string {
  let identity = `changeset:${changeset.id}`;
  if (changeset.source?.kind.startsWith('github') && changeset.source.url) {
    try { identity = `github:${parseGitHubUrl(changeset.source.url).url.toLowerCase()}`; }
    catch { /* Imported JSON may have a source label without a supported GitHub URL. */ }
  }
  return createHash('sha256').update(identity).digest('hex');
}

function storedEntry(value: unknown): value is StoredRecent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as StoredRecent;
  if (typeof entry.key !== 'string' || !KEY.test(entry.key)
    || typeof entry.snapshot !== 'string' || SNAPSHOT.exec(entry.snapshot)?.[1] !== entry.key
    || typeof entry.id !== 'string' || !entry.id.trim()
    || typeof entry.title !== 'string' || !entry.title.trim()
    || typeof entry.openedAt !== 'string' || Number.isNaN(Date.parse(entry.openedAt))
    || ![entry.commits, entry.files].every(count => Number.isSafeInteger(count) && count >= 0)
    || entry.description !== undefined && typeof entry.description !== 'string') return false;
  if (entry.source !== undefined && (!entry.source || !sourceKinds.has(entry.source.kind)
    || typeof entry.source.label !== 'string' || entry.source.url !== undefined && typeof entry.source.url !== 'string')) return false;
  return true;
}

function summary({ snapshot: _snapshot, ...entry }: StoredRecent): RecentChangesetSummary {
  return entry;
}

/** Keep exact opened snapshots locally, including uploaded files and large PRs. */
export function createRecentChangesetStore(directory: string) {
  const root = resolve(directory);
  const queueKey = process.platform === 'darwin' ? root.toLowerCase() : root;
  function queue<T>(operation: () => Promise<T>): Promise<T> {
    const result = (writes.get(queueKey) ?? Promise.resolve()).then(operation);
    const pending = result.then(() => undefined, () => undefined);
    writes.set(queueKey, pending);
    void pending.then(() => { if (writes.get(queueKey) === pending) writes.delete(queueKey); });
    return result;
  }

  async function index(): Promise<StoredRecent[]> {
    let value: unknown;
    try { value = JSON.parse(await readFile(resolve(root, 'index.json'), 'utf8')); }
    catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const entries = (value as { entries?: unknown })?.entries;
    if (!Array.isArray(entries)) return [];
    const seen = new Set<string>();
    const available: StoredRecent[] = [];
    for (const entry of entries) {
      if (!storedEntry(entry) || seen.has(entry.key)) continue;
      seen.add(entry.key);
      try {
        if (!(await stat(resolve(root, entry.snapshot))).isFile()) continue;
      } catch { continue; }
      available.push(entry);
      if (available.length === LIMIT) break;
    }
    return available;
  }

  async function atomicWrite(name: string, contents: string) {
    const temporary = resolve(root, `.${name}.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, contents, { flag: 'wx', mode: 0o600 });
      await rename(temporary, resolve(root, name));
    } finally { await rm(temporary, { force: true }); }
  }

  async function saveIndex(entries: StoredRecent[]) {
    await atomicWrite('index.json', JSON.stringify({ version: 1, entries }));
  }

  async function prune(entries: StoredRecent[]) {
    // These filenames have already passed validation and belong to this cache.
    await Promise.all(entries.map(entry => rm(resolve(root, entry.snapshot), { force: true }).catch(() => {})));
  }

  return {
    remember(changeset: Changeset): Promise<RecentChangesetSummary> {
      return queue(async () => {
        const value = validateChangeset(changeset);
        const key = keyFor(value);
        await mkdir(root, { recursive: true, mode: 0o700 });
        const previous = await index();
        const entry: StoredRecent = {
          key, id: value.id, title: value.title,
          ...(value.description !== undefined ? { description: value.description } : {}),
          ...(value.source ? { source: { ...value.source } } : {}),
          commits: value.commits.length,
          files: value.source?.kind === 'github-pr' && value.netFiles !== undefined
            ? value.netFiles.length
            : new Set(value.commits.flatMap(commit => commit.files.map(file => file.path))).size,
          openedAt: new Date().toISOString(),
          snapshot: `${key}-${randomUUID()}.insite.json`,
        };
        const next = [entry, ...previous.filter(item => item.key !== key)].slice(0, LIMIT);
        await atomicWrite(entry.snapshot, JSON.stringify(packChangeset(value)));
        try { await saveIndex(next); }
        catch (error) { await prune([entry]); throw error; }
        const retained = new Set(next.map(item => item.snapshot));
        await prune(previous.filter(item => !retained.has(item.snapshot)));
        return summary(entry);
      });
    },

    list(): Promise<RecentChangesetSummary[]> {
      return queue(async () => (await index()).map(summary));
    },

    clear(): Promise<void> {
      return queue(async () => {
        const entries = await index();
        if (!entries.length) return;
        await saveIndex([]);
        await prune(entries);
      });
    },

    open(key: string): Promise<Changeset | null> {
      if (!KEY.test(key)) return Promise.resolve(null);
      return queue(async () => {
        const entries = await index();
        const entry = entries.find(item => item.key === key);
        if (!entry) return null;
        let value: Changeset;
        try {
          value = validateChangeset(JSON.parse(await readFile(resolve(root, entry.snapshot), 'utf8')));
          if (keyFor(value) !== key) throw new Error('Recent changeset identity mismatch.');
        } catch {
          await saveIndex(entries.filter(item => item.key !== key));
          await prune([entry]);
          return null;
        }
        await saveIndex([{ ...entry, openedAt: new Date().toISOString() }, ...entries.filter(item => item.key !== key)]);
        return value;
      });
    },
  };
}

export const recentChangesets = createRecentChangesetStore(process.env.INSITE_RECENTS_DIR
  ?? fileURLToPath(new URL('../.insite-cache/recent-changesets', import.meta.url)));
