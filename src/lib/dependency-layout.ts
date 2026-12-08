import { dependencyComponents, type DependencyGraph } from './dependencies';

export interface DependencyLayoutNode { id: string; width: number; height: number }
export interface DependencyPosition { x: number; y: number; width: number; height: number }
export interface DependencyLayout {
  positions: Map<string, DependencyPosition>;
  width: number;
  height: number;
  scale: number;
}

/** Read the actual canvas columns from left to right, then top to bottom. */
export function dependencyLayoutOrder(layout: Pick<DependencyLayout, 'positions'>): string[] {
  return [...layout.positions].sort(([, left], [, right]) => left.x - right.x || left.y - right.y).map(([id]) => id);
}

const COLUMN_GAP = 140;
const ROW_GAP = 48;
const COMPONENT_GAP = 100;
const CYCLE_MARGIN = 72;
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

interface Block { width: number; height: number; positions: Map<string, DependencyPosition> }

/** Stable layered geometry. Only file identities, fixed card sizes, and links enter this calculation. */
export function layoutDependencyGraph(nodes: readonly DependencyLayoutNode[], graph: DependencyGraph, viewport: { width: number; height: number }): DependencyLayout {
  const byId = new Map(nodes.map(node => [node.id, node]));
  if (!byId.size) return { positions: new Map(), width: 0, height: 0, scale: 1 };
  // Directory order keeps independent files near their siblings and makes ties
  // deterministic even when the source lists its files in a different order.
  const ids = [...byId.keys()].sort(compare);
  const edges = graph.edges.filter(edge => edge.source !== edge.target && byId.has(edge.source) && byId.has(edge.target));
  const neighbors = new Map(ids.map(id => [id, [] as string[]]));
  for (const edge of edges) {
    neighbors.get(edge.source)!.push(edge.target);
    neighbors.get(edge.target)!.push(edge.source);
  }
  const weakComponents: string[][] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) continue;
    const component = [id];
    seen.add(id);
    for (let index = 0; index < component.length; index++) {
      for (const neighbor of neighbors.get(component[index])!) if (!seen.has(neighbor)) {
        seen.add(neighbor);
        component.push(neighbor);
      }
    }
    weakComponents.push(component.sort(compare));
  }

  // Partition edges once; laying out many disconnected files must not rescan
  // every edge separately for each component.
  const weakById = new Map<string, number>();
  weakComponents.forEach((component, index) => component.forEach(id => weakById.set(id, index)));
  const componentEdges = weakComponents.map(() => [] as DependencyGraph['edges']);
  for (const edge of edges) componentEdges[weakById.get(edge.source)!].push(edge);
  const blocks = weakComponents.map((component, index) => layoutComponent(component, componentEdges[index], byId));
  const aspect = Math.max(1, viewport.width) / Math.max(1, viewport.height);
  const largestWidth = blocks.reduce((width, block) => Math.max(width, block.width), 0);
  const area = blocks.reduce((sum, block) => sum + (block.width + COMPONENT_GAP) * (block.height + COMPONENT_GAP), 0);
  const idealWidth = Math.sqrt(area * aspect);
  const widths = [largestWidth, ...[0.65, 0.85, 1, 1.25, 1.6, 2].map(factor => Math.max(largestWidth, idealWidth * factor))];
  let best: DependencyLayout | undefined;
  for (const targetWidth of widths) {
    const positions = new Map<string, DependencyPosition>();
    let x = 0; let y = 0; let rowHeight = 0; let width = 0;
    for (const block of blocks) {
      if (x && x + block.width > targetWidth) { x = 0; y += rowHeight + COMPONENT_GAP; rowHeight = 0; }
      for (const [id, position] of block.positions) positions.set(id, { ...position, x: position.x + x, y: position.y + y });
      width = Math.max(width, x + block.width);
      rowHeight = Math.max(rowHeight, block.height);
      x += block.width + COMPONENT_GAP;
    }
    const height = y + rowHeight;
    const scale = Math.max(0.001, Math.min(Math.max(1, viewport.width - 48) / Math.max(1, width), Math.max(1, viewport.height - 40) / Math.max(1, height), 1.1));
    if (!best || scale > best.scale) best = { positions, width, height, scale };
  }
  return best!;
}

