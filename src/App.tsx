import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Braces, GitBranch, PanelRightOpen, Keyboard, X, CircleHelp } from 'lucide-react';
import SourcePicker from './components/SourcePicker';
import Canvas, { type CanvasFile } from './components/Canvas';
import { cardHeight } from './components/FileCard';
import Explorer from './components/Explorer';
import PlaybackPanel from './components/PlaybackPanel';
import { usePlayback } from './hooks/usePlayback';
import { clampTypingSpeed, getFileStats } from './lib/playback';
import { createChangesetView } from './lib/changeset-view';
import { hasKnownCommits } from './lib/commit-metadata';
import { collapseChangeset } from './lib/collapse-changeset';
import { detectDependencies, type DependencyFile } from './lib/dependencies';
import type { Changeset } from './lib/types';

const TYPING_SPEED_KEY = 'insite.typing-speed';

export default function App() {
  const [sourceChangeset, setSourceChangeset] = useState<Changeset | null>(null);
  const [collapseChanges, setCollapseChanges] = useState(false);
  const view = useMemo(() => createChangesetView(sourceChangeset && collapseChanges ? collapseChangeset(sourceChangeset) : sourceChangeset), [sourceChangeset, collapseChanges]);
  const changeset = view.changeset;
  const [error, setError] = useState('');
  const [sidebarOpen, setSidebarOpen] = useState(() => window.matchMedia('(min-width: 900px)').matches);
  const [helpOpen, setHelpOpen] = useState(false);
  const [speed, setSpeed] = useState(() => {
    try {
      const stored = localStorage.getItem(TYPING_SPEED_KEY);
      const value = stored?.trim() ? Number(stored) : NaN;
      return Number.isInteger(value) ? clampTypingSpeed(value) : 12;
    } catch { return 12; }
  });
  const [overview, setOverview] = useState(false);
  const [playerHeight, setPlayerHeight] = useState(80);
  const canvasStructure = useMemo(() => {
    const snapshots: DependencyFile[] = [];
    const heights = new Map<string, number>();
    for (const [id, positions] of view.histories) {
      let height = 0;
      for (const { ci, fi } of positions) {
        const file = view.changeset!.commits[ci].files[fi];
        snapshots.push({ id, file });
        height = Math.max(height, cardHeight(file));
      }
      const netFile = view.fileGroups?.get(id)?.file;
      if (netFile) {
        snapshots.push({ id, file: netFile });
        height = Math.max(height, cardHeight(netFile));
      }
      heights.set(id, height);
    }
    return { dependencies: detectDependencies(snapshots), heights };
  }, [view]);
  const [canvasOrder, setCanvasOrder] = useState<{ histories: typeof view.histories; ids: string[] } | null>(null);
  const reportCanvasOrder = useCallback((ids: string[]) => {
    setCanvasOrder(previous => previous?.histories === view.histories && previous.ids.length === ids.length && previous.ids.every((id, index) => id === ids[index])
      ? previous : { histories: view.histories, ids });
  }, [view.histories]);
  const playback = usePlayback(changeset, speed, view.histories, canvasStructure.dependencies, canvasOrder?.histories === view.histories ? canvasOrder.ids : undefined);
  const knownCommits = hasKnownCommits(changeset);
  const previousStatus = useRef(playback.status);
  const showError = useCallback((message: string) => setError(message), []);
  const loadChangeset = useCallback((value: Changeset) => { setSourceChangeset(value); setError(''); setOverview(false); }, []);

  useEffect(() => {
    try { localStorage.setItem(TYPING_SPEED_KEY, String(speed)); }
    catch { /* Playback still works when browser storage is unavailable. */ }
  }, [speed]);

  useEffect(() => {
    const query = window.matchMedia('(min-width: 900px)');
    const resize = () => { if (!query.matches) setSidebarOpen(false); };
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);

  useEffect(() => {
    if (previousStatus.current === 'playing' && playback.status !== 'playing' && !playback.activeKey) setOverview(true);
    previousStatus.current = playback.status;
  }, [playback.status, playback.activeKey]);

  const stats = useMemo(() => changeset?.commits.map(commit => commit.files.map(file => file.stats ?? getFileStats(file))) ?? [], [changeset]);
  const netStats = useMemo(() => view.fileGroups && new Map([...view.fileGroups].map(([id, group]) => [id, group.file.stats ?? getFileStats(group.file)])), [view.fileGroups]);
  const totals = useMemo(() => (netStats ? [...netStats.values()] : stats.flat()).reduce((sum, item) => ({ added: sum.added + item.added, removed: sum.removed + item.removed }), { added: 0, removed: 0 }), [stats, netStats]);
  const histories = view.histories;
  const canvasFiles: CanvasFile[] = useMemo(() => {
    if (!changeset) return [];
    return [...histories.entries()].map(([id, positions]) => {
      const first = positions[0];
      const netFile = view.fileGroups?.get(id)?.file;
      let code = netFile?.before ?? changeset.commits[first.ci].files[first.fi].before;
      let displayed = first;
      let frame;
      let added = 0;
      let removed = 0;
      let touched = false;
      for (const position of positions) {
        const key = `${position.ci}:${position.fi}`;
        const complete = playback.completedKeys.has(key);
        const saved = playback.fileFrames.get(key);
        if (complete) {
          touched = true;
          code = changeset.commits[position.ci].files[position.fi].after;
          displayed = position;
          added += stats[position.ci][position.fi].added;
          removed += stats[position.ci][position.fi].removed;
          frame = undefined;
        } else if (saved) {
          touched = true;
          code = saved.frame.code;
          displayed = position;
          added += saved.frame.added;
          removed += saved.frame.removed;
          frame = saved.frame;
        }
        if (playback.activeKey === key) {
          touched = true;
          code = playback.frame.code;
          displayed = position;
          frame = playback.frame;
        }
      }
      const done = positions.every(position => playback.completedKeys.has(`${position.ci}:${position.fi}`));
      const file = netFile && (!touched || done) ? netFile : changeset.commits[displayed.ci].files[displayed.fi];
      if (done && netFile) {
        code = netFile.after;
        frame = undefined;
        ({ added, removed } = netStats!.get(id)!);
      }
      return { id, file, code, added, removed, done, frame, height: canvasStructure.heights.get(id), key: `${displayed.ci}:${displayed.fi}`, commitIndex: displayed.ci, fileIndex: displayed.fi };
    });
  }, [changeset, histories, view.fileGroups, netStats, canvasStructure, playback.completedKeys, playback.fileFrames, playback.activeKey, playback.frame, stats]);

  const selectedFile = canvasFiles.find(file => file.id === playback.selectedFileId);
  const activeCard = canvasFiles.find(file => file.key === playback.activeKey);
  const focusId = overview ? null : activeCard?.id ?? selectedFile?.id ?? null;
  const selectFile = useCallback((ci: number, fi: number) => { setOverview(false); playback.selectFile(ci, fi); }, [playback.selectFile]);
  const selectHistory = useCallback((id: string) => { setOverview(false); playback.selectHistory(id); }, [playback.selectHistory]);
  const selectCommit = useCallback((ci: number) => { if (knownCommits) { setOverview(false); playback.selectCommit(ci); } }, [playback.selectCommit, knownCommits]);
  const clearSelection = useCallback(() => { playback.selectHistory(null); setOverview(true); }, [playback.selectHistory]);
  const navigate = useCallback((action: () => void) => { setOverview(false); action(); }, []);
  const toggle = useCallback(() => { if (playback.canPlay || playback.status === 'playing') { setOverview(false); playback.toggle(); } }, [playback.canPlay, playback.status, playback.toggle]);
  const stop = useCallback(() => { setOverview(true); playback.stop(); }, [playback.stop]);
  const goToStart = useCallback(() => { setOverview(true); playback.goToStart(); }, [playback.goToStart]);
  const goToEnd = useCallback(() => { setOverview(true); playback.goToEnd(); }, [playback.goToEnd]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return;
      if (helpOpen && event.key === 'Tab') { event.preventDefault(); document.querySelector<HTMLButtonElement>('.help-dialog button')?.focus(); return; }
      if (event.key === 'Escape') { if (helpOpen) setHelpOpen(false); else { playback.pause(); setOverview(true); } return; }
      if (helpOpen || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.code === 'Space') { event.preventDefault(); toggle(); }
      if (event.key === 'Home') { event.preventDefault(); goToStart(); }
      if (event.key === 'End') { event.preventDefault(); goToEnd(); }
      if (event.key === 'ArrowRight') { event.preventDefault(); if (!event.shiftKey) navigate(playback.nextFile); else if (knownCommits) navigate(playback.nextCommit); }
      if (event.key === 'ArrowLeft') { event.preventDefault(); if (!event.shiftKey) navigate(playback.previousFile); else if (knownCommits) navigate(playback.previousCommit); }
      if (event.key.toLowerCase() === 's') stop();
      if (event.key === '?') setHelpOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playback.pause, playback.nextFile, playback.previousFile, playback.nextCommit, playback.previousCommit, toggle, stop, goToStart, goToEnd, navigate, helpOpen, knownCommits]);

  return <div className="app-shell" style={{ '--player-height': `${playerHeight}px` } as CSSProperties}>
    <div className="canvas-background" />
    <header className="app-header">
      <a className="brand" href="/" aria-label="Insite home"><span className="brand-symbol"><Braces size={22} strokeWidth={1.7} /><i /></span><span>insite</span></a>
      <SourcePicker changeset={sourceChangeset} exportChangeset={changeset} onLoad={loadChangeset} onError={showError} />
      <div className="header-actions"><label className="collapse-option" title="Combine all changes into one before/after changeset"><input type="checkbox" checked={collapseChanges} disabled={!sourceChangeset} onChange={event => { playback.pause(); setCollapseChanges(event.currentTarget.checked); setOverview(true); }} />Collapse changes</label><button className="help-button" onClick={() => setHelpOpen(true)} title="Keyboard shortcuts (?)"><Keyboard size={16} /><span>Shortcuts</span><kbd>?</kbd></button></div>
    </header>
    <main>
      <section className="changeset-heading" aria-label="Changeset summary">
        <h1>{changeset?.title ?? 'Insite'}</h1>
        <div className="changeset-details">{changeset ? <>{knownCommits && <><span><GitBranch size={13} /> {changeset.commits.length} {changeset.commits.length === 1 ? 'commit' : 'commits'}</span><span className="detail-dot">·</span></>}<span>{histories.size} {histories.size === 1 ? 'file' : 'files'} changed</span><span className="detail-dot">·</span><span className="added">+{totals.added.toLocaleString()}</span><span className="removed">−{totals.removed.toLocaleString()}</span><span className="bytes-label">bytes</span></> : <span>Select a changeset to view file changes.</span>}</div>
      </section>
      {changeset ? canvasFiles.length ? <Canvas files={canvasFiles} dependencies={canvasStructure.dependencies} activeKey={playback.activeKey} focusId={focusId} selectedId={playback.selectedFileId} playing={playback.status === 'playing'} viewportLine={playback.viewportLine} onSelect={selectHistory} onDeselect={clearSelection} onOverview={() => { playback.pause(); setOverview(true); }} onOrder={reportCanvasOrder} sidebarOpen={sidebarOpen} /> : <div className="empty-state"><h2>{collapseChanges ? 'No net changes' : 'No file changes'}</h2></div> : <div className="empty-state"><Braces size={40} /><h2>No changeset selected</h2><p>Choose a GitHub URL or import a saved changeset above.</p></div>}
      {changeset && sidebarOpen ? <Explorer changeset={changeset} fileGroups={view.fileGroups} commitIndex={playback.commitIndex} fileIndex={playback.fileIndex} onSelectFile={selectFile} onSelectCommit={selectCommit} onClose={() => setSidebarOpen(false)} /> : <button className="explorer-toggle icon-button" onClick={() => setSidebarOpen(true)} title="Open explorer" aria-label="Open explorer"><PanelRightOpen size={19} /></button>}
    </main>
    <PlaybackPanel changeset={changeset} playback={playback} knownCommits={knownCommits} speed={speed} selectedName={selectedFile?.file.path} onSpeed={setSpeed} onToggle={toggle} onStop={stop} onStart={goToStart} onEnd={goToEnd} onNavigate={navigate} onSelectCommit={selectCommit} onClearSelection={clearSelection} onHeight={setPlayerHeight} />
    {error && <div className="error-toast" role="alert"><CircleHelp size={17} /><span>{error}</span><button className="icon-button" aria-label="Dismiss error" onClick={() => setError('')}><X size={15} /></button></div>}
    {helpOpen && <div className="modal-backdrop" onClick={event => { if (event.target === event.currentTarget) setHelpOpen(false); }}><section className="help-dialog" role="dialog" aria-modal="true" aria-labelledby="help-title"><div className="popover-heading"><span id="help-title">Keyboard shortcuts</span><button autoFocus className="icon-button" aria-label="Close shortcuts" onClick={() => setHelpOpen(false)}><X size={17} /></button></div><div className="shortcut"><span>Play / pause</span><kbd>Space</kbd></div><div className="shortcut"><span>Go to start / end</span><span><kbd>Home</kbd> <kbd>End</kbd></span></div><div className="shortcut"><span>Previous / next file</span><span><kbd>←</kbd> <kbd>→</kbd></span></div>{knownCommits && <div className="shortcut"><span>Previous / next commit</span><span><kbd>Shift</kbd> + <kbd>← / →</kbd></span></div>}<div className="shortcut"><span>Stop and reset</span><kbd>S</kbd></div><div className="shortcut"><span>Fit all files / close panel</span><kbd>Esc</kbd></div><div className="help-note"><span>Drag the canvas to pan. Scroll to zoom.</span><span>Select a file to play its remaining changes.</span><span>Click the canvas or clear the selection to play all files.</span></div></section></div>}
  </div>;
}
