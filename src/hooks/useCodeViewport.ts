import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

interface ScrollGeometry {
  scrollTop: number;
  viewportHeight: number;
  targetLine: number | undefined;
  lineCount: number;
  lineHeight?: number;
}

/** Keep nearby edits in view without scrolling for every successive line. */
export function getCodeScrollTarget({ scrollTop, viewportHeight, targetLine, lineCount, lineHeight = 19 }: ScrollGeometry): number {
  const maximum = Math.max(0, lineCount * lineHeight - viewportHeight);
  const current = Math.max(0, Math.min(maximum, scrollTop));
  if (targetLine === undefined || viewportHeight <= 0) return current;
  const line = Math.max(0, Math.min(lineCount - 1, targetLine - 1));
  const top = line * lineHeight;
  const margin = Math.min(lineHeight * 2, Math.max(0, (viewportHeight - lineHeight) / 2));
  if (top >= current + margin && top + lineHeight <= current + viewportHeight - margin) return current;
  return Math.max(0, Math.min(maximum, top - lineHeight * 8));
}

interface Options {
  viewportRef: RefObject<HTMLDivElement | null>;
  active: boolean;
  playing: boolean;
  targetLine: number | undefined;
  lineCount: number;
  lineHeight?: number;
  duration?: number;
}

interface ScrollAnimation {
  from: number;
  to: number;
  duration: number;
  elapsed: number;
  started: number | null;
  request: number | null;
}

const ease = (value: number) => value < 0.5 ? 2 * value * value : 1 - (-2 * value + 2) ** 2 / 2;

export function useCodeViewport({ viewportRef, active, playing, targetLine, lineCount, lineHeight = 19, duration = 450 }: Options) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(24 * lineHeight);
  const [reducedMotion, setReducedMotion] = useState(() => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  const animation = useRef<ScrollAnimation | null>(null);
  const previous = useRef({ active: false, playing: false, targetLine: undefined as number | undefined });

  const writeScroll = useCallback((top: number) => {
    const element = viewportRef.current;
    if (!element) return;
    element.scrollTop = top;
    // Update virtualization in the same animation frame, rather than waiting for
    // the browser's subsequent scroll event at a distant source location.
    setScrollTop(element.scrollTop);
  }, [viewportRef]);

  const suspend = useCallback(() => {
    const current = animation.current;
    if (!current) return;
    if (current.request !== null) cancelAnimationFrame(current.request);
    if (current.started !== null) current.elapsed = Math.min(current.duration, current.elapsed + performance.now() - current.started);
    current.started = null;
    current.request = null;
  }, []);

  const cancel = useCallback(() => {
    suspend();
    animation.current = null;
  }, [suspend]);

  const resume = useCallback(() => {
    const current = animation.current;
    if (!current || current.started !== null) return;
    current.started = performance.now();
    const tick = (now: number) => {
      if (animation.current !== current || current.started === null) return;
      const fraction = Math.min(1, (current.elapsed + now - current.started) / current.duration);
      writeScroll(current.from + (current.to - current.from) * ease(fraction));
      if (fraction >= 1) animation.current = null;
      else current.request = requestAnimationFrame(tick);
    };
    current.request = requestAnimationFrame(tick);
  }, [writeScroll]);

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const changed = () => setReducedMotion(query.matches);
    query.addEventListener('change', changed);
    return () => query.removeEventListener('change', changed);
  }, []);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const measure = () => {
      const style = getComputedStyle(element);
      setViewportHeight(Math.max(0, element.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [viewportRef]);

  useLayoutEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const prior = previous.current;
    previous.current = { active, playing, targetLine };
    if (!active) {
      cancel();
      writeScroll(0);
      return;
    }
    const targetChanged = !prior.active || targetLine !== prior.targetLine;
    const geometry = { viewportHeight, targetLine, lineCount, lineHeight };
    const destination = getCodeScrollTarget({ ...geometry, scrollTop: element.scrollTop });
    if (reducedMotion || duration <= 0) {
      cancel();
      writeScroll(destination);
      return;
    }
    if (!playing) {
      // A pause freezes an in-flight scroll. Selecting or seeking while already
      // paused can move directly to the selected source location.
      if (targetChanged) {
        cancel();
        writeScroll(destination);
      } else suspend();
      return;
    }
    const current = animation.current;
    if (current) {
      const adjusted = getCodeScrollTarget({ ...geometry, scrollTop: current.to });
      if (Math.abs(adjusted - current.to) < 0.5) {
        resume();
        return;
      }
      cancel();
    }
    if (Math.abs(destination - element.scrollTop) < 0.5) {
      writeScroll(destination);
      return;
    }
    animation.current = { from: element.scrollTop, to: destination, duration, elapsed: 0, started: null, request: null };
    resume();
  }, [active, playing, targetLine, lineCount, lineHeight, viewportHeight, duration, reducedMotion, viewportRef, cancel, suspend, resume, writeScroll]);

  useEffect(() => () => cancel(), [cancel]);

  const onScroll = useCallback(() => {
    if (viewportRef.current) setScrollTop(viewportRef.current.scrollTop);
  }, [viewportRef]);

  return { scrollTop, viewportHeight, onScroll };
}
