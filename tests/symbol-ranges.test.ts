import assert from 'node:assert/strict';
import test from 'node:test';
import { getSymbolRanges } from '../src/lib/symbol-ranges';

function names(code: string, path = 'source.ts', language?: string) {
  const ranges = getSymbolRanges(code, { path, ...(language ? { language } : {}) });
  for (const [index, range] of ranges.entries()) {
    assert.ok(range.start >= 0 && range.end > range.start && range.end <= code.length);
    if (index) assert.ok(ranges[index - 1].end <= range.start, 'ranges are ordered and do not overlap');
  }
  return ranges.map(range => code.slice(range.start, range.end));
}

test('custom variables, functions, parameters, types, and properties are symbols', () => {
  const code = 'interface Customer { total: number }\nconst customValue: Customer = makeCustomer(input);\nfunction calculateTotal(value: Customer) { return value.total; }';
  assert.deepEqual(names(code), [
    'Customer', 'total', 'customValue', 'Customer', 'makeCustomer', 'input',
    'calculateTotal', 'value', 'Customer', 'value', 'total',
  ]);
});

test('built-in globals, types, and members of known built-in receivers remain normal speed', () => {
  const code = 'const answer: number = Math.max(customValue, parseInt(input)); console.log(JSON.stringify(answer)); new Map<string, Customer>(); Object.prototype.toString.call(answer); customLogger.log(answer);';
  assert.deepEqual(names(code), ['answer', 'customValue', 'input', 'answer', 'Customer', 'answer', 'customLogger', 'log', 'answer']);
  assert.deepEqual(names('const value = Promise.resolve(Number.parseInt(input));', 'source.js'), ['value', 'input']);
});

test('comments, string literals, regular expressions, and numbers do not become identifiers', () => {
  const code = '// ignoreComment 😀\n/* ignore\nmultiline */\nconst customName = "ignoreString"; const pattern = /ignoreRegex\\w+/gi; const count = 0xCAFE + 12e3;';
  assert.deepEqual(names(code), ['customName', 'pattern', 'count']);
});

test('template expressions are code while their literal text and nested strings stay normal', () => {
  const code = 'const message = `hello literal ${formatName(user, "unchangedLiteral")} tail`;';
  assert.deepEqual(names(code), ['message', 'formatName', 'user']);
});

test('JSX and TSX distinguish custom components and expressions from markup and prose', () => {
  const code = 'const Card = () => <div className="literal"><Widget value={customValue}>ordinary words {label}</Widget></div>;';
  for (const path of ['view.jsx', 'view.tsx']) {
    assert.deepEqual(names(code, path), ['Card', 'Widget', 'customValue', 'label', 'Widget']);
  }
});

test('Unicode identifiers retain complete UTF-16 offsets even after astral characters', () => {
  const code = '// 😀\nconst café = build𝒳(δe\u0301, $_value);';
  const words = ['café', 'build𝒳', 'δe\u0301', '$_value'];
  assert.deepEqual(names(code), words);
  const ranges = getSymbolRanges(code, { path: 'source.ts' });
  assert.deepEqual(ranges.map(range => [range.start, range.end]), words.map(word => [code.indexOf(word), code.indexOf(word) + word.length]));
});

test('Python variables and custom calls are distinct from built-ins and f-string literal text', () => {
  const code = 'def custom_fn(value):\n    message = f"literal words {custom_fn(value)}"\n    return len(message) + max(custom_fn(value), 3)\n';
  assert.deepEqual(names(code, 'source.py'), ['custom_fn', 'value', 'message', 'custom_fn', 'value', 'message', 'custom_fn', 'value']);
  assert.deepEqual(names('raise ValueError(custom_message)', 'source.py'), ['custom_message']);
});

test('Bash classifies variables and declared functions without treating command arguments as symbols', () => {
  const code = 'my_var="literal words"\nmy_func() { echo "$my_var $HOME"; }\nmy_func literal words\nfor item in literal words; do echo "${item}"; done\n';
  assert.deepEqual(names(code, 'source.sh'), ['my_var', 'my_func', 'my_var', 'my_func', 'item', 'item']);
});

test('unsupported and data formats use normal speed, while explicit language aliases work', () => {
  for (const path of ['readme.md', 'data.json', 'style.css', 'document.html', 'plain.txt', 'unknown.custom']) {
    assert.deepEqual(names('const customName = otherName;', path), [], path);
  }
  assert.deepEqual(names('const customName = otherName;', 'untitled', 'js'), ['customName', 'otherName']);
  assert.deepEqual(names('custom_name = len(other_name)', 'untitled', 'py'), ['custom_name', 'other_name']);
});

test('very large and minified files keep normal speed without expensive tokenization', () => {
  assert.deepEqual(names('a'.repeat(17_000) + ';)'), []);
  assert.deepEqual(names('const item = customValue;\n'.repeat(21_000)), []);
  assert.deepEqual(names('// ' + 'a'.repeat(4094) + '\nconst customName = value;'), []);
  assert.deepEqual(names('// ' + 'a'.repeat(4093) + '\nconst customName = value;'), ['customName', 'value']);
});
