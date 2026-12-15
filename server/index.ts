import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChangesetSummary } from '../src/lib/types';
import { packChangeset } from '../src/lib/changeset-transfer';
import { MAX_IMPORT_FILE_BYTES, validateChangeset } from '../src/lib/changesets';
import { startGitHubImport } from './github-imports';
import { savedChangesets } from './saved-changesets';
import { recentChangesets } from './recent-changesets';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const changesetsDir = resolve(root, 'changesets');
const port = Number(process.env.PORT ?? 5173);
const production = process.argv.includes('--production') || process.env.NODE_ENV === 'production';
const allowedHosts = new Set([`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]);

function respond(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(value));
}

async function body(req: IncomingMessage, maximum = 4096): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maximum) throw new Error('Request body is too large.');
    chunks.push(bytes);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch { throw new Error('The request must contain a JSON object.'); }
}

async function api(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
  if (!pathname.startsWith('/api/')) return false;
  if (!allowedHosts.has(req.headers.host ?? '')) { respond(res, 403, { error: 'This local API only accepts localhost requests.' }); return true; }
  const origin = req.headers.origin;
  if (origin && ![`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`].includes(origin)) { respond(res, 403, { error: 'Cross-origin requests are not allowed.' }); return true; }
  try {
    if (req.method === 'GET' && pathname === '/api/changesets') {
      const changesets = await savedChangesets(changesetsDir);
      const summaries: ChangesetSummary[] = changesets.map(change => ({ id: change.id, title: change.title, description: change.description, commits: change.commits.length, files: change.source?.kind === 'github-pr' && change.netFiles !== undefined ? change.netFiles.length : new Set(change.commits.flatMap(commit => commit.files.map(file => file.path))).size }));
      respond(res, 200, summaries);
    } else if (req.method === 'GET' && pathname.startsWith('/api/changesets/')) {
      const id = decodeURIComponent(pathname.slice('/api/changesets/'.length));
      const changeset = (await savedChangesets(changesetsDir)).find(change => change.id === id);
      if (changeset) {
        try { await recentChangesets.remember(changeset); }
        catch (error) { console.warn('Insite could not save a recent changeset:', error instanceof Error ? error.message : error); }
      }
      respond(res, changeset ? 200 : 404, changeset ? packChangeset(changeset) : { error: 'Saved changeset not found.' });
    } else if (req.method === 'GET' && pathname === '/api/recents') {
      respond(res, 200, await recentChangesets.list());
    } else if (req.method === 'DELETE' && pathname === '/api/recents') {
      await recentChangesets.clear();
      respond(res, 200, []);
    } else if (req.method === 'GET' && pathname.startsWith('/api/recents/')) {
      const key = decodeURIComponent(pathname.slice('/api/recents/'.length));
      const changeset = await recentChangesets.open(key);
      respond(res, changeset ? 200 : 404, changeset ? packChangeset(changeset) : { error: 'Recent changeset not found.' });
    } else if (req.method === 'POST' && pathname === '/api/recents') {
      if (!req.headers['content-type']?.startsWith('application/json')) { respond(res, 415, { error: 'Use application/json for recent changesets.' }); return true; }
      const changeset = validateChangeset(await body(req, MAX_IMPORT_FILE_BYTES));
      respond(res, 201, await recentChangesets.remember(changeset));
    } else if (req.method === 'POST' && pathname === '/api/github') {
      if (!req.headers['content-type']?.startsWith('application/json')) { respond(res, 415, { error: 'Use application/json for GitHub imports.' }); return true; }
      const { url } = await body(req);
      if (req.headers.accept?.includes('application/x-ndjson')) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Connection: 'keep-alive' });
        res.setTimeout(0);
        res.flushHeaders();
        const send = (event: object) => { if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event) + '\n'); };
        try {
          const subscription = startGitHubImport(url, progress => send({ type: 'progress', ...progress }));
          res.once('close', subscription.unsubscribe);
          try {
            const changeset = await subscription.result;
            send({ type: 'complete', changeset: packChangeset(changeset) });
          } finally {
            res.off('close', subscription.unsubscribe);
            subscription.unsubscribe();
          }
        } catch (error) {
          send({ type: 'error', message: error instanceof Error ? error.message : 'Unable to load this changeset.' });
        } finally { if (!res.destroyed && !res.writableEnded) res.end(); }
      } else {
        const subscription = startGitHubImport(url);
        res.once('close', subscription.unsubscribe);
        try {
          const changeset = await subscription.result;
          if (!res.destroyed && !res.writableEnded) respond(res, 200, packChangeset(changeset));
        } finally {
          res.off('close', subscription.unsubscribe);
          subscription.unsubscribe();
        }
      }
    } else respond(res, 404, { error: 'API route not found.' });
  } catch (error) {
    if (res.headersSent) { if (!res.destroyed && !res.writableEnded) res.end(); }
    else respond(res, 400, { error: error instanceof Error ? error.message : 'Unable to load this changeset.' });
  }
  return true;
}

const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

const vite = production ? null : await (await import('vite')).createServer({ root, server: { middlewareMode: true }, appType: 'spa' });
const server = createServer(async (req, res) => {
  let pathname: string;
  try { pathname = new URL(req.url ?? '/', `http://localhost:${port}`).pathname; } catch { respond(res, 400, { error: 'Invalid URL.' }); return; }
  if (await api(req, res, pathname)) return;
  if (vite) { vite.middlewares(req, res); return; }
  try {
    const dist = resolve(root, 'dist');
    let target = resolve(dist, `.${decodeURIComponent(pathname)}`);
    if (target !== dist && !target.startsWith(dist + sep)) { res.writeHead(403).end(); return; }
    try { if (!(await stat(target)).isFile()) target = resolve(dist, 'index.html'); } catch { target = resolve(dist, 'index.html'); }
    const content = await readFile(target);
    res.writeHead(200, { 'Content-Type': mime[extname(target)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff' });
    res.end(content);
  } catch { res.writeHead(500, { 'Content-Type': 'text/plain' }).end('Build the app with npm run build before starting production mode.'); }
});

server.listen(port, '127.0.0.1', () => console.log(`\n  Insite is ready at http://localhost:${port}\n`));
server.on('error', error => { console.error(error.message); process.exitCode = 1; });
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { server.close(); void vite?.close(); });
