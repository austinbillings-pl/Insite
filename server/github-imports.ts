import type { Changeset } from '../src/lib/types';
import { loadGitHubChangeset, parseGitHubUrl, type ImportProgress } from './github';
import { recentChangesets } from './recent-changesets';

type ProgressCallback = (progress: ImportProgress) => void;
type Loader = (url: string, onProgress: ProgressCallback) => Promise<Changeset>;

export interface GitHubImport {
  result: Promise<Changeset>;
  unsubscribe: () => void;
}

interface Job {
  result: Promise<Changeset>;
  listeners: Map<symbol, ProgressCallback>;
  progress?: ImportProgress;
}

function notify(listener: ProgressCallback, progress: ImportProgress) {
  try { listener({ ...progress }); }
  catch { /* A disconnected subscriber must not fail the shared import. */ }
}

/** Share active imports by URL; unrelated imports run independently. */
export function createGitHubImportManager(loader: Loader = loadGitHubChangeset) {
  const jobs = new Map<string, Job>();

  return function start(value: unknown, onProgress?: ProgressCallback): GitHubImport {
    const { url } = parseGitHubUrl(value);
    const key = url.toLowerCase();
    let job = jobs.get(key);
    if (!job) {
      const listeners = new Map<symbol, ProgressCallback>();
      // Defer the loader until the job and its first subscription are registered.
      const created: Job = {
        listeners,
        result: Promise.resolve().then(() => loader(url, progress => {
          created.progress = { ...progress };
          for (const [subscription, listener] of [...listeners]) {
            if (listeners.get(subscription) === listener) notify(listener, created.progress);
          }
        })).finally(() => {
          jobs.delete(key);
          listeners.clear();
        }),
      };
      // Requests may disconnect before awaiting their result. The original
      // promise still rejects for every caller that remains attached.
      void created.result.catch(() => {});
      jobs.set(key, created);
      job = created;
    }

    const subscription = Symbol();
    if (onProgress) {
      job.listeners.set(subscription, onProgress);
      if (job.progress) notify(onProgress, job.progress);
    }
    const current = job;
    return { result: job.result, unsubscribe: () => { current.listeners.delete(subscription); } };
  };
}

export const startGitHubImport = createGitHubImportManager(async (url, onProgress) => {
  const changeset = await loadGitHubChangeset(url, onProgress);
  try {
    onProgress({ message: 'Saving recent changeset' });
    await recentChangesets.remember(changeset);
  } catch (error) {
    console.warn('Insite could not save a recent changeset:', error instanceof Error ? error.message : error);
  }
  return changeset;
});
