import { validateChangeset } from './changesets';
import type { Changeset } from './types';

export interface ImportProgress {
  message: string;
  completed?: number;
  total?: number;
}

function responseError(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const error = (value as Record<string, unknown>).error;
  return typeof error === 'string' ? error : undefined;
}

/** Read progress even when a network chunk splits a JSON record or UTF-8 character. */
export async function readGitHubImport(response: Response, onProgress: (progress: ImportProgress) => void): Promise<Changeset> {
  if (!response.ok) {
    let message: string | undefined;
    try { message = responseError(await response.json()); } catch { /* A proxy can return a non-JSON failure. */ }
    throw new Error(message ?? `Unable to load changeset (${response.status}). Try again.`);
  }
  if (!response.headers.get('content-type')?.includes('application/x-ndjson')) return validateChangeset(await response.json());
  if (!response.body) throw new Error('The import response was empty. Try again.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fragments: string[] = [];
  let changeset: Changeset | undefined;
  const record = (line: string) => {
    if (!line.trim()) return;
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error('The import response could not be read. Try again.'); }
    if (!value || typeof value !== 'object') throw new Error('The import response could not be read. Try again.');
    const event = value as Record<string, unknown>;
    if (event.type === 'error') throw new Error(typeof event.message === 'string' ? event.message : 'Unable to load changeset.');
    if (changeset) throw new Error('The import response contained unexpected data. Try again.');
    if (event.type === 'complete') { changeset = validateChangeset(event.changeset); return; }
    if (event.type !== 'progress' || typeof event.message !== 'string') throw new Error('The import response could not be read. Try again.');
    const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
    onProgress({ message: event.message, completed: count(event.completed), total: count(event.total) });
  };
  const consume = (chunk: string) => {
    let start = 0;
    let newline: number;
    while ((newline = chunk.indexOf('\n', start)) >= 0) {
      const tail = chunk.slice(start, newline);
      if (fragments.length) {
        fragments.push(tail);
        const line = fragments.join('');
        fragments = [];
        record(line);
      } else record(tail);
      start = newline + 1;
    }
    if (start < chunk.length) fragments.push(chunk.slice(start));
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      // Scan each chunk once; the final packed payload can be tens of MB.
      consume(decoder.decode(value, { stream: !done }));
      if (done) { record(fragments.join('')); break; }
    }
    if (!changeset) throw new Error('The import stopped before it finished. Try again.');
    return changeset;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
