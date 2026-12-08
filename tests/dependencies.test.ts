import assert from 'node:assert/strict';
import test from 'node:test';
import { dependencyComponents, detectDependencies, orderDependencies, type DependencyFile, type DependencyGraph } from '../src/lib/dependencies';

function file(path: string, after = '', before = '', id = path): DependencyFile {
  return { id, file: { path, after, before, status: before ? 'modified' : 'added' } };
}
const edges = (files: DependencyFile[]) => detectDependencies(files).edges.map(edge => `${edge.source} -> ${edge.target}`).sort();

test('relative imports, runtime extensions, reexports, and index files resolve to changed files', () => {
  assert.deepEqual(edges([
    file('src/view.tsx', 'import { getValue } from "./api.js"; export * from "./types"; const widgets = import(`./widgets`);'),
    file('src/api.ts', 'const types = require("./types");'),
    file('src/types.ts'),
    file('src/widgets/index.tsx'),
  ]), [
    'src/api.ts -> src/view.tsx', 'src/types.ts -> src/api.ts', 'src/types.ts -> src/view.tsx', 'src/widgets/index.tsx -> src/view.tsx',
  ]);
});

test('root paths, aliases, unique suffix paths, and bare filenames resolve without repository configuration', () => {
  assert.deepEqual(edges([
    file('src/ui/page.ts', 'import x from "@/lib/helpers"; const template = "view.ejs"; const sql = "/queries/update.sql"; const other = "shared/data.json";'),
    file('src/lib/helpers.ts'), file('templates/view.ejs'), file('queries/update.sql'), file('packages/common/shared/data.json'),
  ]), [
    'packages/common/shared/data.json -> src/ui/page.ts', 'queries/update.sql -> src/ui/page.ts',
    'src/lib/helpers.ts -> src/ui/page.ts', 'templates/view.ejs -> src/ui/page.ts',
  ]);
});

test('ambiguous basenames and unknown qualified paths are not guessed', () => {
  assert.deepEqual(edges([
    file('app/page.ts', 'const a = "index.ts"; const b = "./missing/index.ts"; const c = "other/unique.ts"; import one from "./local.js";'),
    file('a/index.ts'), file('b/index.ts'), file('lib/unique.ts'), file('app/local.ts'), file('elsewhere/local.ts'),
  ]), ['app/local.ts -> app/page.ts']);
});

test('ordinary words, runtime expressions, package URLs, and self references do not invent links', () => {
  assert.deepEqual(edges([
    file('src/page.ts', 'const name = "helper"; helper(); const link = "https://example.com/helpers.ts"; const text = `./${name}.ts`; import "./page.ts"; import "react";'),
    file('src/helper.ts'), file('lib/helpers.ts'),
  ]), []);
});

test('before and after references are unioned, including deleted files', () => {
  const deleted = file('src/old.ts', '', 'import { values } from "./values";'); deleted.file.status = 'deleted';
  assert.deepEqual(edges([
    file('src/view.ts', 'import "./new";', 'import "./old";'), deleted, file('src/new.ts'), file('src/values.ts'),
  ]), ['src/new.ts -> src/view.ts', 'src/old.ts -> src/view.ts', 'src/values.ts -> src/old.ts']);
});

test('renames use their old directory before the change and preserve both path aliases', () => {
  const renamed = file('new/location/renamed.ts', 'import "../../shared/new";', 'import "./old-helper";', 'renamed');
  renamed.file.previousPath = 'old/location/original.ts'; renamed.file.status = 'renamed';
  assert.deepEqual(edges([
    renamed, file('old/location/old-helper.ts'), file('shared/new.ts'),
    file('page.ts', 'import "./new/location/renamed";', 'import "./old/location/original";'),
  ]), ['old/location/old-helper.ts -> renamed', 'renamed -> page.ts', 'shared/new.ts -> renamed']);
});

test('repeated history snapshots share a node and each relationship appears once', () => {
  const first = file('src/main.ts', 'import "./a"; import "./a";', '', 'main');
  const later = file('src/main.ts', 'import "./b";', 'import "./a";', 'main');
  const graph = detectDependencies([first, first, later, file('src/a.ts'), file('src/b.ts')]);
  assert.deepEqual(graph.nodes, ['main', 'src/a.ts', 'src/b.ts']);
  assert.deepEqual(graph.edges, [{ source: 'src/a.ts', target: 'main' }, { source: 'src/b.ts', target: 'main' }]);
});

test('asset URL queries, C includes, shell sources, and Python dotted imports find literal references', () => {
  assert.deepEqual(edges([
    file('styles/main.css', 'body { background: url(../assets/logo.svg?raw#image) }'), file('assets/logo.svg'),
    file('native/main.c', '#include <shared.h>'), file('native/shared.h'),
    file('scripts/main.sh', 'source ./library.sh'), file('scripts/library.sh'),
    file('pkg/main.py', 'from .helpers import thing\nimport pkg.data'), file('pkg/helpers.py'), file('pkg/data/__init__.py'),
  ]), [
    'assets/logo.svg -> styles/main.css', 'native/shared.h -> native/main.c', 'pkg/data/__init__.py -> pkg/main.py',
    'pkg/helpers.py -> pkg/main.py', 'scripts/library.sh -> scripts/main.sh',
  ]);
});

