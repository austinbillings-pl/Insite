import assert from 'node:assert/strict';
import test from 'node:test';
import { dependencyConnections, dependencyLayoutOrder, layoutDependencyGraph, type DependencyLayoutNode, type DependencyPosition } from '../src/lib/dependency-layout';
import type { DependencyGraph } from '../src/lib/dependencies';

const viewport = { width: 1200, height: 700 };
const node = (id: string, height = 300, width = 940): DependencyLayoutNode => ({ id, width, height });
const graph = (nodes: readonly DependencyLayoutNode[], pairs: [string, string][]): DependencyGraph => ({ nodes: nodes.map(node => node.id), edges: pairs.map(([source, target]) => ({ source, target })) });

test('visual order follows actual columns and rows rather than filenames or dependency depth', () => {
  const nodes = [node('a-consumer.ts'), node('m-independent.ts'), node('z-root.ts')];
  const links = graph(nodes, [['z-root.ts', 'a-consumer.ts']]);
  const wide = layoutDependencyGraph(nodes, links, { width: 5000, height: 700 });
  assert.deepEqual(dependencyLayoutOrder(wide), ['z-root.ts', 'a-consumer.ts', 'm-independent.ts']);
  const narrow = layoutDependencyGraph(nodes, links, viewport);
  assert.deepEqual(dependencyLayoutOrder(narrow), ['z-root.ts', 'm-independent.ts', 'a-consumer.ts']);
  assert.deepEqual(dependencyLayoutOrder({ positions: new Map() }), []);
});

function assertNoOverlap(positions: Map<string, DependencyPosition>) {
  const cards = [...positions.values()];
  for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
    const a = cards[i]; const b = cards[j];
    assert.ok(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y, `cards ${i} and ${j} overlap`);
  }
}

test('shared dependencies branch left to right without overlapping variable-height cards', () => {
  const nodes = [node('page.tsx', 500), node('api.ts', 260), node('types.ts', 420), node('worker.ts', 600)];
  const links = graph(nodes, [['types.ts', 'api.ts'], ['types.ts', 'page.tsx'], ['api.ts', 'page.tsx'], ['types.ts', 'worker.ts']]);
  const layout = layoutDependencyGraph(nodes, links, viewport);
  for (const edge of links.edges) assert.ok(layout.positions.get(edge.source)!.x + 940 < layout.positions.get(edge.target)!.x);
  assert.equal(layout.positions.size, nodes.length);
  assertNoOverlap(layout.positions);
  for (const position of layout.positions.values()) {
    assert.ok(position.x >= 0 && position.y >= 0);
    assert.ok(position.x + position.width <= layout.width && position.y + position.height <= layout.height);
  }
  assert.ok(layout.scale > 0 && layout.scale <= 1.1);
});

test('circular dependencies stay together and their consumers appear in a later column', () => {
  const nodes = [node('b.ts'), node('a.ts'), node('consumer.ts')];
  const links = graph(nodes, [['a.ts', 'b.ts'], ['b.ts', 'a.ts'], ['b.ts', 'consumer.ts']]);
  const layout = layoutDependencyGraph(nodes, links, viewport);
  assert.equal(layout.positions.get('a.ts')!.x, layout.positions.get('b.ts')!.x);
  assert.ok(layout.positions.get('a.ts')!.y < layout.positions.get('b.ts')!.y);
  assert.ok(layout.positions.get('consumer.ts')!.x > layout.positions.get('b.ts')!.x);
  assertNoOverlap(layout.positions);
  for (const connection of dependencyConnections(links, layout.positions)) {
    assert.ok(connection.left >= 0 && connection.right <= layout.width);
    assert.ok(connection.top >= 0 && connection.bottom <= layout.height);
  }
});

test('unrelated components pack compactly in deterministic directory order', () => {
  const nodes = [node('z/file.ts'), node('a/two.ts'), node('a/one.ts'), node('m/file.ts', 500)];
  const links = graph(nodes, []);
  const layout = layoutDependencyGraph(nodes, links, { width: 2200, height: 1200 });
  assert.deepEqual([...layout.positions.keys()], ['a/one.ts', 'a/two.ts', 'm/file.ts', 'z/file.ts']);
  assert.ok(layout.width > 940, 'independent cards are not forced into one tall column');
  assertNoOverlap(layout.positions);
  assert.deepEqual(layoutDependencyGraph([...nodes].reverse(), links, { width: 2200, height: 1200 }), layout);
});

test('connection paths use dependency-to-consumer endpoints and ignore missing nodes', () => {
  const nodes = [node('first.ts'), node('last.ts', 500)];
  const links = graph(nodes, [['first.ts', 'last.ts'], ['missing.ts', 'last.ts'], ['first.ts', 'first.ts']]);
  const layout = layoutDependencyGraph(nodes, links, viewport);
  const connections = dependencyConnections(links, layout.positions);
  assert.equal(connections.length, 1);
  const first = layout.positions.get('first.ts')!;
  const last = layout.positions.get('last.ts')!;
  assert.ok(connections[0].path.startsWith(`M ${first.x + first.width} ${first.y + first.height / 2}`));
  assert.ok(connections[0].path.endsWith(`${last.x} ${last.y + last.height / 2}`));
});

test('empty graphs and narrow viewports have finite usable geometry', () => {
  assert.deepEqual(layoutDependencyGraph([], { nodes: [], edges: [] }, viewport), { positions: new Map(), width: 0, height: 0, scale: 1 });
  const nodes = [node('one.ts'), node('two.ts')];
  const layout = layoutDependencyGraph(nodes, graph(nodes, [['one.ts', 'two.ts']]), { width: 0, height: 0 });
  assert.ok(Number.isFinite(layout.width) && Number.isFinite(layout.height) && Number.isFinite(layout.scale));
  assert.ok(layout.scale >= 0.001);
  assertNoOverlap(layout.positions);
});

test('thousands of disconnected cards and a long dependency chain lay out without recursive depth limits', () => {
  const nodes = Array.from({ length: 2000 }, (_, index) => node(`src/${String(index).padStart(4, '0')}.ts`, 200 + index % 5 * 20));
  const loose = layoutDependencyGraph(nodes, graph(nodes, []), viewport);
  assert.equal(loose.positions.size, nodes.length);
  const pairs = nodes.slice(1).map((node, index) => [nodes[index].id, node.id] as [string, string]);
  const chain = layoutDependencyGraph(nodes, graph(nodes, pairs), viewport);
  assert.equal(chain.positions.size, nodes.length);
  assert.ok(chain.positions.get(nodes[0].id)!.x < chain.positions.get(nodes.at(-1)!.id)!.x);
});
