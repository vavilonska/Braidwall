import type { CodeEdge, CodeMap, CodeSymbol } from '@braidwall/shared';
import type { GraphView } from './model.ts';

export interface Box { node: CodeSymbol; x: number; y: number; width: number; height: number }

function distance(root: string, next: Map<string, Set<string>>) {
  const depths = new Map([[root, 0]]);
  // Iterating a Map visits appended entries in FIFO order, including cycles only once.
  for (const [id, level] of depths) {
    for (const neighbour of next.get(id) ?? []) {
      if (!depths.has(neighbour)) depths.set(neighbour, level + 1);
    }
  }
  return depths;
}

function route(a: Box, b: Box, gap: number, paired: boolean, track: number) {
  const y1 = a.y + a.height / 2, y2 = b.y + b.height / 2;
  if (a.x === b.x) {
    // Recursive calls and intra-layer dependencies turn back into the same side.
    const side = y1 <= y2 ? 1 : -1;
    const x = a.x + (side > 0 ? a.width : 0), outer = x + side * Math.min(36, gap * .6);
    return `M${x} ${y1 - 10} C${outer} ${y1 - 10},${outer} ${y2 + 10},${x} ${y2 + 10}`;
  }
  const sign = a.x < b.x ? 1 : -1;
  const x1 = a.x + (sign > 0 ? a.width : 0), x2 = b.x + (sign > 0 ? 0 : b.width);
  const shift = paired ? sign * 9 : 0;
  if (Math.abs(x2 - x1) > gap + 1) {
    // Skip a column via the gutter above the nodes, never through another card.
    const m1 = x1 + sign * gap * .38, m2 = x2 - sign * gap * .38;
    return `M${x1} ${y1 + shift} Q${m1} ${y1 + shift} ${m1} ${y1 + shift - 14} V${track} H${m2} V${y2 + shift - 14} Q${m2} ${y2 + shift} ${x2} ${y2 + shift}`;
  }
  const mid = (x1 + x2) / 2;
  return `M${x1} ${y1 + shift} C${mid} ${y1 + shift},${mid} ${y2 + shift},${x2} ${y2 + shift}`;
}

function layers(map: CodeMap, view: GraphView | 'symbols') {
  const incoming = new Map<string, Set<string>>(), outgoing = new Map<string, Set<string>>();
  for (const { id } of map.nodes) {
    incoming.set(id, new Set());
    outgoing.set(id, new Set());
  }
  const edges: CodeEdge[] = [];
  for (const edge of map.edges) {
    const out = outgoing.get(edge.source), into = incoming.get(edge.target);
    if (!out || !into || out.has(edge.target)) continue;
    out.add(edge.target);
    into.add(edge.source);
    edges.push(edge);
  }
  const groups = new Map<number, CodeSymbol[]>();
  const loose: CodeSymbol[] = [];
  const root = view === 'calls' || view === 'impact' ? map.root : undefined;
  const parents = root && distance(root, incoming), children = root && distance(root, outgoing);
  for (const node of map.nodes) {
    let level: number;
    if (parents && children) {
      const left = parents.get(node.id), right = children.get(node.id);
      if (left === undefined && right === undefined) { loose.push(node); continue; }
      // A symbol can be both a caller and a callee. Show it once, in the nearest
      // layer, without changing either arrow's direction or inventing an edge.
      level = right === undefined || (left !== undefined && left < right) ? -left! : right;
    } else {
      const from = incoming.get(node.id)!.size, to = outgoing.get(node.id)!.size;
      if (!from && !to) { loose.push(node); continue; }
      level = from && to ? 0 : from ? 1 : -1;
    }
    const group = groups.get(level);
    if (group) group.push(node);
    else groups.set(level, [node]);
  }
  return { groups, loose, root, edges, outgoing };
}

function layerName(view: GraphView | 'symbols', level: number) {
  const name = view === 'impact' ? (level === 0 ? '变更点' : '受影响')
    : level < 0 ? '调用方' : level > 0 ? '被调用方' : '当前符号';
  return Math.abs(level) > 1 ? `${name} · ${Math.abs(level)} 层` : name;
}