test('same-named adjacent files take priority over ambiguous basename references elsewhere', () => {
  assert.deepEqual(edges([
    file('one/main.ts', 'const data = "data.json";'), file('one/data.json'), file('two/data.json'),
  ]), ['one/data.json -> one/main.ts']);
});

test('dotted extensionless module names append source extensions while exact files take precedence', () => {
  assert.deepEqual(edges([
    file('src/main.ts', 'import "./auth.utils"; import "./user.schema";'),
    file('src/auth.utils.ts'), file('src/user.schema'), file('src/user.schema.ts'),
  ]), ['src/auth.utils.ts -> src/main.ts', 'src/user.schema -> src/main.ts']);
});

test('hash-prefixed module aliases match unique qualified suffixes without treating anchors as modules', () => {
  assert.deepEqual(edges([
    file('src/main.ts', 'import "#lib/helper"; const x = require("#app/config.js"); const anchor = "#anchor"; const text = "#lib/unused";'),
    file('src/lib/helper.ts'), file('src/app/config.ts'), file('src/lib/unused.ts'), file('src/anchor.ts'),
    file('view.html', '<a href="#anchor">Jump</a><a href="#lib/unused">Jump</a>'),
  ]), ['src/app/config.ts -> src/main.ts', 'src/lib/helper.ts -> src/main.ts']);
});

test('Python relative package imports resolve individual names, aliases, and simple lists', () => {
  assert.deepEqual(edges([
    file('pkg/main.py', 'from . import helpers, config as settings\nfrom . import (models, services as api)\nfrom . import *'),
    file('pkg/nested/other.py', 'from .. import helpers as utils'),
    file('pkg/helpers.py'), file('pkg/config.py'), file('pkg/models/__init__.py'), file('pkg/services.py'),
  ]), [
    'pkg/config.py -> pkg/main.py', 'pkg/helpers.py -> pkg/main.py', 'pkg/helpers.py -> pkg/nested/other.py',
    'pkg/models/__init__.py -> pkg/main.py', 'pkg/services.py -> pkg/main.py',
  ]);
});

test('dependency order groups cycles and preserves original order for independent files', () => {
  const graph: DependencyGraph = { nodes: ['consumer', 'unrelated', 'middle', 'base', 'cycle-a', 'cycle-b'], edges: [
    { source: 'base', target: 'middle' }, { source: 'middle', target: 'consumer' },
    { source: 'cycle-a', target: 'cycle-b' }, { source: 'cycle-b', target: 'cycle-a' },
  ] };
  assert.deepEqual(dependencyComponents(graph), [['unrelated'], ['base'], ['middle'], ['consumer'], ['cycle-a', 'cycle-b']]);
  assert.deepEqual(orderDependencies(['consumer', 'middle', 'base'], graph), ['base', 'middle', 'consumer']);
  assert.deepEqual(orderDependencies(['one', 'two', 'three'], { nodes: [], edges: [] }), ['one', 'two', 'three']);
});

test('subset ordering ignores outside nodes while retaining every supplied ID once', () => {
  const graph: DependencyGraph = { nodes: ['a', 'b', 'c', 'd'], edges: [
    { source: 'a', target: 'b' }, { source: 'b', target: 'c' }, { source: 'c', target: 'd' }, { source: 'c', target: 'b' },
  ] };
  assert.deepEqual(dependencyComponents(graph, ['d', 'c', 'b', 'b']), [['c', 'b'], ['d']]);
  assert.deepEqual(dependencyComponents(graph, []), []);
});

test('large dependency chains and cycles do not depend on JavaScript recursion limits', () => {
  const count = 12_000;
  const nodes = Array.from({ length: count }, (_, index) => String(index));
  const graph: DependencyGraph = { nodes: [...nodes].reverse(), edges: nodes.slice(1).map((target, index) => ({ source: nodes[index], target })) };
  assert.deepEqual(orderDependencies(graph.nodes, graph), nodes);
  graph.edges.push({ source: nodes[count - 1], target: nodes[0] });
  assert.deepEqual(dependencyComponents(graph), [graph.nodes]);
});

test('many source files can match imports without comparing every pair of contents', () => {
  const count = 1500;
  const files = Array.from({ length: count }, (_, index) => file(`src/module-${index}.ts`, index ? `import "./module-${index - 1}.js";` : 'export const value = 1;'));
  const graph = detectDependencies(files);
  assert.equal(graph.edges.length, count - 1);
  assert.deepEqual(orderDependencies([...graph.nodes].reverse(), graph), graph.nodes);
});
