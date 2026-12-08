import { memo, useMemo, useRef, type ReactNode } from 'react';
import { FileCode2, FileJson2, FileText, Image, FilePlus2 } from 'lucide-react';
import { getFileLanguage, Prism } from '../lib/syntax';
import type { FileChange } from '../lib/types';
import { useCodeViewport } from '../hooks/useCodeViewport';

export const MAX_LINES = 24;
export const CODE_COLUMNS = 100;
const LINE_HEIGHT = 19;
// Includes the line-number gutter, padding, and at least 100 code characters.
export const CARD_WIDTH = 940;
function previewLineCount(code: string) {
  let count = 1;
  let offset = 0;
  while (count < MAX_LINES) {
    const next = code.indexOf('\n', offset);
    if (next < 0) break;
    count++;
    offset = next + 1;
  }
  return count;
}
export const cardHeight = (file: FileChange) => 139 + Math.max(4, previewLineCount(file.before), previewLineCount(file.after)) * LINE_HEIGHT;

function tokens(nodes: (string | Prism.Token)[]): ReactNode[] {
  return nodes.map((node, index) => typeof node === 'string' ? node : <span key={index} className={`token ${node.type}`}>{typeof node.content === 'string' ? node.content : tokens(Array.isArray(node.content) ? node.content : [node.content])}</span>);
}

function noteLabel(note: string, language: string) {
  if (note.startsWith('Binary')) return 'Binary file';
  if (note.startsWith('Large')) return 'Large file';
  if (note.startsWith('Submodule')) return 'Submodule';
  return note.startsWith('Patch') ? `Excerpt · ${language || 'text'}` : language || 'plain text';
}

type Props = {
  file: FileChange; code: string; added: number; removed: number;
  active: boolean; selected: boolean; playing: boolean; done: boolean;
  detailed?: boolean;
  line?: number; viewportLine?: number; kind?: 'add' | 'remove'; highlightStart?: number; highlightEnd?: number; caretColumn?: number;
  selection?: { startLine: number; endLine: number };
  x: number; y: number; height?: number; onClick: () => void;
};

export default memo(function FileCard({ file, code, added, removed, active, selected, playing, done, detailed = true, line, viewportLine, kind, highlightStart, highlightEnd, caretColumn, selection, x, y, height, onClick }: Props) {
  const name = file.path.split('/').pop()!;
  const language = getFileLanguage(file);
  const grammar = Prism.languages[language];
  const showCode = detailed || active || selected;
  const source = useMemo(() => {
    if (showCode) {
      const lines = code.split('\n');
      return { lines, count: lines.length };
    }
    let count = 1;
    let offset = 0;
    for (;;) {
      const next = code.indexOf('\n', offset);
      if (next < 0) break;
      count++;
      offset = next + 1;
    }
    return { lines: null, count };
  }, [code, showCode]);
  const lineCount = source.count - (code.endsWith('\n') && source.count > 1 && !(active && line === source.count) ? 1 : 0);
  const viewportRef = useRef<HTMLDivElement>(null);
  const { scrollTop, viewportHeight, onScroll } = useCodeViewport({ viewportRef, active, playing, targetLine: viewportLine ?? selection?.startLine ?? line, lineCount, lineHeight: LINE_HEIGHT });
  const firstVisible = Math.floor(scrollTop / LINE_HEIGHT);
  const visibleCount = Math.ceil(viewportHeight / LINE_HEIGHT);
  const start = Math.max(0, firstVisible - 8);
  const end = Math.min(lineCount, firstVisible + visibleCount + 8);
  const visible = source.lines?.slice(start, end) ?? [];
  const horizontalOffset = active && !selection ? Math.max(0, (caretColumn ?? highlightEnd ?? 0) - CODE_COLUMNS) : 0;
  const Icon = name.endsWith('.json') ? FileJson2 : /\.(svg|png|jpg|webp)$/.test(name) ? Image : /\.(md|txt)$/.test(name) ? FileText : FileCode2;
  return <button className={`file-card ${active ? 'focused' : ''} ${selected ? 'selected' : ''} ${done ? 'complete' : ''}`} data-detail={showCode ? 'full' : 'summary'} style={{ left: x, top: y, width: CARD_WIDTH, height: height ?? cardHeight(file) }} onClick={onClick} aria-label={`View ${file.path}`} aria-pressed={selected} title={`Select ${file.path}`}>
    <div className="file-card-heading">
      <div className={`file-icon lang-${language}`}><Icon size={19} strokeWidth={1.6} /></div>
      <div className="file-heading-text"><h2>{name}</h2><p>{file.path}</p></div>
      <span className={`file-badge ${file.status}`}>{file.status === 'added' ? <><FilePlus2 size={11} /> New</> : file.status === 'deleted' ? 'Deleted' : file.status === 'renamed' ? 'Renamed' : 'Modified'}</span>
    </div>
    <div ref={viewportRef} className="code-area" aria-hidden="true" onScroll={onScroll}>
      <div className="code-lines" style={{ height: lineCount * LINE_HEIGHT }}><div className="code-line-window" style={{ top: start * LINE_HEIGHT }}>{visible.map((text, i) => {
        const row = start + i + 1;
        const deletionSelected = active && selection !== undefined && row >= selection.startLine && row <= selection.endLine;
        const current = active && !selection && line === row;
        const from = highlightStart ?? 0;
        const to = highlightEnd ?? text.length;
        const caret = Math.max(from, Math.min(to, caretColumn ?? to));
        const color = (value: string) => grammar ? tokens(Prism.tokenize(value, grammar)) : value;
        return <div key={i} className={`code-line ${deletionSelected ? 'deletion-selected' : current ? `editing ${kind ?? ''}` : ''}`}>
          <span className="line-number">{row}</span><span className="code-text-window"><span className="line-content" style={{ transform: `translateX(-${horizontalOffset}ch)` }}>{deletionSelected ? text : current && kind ? <>{color(text.slice(0, from))}<span className={`changed-text ${kind}`}>{text.slice(from, caret)}{playing && <span className="typing-cursor" />}{text.slice(caret, to)}</span>{color(text.slice(to))}</> : color(text)}{!text && '\u200b'}</span></span>
        </div>;
      })}</div></div>
      {showCode && !code && <div className="empty-file">{file.note ?? (file.status === 'added' ? 'New file' : 'Empty file')}</div>}
    </div>
    <div className="file-card-footer"><span className="file-language">{active && playing ? <><i className="live-dot" /> Writing changes</> : file.note ? <span title={file.note}>{noteLabel(file.note, language)}</span> : <>{done ? <span className="done-dot" /> : <span className="language-dot" />} {language || 'plain text'} {showCode && lineCount > MAX_LINES && <span className="line-range">· {firstVisible + 1}–{Math.min(firstVisible + visibleCount, lineCount)} of {lineCount}</span>}</>}</span><span className="diff-counter" title="Changed UTF-8 bytes"><span className="added">+{added.toLocaleString()}</span><span className="removed">−{removed.toLocaleString()}</span></span></div>
  </button>;
});