export function graphList(map: CodeMap, view: GraphView | 'symbols') {
  const { groups, loose, root, edges, outgoing } = layers(map, view);
  const sections: { name: string; nodes: CodeSymbol[] }[] = [];
  const depth = new Map<string, number>();
  if (root) {
    // Put the selected object first, then alternate upstream and downstream
    // within each distance. Reuse the canvas's cycle and tie handling.
    const levels = [...groups.keys()].sort((a, b) => Math.abs(a) - Math.abs(b) || a - b);
    // A mutual neighbour occupies one card, but belongs to both directions.
    // Don't present the remaining incoming-only count as the total callers.
    const mutual = view === 'calls' && groups.get(1)?.some(node => outgoing.get(node.id)!.has(root));
    for (const level of levels) {
      const nodes = groups.get(level)!;
      for (const node of nodes) depth.set(node.id, Math.abs(level));
      if (mutual && level === 1) {
        const both: CodeSymbol[] = [], callees: CodeSymbol[] = [];
        for (const node of nodes) (outgoing.get(node.id)!.has(root) ? both : callees).push(node);
        sections.push({ name:'双向调用', nodes:both });
        if (callees.length) sections.push({ name:'单向被调用方', nodes:callees });
      } else sections.push({ name:mutual && level === -1 ? '单向调用方' : layerName(view, level), nodes });
    }
    if (loose.length) sections.push({ name:'其他符号', nodes:loose });
  } else if (view === 'modules') {
    const directories: CodeSymbol[] = [], files: CodeSymbol[] = [];
    for (const node of map.nodes) (node.kind === 'module' ? directories : files).push(node);
    if (directories.length) sections.push({ name:'目录', nodes:directories });
    if (files.length) sections.push({ name:'文件', nodes:files });
  } else sections.push({ name:'符号', nodes:map.nodes });

  // Show each directed edge on the more distant endpoint. This keeps the
  // root compact without losing back edges, cross-links or recursive calls.
  const related = new Map<string, { peer: CodeSymbol; incoming: boolean; edge: CodeEdge }[]>();
  const byId = new Map(map.nodes.map(node => [node.id, node]));
  for (const edge of edges) {
    const incoming = (depth.get(edge.source) ?? 0) < (depth.get(edge.target) ?? 0);
    const owner = incoming ? edge.target : edge.source;
    const peer = byId.get(incoming ? edge.source : edge.target)!;
    const links = related.get(owner);
    const item = { peer, incoming, edge };
    if (links) links.push(item);
    else related.set(owner, [item]);
  }
  return { sections, related };
}

export function graphLayout(map: CodeMap, view: GraphView | 'symbols', width: number, height: number) {
  const { groups, loose, root, edges, outgoing } = layers(map, view);

  // A plain file/symbol grid needs neither edge gutters nor a heading track.
  const grid = !groups.size;
  const gap = grid ? 16 : Math.min(86, Math.max(48, Math.round(width * .097)));
  const inset = grid ? 16 : 30;
  const available = width - 2 * inset + gap;
  const slots = grid ? Math.max(1, Math.min(4, loose.length, Math.floor(available / (152 + gap)))) : 3;
  const w = Math.min(214, Math.max(152, Math.floor(available / slots) - gap));
  const levels = [...groups.keys()].sort((a, b) => a - b);
  const maxRows = Math.max(0, ...[...groups.values()].map(column => column.length));
  const cols = Math.min(4, loose.length, Math.max(1, Math.floor(available / (w + gap))));
  const rows = cols ? Math.ceil(loose.length / cols) : 0;
  const stageWidth = Math.max(levels.length, cols) * (w + gap) - gap + 2 * inset;
  const track = root ? 55 : 16;
  const top = root ? 68 : grid ? 14 : 26;
  const rowGap = grid ? 14 : 26;
  const normalHeight = Math.min(82, Math.max(68, Math.round(height * .135)));
  const h = grid && rows ? Math.min(normalHeight, Math.max(58, Math.floor((height - top - 6) / rows) - rowGap)) : normalHeight;
  const span = Math.max(maxRows * (h + 30), maxRows && Math.min(502, height - top - 12));
  const boxes = new Map<string, Box>();
  const headings: { x: number; text: string }[] = [];
  const left = (i: number, count: number) => (stageWidth - (count * (w + gap) - gap)) / 2 + i * (w + gap);
  for (const [i, level] of levels.entries()) {
    const x = left(i, levels.length), column = groups.get(level)!;
    if (root) headings.push({ x, text:layerName(view, level) });
    column.forEach((node, row) => {
      const y = top + (row + .5) * span / column.length - h / 2;
      boxes.set(node.id, { node, x, y, width:w, height:h });
    });
  }
  loose.forEach((node, i) => {
    boxes.set(node.id, { node, x:left(i % cols, cols), y:top + span + Math.floor(i / cols) * (h + rowGap), width:w, height:h });
  });
  const paths = edges.map(edge => {
    const a = boxes.get(edge.source)!, b = boxes.get(edge.target)!;
    const paired = outgoing.get(edge.target)!.has(edge.source);
    return { edge, d:route(a, b, gap, paired, track + (a.x > b.x ? -5 : 0)) };
  });
  return { boxes, headings, paths, cardWidth:w, width:stageWidth, height:top + span + rows * (h + rowGap) + 6 };
}
