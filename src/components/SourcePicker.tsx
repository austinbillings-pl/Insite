import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Check, Github, FolderOpen, Upload, ArrowRight, LoaderCircle, X, FileCode2, Download, History } from 'lucide-react';
import type { Changeset, RecentChangesetSummary } from '../lib/types';
import { loadChangesetFile, validateChangeset, MAX_IMPORT_FILE_BYTES } from '../lib/changesets';
import { readGitHubImport, type ImportProgress } from '../lib/import-stream';
import { packChangeset } from '../lib/changeset-transfer';
import '../import-progress.css';

type Saved = { id: string; title: string; description?: string; commits: number; files: number };
type Props = { changeset: Changeset | null; exportChangeset?: Changeset | null; onLoad: (changeset: Changeset) => void; onError: (message: string) => void };

export default function SourcePicker({ changeset, exportChangeset, onLoad, onError }: Props) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [recent, setRecent] = useState<RecentChangesetSummary[]>([]);
  const [url, setUrl] = useState('');
  const [pending, setPending] = useState<'load' | 'clear' | null>(null);
  const busy = pending !== null;
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [error, setError] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const recentRevision = useRef(0);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // A list requested before Clear must not restore the old history.
    const revision = recentRevision.current;
    const lists = [
      { endpoint: '/api/changesets', label: 'saved changesets', update: setSaved },
      { endpoint: '/api/recents', label: 'recent changesets', update: (items: RecentChangesetSummary[]) => {
        if (revision === recentRevision.current) setRecent(items);
      } },
    ];
    for (const { endpoint, label, update } of lists) {
      fetch(endpoint).then(async response => { if (!response.ok) throw new Error(`Could not load ${label}.`); return response.json(); }).then(value => { if (!cancelled) update(value); }).catch(error => { if (!cancelled) onError(error.message); });
    }
    return () => { cancelled = true; };
  }, [open, onError]);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', escape); };
  }, [open]);
  async function clearRecents() {
    setPending('clear'); setError('');
    try {
      const response = await fetch('/api/recents', { method: 'DELETE' });
      if (!response.ok) throw new Error();
      recentRevision.current++;
      setRecent([]);
    } catch {
      setError('Could not clear recent changesets. Try again.');
    } finally { setPending(null); }
  }
  async function load(endpoint: string, body?: object) {
    setPending('load'); setError(''); setProgress(body ? { message: 'Loading changeset' } : null);
    try {
      const response = await fetch(endpoint, body ? { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' }, body: JSON.stringify(body) } : undefined);
      let value: Changeset;
      if (body) value = await readGitHubImport(response, setProgress);
      else {
        const saved = await response.json();
        if (!response.ok) throw new Error(saved.error ?? 'Unable to load changeset.');
        value = validateChangeset(saved);
      }
      onLoad(value); setOpen(false);
    } catch (e) { setError(e instanceof Error ? e.message : 'Unable to load changeset.'); }
    finally { setPending(null); setProgress(null); }
  }
  function download() {
    const value = exportChangeset ?? changeset;
    if (!value) return;
    const blob = new Blob([JSON.stringify(packChangeset(value), null, 2)], { type: 'application/json' });
    const objectUrl = URL.createObjectURL(blob); const a = document.createElement('a'); a.href = objectUrl; a.download = `${value.id.replace(/[^\w-]/g, '-')}.insite.json`; a.click(); URL.revokeObjectURL(objectUrl);
  }
  return <div className="source-picker" ref={ref}>
    <button className={`source-trigger ${open ? 'open' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open} aria-label="Select data source"><span className="source-icon">{changeset?.source?.kind.startsWith('github') ? <Github size={15} /> : <FolderOpen size={15} />}</span><span className="source-kind">{changeset?.source?.kind.startsWith('github') ? 'GitHub' : 'Local changeset'}</span><span className="source-divider" /><span className="source-current">{changeset?.source?.label ?? changeset?.title ?? 'Choose a source'}</span><ChevronDown size={13} /></button>
    {open && <div className="source-popover" onKeyDown={event => {
      // Let Space activate the focused button without toggling playback.
      if (event.code === 'Space') event.stopPropagation();
    }}>
      <div className="popover-heading"><span>Open a changeset</span><button className="icon-button" onClick={() => setOpen(false)} aria-label="Close source picker"><X size={15} /></button></div>
      <form onSubmit={e => { e.preventDefault(); void load('/api/github', { url }); }}><label htmlFor="github-url"><Github size={14} /> FROM GITHUB</label><div className="source-url"><input id="github-url" type="url" placeholder="Paste a pull request or commit URL" value={url} onChange={e => setUrl(e.target.value)} required disabled={busy} /><button disabled={busy || !url.trim()} aria-label="Load GitHub changeset">{pending === 'load' ? <LoaderCircle size={16} className="spin" /> : <ArrowRight size={16} />}</button></div><p className="source-hint">Uses your local GitHub CLI sign-in.</p></form>
      {busy && progress && <div className="source-import-progress" role="status" aria-live="polite"><LoaderCircle size={13} className="spin" /><span>{progress.message}</span>{progress.completed !== undefined && <output>{progress.completed.toLocaleString()}{progress.total !== undefined ? ` / ${progress.total.toLocaleString()}` : ''}</output>}</div>}
      {recent.length > 0 && <>
        <div className="source-section-label">
          <History size={14} /> RECENT CHANGESETS
          <button type="button" className="clear-recents" aria-label="Clear recent changesets" disabled={busy} onClick={clearRecents}>
            {pending === 'clear' ? 'Clearing…' : 'Clear'}
          </button>
        </div>
        <div className="saved-list recent-list" aria-label="Recent changesets">{recent.map(item => <button disabled={busy} key={item.key} className="saved-item recent-item" title={`${item.source?.label ?? item.title}\nOpened ${new Date(item.openedAt).toLocaleString()}`} onClick={() => void load(`/api/recents/${encodeURIComponent(item.key)}`)}>{item.source?.kind.startsWith('github') ? <Github size={17} /> : <FileCode2 size={17} />}<span><strong>{item.title}</strong><small>{item.source?.label && <>{item.source.label} · </>}{item.files} {item.files === 1 ? 'file' : 'files'}</small></span>{changeset?.id === item.id && <Check size={14} className="added" />}</button>)}</div>
      </>}
      <div className="source-section-label"><FolderOpen size={14} /> SAVED CHANGESETS</div>
      <div className="saved-list">{saved.map(item => <button disabled={busy} key={item.id} className="saved-item" onClick={() => void load(`/api/changesets/${encodeURIComponent(item.id)}`)}><FileCode2 size={17} /><span><strong>{item.title}</strong><small>{item.commits} commits · {item.files} files</small></span>{changeset?.id === item.id && <Check size={14} className="added" />}</button>)}{!saved.length && <p className="source-hint">Save .insite.json or .diff files in changesets/.</p>}</div>
      {error && <div className="source-error" role="alert">{error}</div>}
      <div className="source-actions"><button disabled={busy} onClick={() => uploadRef.current?.click()}><Upload size={14} /> Import a file<span>.json / .diff / .patch</span></button>{changeset && <button onClick={download}><Download size={14} /> Export changeset</button>}</div>
    </div>}
    <input ref={uploadRef} className="sr-only" aria-label="Upload a changeset file" type="file" accept=".json,.diff,.patch" disabled={busy} onChange={async event => {
      const input = event.currentTarget;
      const file = input.files?.[0];
      if (!file) return;
      setPending('load'); setError('');
      try {
        if (file.size > MAX_IMPORT_FILE_BYTES) throw new Error('Choose a changeset smaller than 200 MB.');
        const value = loadChangesetFile(await file.text(), file.name);
        let recentError = '';
        try {
          const response = await fetch('/api/recents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(packChangeset(value)) });
          if (!response.ok) {
            const failure = await response.json();
            throw new Error(failure.error ?? 'The recent changeset could not be saved.');
          }
        } catch (error) { recentError = error instanceof Error ? error.message : 'The recent changeset could not be saved.'; }
        onLoad(value); setOpen(false);
        if (recentError) onError(`Could not add this changeset to recents: ${recentError}`);
      } catch (error) { setError(error instanceof Error ? error.message : 'Unable to import file.'); }
      finally { input.value = ''; setPending(null); }
    }} />
  </div>;
}
