import { Prism, getFileLanguage } from './syntax';
import type { FileChange } from './types';

export interface SymbolRange { start: number; end: number }

const javascriptBuiltins = new Set(`
  Array ArrayBuffer AsyncFunction Atomics BigInt BigInt64Array BigUint64Array Boolean Buffer
  DataView Date Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError
  FinalizationRegistry Float32Array Float64Array Function Generator GeneratorFunction Int8Array Int16Array Int32Array
  Intl JSON Map Math Number Object Promise Proxy Reflect RegExp Set SharedArrayBuffer String Symbol
  Uint8Array Uint8ClampedArray Uint16Array Uint32Array WeakMap WeakRef WeakSet WebAssembly
  Infinity NaN undefined globalThis window document navigator location history performance console
  fetch Request Response Headers URL URLSearchParams AbortController AbortSignal Blob File FileReader FormData
  TextEncoder TextDecoder Event EventTarget CustomEvent MouseEvent KeyboardEvent Document Window Node Element
  HTMLElement HTMLDivElement HTMLInputElement HTMLButtonElement HTMLCanvasElement SVGElement ResizeObserver MutationObserver
  setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate queueMicrotask
  requestAnimationFrame cancelAnimationFrame structuredClone atob btoa
  parseInt parseFloat isFinite isNaN decodeURI decodeURIComponent encodeURI encodeURIComponent eval
  process require module exports __dirname __filename arguments
  any unknown never boolean number string symbol bigint object void
  Awaited Partial Required Readonly Record Pick Omit Exclude Extract NonNullable
  Parameters ConstructorParameters ReturnType InstanceType ThisParameterType OmitThisParameter ThisType
  Uppercase Lowercase Capitalize Uncapitalize
`.trim().split(/\s+/));

const pythonBuiltins = new Set(`
  __import__ abs all any ascii bin bool breakpoint bytearray bytes callable chr classmethod compile complex
  delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help
  hex id input int isinstance issubclass iter len list locals map max memoryview min next object oct open
  ord pow print property range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip
  BaseException Exception ArithmeticError AssertionError AttributeError EOFError ImportError IndexError KeyError
  LookupError NameError NotImplementedError OSError OverflowError RecursionError ReferenceError RuntimeError
  StopIteration SyntaxError SystemError TypeError UnicodeError ValueError ZeroDivisionError
  False None True
`.trim().split(/\s+/));

const ignored = new Set([
  'comment', 'hashbang', 'shebang', 'string', 'triple-quoted-string', 'string-property', 'literal-property',
  'regex', 'keyword', 'builtin', 'boolean', 'number', 'operator', 'punctuation', 'plain-text',
  'template-punctuation', 'interpolation-punctuation', 'conversion-option', 'format-spec', 'environment',
  'attr-name', 'attr-value', 'entity', 'script-punctuation', 'at', 'file-descriptor',
]);