function layoutComponent(ids: string[], edges: DependencyGraph['edges'], nodes: Map<string, DependencyLayoutNode>): Block {
  const components = dependencyComponents({ nodes: ids, edges }, ids);
  const groupById = new Map<string, number>();
  components.forEach((group, index) => group.forEach(id => groupById.set(id, index)));
  const incoming = components.map(() => new Set<number>());
  const outgoing = components.map(() => new Set<number>());
  const cyclic = new Set<number>();
  for (const edge of edges) {
    const source = groupById.get(edge.source)!;
    const target = groupById.get(edge.target)!;
    if (source === target) cyclic.add(source);
    else { incoming[target].add(source); outgoing[source].add(target); }
  }
  const ranks = components.map(() => 0);
  for (let group = 0; group < components.length; group++) {
    for (const target of outgoing[group]) ranks[target] = Math.max(ranks[target], ranks[group] + 1);
  }
  const layerCount = ranks.reduce((count, rank) => Math.max(count, rank + 1), 0);
  const layers = Array.from({ length: layerCount }, () => [] as number[]);
  components.forEach((_, index) => layers[ranks[index]].push(index));
  // A few stable barycenter sweeps reduce crossed branches without changing
  // dependency layers or splitting a circular group apart.
  const order = new Map<number, number>();
  const updateOrder = () => layers.forEach(layer => layer.forEach((group, index) => order.set(group, index)));
  updateOrder();
  for (let pass = 0; pass < 4; pass++) {
    const reverse = pass % 2 === 1;
    const indices = Array.from({ length: layerCount }, (_, index) => reverse ? layerCount - index - 1 : index);
    for (const layerIndex of indices) {
      const neighbors = reverse ? outgoing : incoming;
      const barycenter = (group: number) => {
        const connected = [...neighbors[group]];
        return connected.length ? connected.reduce((sum, neighbor) => sum + order.get(neighbor)!, 0) / connected.length : order.get(group)!;
      };
      layers[layerIndex].sort((a, b) => barycenter(a) - barycenter(b) || a - b);
      layers[layerIndex].forEach((group, index) => order.set(group, index));
    }
  }
  const groupHeights = components.map(group => group.reduce((sum, id) => sum + nodes.get(id)!.height, 0) + Math.max(0, group.length - 1) * ROW_GAP);
  const layerHeights = layers.map(layer => layer.reduce((sum, group) => sum + groupHeights[group], 0) + Math.max(0, layer.length - 1) * ROW_GAP);
  const height = layerHeights.reduce((highest, value) => Math.max(highest, value), 0);
  const positions = new Map<string, DependencyPosition>();
  let x = 0;
  let width = 0;
  layers.forEach((layer, layerIndex) => {
    const layerWidth = layer.reduce((widest, group) => components[group].reduce((width, id) => Math.max(width, nodes.get(id)!.width), widest), 0);
    let y = (height - layerHeights[layerIndex]) / 2;
    for (const group of layer) {
      for (const id of components[group]) {
        const node = nodes.get(id)!;
        positions.set(id, { x, y, width: node.width, height: node.height });
        y += node.height + ROW_GAP;
      }
    }
    width = x + layerWidth + (layer.some(group => cyclic.has(group)) ? CYCLE_MARGIN : 0);
    x += layerWidth + COLUMN_GAP;
  });
  return { positions, width, height };
}

export interface DependencyConnection {
  source: string;
  target: string;
  path: string;
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Connection bounds include control points, so offscreen links can be culled. */
export function dependencyConnections(graph: DependencyGraph, positions: Map<string, DependencyPosition>): DependencyConnection[] {
  return graph.edges.flatMap(({ source, target }) => {
    const from = positions.get(source);
    const to = positions.get(target);
    if (!from || !to || source === target) return [];
    const sx = from.x + from.width;
    const sy = from.y + from.height / 2;
    const forward = to.x > from.x;
    const tx = forward ? to.x : to.x + to.width;
    const ty = to.y + to.height / 2;
    const bend = forward ? Math.max(40, Math.min(160, (tx - sx) / 2)) : 64;
    const first = sx + bend;
    const last = forward ? tx - bend : tx + bend;
    return [{ source, target, path: `M ${sx} ${sy} C ${first} ${sy}, ${last} ${ty}, ${tx} ${ty}`, left: Math.min(sx, tx, first, last), right: Math.max(sx, tx, first, last), top: Math.min(sy, ty), bottom: Math.max(sy, ty) }];
  });
}
