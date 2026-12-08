import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { clampTypingSpeed } from '../lib/playback';
import {
  canPlaybackPlay, createPlaybackModel, frameFor, initialPlaybackState, orderPlaybackModel, playbackStateForModel, playbackStateForOrder, playbackTimerKey,
  timelineFor, transitionPlayback, playbackTypingSpeedFactor, PLAYBACK_DELAYS, type PlaybackAction,
} from '../lib/playback-state';
import type { Changeset } from '../lib/types';
import type { FilePosition } from '../lib/file-history';
import type { DependencyGraph } from '../lib/dependencies';

export type { PlaybackStatus } from '../lib/playback-state';

interface PendingWait {
  remaining: number;
  started: number;
  speed: number;
  typing: boolean;
}

export function usePlayback(changeset: Changeset | null, charactersPerSecond = 12, histories?: Map<string, FilePosition[]>, dependencies?: DependencyGraph, visualOrder?: readonly string[]) {
  const sourceModel = useMemo(() => createPlaybackModel(changeset, histories, dependencies), [changeset, histories, dependencies]);
  const model = useMemo(() => orderPlaybackModel(sourceModel, visualOrder), [sourceModel, visualOrder]);
  const [stored, setStored] = useState(() => ({ model: sourceModel, state: initialPlaybackState(model) }));
  // Derive a fresh state in the replacement model's very first render; an effect
  // alone would leave one render reading old file keys against the new changeset.
  const state = playbackStateForOrder(model, playbackStateForModel(sourceModel, stored));
  const currentSourceModel = useRef(sourceModel);
  currentSourceModel.current = sourceModel;
  const latestModel = useRef(model);
  latestModel.current = model;
  const pending = useRef(new Map<string, PendingWait>());
  const speed = clampTypingSpeed(charactersPerSecond);
  const typingRate = speed * playbackTypingSpeedFactor(model, state);
  const timerKey = playbackTimerKey(state);
  const position = state.positionKey ? model.byKey.get(state.positionKey) : undefined;
  const displayed = position ? frameFor(model, state, position.key) : { frame: { code: '', added: 0, removed: 0 }, cursor: 0, offset: 0, characters: 0 };
  const timeline = position ? timelineFor(model, position.key) : undefined;

  useEffect(() => {
    pending.current.clear();
    setStored(current => currentSourceModel.current !== sourceModel || current.model === sourceModel ? current : { model: sourceModel, state: initialPlaybackState(latestModel.current) });
  }, [sourceModel]);

  const dispatch = useCallback((action: PlaybackAction) => {
    if (action.type === 'start' || action.type === 'end' || action.type === 'seek') pending.current.clear();
    setStored(current => currentSourceModel.current !== sourceModel ? current : {
      model: sourceModel,
      state: transitionPlayback(latestModel.current, playbackStateForOrder(latestModel.current, playbackStateForModel(sourceModel, current)), action),
    });
  }, [sourceModel]);

  useEffect(() => {
    if (state.status !== 'playing' || !timerKey || !state.currentKey) return;
    let wait = pending.current.get(timerKey);
    if (!wait) {
      wait = { remaining: state.phase === 'typing' ? 1 : PLAYBACK_DELAYS[state.phase], started: 0, speed: typingRate, typing: state.phase === 'typing' };
      pending.current.set(timerKey, wait);
    }
    // Typing waits store fractions of a character, so speed changes immediately
    // rescale the remaining interval without retyping or skipping any characters.
    wait.speed = typingRate;
    wait.started = performance.now();
    const delay = wait.typing ? wait.remaining * 1000 / typingRate : wait.remaining;
    const timer = setTimeout(() => {
      pending.current.delete(timerKey);
      setStored(current => currentSourceModel.current === sourceModel && current.model === sourceModel && current.state.status === 'playing' && playbackTimerKey(current.state) === timerKey ? { model: sourceModel, state: transitionPlayback(latestModel.current, current.state, { type: 'tick' }) } : current);
    }, Math.max(0, delay));
    return () => {
      clearTimeout(timer);
      const elapsed = performance.now() - wait.started;
      wait.remaining = Math.max(0, wait.remaining - (wait.typing ? elapsed * wait.speed / 1000 : elapsed));
    };
  }, [state.status, timerKey, typingRate, sourceModel]);

  const play = useCallback(() => dispatch({ type: 'play' }), [dispatch]);
  const pause = useCallback(() => dispatch({ type: 'pause' }), [dispatch]);
  const toggle = useCallback(() => dispatch({ type: state.status === 'playing' ? 'pause' : 'play' }), [dispatch, state.status]);
  const goToStart = useCallback(() => dispatch({ type: 'start' }), [dispatch]);
  const goToEnd = useCallback(() => dispatch({ type: 'end' }), [dispatch]);
  const selectHistory = useCallback((id: string | null) => dispatch({ type: 'select-history', id }), [dispatch]);
  const selectFile = useCallback((commitIndex: number, fileIndex: number) => dispatch({ type: 'seek', key: `${commitIndex}:${fileIndex}` }), [dispatch]);
  const selectCommit = useCallback((index: number) => {
    const position = model.positions.find(position => position.commitIndex === index);
    if (position) dispatch({ type: 'seek', key: position.key });
  }, [model, dispatch]);
  const positionIndex = model.positions.findIndex(item => item.key === state.positionKey);
  const nextFile = useCallback(() => {
    const next = model.positions[Math.min(model.positions.length - 1, positionIndex + 1)];
    if (next) dispatch({ type: 'seek', key: next.key });
  }, [model, positionIndex, dispatch]);
  const previousFile = useCallback(() => {
    const previous = model.positions[Math.max(0, positionIndex - 1)];
    if (previous) dispatch({ type: 'seek', key: previous.key });
  }, [model, positionIndex, dispatch]);
  const nextCommit = useCallback(() => {
    const next = model.positions.find(item => item.commitIndex > (position?.commitIndex ?? 0));
    if (next) dispatch({ type: 'seek', key: next.key });
  }, [model, position?.commitIndex, dispatch]);
  const previousCommit = useCallback(() => {
    const previous = [...model.positions].reverse().find(item => item.commitIndex < (position?.commitIndex ?? 0));
    if (previous) selectCommit(previous.commitIndex);
  }, [model, position?.commitIndex, selectCommit]);
  let progress = state.completedKeys.size;
  for (const [key, saved] of state.fileFrames) if (!state.completedKeys.has(key)) {
    const characters = timelineFor(model, key).characters;
    if (characters) progress += saved.characters / characters;
  }

  return {
    status: state.status,
    positionIndex,
    commitIndex: position?.commitIndex ?? 0,
    fileIndex: position?.fileIndex ?? 0,
    activeKey: state.currentKey,
    selectedFileId: state.selectedFileId,
    frame: displayed.frame,
    fileFrames: state.fileFrames,
    completedKeys: state.completedKeys,
    canPlay: canPlaybackPlay(model, state),
    progress: model.positions.length ? progress / model.positions.length : 0,
    fileProgress: timeline?.characters ? displayed.characters / timeline.characters : state.currentKey && state.phase === 'hold' ? 1 : 0,
    totals: { added: timeline?.timeline.totalAdded ?? 0, removed: timeline?.timeline.totalRemoved ?? 0 },
    isHolding: Boolean(state.currentKey && state.phase === 'hold'),
    viewportLine: state.currentKey ? state.viewportLine : undefined,
    isScrolling: Boolean(state.currentKey && state.phase === 'scroll'),
    play, pause, toggle, stop: goToStart, goToStart, goToEnd, selectHistory,
    nextFile, previousFile, nextCommit, previousCommit, selectFile, selectCommit,
  };
}
