import type { FileChange } from './types';

export interface DependencyFile { id: string; file: FileChange }
/** Edges point from a dependency to the file that uses it. */
export interface DependencyEdge { source: string; target: string }
export interface DependencyGraph { nodes: string[]; edges: DependencyEdge[] }

interface Reference { value: string; module: boolean }
type PathIndex = Map<string, Set<string>>;

const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs', '.py', '.json', '.css', '.scss', '.sass', '.less', '.vue', '.svelte', '.html', '.ejs', '.sql', '.md', '.yaml', '.yml', '.h', '.hpp', '.c', '.cc', '.cpp', '.rs', '.go', '.rb', '.php'];
const runtimeExtensions: Record<string, string[]> = { '.js': ['.ts', '.tsx', '.jsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

function normalizePath(value: string): string {
  const parts: string[] = [];
  for (const part of value.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length && parts.at(-1) !== '..') parts.pop();
      else parts.push(part);
    } else parts.push(part);
  }
  return parts.join('/');
}

function addPath(index: PathIndex, path: string, id: string) {
  const values = index.get(path) ?? new Set<string>();
  values.add(id);
  index.set(path, values);
}

function extractReferences(code: string, python: boolean): Reference[] {
  const references: Reference[] = [];
  const seen = new Set<string>();
  function add(value: string, module = false) {
    value = value.trim();
    if (!value || value.length > 2048 || value.includes('${') || /[\r\n]/.test(value)) return;
    if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(value)) return;
    // Preserve Node-style #path/module aliases, but strip asset queries/anchors.
    value = module && /^#[^/#?]+\//.test(value)
      ? '#' + value.slice(1).replace(/[?#].*$/, '')
      : value.replace(/[?#].*$/, '');
    if (!value || /[*{}]/.test(value) || (!module && !/[/.\\]/.test(value))) return;
    const key = `${module ? 1 : 0}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    references.push({ value, module });
  }
  const quoted = /"((?:\\[^\r\n]|[^"\\\r\n])*)"|'((?:\\[^\r\n]|[^'\\\r\n])*)'|`((?:\\[^\r\n]|[^`\\\r\n])*)`/g;
  for (const match of code.matchAll(quoted)) {
    const value = match[1] ?? match[2] ?? match[3];
    const prefix = code.slice(Math.max(0, match.index! - 100), match.index);
    const module = /\b(?:from|import|require|include|include_once|require_once|extends|src|href)\s*(?:\(\s*|=\s*)?$/.test(prefix);
    if (value.startsWith('#') && /\b(?:src|href)\s*=\s*$/.test(prefix)) continue;
    add(value, module);
  }
  for (const match of code.matchAll(/\burl\(\s*([^\s)'"`]+)\s*\)/g)) add(match[1]);
  for (const match of code.matchAll(/^\s*#\s*include\s*<([^>\r\n]+)>/gm)) add(match[1], true);
  for (const match of code.matchAll(/^\s*(?:source|\.)\s+([^\s;'"`]+)/gm)) add(match[1], true);
  if (python) {
    for (const match of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import\b([^\r\n]*)|import\s+([\w.]+))/gm)) {
      const raw = match[1] ?? match[3];
      const dots = /^\.+/.exec(raw)?.[0].length ?? 0;
      const prefix = dots ? dots === 1 ? './' : '../'.repeat(dots - 1) : '';
      if (dots === raw.length) {
        const names = (match[2] ?? '').replace(/#.*$/, '').trim().replace(/^\(\s*|\s*\)$/g, '');
        for (const part of names.split(',')) {
          const name = /^\s*([a-z_]\w*)(?:\s+as\s+[a-z_]\w*)?\s*$/i.exec(part)?.[1];
          if (name) add(prefix + name, true);
        }
      } else add(prefix + raw.slice(dots).replace(/\./g, '/'), true);
    }
  }
  return references;
}

/** A small set of filename variants, rather than compiler/module resolution. */
function candidatePaths(path: string): string[][] {
  const basename = path.slice(path.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  if (dot >= 0 && extensions.includes(basename.slice(dot))) {
    const extension = basename.slice(dot);
    return [[path], (runtimeExtensions[extension] ?? []).map(replacement => path.slice(0, -extension.length) + replacement)];
  }
  return [[path], extensions.map(extension => path + extension), [...extensions.map(extension => `${path}/index${extension}`), `${path}/__init__.py`]];
}

function resolveIndexed(index: PathIndex, path: string): { found: boolean; id?: string } {
  for (const candidates of candidatePaths(path)) {
    const matches = new Set<string>();
    for (const candidate of candidates) for (const id of index.get(candidate) ?? []) matches.add(id);
    if (matches.size) return { found: true, ...(matches.size === 1 ? { id: matches.values().next().value } : {}) };
  }
  return { found: false };
}

/** Detect filename/path references using only the files supplied by a changeset. */
export function detectDependencies(files: readonly DependencyFile[]): DependencyGraph {
  const nodes = [...new Set(files.map(item => item.id))];
  const paths: PathIndex = new Map();
  const suffixes: PathIndex = new Map();
  for (const { id, file } of files) for (const raw of [file.path, file.previousPath]) {
    if (!raw) continue;
    const path = normalizePath(raw);
    addPath(paths, path, id);
    const parts = path.split('/');
    for (let index = 0; index < parts.length; index++) addPath(suffixes, parts.slice(index).join('/'), id);
  }

  function resolve(value: string, source: string): string | undefined {
    const normalized = value.replace(/\\/g, '/');
    const directory = source.slice(0, source.lastIndexOf('/') + 1);
    if (/^\.{1,2}\//.test(normalized)) return resolveIndexed(paths, normalizePath(directory + normalized)).id;
    if (normalized.startsWith('/')) return resolveIndexed(paths, normalizePath(normalized)).id;
    const local = resolveIndexed(paths, normalizePath(directory + normalized));
    if (local.found) return local.id;
    const rooted = resolveIndexed(paths, normalizePath(normalized));
    if (rooted.found) return rooted.id;
    // A conventional alias prefix does not name an actual directory.
    const alias = normalized.replace(/^(?:@\/|~\/|#(?=[^/]+\/))/, '');
    const suffix = resolveIndexed(suffixes, normalizePath(alias));
    if (suffix.found) return suffix.id;
    // A filename is useful when unique, but never discard a qualified path:
    // an unresolved "other/utils.ts" must not connect to "src/utils.ts".
    return undefined;
  }

  const edges: DependencyEdge[] = [];
  const linked = new Map<string, Set<string>>();
  const extracted = new Map<string, Reference[]>();
  const pythonExtracted = new Map<string, Reference[]>();
  const scanned = new Map<string, Map<string, Set<string>>>();
  for (const { id, file } of files) for (const [sourcePath, content] of [[file.previousPath ?? file.path, file.before], [file.path, file.after]]) {
    if (!content) continue;
    const source = normalizePath(sourcePath);
    const sourceScans = scanned.get(id) ?? new Map<string, Set<string>>();
    scanned.set(id, sourceScans);
    const contents = sourceScans.get(source) ?? new Set<string>();
    sourceScans.set(source, contents);
    if (contents.has(content)) continue;
    contents.add(content);
    const cache = file.language === 'python' || /\.py$/i.test(source) ? pythonExtracted : extracted;
    let references = cache.get(content);
    if (!references) { references = extractReferences(content, cache === pythonExtracted); cache.set(content, references); }
    for (const reference of references) {
      const dependency = resolve(reference.value, source);
      if (dependency === undefined || dependency === id) continue;
      const targets = linked.get(dependency) ?? new Set<string>();
      linked.set(dependency, targets);
      if (targets.has(id)) continue;
      targets.add(id);
      edges.push({ source: dependency, target: id });
    }
  }
  return { nodes, edges };
}

/** Strongly connected groups in dependency-first order, restricted to the given IDs. */
export function dependencyComponents(graph: DependencyGraph, ids: readonly string[] = graph.nodes): string[][] {
  const nodes = [...new Set(ids)];
  const indexes = new Map(nodes.map((id, index) => [id, index]));
  const outgoing = nodes.map(() => [] as number[]);
  const incoming = nodes.map(() => [] as number[]);
  for (const edge of graph.edges) {
    const source = indexes.get(edge.source); const target = indexes.get(edge.target);
    if (source === undefined || target === undefined || source === target) continue;
    outgoing[source].push(target); incoming[target].push(source);
  }
  // Iterative Kosaraju traversal avoids overflowing the stack on large histories.
  const visited = new Uint8Array(nodes.length);
  const finished: number[] = [];
  for (let start = 0; start < nodes.length; start++) {
    if (visited[start]) continue;
    visited[start] = 1;
    const stack = [{ node: start, next: 0 }];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const next = outgoing[frame.node][frame.next++];
      if (next === undefined) { finished.push(frame.node); stack.pop(); }
      else if (!visited[next]) { visited[next] = 1; stack.push({ node: next, next: 0 }); }
    }
  }
  const membership = new Int32Array(nodes.length).fill(-1);
  const groups: number[][] = [];
  for (let index = finished.length - 1; index >= 0; index--) {
    const start = finished[index];
    if (membership[start] !== -1) continue;
    const group: number[] = [];
    const stack = [start];
    membership[start] = groups.length;
    while (stack.length) {
      const node = stack.pop()!; group.push(node);
      for (const next of incoming[node]) if (membership[next] === -1) { membership[next] = groups.length; stack.push(next); }
    }
    groups.push(group.sort((a, b) => a - b));
  }
  const groupEdges = groups.map(() => new Set<number>());
  const indegree = new Int32Array(groups.length);
  for (let source = 0; source < nodes.length; source++) for (const target of outgoing[source]) {
    const from = membership[source]; const to = membership[target];
    if (from !== to && !groupEdges[from].has(to)) { groupEdges[from].add(to); indegree[to]++; }
  }
  const heap: number[] = [];
  const rank = (id: number) => groups[id][0];
  function push(id: number) {
    heap.push(id); let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (rank(heap[parent]) <= rank(id)) break;
      heap[index] = heap[parent]; index = parent;
    }
    heap[index] = id;
  }
  function pop(): number {
    const first = heap[0]; const last = heap.pop()!;
    if (heap.length) {
      let index = 0;
      while (index * 2 + 1 < heap.length) {
        let child = index * 2 + 1;
        if (child + 1 < heap.length && rank(heap[child + 1]) < rank(heap[child])) child++;
        if (rank(last) <= rank(heap[child])) break;
        heap[index] = heap[child]; index = child;
      }
      heap[index] = last;
    }
    return first;
  }
  for (let id = 0; id < groups.length; id++) if (!indegree[id]) push(id);
  const ordered: string[][] = [];
  while (heap.length) {
    const id = pop(); ordered.push(groups[id].map(index => nodes[index]));
    for (const target of groupEdges[id]) if (--indegree[target] === 0) push(target);
  }
  return ordered;
}

export function orderDependencies(ids: readonly string[], graph: DependencyGraph): string[] {
  return dependencyComponents(graph, ids).flat();
}
