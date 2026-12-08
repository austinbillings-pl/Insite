import { buildFileHistories, type FilePosition } from './file-history';
import { applyOperation, buildTimeline, getCharacterOperation, type AnimationFrame, type Timeline } from './playback';
import { BOUNDARY_PAUSE_MS, getTypingBoundaryDelay } from './typing-timing';
import { getSymbolRanges } from './symbol-ranges';
import { dependencyComponents, detectDependencies, type DependencyGraph } from './dependencies';
import type { Changeset, FileChange } from './types';

export type PlaybackStatus = 'idle' | 'playing' | 'paused' | 'finished';
export type PlaybackPhase = 'lead' | 'typing' | 'boundary' | 'selection' | 'line-hold' | 'scroll' | 'hold';
export const PLAYBACK_DELAYS = { lead: 650, boundary: BOUNDARY_PAUSE_MS, selection: 500, 'line-hold': 500, scroll: 450, hold: 3000 } as const;
export interface FilePlaybackFrame { frame: AnimationFrame; cursor: number; offset: number; characters: number; phase?: PlaybackPhase; viewportLine?: number }
export interface PlaybackPosition { key: string; commitIndex: number; fileIndex: number; historyId: string; file: FileChange }
interface CachedTimeline { timeline: Timeline; characters: number; symbolRanges: ReturnType<typeof getSymbolRanges> }
export const SYMBOL_TYPING_SPEED_FACTOR = 0.8;
export interface PlaybackModel {
  positions: PlaybackPosition[];
  byKey: Map<string, PlaybackPosition>;
  histories: Map<string, string[]>;
  timelines: Map<string, CachedTimeline>;
}
export interface PlaybackState {
  status: PlaybackStatus;
  positionKey: string | null;
  currentKey: string | null;
  selectedFileId: string | null;
  phase: PlaybackPhase;
  viewportLine?: number;
  fileFrames: Map<string, FilePlaybackFrame>;
  completedKeys: Set<string>;
  leadDone: Set<string>;
}
export interface BoundPlaybackState { model: PlaybackModel; state: PlaybackState }
export type PlaybackAction =
  | { type: 'play' | 'pause' | 'start' | 'end' | 'tick' }
  | { type: 'select-history'; id: string | null }
  | { type: 'seek'; key: string };

/** One rank per file history, including paths through files unchanged in a commit. */
function dependencyRanks(graph: DependencyGraph): Map<string, number> {
  const groups = dependencyComponents(graph);
  const membership = new Map<string, number>();
  groups.forEach((group, index) => group.forEach(id => membership.set(id, index)));
  const outgoing = groups.map(() => new Set<number>());
  for (const { source, target } of graph.edges) {
    const from = membership.get(source);
    const to = membership.get(target);
    if (from !== undefined && to !== undefined && from !== to) outgoing[from].add(to);
  }
  const ranks = groups.map(() => 0);
  // Components are dependency-first, so every predecessor rank is final here.
  groups.forEach((_, from) => {
    for (const to of outgoing[from]) ranks[to] = Math.max(ranks[to], ranks[from] + 1);
  });
  return new Map(groups.flatMap((group, index) => group.map(id => [id, ranks[index]] as const)));
}

export function createPlaybackModel(changeset: Changeset | null, fileHistories: Map<string, FilePosition[]> = buildFileHistories(changeset), dependencies?: DependencyGraph): PlaybackModel {
  const historyByKey = new Map<string, string>();
  const histories = new Map<string, string[]>();
  for (const [id, positions] of fileHistories) {
    const keys = positions.map(({ ci, fi }) => `${ci}:${fi}`);
    histories.set(id, keys);
    for (const key of keys) historyByKey.set(key, id);
  }
  const commits = changeset?.commits.map((commit, commitIndex) =>
    commit.files.map((file, fileIndex) => {
      const key = `${commitIndex}:${fileIndex}`;
      return { key, commitIndex, fileIndex, historyId: historyByKey.get(key)!, file };
    })) ?? [];
  const graph = dependencies ?? detectDependencies(commits.flat().map(({ historyId: id, file }) => ({ id, file })));
  const ranks = dependencyRanks(graph);
  // Only reorder each commit's playback queue. Imported indexes still identify
  // sidebar selections, saved frames, and each file's chronological history.
  const positions = commits.flatMap(entries => entries.sort((left, right) =>
    (ranks.get(left.historyId) ?? 0) - (ranks.get(right.historyId) ?? 0) || left.fileIndex - right.fileIndex));
  return { positions, byKey: new Map(positions.map(position => [position.key, position])), histories, timelines: new Map() };
}