const identifier = /[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*/gu;
const receiverChain = /((?:[$_\p{ID_Start}][$_\u200c\u200d\p{ID_Continue}]*\s*(?:\?\.|\.)\s*)+)$/u;

function streamLength(stream: Prism.TokenStream): number {
  if (typeof stream === 'string') return stream.length;
  if (Array.isArray(stream)) return stream.reduce((length, child) => length + streamLength(child), 0);
  return stream.length || streamLength(stream.content);
}

function exceedsTokenizationLimit(code: string): boolean {
  if (code.length > 500_000) return true;
  let lineLength = 0;
  for (let index = 0; index < code.length; index++) {
    if (code.charCodeAt(index) === 10 || code.charCodeAt(index) === 13) lineLength = 0;
    else if (++lineLength > 4096) return true;
  }
  return false;
}

/** Lexical symbol hints, rather than compiler-level name or type resolution. */
export function getSymbolRanges(code: string, file: Pick<FileChange, 'path' | 'language'>): SymbolRange[] {
  // Prism can take disproportionately long on generated or minified source.
  // Let those files keep their configured typing speed instead of blocking playback.
  if (exceedsTokenizationLimit(code)) return [];
  const name = getFileLanguage(file).toLowerCase();
  const language = ({ js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash', shell: 'bash' } as Record<string, string>)[name] ?? name;
  const javascript = ['javascript', 'typescript', 'jsx', 'tsx'].includes(language);
  if (!javascript && language !== 'python' && language !== 'bash') return [];
  const grammar = Prism.languages[language];
  if (!grammar) return [];

  const ranges: SymbolRange[] = [];
  const builtins = javascript ? javascriptBuiltins : language === 'python' ? pythonBuiltins : new Set<string>();
  const shellFunctions = new Set<string>();
  let tokens: (string | Prism.Token)[];
  try {
    const environment = { code, language, grammar, tokens: [] as (string | Prism.Token)[] };
    Prism.hooks.run('before-tokenize', environment);
    if (environment.code !== code) return [];
    environment.tokens = Prism.tokenize(code, environment.grammar);
    Prism.hooks.run('after-tokenize', environment);
    tokens = environment.tokens;
  } catch { return []; }

  function collect(text: string, offset: number, shell = false, functionsOnly = false) {
    for (const match of text.matchAll(identifier)) {
      const word = match[0];
      const start = offset + match.index!;
      if (word === '$' || builtins.has(word)) continue;
      if (shell && word.startsWith('$')) {
        const variable = word.slice(1);
        if (variable) ranges.push({ start: start + 1, end: start + word.length });
        continue;
      }
      if (functionsOnly && !shellFunctions.has(word)) continue;
      if (javascript) {
        const receiver = receiverChain.exec(code.slice(Math.max(0, start - 300), start))?.[1];
        const root = receiver && identifier.exec(receiver)?.[0];
        identifier.lastIndex = 0;
        if (root && javascriptBuiltins.has(root)) continue;
      }
      ranges.push({ start, end: start + word.length });
    }
  }

  function shellDeclarations(stream: Prism.TokenStream) {
    if (typeof stream === 'string') return;
    if (Array.isArray(stream)) { stream.forEach(shellDeclarations); return; }
    if (stream.type === 'function-name' && typeof stream.content === 'string') shellFunctions.add(stream.content);
    else if (Array.isArray(stream.content)) stream.content.forEach(shellDeclarations);
  }
  if (language === 'bash') shellDeclarations(tokens);

  function jsxTag(token: Prism.Token, offset: number) {
    const parts = Array.isArray(token.content) ? token.content : [token.content];
    let position = offset;
    for (const part of parts) {
      if (typeof part !== 'string' && part.type === 'tag') {
        const raw = code.slice(position, position + streamLength(part));
        const tag = /^<\/?([^\s/>]+)/u.exec(raw);
        if (tag && (/^[A-Z]/.test(tag[1]) || tag[1].includes('.'))) collect(tag[1], position + tag[0].length - tag[1].length);
      } else if (typeof part !== 'string' && ['script', 'spread'].includes(part.type)) walk(part, position);
      position += streamLength(part);
    }
  }

  function walk(stream: Prism.TokenStream, offset: number, shellSymbol = false, literal = false): number {
    if (typeof stream === 'string') {
      if (!literal) collect(stream, offset, language === 'bash', language === 'bash' && !shellSymbol);
      return stream.length;
    }
    if (Array.isArray(stream)) {
      let length = 0;
      for (const part of stream) length += walk(part, offset + length, shellSymbol, literal);
      return length;
    }
    const length = streamLength(stream);
    if (['jsx', 'tsx'].includes(language) && stream.type === 'plain-text') {
      // Prism's TSX grammar can leave an adjacent opening component tag in a
      // plain-text token while still recognizing its embedded expressions.
      const raw = code.slice(offset, offset + length);
      for (const match of raw.matchAll(/<\/?([$_\p{ID_Start}][$_\p{ID_Continue}.]*)/gu)) {
        if (/^[A-Z]/.test(match[1]) || match[1].includes('.')) collect(match[1], offset + match.index! + match[0].length - match[1].length);
      }
      return length;
    }
    if (['jsx', 'tsx'].includes(language) && stream.type === 'tag') {
      jsxTag(stream, offset);
      return length;
    }
    if (language === 'bash') {
      if (['assign-left', 'for-or-select', 'function-name'].includes(stream.type)) walk(stream.content, offset, true);
      else if (stream.type === 'variable') {
        const text = code.slice(offset, offset + length);
        const command = /^(?:\$\((?!\()|`)/.test(text);
        walk(stream.content, offset, !command);
      } else if (stream.type === 'string' && Array.isArray(stream.content)) walk(stream.content, offset, false, true);
      else if (!ignored.has(stream.type) && stream.type !== 'parameter' && stream.type !== 'function') walk(stream.content, offset, shellSymbol, literal);
      return length;
    }
    if (!ignored.has(stream.type)) walk(stream.content, offset, shellSymbol, literal);
    return length;
  }
  walk(tokens, 0);
  const sorted = ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const normalized: SymbolRange[] = [];
  for (const range of sorted) {
    const previous = normalized.at(-1);
    if (previous && range.start < previous.end) previous.end = Math.max(previous.end, range.end);
    else normalized.push(range);
  }
  return normalized;
}
