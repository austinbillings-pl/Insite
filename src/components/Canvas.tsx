import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { Maximize, Minus, Plus, LocateFixed } from 'lucide-react';
import FileCard, { CARD_WIDTH, cardHeight } from './FileCard';
import type { FileChange } from '../lib/types';
import type { AnimationFrame } from '../lib/playback';
import type { DependencyGraph } from '../lib/dependencies';
import { dependencyConnections, dependencyLayoutOrder, layoutDependencyGraph } from '../lib/dependency-layout';

export type CanvasFile = { id: string; file: FileChange; code: string; added: number; removed: number; done: boolean; frame?: AnimationFrame; key: string; commitIndex: number; fileIndex: number; height?: number };
type Props = { files: CanvasFile[]; dependencies: DependencyGraph; activeKey: string | null; focusId: string | null; selectedId: string | null; playing: boolean; viewportLine?: number; onSelect: (id: string) => void; onDeselect: () => void; onOverview: () => void; onOrder: (ids: string[]) => void; sidebarOpen: boolean };
type Camera = { x: number; y: number; scale: number };
const DETAIL_SCALE = 0.4;
const MIN_SCALE = 0.001;
const CULL_MARGIN = 200;

export default function Canvas({ files, dependencies, activeKey, focusId, selectedId, playing, viewportLine, onSelect, onDeselect, onOverview, onOrder, sidebarOpen }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const markerId = `dependency-arrow-${useId().replace(/:/g, '')}`;
  const [size, setSize] = useState({ width: 1000, height: 600 });
  const [camera, setCamera] = useState<Camera>({ x: 0, y: 0, scale: 0.6 });
  const [dragging, setDragging] = useState(false);
  const [instant, setInstant] = useState(false);
  const drag = useRef<{ x: number; y: number; camera: Camera; moved: boolean } | null>(null);
  const cameraRef = useRef(camera); cameraRef.current = camera;
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(([entry]) => setSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    observer.observe(ref.current); return () => observer.disconnect();
  }, []);

  const geometry = JSON.stringify(files.map(item => [item.id, item.height ?? cardHeight(item.file)]));
  const layout = useMemo(() => layoutDependencyGraph(files.map(item => ({ id: item.id, width: CARD_WIDTH, height: item.height ?? cardHeight(item.file) })), dependencies, size), [geometry, dependencies, size]);
  const visualOrder = useMemo(() => dependencyLayoutOrder(layout), [layout]);
  useLayoutEffect(() => { onOrder(visualOrder); }, [onOrder, visualOrder]);
  const connections = useMemo(() => dependencyConnections(dependencies, layout.positions), [dependencies, layout]);
  const activeId = files.find(item => item.key === activeKey)?.id;
  const fit = useCallback(() => {
    setInstant(false);
    setCamera({ x: (size.width - layout.width * layout.scale) / 2, y: (size.height - layout.height * layout.scale) / 2, scale: layout.scale });
  }, [size, layout]);
  const focus = useCallback(() => {
    const position = focusId === null ? undefined : layout.positions.get(focusId);
    if (!position) { fit(); return; }
    const scale = Math.max(0.05, Math.min(Math.max(60, size.width - (size.width < 600 ? 24 : 100)) / CARD_WIDTH, Math.max(60, size.height - 38) / position.height, 1.45));
    setInstant(false);
    setCamera({ x: (size.width - CARD_WIDTH * scale) / 2 - position.x * scale, y: (size.height - position.height * scale) / 2 - position.y * scale, scale });
  }, [files, focusId, layout, size, fit]);
  // Content edits do not move the camera; the card geometry stays fixed during typing.
  const focusRef = useRef(focus); focusRef.current = focus;
  useEffect(() => { focusRef.current(); }, [focusId, layout, sidebarOpen]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      setInstant(true);
      const current = cameraRef.current;
      if (event.ctrlKey || event.metaKey || Math.abs(event.deltaY) > 45 && event.deltaX === 0) {
        const rect = element.getBoundingClientRect(); const px = event.clientX - rect.left; const py = event.clientY - rect.top;
        const scale = Math.min(2.2, Math.max(MIN_SCALE, current.scale * Math.exp(-event.deltaY * 0.0025)));
        setCamera({ x: px - (px - current.x) * scale / current.scale, y: py - (py - current.y) * scale / current.scale, scale });
      } else setCamera({ ...current, x: current.x - event.deltaX, y: current.y - event.deltaY });
    };
    element.addEventListener('wheel', wheel, { passive: false });
    return () => element.removeEventListener('wheel', wheel);
  }, []);
  function zoom(factor: number) {
    setInstant(false);
    setCamera(current => { const scale = Math.min(2.2, Math.max(MIN_SCALE, current.scale * factor)); return { x: size.width / 2 - (size.width / 2 - current.x) * scale / current.scale, y: size.height / 2 - (size.height / 2 - current.y) * scale / current.scale, scale }; });
  }
  function pointerDown(event: ReactPointerEvent) {
    if (event.button !== 0) return;
    drag.current = { x: event.clientX, y: event.clientY, camera, moved: false };
  }
  function pointerMove(event: ReactPointerEvent) {
    const origin = drag.current;
    if (!origin) return;
    const dx = event.clientX - origin.x; const dy = event.clientY - origin.y;
    if (Math.abs(dx) + Math.abs(dy) > 5) { origin.moved = true; setDragging(true); setInstant(true); ref.current?.setPointerCapture(event.pointerId); }
    if (origin.moved) setCamera({ ...origin.camera, x: origin.camera.x + dx, y: origin.camera.y + dy });
  }
  function pointerUp(event: ReactPointerEvent) { setDragging(false); if (ref.current?.hasPointerCapture(event.pointerId)) ref.current.releasePointerCapture(event.pointerId); setTimeout(() => { drag.current = null; }, 0); }

  return <>
    <div ref={ref} className={`canvas-viewport ${sidebarOpen ? 'with-sidebar' : ''} ${dragging ? 'dragging' : ''}`} aria-label="Changeset canvas. Drag to pan and scroll to zoom." onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp} onClick={event => { if (!drag.current?.moved && !(event.target as HTMLElement).closest('.file-card')) onDeselect(); }}>
      <div className={`canvas-world ${instant ? 'instant' : ''}`} style={{ width: layout.width, height: layout.height, transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.scale})` }}>
        <svg className="dependency-links" width={layout.width} height={layout.height} aria-hidden="true">
          <defs><marker id={markerId} markerWidth="8" markerHeight="8" refX="7" refY="3.5" orient="auto"><path d="M 0 0 L 7 3.5 L 0 7 Z" fill="context-stroke" /></marker></defs>
          {connections.map(connection => {
            if (camera.x + connection.left * camera.scale > size.width + CULL_MARGIN || camera.y + connection.top * camera.scale > size.height + CULL_MARGIN
              || camera.x + connection.right * camera.scale < -CULL_MARGIN || camera.y + connection.bottom * camera.scale < -CULL_MARGIN) return null;
            const highlighted = connection.source === activeId || connection.target === activeId || connection.source === selectedId || connection.target === selectedId;
            return <path key={`${connection.source}\0${connection.target}`} className={`dependency-link${highlighted ? ' highlighted' : ''}`} data-source={connection.source} data-target={connection.target} d={connection.path} markerEnd={`url(#${markerId})`} />;
          })}
        </svg>
        {files.map(item => {
          const pos = layout.positions.get(item.id); if (!pos) return null;
          const active = item.key === activeKey;
          const selected = item.id === selectedId;
          const retained = active || selected || item.id === focusId;
          if (camera.scale >= DETAIL_SCALE && !retained) {
            const left = camera.x + pos.x * camera.scale;
            const top = camera.y + pos.y * camera.scale;
            if (left > size.width + CULL_MARGIN || top > size.height + CULL_MARGIN
              || left + CARD_WIDTH * camera.scale < -CULL_MARGIN || top + pos.height * camera.scale < -CULL_MARGIN) return null;
          }
          const { key: _key, frame, ...card } = item;
          return <FileCard key={item.id} {...card} {...pos} active={active} selected={selected} detailed={files.length <= 100 || camera.scale >= DETAIL_SCALE || retained} playing={playing} viewportLine={active ? viewportLine : undefined} {...(active && frame ? { line: frame.line, kind: frame.kind, highlightStart: frame.highlightStart, highlightEnd: frame.highlightEnd, caretColumn: frame.caretColumn, selection: frame.selection } : {})} onClick={() => { if (!drag.current?.moved) onSelect(item.id); }} />;
        })}
      </div>
    </div>
    <div className="canvas-tools"><div className="zoom-controls"><button className="icon-button" title="Zoom out" aria-label="Zoom out" onClick={() => zoom(0.8)}><Minus size={15} /></button><span className="mono">{Math.round(camera.scale * 100)}%</span><button className="icon-button" title="Zoom in" aria-label="Zoom in" onClick={() => zoom(1.25)}><Plus size={15} /></button><span className="tool-divider" /><button className="icon-button" title="Fit all files (Esc)" aria-label="Fit all files" onClick={() => { onOverview(); fit(); }}><Maximize size={15} /></button>{focusId && <button className="icon-button" title="Center active file" aria-label="Center active file" onClick={focus}><LocateFixed size={15} /></button>}</div><span className="canvas-hint">Drag to pan<span>·</span>Scroll to zoom</span></div>
    <div className={`minimap ${sidebarOpen ? 'with-sidebar' : ''}`} aria-hidden="true"><svg viewBox={`-20 -20 ${layout.width + 40} ${layout.height + 40}`} preserveAspectRatio="xMidYMid meet">{files.map(file => <rect key={file.id} x={layout.positions.get(file.id)?.x} y={layout.positions.get(file.id)?.y} width={CARD_WIDTH} height={layout.positions.get(file.id)?.height} rx="12" className={file.key === activeKey ? 'active' : ''} />)}<rect className="minimap-camera" x={-camera.x / camera.scale} y={-camera.y / camera.scale} width={size.width / camera.scale} height={size.height / camera.scale} rx="12" /></svg></div>
  </>;
}