/** Use actual card positions without replacing file identities or their cached playback. */
export function orderPlaybackModel(model: PlaybackModel, visualOrder?: readonly string[]): PlaybackModel {
  if (!visualOrder?.length) return model;
  const ranks = new Map<string, number>();
  for (const id of visualOrder) if (!ranks.has(id)) ranks.set(id, ranks.size);
  const fallback = new Map(model.positions.map((position, index) => [position.key, index]));
  const positions = [...model.positions].sort((left, right) =>
    left.commitIndex - right.commitIndex
    || (ranks.get(left.historyId) ?? ranks.size) - (ranks.get(right.historyId) ?? ranks.size)
    || fallback.get(left.key)! - fallback.get(right.key)!);
  return positions.every((position, index) => position === model.positions[index]) ? model : { ...model, positions };
}

export function timelineFor(model: PlaybackModel, key: string): CachedTimeline {
  let cached = model.timelines.get(key);
  if (!cached) {
    const file = model.byKey.get(key)!.file;
    const timeline = buildTimeline(file);
    cached = { timeline, characters: timeline.operations.reduce((sum, operation) => sum + Array.from(operation.text).length, 0), symbolRanges: getSymbolRanges(file.after, file) };
    model.timelines.set(key, cached);
  }
  return cached;
}

export function initialPlaybackState(model: PlaybackModel): PlaybackState {
  return { status: 'idle', positionKey: model.positions[0]?.key ?? null, currentKey: null, selectedFileId: null, phase: 'lead', fileFrames: new Map(), completedKeys: new Set(), leadDone: new Set() };
}

/** A replacement changeset must never render progress from the previous model. */
export function playbackStateForModel(model: PlaybackModel, stored: BoundPlaybackState): PlaybackState {
  return stored.model === model ? stored.state : initialPlaybackState(model);
}

/** A newly arranged canvas updates the initial target, while ongoing playback keeps its exact state. */
export function playbackStateForOrder(model: PlaybackModel, state: PlaybackState): PlaybackState {
  const first = model.positions[0]?.key ?? null;
  return state.status === 'idle' && state.currentKey === null && state.selectedFileId === null
    && state.completedKeys.size === 0 && state.fileFrames.size === 0 && state.positionKey !== first
    ? { ...state, positionKey: first }
    : state;
}

export function frameFor(model: PlaybackModel, state: PlaybackState, key: string): FilePlaybackFrame {
  const saved = state.fileFrames.get(key);
  if (saved) return saved;
  const file = model.byKey.get(key)!.file;
  if (state.completedKeys.has(key)) {
    const { timeline, characters } = timelineFor(model, key);
    return { frame: { code: file.after, added: timeline.totalAdded, removed: timeline.totalRemoved }, cursor: timeline.operations.length, offset: 0, characters };
  }
  return { frame: { code: file.before, added: 0, removed: 0 }, cursor: 0, offset: 0, characters: 0 };
}

/** Added-character indexes follow the final file, including partial identifier edits. */
export function playbackTypingSpeedFactor(model: PlaybackModel, state: PlaybackState): number {
  if (state.phase !== 'typing' || !state.currentKey) return 1;
  const saved = frameFor(model, state, state.currentKey);
  const { timeline, symbolRanges } = timelineFor(model, state.currentKey);
  const operation = timeline.operations[saved.cursor];
  if (!operation || operation.kind !== 'add' || operation.instant || operation.atomic) return 1;
  const step = getCharacterOperation(operation, saved.offset);
  if (!step || !/^[\p{ID_Continue}$]$/u.test(step.text)) return 1;
  let low = 0;
  let high = symbolRanges.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const range = symbolRanges[middle];
    if (step.index < range.start) high = middle - 1;
    else if (step.index >= range.end) low = middle + 1;
    else return SYMBOL_TYPING_SPEED_FACTOR;
  }
  return 1;
}

export function pendingKeys(model: PlaybackModel, state: PlaybackState): string[] {
  const queue = state.selectedFileId === null ? model.positions.map(position => position.key) : model.histories.get(state.selectedFileId) ?? [];
  return queue.filter(key => !state.completedKeys.has(key));
}

