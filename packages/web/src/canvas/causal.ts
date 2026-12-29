import type { Lane, Status, WallNode } from '@braidwall/shared';
import type { Box, Point, Rect, Scene } from './scene.ts';

export type SpreadCell = {
  laneId: string;
  date: string;
  clusterId?: string;
  members?: string[];
  label?: string;
  origin?: Point;
};

export type CausalBox = Box & {
  laneId: string;
  date: string;
  kind: 'node' | 'cluster';
  label: string;
  active: number;
  wave?: number;
  warning?: string;
};

export type CausalLayout = Scene<CausalBox> & {
  days: (Rect & { date: string; gap: number })[];
  rows: (Rect & { laneId: string })[];
  edges: {
    from: string;
    to: string;
    d: string;
    reverse: boolean;
    cross: boolean;
    count: number;
    pairs: [string, string][];
  }[];
  gaps: { from: string; to: string; via: string[] }[];
};

export function isActiveStatus(status: Status): boolean {
  return status === 'active' || status === 'running' || status === 'paused';
}

function childrenOf(nodes: WallNode[]) {
  const children = new Map(nodes.map(n => [n.id, [] as string[]]));
  for (const node of nodes) for (const parent of node.parents) children.get(parent)?.push(node.id);
  return children;
}

export function causalLineage(allNodes: WallNode[], id: string): Set<string> {
  const parents = new Map(allNodes.map(n => [n.id, n.parents]));
  const related = new Set<string>();
  if (!parents.has(id)) return related;
  const children = childrenOf(allNodes);
  for (const direction of [parents, children]) {
    const visited = new Set([id]);
    for (const current of visited) {
      related.add(current);
      for (const next of direction.get(current) ?? []) if (parents.has(next)) visited.add(next);
    }
  }
  return related;
}

// Tarjan SCC + topological depth within the same date so cycles never strand descendants.
function analyze(nodes: Map<string, WallNode>) {
  const order = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: WallNode[] = [];
  const wave = new Map<string, number>();
  const warnings = new Map<string, string>();
  function visit(node: WallNode) {
    const { id } = node;
    const index = order.size;
    order.set(id, index);
    low.set(id, index);
    stack.push(node);
    for (const parent of node.parents) {
      const p = nodes.get(parent);
      if (!p) continue;
      if (!order.has(parent)) {
        visit(p);
        low.set(id, Math.min(low.get(id)!, low.get(parent)!));
      } else if (!wave.has(parent)) {
        low.set(id, Math.min(low.get(id)!, order.get(parent)!));
      }
    }
    if (low.get(id) !== index) return;
    const group = stack.splice(stack.lastIndexOf(node));
    let depth = 1;
    for (const item of group) {
      for (const parent of item.parents) {
        if (nodes.get(parent)?.date === item.date) depth = Math.max(depth, 1 + (wave.get(parent) ?? 0));
      }
    }
    for (const item of group) {
      wave.set(item.id, depth);
      const cycle = group.length > 1 || item.parents.includes(item.id);
      const missing = item.parents.some(p => !nodes.has(p));
      if (cycle || missing) warnings.set(item.id, [cycle && '依赖环', missing && '缺父项'].filter(Boolean).join(' · '));
    }
  }
  for (const node of nodes.values()) if (!order.has(node.id)) visit(node);
  return { wave, warnings };
}

function filteredGaps(visible: WallNode[], nodes: Map<string, WallNode>): CausalLayout['gaps'] {
  const shown = new Set(visible.map(n => n.id));
  const gaps: CausalLayout['gaps'] = [];
  for (const target of visible) {
    const next = new Map<string, string>();
    const queue = new Set([target.id]);
    for (const id of queue) {
      for (const parent of nodes.get(id)?.parents ?? []) {
        if (!nodes.has(parent) || parent === target.id || next.has(parent)) continue;
        next.set(parent, id);
        if (!shown.has(parent)) queue.add(parent);
        else if (id !== target.id) {
          const via: string[] = [];
          for (let p = id; p !== target.id; p = next.get(p)!) via.push(p);
          gaps.push({ from: parent, to: target.id, via });
        }
      }
    }
  }
  return gaps;
}

const clusterLabels: Record<Status, string> = {
  active: '活跃', running: '执行中', paused: '已暂停', done: '已完成', sealed: '已封存', rejected: '已退回',
};

type Group = WallNode[];
function groupBy<T>(items: Group, key: (node: WallNode) => T) {
  const groups = new Map<T, Group>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return [...groups.values()];
}

function limitGroups(groups: Group[], slots: number): Group[] {
  if (groups.length <= slots) return groups;
  return [...groups.slice(0, slots - 1), groups.slice(slots - 1).flat()];
}

