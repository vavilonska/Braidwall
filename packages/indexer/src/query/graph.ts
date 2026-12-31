import type { CodeEdge, CodeMap, CodeSymbol } from '@braidwall/shared';
import type { GraphView } from '../model.ts';

export interface Traversal {
  direction: 'incoming' | 'outgoing' | 'both';
  relation: 'calls' | 'imports' | 'references';
  depth: number;
  precise: boolean;
}

export type Page = Pick<CodeMap, 'nodes' | 'edges' | 'truncated' | 'nextOffset' | 'edgesTruncated'>;
export const strength = { scip: 3, ast: 2, name: 1 };

type Adjacency = Map<string, CodeEdge[]>;
// Revision alone isn't a cache key: two workspace overlays can have the same base.
const indexes = new WeakMap<GraphView, { incoming: Adjacency; outgoing: Adjacency }>();

export function adjacency(graph: GraphView) {
  const cached = indexes.get(graph);
  if (cached) return cached;
  const incoming: Adjacency = new Map(), outgoing: Adjacency = new Map();
  for (const edge of graph.edges) {
    if (edge.kind === 'contains') continue;
    const callers = incoming.get(edge.target), callees = outgoing.get(edge.source);
    if (callers) callers.push(edge);
    else incoming.set(edge.target, [edge]);
    if (callees) callees.push(edge);
    else outgoing.set(edge.source, [edge]);
  }
  for (const index of [incoming, outgoing]) {
    for (const list of index.values()) {
      if (list.length > 1) list.sort((a, b) => strength[b.evidence] - strength[a.evidence]);
    }
  }
  const result = { incoming, outgoing };
  indexes.set(graph, result);
  return result;
}

interface Hop {
  node: CodeSymbol;
  depth: number;
  edge?: CodeEdge;
  parent?: Hop;
}

interface PathFilter { skippedNames: boolean }

function* directed(graph: GraphView, roots: CodeSymbol[], options: Traversal, side: 'incoming' | 'outgoing', filter?: PathFilter) {
  const index = adjacency(graph)[side];
  const seen = new Set(roots.map(node => node.id));
  const queue = roots.map<Hop>(node => ({ node, depth: 0 }));
  for (let i = 0; i < queue.length; i++) {
    const parent = queue[i];
    const list = index.get(parent.node.id);
    if (!list) continue;
    for (const edge of list) {
      if (options.precise && edge.evidence !== 'scip') continue;
      if (options.relation === 'calls' && edge.kind !== 'calls' && edge.kind !== 'instantiates') continue;
      if (options.relation === 'imports' && edge.kind !== 'imports' && edge.kind !== 'exports') continue;
      if (filter && edge.evidence === 'name') {
        filter.skippedNames = true;
        continue;
      }
      const id = side === 'incoming' ? edge.source : edge.target;
      const node = graph.nodes.get(id);
      if (!node) continue;
      const hop = { node, edge, depth: parent.depth + 1, parent };
      yield hop; // Include repeated call sites, but expand each endpoint just once per direction.
      if (hop.depth < options.depth && !seen.has(id)) {
        seen.add(id);
        queue.push(hop);
      }
    }
  }
}

// Keep separate frontiers: a caller's other callees are not upstream of the root.
// Interleave both directions at each level so a hub can't crowd out the other side.
function* walk(graph: GraphView, roots: CodeSymbol[], options: Traversal, filter?: PathFilter) {
  if (options.direction !== 'both') {
    yield* directed(graph, roots, options, options.direction, filter);
    return;
  }
  const up = directed(graph, roots, options, 'incoming', filter), down = directed(graph, roots, options, 'outgoing', filter);
  let a = up.next(), b = down.next();
  while (!a.done || !b.done) {
    if (!a.done && (b.done || a.value.depth <= b.value.depth)) {
      yield a.value;
      a = up.next();
    }
    if (!b.done && (a.done || b.value.depth <= a.value.depth)) {
      yield b.value;
      b = down.next();
    }
  }
}

export function neighborhood(graph: GraphView, roots: CodeSymbol[], options: Traversal, offset: number, limit: number): Page {
  const nodes = new Map(roots.map(node => [node.id, node]));
  const edges = new Set<CodeEdge>(), seen = new Set(nodes.keys());
  const maxEdges = limit * 4;
  const revisits = new Map<CodeEdge, Hop>();
  let count = 0, edgesTruncated = false, nextOffset: number | undefined;
  // Reserve the paths of new vertices first. Parallel sites and return edges
  // may consume the remaining budget, but must not displace a new caller.
  function connect(hop: Hop) {
    if (!hop.parent || !hop.edge || edges.has(hop.edge)) return;
    connect(hop.parent);
    if (edges.size >= maxEdges) {
      edgesTruncated = true;
      return;
    }
    nodes.set(hop.node.id, hop.node);
    edges.add(hop.edge);
  }
  for (const hop of walk(graph, roots, options)) {
    if (seen.has(hop.node.id)) {
      // A node reached in the opposite direction can be on an earlier
      // page. The edge belongs to the page where the walk encountered it.
      if ((offset && count <= offset) || edges.has(hop.edge) || revisits.has(hop.edge)) continue;
      if (revisits.size < maxEdges) revisits.set(hop.edge, hop);
      else edgesTruncated = true;
      continue;
    }
    if (count === offset + limit) {
      nextOffset = count;
      break;
    }
    seen.add(hop.node.id);
    if (count++ >= offset) connect(hop);
  }
  for (const hop of revisits.values()) connect(hop);
  return { nodes: [...nodes.values()], edges: [...edges], truncated: edgesTruncated || nextOffset !== undefined,
    nextOffset, edgesTruncated };
}

export function shortest(graph: GraphView, start: CodeSymbol, end: CodeSymbol, options: Traversal): CodeEdge[] | undefined {
  const roots = [start];
  function route(filter?: PathFilter) {
    for (const hop of walk(graph, roots, options, filter)) {
      if (hop.node.id !== end.id) continue;
      const path = [hop.edge];
      for (let previous = hop.parent; previous.edge; previous = previous.parent!) path.push(previous.edge);
      return hop.edge.target === end.id ? path.reverse() : path;
    }
  }
  // Filter before enqueueing: a speculative shortcut must not mark an
  // intermediate node visited before a longer, supported route reaches it.
  const filter = { skippedNames: false };
  return route(filter) ?? (filter.skippedNames ? route() : undefined);
}