function activate(model: PlaybackModel, state: PlaybackState, key: string, status: PlaybackStatus): PlaybackState {
  const saved = frameFor(model, state, key);
  const phase = saved.phase ?? (!state.leadDone.has(key) ? 'lead' : saved.cursor >= timelineFor(model, key).timeline.operations.length ? 'hold' : 'typing');
  return { ...state, status, positionKey: key, currentKey: key, phase, viewportLine: saved.viewportLine ?? nextOperationLine(model, key, saved) };
}

/** Locate the next edit without changing the code or counting any characters. */
function nextOperationLine(model: PlaybackModel, key: string, saved: FilePlaybackFrame): number | undefined {
  const operation = timelineFor(model, key).timeline.operations[saved.cursor];
  const step = operation && getCharacterOperation(operation, saved.offset);
  if (!step) return saved.frame.line;
  const index = Math.max(0, Math.min(step.caretIndex ?? step.index, saved.frame.code.length));
  return saved.frame.code.slice(0, index).split('\n').length;
}

function changePhase(state: PlaybackState, key: string, saved: FilePlaybackFrame, phase: PlaybackPhase, viewportLine = state.viewportLine): PlaybackState {
  return { ...state, phase, viewportLine, fileFrames: new Map(state.fileFrames).set(key, { ...saved, phase, viewportLine }) };
}

function prepareEdit(model: PlaybackModel, state: PlaybackState, key: string, saved: FilePlaybackFrame, viewportLine = state.viewportLine): PlaybackState {
  const { timeline } = timelineFor(model, key);
  let lineEnded = false;
  while (timeline.operations[saved.cursor]?.instant) {
    const operation = timeline.operations[saved.cursor];
    saved = {
      ...saved, frame: applyOperation(saved.frame, operation), cursor: saved.cursor + 1,
      offset: 0, characters: saved.characters + Array.from(operation.text).length,
    };
    if (operation.lineEnd) { lineEnded = true; break; }
  }
  const operation = timeline.operations[saved.cursor];
  if (!operation) return changePhase({ ...state, completedKeys: new Set(state.completedKeys).add(key) }, key, saved, 'hold', viewportLine);
  if (lineEnded) return changePhase(state, key, saved, 'line-hold', viewportLine);
  if (!operation.atomic) {
    const step = getCharacterOperation(operation, saved.offset);
    return changePhase(state, key, saved, step && getTypingBoundaryDelay(step) ? 'boundary' : 'typing', viewportLine);
  }
  const startLine = saved.frame.code.slice(0, operation.index).split('\n').length;
  const lineCount = operation.text.split('\n').length - (operation.text.endsWith('\n') ? 1 : 0);
  const frame: AnimationFrame = {
    ...saved.frame, line: startLine, kind: undefined, caretColumn: undefined,
    highlightStart: undefined, highlightEnd: undefined,
    selection: { startLine, endLine: startLine + lineCount - 1 },
  };
  return changePhase(state, key, { ...saved, frame }, 'selection', startLine);
}

function finishQueue(model: PlaybackModel, state: PlaybackState): PlaybackState {
  return { ...state, currentKey: null, status: state.selectedFileId !== null ? 'paused' : state.completedKeys.size === model.positions.length ? 'finished' : 'paused' };
}

export function canPlaybackPlay(model: PlaybackModel, state: PlaybackState): boolean {
  return state.status === 'playing' || Boolean(state.currentKey && state.phase === 'hold' && state.selectedFileId === null) || pendingKeys(model, state).length > 0;
}

