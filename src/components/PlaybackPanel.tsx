import { useEffect, useRef, type CSSProperties } from 'react';
import { Play, Pause, Square, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, SkipBack, SkipForward, GitCommitHorizontal, FileCode2, X } from 'lucide-react';
import type { usePlayback } from '../hooks/usePlayback';
import { MAX_TYPING_SPEED } from '../lib/playback';
import type { Changeset } from '../lib/types';

type Playback = ReturnType<typeof usePlayback>;
type Props = {
  changeset: Changeset | null;
  playback: Playback;
  knownCommits: boolean;
  speed: number;
  selectedName?: string;
  onSpeed: (speed: number) => void;
  onToggle: () => void;
  onStop: () => void;
  onStart: () => void;
  onEnd: () => void;
  onNavigate: (action: () => void) => void;
  onSelectCommit: (index: number) => void;
  onClearSelection: () => void;
  onHeight: (height: number) => void;
};

export default function PlaybackPanel({ changeset, playback, knownCommits, speed, selectedName, onSpeed, onToggle, onStop, onStart, onEnd, onNavigate, onSelectCommit, onClearSelection, onHeight }: Props) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => onHeight(Math.ceil(entry.target.getBoundingClientRect().height)));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [onHeight]);
  const commit = changeset?.commits[playback.commitIndex];
  const file = commit?.files[playback.fileIndex];
  const changes = changeset?.commits.reduce((sum, item) => sum + item.files.length, 0) ?? 0;
  const position = playback.positionIndex + 1;
  const date = commit?.date ? new Date(commit.date) : null;
  const dateLabel = date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  const playing = playback.status === 'playing';
  const selectedComplete = Boolean(playback.selectedFileId && !playback.canPlay && !playing);

  return <section ref={ref} className="playback-panel" aria-label="Playback controls">
    <div className="playback-progress" role="progressbar" aria-label="Changeset progress" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(playback.progress * 100)}><div style={{ width: `${playback.progress * 100}%` }} /></div>
    <div className="playback-main">
      <div className="transport">
        <button className="transport-button" disabled={!changes} onClick={onStart} title="Go to start: before all changes (Home)" aria-label="Go to start"><SkipBack size={17} /></button>
        <button className="transport-button" disabled={!knownCommits || playback.commitIndex === 0} onClick={() => onNavigate(playback.previousCommit)} title={knownCommits ? 'Previous commit (Shift + ←)' : 'Commit history is unavailable for this diff'} aria-label="Previous commit"><ChevronsLeft size={20} /></button>
        <button className="transport-button" disabled={!changes || position <= 1} onClick={() => onNavigate(playback.previousFile)} title="Previous file (←)" aria-label="Previous file"><ChevronLeft size={22} /></button>
        <button className={`play-button ${playing ? 'is-playing' : ''}`} disabled={!playing && !playback.canPlay} onClick={onToggle} title={selectedComplete ? 'This file has no remaining changes' : 'Play / pause (Space)'} aria-label={playing ? 'Pause playback' : 'Play changeset'}>{playing ? <Pause size={19} fill="currentColor" /> : <Play size={19} fill="currentColor" />}</button>
        <button className="transport-button stop-button" disabled={!changes || playback.status === 'idle' && !playback.selectedFileId} onClick={onStop} title="Stop and reset (S)" aria-label="Stop playback"><Square size={15} fill="currentColor" /></button>
        <button className="transport-button" disabled={!changes || position >= changes} onClick={() => onNavigate(playback.nextFile)} title="Next file (→)" aria-label="Next file"><ChevronRight size={22} /></button>
        <button className="transport-button" disabled={!knownCommits || playback.commitIndex >= (changeset?.commits.length ?? 0) - 1} onClick={() => onNavigate(playback.nextCommit)} title={knownCommits ? 'Next commit (Shift + →)' : 'Commit history is unavailable for this diff'} aria-label="Next commit"><ChevronsRight size={20} /></button>
        <button className="transport-button" disabled={!changes} onClick={onEnd} title="Go to end: after all changes (End)" aria-label="Go to end"><SkipForward size={17} /></button>
      </div>
      <div className="playback-divider" />
      <div className="now-playing">
        <div className="commit-title-row">{knownCommits ? <><GitCommitHorizontal size={16} />{commit?.hash && <span className="commit-hash mono">{commit.hash.slice(0, 7)}</span>}</> : <FileCode2 size={16} />}<span className="player-commit-message" title={knownCommits ? commit?.message : file?.path}>{knownCommits ? commit?.message.split('\n')[0] : selectedName ?? file?.path ?? 'File changes'}</span></div>
        <div className="commit-byline">{knownCommits && commit?.author ? <><span className="author-avatar">{commit.author.slice(0, 1).toUpperCase()}</span><span>{commit.author}</span>{dateLabel && <><span>·</span><time title={date!.toLocaleString()}>{dateLabel}</time></>}</> : <span>{knownCommits ? 'Commit playback' : 'File changes · no commit history'}</span>}{selectedName ? <span className="selected-file-label" title={selectedName}><span>{selectedName.split('/').pop()}</span><button className="icon-button" aria-label="Clear file selection" title="Play all files" onClick={onClearSelection}><X size={11} /></button></span> : <span className="player-file-label">{knownCommits && file && <><span>·</span>{file.path.split('/').pop()}</>}</span>}</div>
      </div>
      <div className="playback-counters">
        {knownCommits && <div className="playback-position commit-position"><span>{String(playback.commitIndex + 1).padStart(2, '0')}<span className="position-separator">/</span><span className="muted">{String(changeset?.commits.length ?? 0).padStart(2, '0')}</span></span><small>COMMIT</small><div className="commit-track">{changeset?.commits.map((item, index) => <button key={`${item.id}:${index}`} onClick={() => onSelectCommit(index)} className={`${index === playback.commitIndex ? 'current' : ''} ${item.files.every((_, fi) => playback.completedKeys.has(`${index}:${fi}`)) ? 'past' : ''}`} title={`Commit ${index + 1}: ${item.message.split('\n')[0]}`} aria-label={`Go to commit ${index + 1}`} />)}</div></div>}
        <div className="playback-position changes-position"><span>{String(playback.completedKeys.size).padStart(2, '0')}<span className="position-separator">/</span><span className="muted">{String(changes).padStart(2, '0')}</span></span><small>CHANGES</small></div>
      </div>
      <div className="speed-control" style={{ '--speed-fill': `${(speed - 1) / (MAX_TYPING_SPEED - 1) * 100}%` } as CSSProperties}><label className="speed-label" htmlFor="typing-speed"><span>Typing speed</span><output htmlFor="typing-speed">{speed} chars/s</output></label><input id="typing-speed" aria-label="Typing speed" type="range" min="1" max={MAX_TYPING_SPEED} step="1" value={speed} aria-valuetext={`${speed} characters per second`} onChange={event => onSpeed(Number(event.currentTarget.value))} /></div>
    </div>
  </section>;
}