function summarize(items: Group, slots: number, priority: (node: WallNode) => number): Group[] {
  if (items.length <= slots) return items.map(n => [n]);
  const pinned = new Set(items.filter(priority).sort((a, b) => priority(b) - priority(a)).slice(0, slots - 1));
  const others = items.filter(n => !pinned.has(n));
  const groups = limitGroups(groupBy(others, n => n.status), slots - pinned.size);
  for (let i = 0; i < groups.length && groups.length + pinned.size < slots; i++) {
    const group = groups[i]!;
    const siblings = groupBy(group, n => n.parents.join('\0')).find(g => g.length > 1 && g.length < group.length);
    if (siblings) {
      const fan = new Set(siblings);
      groups.splice(i, 1, siblings, group.filter(n => !fan.has(n)));
    }
  }
  for (const node of pinned) groups.push([node]);
  return groups.sort((a, b) => items.indexOf(a[0]!) - items.indexOf(b[0]!));
}

function middleGroups(items: Group, children: Map<string, string[]>) {
  const remaining = new Map(items.map(n => [n.id, n]));
  const groups: Group[] = [];
  for (const node of items) {
    if (!remaining.has(node.id)) continue;
    const group: Group = [node];
    remaining.delete(node.id);
    for (const n of group) {
      for (const id of [...n.parents, ...(children.get(n.id) ?? [])]) {
        const item = remaining.get(id);
        if (item) { group.push(item); remaining.delete(id); }
      }
    }
    groups.push(group);
  }
  return limitGroups(groups, 3);
}

const W = 186, H = 90, DX = 212, DY = 104, PAD = 12;
const margin = 8;
export const WALL_RAIL_W = 172;
export const WALL_RAIL_H = 48;

export function layoutCausalWall(
  allNodes: WallNode[],
  visibleNodes: WallNode[],
  lanes: Lane[],
  opts: { selected?: string; spread?: SpreadCell | null; filtered?: boolean } = {},
): CausalLayout {
  const { spread = null, selected = '', filtered = false } = opts;
  const laneOrder = spread ? [spread.laneId] : lanes.map(l => l.id);
  const allowedLanes = new Set(laneOrder);
  const memberFilter = spread?.members?.length ? new Set(spread.members) : null;
  const visible = spread
    ? visibleNodes.filter(n => n.laneId === spread.laneId && n.date === spread.date && (!memberFilter || memberFilter.has(n.id)))
    : visibleNodes.filter(n => allowedLanes.has(n.laneId));

  const dates = spread
    ? [spread.date]
    : [...new Set(visible.map(n => n.date))].sort();

  const allMap = new Map(allNodes.map(n => [n.id, n]));
  const children = childrenOf(allNodes);
  const { wave, warnings } = analyze(allMap);
  function priority(n: WallNode) {
    if (n.id === selected) return 4;
    if (isActiveStatus(n.status)) return 3;
    if (warnings.has(n.id)) return 2;
    return n.parents.length > 1 || (children.get(n.id)?.length ?? 0) > 1 ? 1 : 0;
  }

  const boxes: CausalBox[] = [];
  const days: CausalLayout['days'] = [];
  const rows: CausalLayout['rows'] = [];
  const heights = new Map(laneOrder.map(laneId => [laneId, 1]));
  const startMargin = spread ? 14 : margin;
  const pinned = !spread && dates.length > 0 && laneOrder.length > 0;
  let x = startMargin;

  for (const [i, date] of dates.entries()) {
    const onDate = visible.filter(n => n.date === date);
    const ranks = [...new Set(onDate.map(n => wave.get(n.id) ?? 1))].sort((a, b) => a - b);
    const folded = !spread && ranks.length > 3;
    const cols = Math.max(1, folded ? 3 : ranks.length);
    let width = cols;
    for (const cell of groupBy(onDate, n => n.laneId)) {
      const laneId = cell[0]!.laneId;
      function place(group: Group, col: number, row: number, middle = false) {
        const first = group[0]!;
        const single = group.length === 1;
        const uniform = group.every(n => n.status === first.status);
        const title = middle ? '中段' : uniform && !isActiveStatus(first.status) ? clusterLabels[first.status] : '另有';
        const warning = [...new Set(group.map(n => warnings.get(n.id)).filter(Boolean))].join(' · ');
        boxes.push({
          id: single ? first.id : `cluster:${laneId}:${date}:${first.id}`,
          members: group.map(n => n.id),
          kind: single ? 'node' : 'cluster',
          label: single ? first.title : `${title} · ${group.length} 项`,
          laneId, date,
          x: x + (DX - W) / 2 + col * DX,
          y: row * DY,
          w: W, h: H,
          active: group.reduce((sum, n) => sum + Number(isActiveStatus(n.status)), 0),
          ...(group.every(n => wave.get(n.id) === wave.get(first.id)) && { wave: wave.get(first.id) ?? 1 }),
          ...(warning && { warning }),
        });
        heights.set(laneId, Math.max(heights.get(laneId) ?? 1, row + 1));
        width = Math.max(width, col + 1);
      }
      const columns = Array.from({ length: cols }, (): Group => []);
      for (const n of cell) {
        const rank = wave.get(n.id) ?? 1;
        const col = folded ? (rank === ranks[0] ? 0 : rank === ranks.at(-1) ? 2 : 1) : ranks.indexOf(rank);
        columns[col]!.push(n);
      }
      let startColumn = 0;
      columns.forEach((items, col) => {
        const middle = folded && col === 1;
        const groups = middle ? middleGroups(items, children) : summarize(items, spread ? items.length : 3, priority);
        const stacks = spread ? Math.ceil(groups.length / (memberFilter ? 3 : 4)) : 1;
        if (stacks > 1) groups.sort(([a], [b]) => a!.id.localeCompare(b!.id, 'en'));
        groups.forEach((group, j) => place(group, startColumn + j % stacks, Math.floor(j / stacks), middle));
        startColumn += stacks;
      });
    }
    const gap = i ? Math.round((Date.parse(date) - Date.parse(dates[i - 1]!)) / 86_400_000) : 0;
    days.push({ date, gap, x, y: 0, w: width * DX, h: pinned ? WALL_RAIL_H : 0 });
    x += width * DX;
  }

  let y = startMargin;
  for (const laneId of laneOrder) {
    const h = ((heights.get(laneId) ?? 1) - 1) * DY + H + 2 * PAD;
    rows.push({ laneId, x: 0, y, w: pinned ? WALL_RAIL_W : 0, h });
    y += h;
  }

  const byMember = new Map<string, CausalBox>();
  for (const box of boxes) {
    const row = rows.find(r => r.laneId === box.laneId);
    if (row) box.y += row.y + PAD;
    for (const id of box.members) byMember.set(id, box);
  }

  const gapScope = spread ? new Map(visible.map(n => [n.id, n])) : allMap;
  return {
    width: Math.max(320, x + startMargin + 8),
    height: Math.max(180, y + startMargin + 8),
    inset: pinned ? { left: WALL_RAIL_W, top: WALL_RAIL_H } : undefined,
    boxes,
    days,
    rows,
    edges: connect(visible, byMember),
    gaps: filtered ? filteredGaps(visible, gapScope) : [],
  };
}