/** The UI and timer share these transitions, so selection never rewinds unrelated files. */
export function transitionPlayback(model: PlaybackModel, state: PlaybackState, action: PlaybackAction): PlaybackState {
  if (action.type === 'start') return initialPlaybackState(model);
  if (action.type === 'end') return { ...initialPlaybackState(model), status: model.positions.length ? 'finished' : 'idle', positionKey: model.positions.at(-1)?.key ?? null, completedKeys: new Set(model.positions.map(position => position.key)) };
  if (action.type === 'seek') {
    const index = model.positions.findIndex(position => position.key === action.key);
    if (index < 0) return state;
    const next = { ...initialPlaybackState(model), completedKeys: new Set(model.positions.slice(0, index).map(position => position.key)) };
    return activate(model, next, action.key, 'paused');
  }
  if (action.type === 'select-history') {
    if (action.id !== null && !model.histories.has(action.id)) return state;
    const next: PlaybackState = { ...state, status: 'paused', selectedFileId: action.id, currentKey: null };
    const pending = pendingKeys(model, next)[0];
    if (pending) return activate(model, next, pending, 'paused');
    const last = action.id === null ? model.positions.at(-1)?.key : model.histories.get(action.id)?.at(-1);
    return { ...next, positionKey: last ?? state.positionKey };
  }
  if (action.type === 'pause') {
    if (state.status !== 'playing') return state;
    if (state.phase === 'hold' && state.selectedFileId !== null && !pendingKeys(model, state).length) return finishQueue(model, state);
    return { ...state, status: 'paused' };
  }
  if (action.type === 'play') {
    if (state.status === 'playing') return state;
    const key = state.currentKey && (!state.completedKeys.has(state.currentKey) || state.phase === 'hold') ? state.currentKey : pendingKeys(model, state)[0];
    return key ? activate(model, state, key, 'playing') : finishQueue(model, state);
  }
  if (state.status !== 'playing' || !state.currentKey) return state;
  const key = state.currentKey;
  const { timeline } = timelineFor(model, key);
  if (state.phase === 'lead') {
    const next = { ...state, leadDone: new Set(state.leadDone).add(key) };
    return timeline.operations.length
      ? prepareEdit(model, next, key, frameFor(model, state, key))
      : { ...next, phase: 'hold', completedKeys: new Set(state.completedKeys).add(key) };
  }
  if (state.phase === 'line-hold') {
    const saved = frameFor(model, state, key);
    const viewportLine = nextOperationLine(model, key, saved);
    const distant = viewportLine !== undefined && state.viewportLine !== undefined && Math.abs(viewportLine - state.viewportLine) > 8;
    return distant ? changePhase(state, key, saved, 'scroll', viewportLine) : prepareEdit(model, state, key, saved, viewportLine);
  }
  if (state.phase === 'scroll') return prepareEdit(model, state, key, frameFor(model, state, key));
  if (state.phase === 'boundary') return changePhase(state, key, frameFor(model, state, key), 'typing');
  if (state.phase === 'hold') {
    const fileFrames = new Map(state.fileFrames);
    const saved = frameFor(model, state, key);
    fileFrames.set(key, { ...saved, frame: { ...saved.frame, kind: undefined, line: undefined, caretColumn: undefined, selection: undefined } });
    const nextState = { ...state, fileFrames };
    const next = pendingKeys(model, nextState)[0];
    return next ? activate(model, nextState, next, 'playing') : finishQueue(model, nextState);
  }
  const saved = frameFor(model, state, key);
  const operation = timeline.operations[saved.cursor];
  if (operation?.atomic && state.phase !== 'selection') return prepareEdit(model, state, key, saved);
  const step = operation && getCharacterOperation(operation, saved.offset);
  if (!step) return { ...state, phase: 'hold', completedKeys: new Set(state.completedKeys).add(key) };
  const operationDone = operation.atomic || operation.instant || saved.offset + 1 >= Array.from(operation.text).length;
  const next: FilePlaybackFrame = { frame: applyOperation(saved.frame, step), cursor: saved.cursor + (operationDone ? 1 : 0), offset: operationDone ? 0 : saved.offset + 1, characters: saved.characters + (operation.atomic ? Array.from(operation.text).length : 1) };
  const finished = next.cursor >= timeline.operations.length;
  const phase = finished ? 'hold' : step.lineEnd ? 'line-hold' : 'typing';
  const viewportLine = next.frame.line ?? state.viewportLine;
  return finished || step.lineEnd
    ? { ...state, fileFrames: new Map(state.fileFrames).set(key, { ...next, phase, viewportLine }), phase, viewportLine, completedKeys: finished ? new Set(state.completedKeys).add(key) : state.completedKeys }
    : prepareEdit(model, state, key, next, viewportLine);
}

export function playbackTimerKey(state: PlaybackState): string | null {
  if (!state.currentKey) return null;
  const saved = state.fileFrames.get(state.currentKey);
  return `${state.currentKey}:${state.phase}:${saved?.cursor ?? 0}:${saved?.offset ?? 0}`;
}
