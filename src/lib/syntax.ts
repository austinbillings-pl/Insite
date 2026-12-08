import Prism from 'prismjs';
import 'prismjs/components/prism-javascript';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-css';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-markdown';
import type { FileChange } from './types';

export { Prism };

export function getFileLanguage(file: Pick<FileChange, 'path' | 'language'>): string {
  const ext = file.path.split('.').pop()?.toLowerCase() ?? '';
  const names: Record<string, string> = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', jsx: 'jsx', tsx: 'tsx', json: 'json', css: 'css', scss: 'css', html: 'markup', svg: 'markup', py: 'python', sh: 'bash', md: 'markdown', yml: 'yaml', yaml: 'yaml' };
  return file.language ?? names[ext] ?? ext;
}