function connect(nodes: WallNode[], byMember: Map<string, CausalBox>) {
  type Edge = CausalLayout['edges'][number];
  const bundles = new Map<string, Edge>();
  for (const node of nodes) {
    const to = byMember.get(node.id);
    if (!to) continue;
    for (const parent of node.parents) {
      const from = byMember.get(parent);
      if (!from || from === to) continue;
      const key = `${from.id}\0${to.id}`;
      let edge = bundles.get(key);
      if (!edge) {
        edge = {
          from: from.id, to: to.id, d: routeGap(from, to),
          reverse: from.date > to.date, cross: from.laneId !== to.laneId,
          count: 0, pairs: [],
        };
        bundles.set(key, edge);
      }
      edge.pairs.push([parent, node.id]);
      edge.count++;
    }
  }
  return [...bundles.values()];
}

type Pt = [number, number];
function rounded(points: Pt[]) {
  let path = `M${points[0]!.join(' ')}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [x, y] = points[i]!;
    const [ax, ay] = points[i - 1]!;
    const [bx, by] = points[i + 1]!;
    const r = Math.min(5, (Math.abs(ax - x) + Math.abs(ay - y)) / 2, (Math.abs(bx - x) + Math.abs(by - y)) / 2);
    path += ` L${x + Math.sign(ax - x) * r} ${y + Math.sign(ay - y) * r}`;
    path += ` Q${x} ${y} ${x + Math.sign(bx - x) * r} ${y + Math.sign(by - y) * r}`;
  }
  return `${path} L${points[points.length - 1]!.join(' ')}`;
}

export function routeGap(a: CausalBox, b: CausalBox): string {
  const dx = b.x - a.x, dy = b.y - a.y;
  const sx = Math.sign(dx), sy = Math.sign(dy);
  const ax = a.x + W / 2, bx = b.x + W / 2;
  const ay = a.y + H / 2, by = b.y + H / 2;
  if (Math.abs(dx) === DX) {
    const start: Pt = [ax + sx * W / 2, ay + sy * 15], end: Pt = [bx - sx * W / 2, by - sy * 15];
    const mid = (ax + bx) / 2;
    return rounded(dy ? [start, [mid, start[1]], [mid, end[1]], end] : [start, end]);
  }
  if (dy && Math.abs(dy) <= H + 2 * PAD) {
    const start: Pt = [ax, ay + sy * H / 2], end: Pt = [bx, by - sy * H / 2];
    const mid = (ay + by) / 2;
    return rounded(dx ? [start, [ax, mid], [bx, mid], end] : [start, end]);
  }
  if (!dx) {
    const side = a.x + (sy > 0 ? W : 0), channel = side + sy * PAD;
    return rounded([[side, ay + sy * 26], [channel, ay + sy * 26], [channel, by - sy * 26], [side, by - sy * 26]]);
  }
  const start = ax + sx * W / 2, end = bx - sx * W / 2;
  const left = start + sx * PAD, right = end - sx * PAD;
  const channel = ay + (sy || sx) * DY / 2;
  const firstY = ay + (sy || sx) * 26, lastY = by - (sy || -sx) * 26;
  return rounded([[start, firstY], [left, firstY], [left, channel], [right, channel], [right, lastY], [end, lastY]]);
}
