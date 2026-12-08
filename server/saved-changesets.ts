import { readFile, readdir, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { MAX_IMPORT_FILE_BYTES, loadChangesetFile } from '../src/lib/changesets';
import type { Changeset } from '../src/lib/types';


/** One bad file must not hide the rest of the local library. */
export async function savedChangesets(directory: string, warn: (message: string) => void = console.warn): Promise<Changeset[]> {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const names = entries.filter(entry => entry.isFile() && /\.(json|diff|patch)$/i.test(entry.name)).map(entry => entry.name).sort();
  const loaded = await Promise.all(names.map(async name => {
    try {
      const path = resolve(directory, name);
      if ((await stat(path)).size > MAX_IMPORT_FILE_BYTES) throw new Error('File exceeds the 200 MB import limit.');
      const changeset = loadChangesetFile(await readFile(path, 'utf8'), name);
      if (/\.(diff|patch)$/i.test(name)) {
        // Patches have no intrinsic ID. The complete basename, including extension,
        // stays stable across reads and distinguishes foo.diff from foo.patch.
        changeset.id = `saved:${name}`;
        changeset.commits.forEach((commit, index) => { commit.id = `${changeset.id}:${index + 1}`; });
      }
      return { name, changeset };
    } catch (error) {
      warn(`Insite skipped ${name}: ${error instanceof Error ? error.message : 'Unable to read this changeset.'}`);
      return null;
    }
  }));
  const byId = new Map<string, { name: string; changeset: Changeset }[]>();
  for (const entry of loaded) {
    if (!entry) continue;
    const group = byId.get(entry.changeset.id) ?? [];
    group.push(entry);
    byId.set(entry.changeset.id, group);
  }
  const result: Changeset[] = [];
  for (const [id, group] of byId) {
    if (group.length > 1) {
      warn(`Insite skipped duplicate changeset id "${id}" in ${group.map(entry => entry.name).join(', ')}. Give each JSON changeset a unique id.`);
    } else result.push(group[0].changeset);
  }
  return result;
}
