import type { Lane, WallNode } from '@braidwall/shared';

export function timeline(all: WallNode[], nodes: WallNode[], lanes: Lane[]) {
  const byId = new Map<string, WallNode>();
  const children = new Map<string, string[]>();
  for (const node of all) {
    byId.set(node.id, node);
    for (const id of node.parents) {
      const list = children.get(id);
      if (list) list.push(node.id);
      else children.set(id, [node.id]);
    }
  }

  // Keep only occupied cells, even when every project node has a different date.
  const cells = new Map<string, Map<string, WallNode[]>>();
  const days = new Set<string>();
  for (const lane of lanes) cells.set(lane.id, new Map());
  for (const node of nodes) {
    const row = cells.get(node.laneId);
    if (!row) continue;
    days.add(node.date);
    const cell = row.get(node.date);
    if (cell) cell.push(node);
    else row.set(node.date, [node]);
  }
  const dates = [...days].sort();
  const columns = new Map(dates.map((date, i) => [date, i]));
  const rows = lanes.map(lane => {
    const row = cells.get(lane.id)!;
    let previous = -1;
    const occupied = [...row.keys()].sort().map(date => {
      const index = columns.get(date)!;
      const skip = index - previous - 1;
      previous = index;
      return { date, index, skip, cards: row.get(date)! };
    });
    return { lane, occupied };
  });

  function lineage(root: string) {
    const related = new Set([root]);
    // Walk each direction independently; an ancestor's other children are siblings,
    // not downstream work. Keep ancestry through temporarily filtered-out nodes.
    for (const edges of [false, true]) {
      const stack = [root];
      while (stack.length) {
        const id = stack.pop()!;
        const links = edges ? children.get(id) : byId.get(id)?.parents;
        if (!links) continue;
        for (const link of links) {
          if (related.has(link)) continue;
          related.add(link);
          stack.push(link);
        }
      }
    }
    return related;
  }
  return { rows, dates, byId, lineage };
}

type Box = {
  node: WallNode;
  color: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
  rowTop: number;
  rowBottom: number;
  columnWidth: number;
  occupiedIndex: number;
};

function curve(a: Box, b: Box) {
  const ay = (a.top + a.bottom) / 2, by = (b.top + b.bottom) / 2;
  const down = by >= ay ? 1 : -1;
  if (a.left === b.left) {
    const x = (a.left + a.right) / 2;
    const start = down > 0 ? a.bottom : a.top, end = down > 0 ? b.top : b.bottom;
    if (Math.abs(end - start) < 48) return `M${x},${start} V${end}`;
    // Same day, with intervening cards: run down the outer gutter.
    const rail = a.right + 10;
    return `M${a.right},${ay} Q${rail},${ay} ${rail},${ay + 10 * down} V${by - 10 * down} Q${rail},${by} ${b.right},${by}`;
  }
  const dir = b.left > a.left ? 1 : -1;
  const ax = dir > 0 ? a.right : a.left, bx = dir > 0 ? b.left : b.right;
  const r = 10 * dir, s = 10 * down;
  // Empty dates in this lane are clear, even when other lanes have work there.
  if (a.node.laneId === b.node.laneId && Math.abs(a.occupiedIndex - b.occupiedIndex) === 1) {
    return `M${ax},${ay} C${ax + r},${ay} ${bx - r},${by} ${bx},${by}`;
  }
  // Neighbouring dates share an empty gutter, even on wide displays.
  if (Math.abs(a.left - b.left) <= a.columnWidth + 1) {
    const span = Math.abs(by - ay);
    if (span < 8) return `M${ax},${ay} C${ax + r},${ay} ${bx - r},${by} ${bx},${by}`;
    const mid = (ax + bx) / 2;
    const radius = Math.min(17, Math.abs(bx - ax) / 2 - 1, span / 2);
    const dx = dir * radius, dy = down * radius;
    return `M${ax},${ay} H${mid - dx} Q${mid},${ay} ${mid},${ay + dy} V${by - dy} Q${mid},${by} ${mid + dx},${by} H${bx}`;
  }
  // For a longer hop, turn twice into the space between rows. This also handles
  // a parent dated later than its child without drawing through either card.
  const rail = down > 0 ? a.rowBottom : a.rowTop;
  const t = by > rail ? 10 : -10;
  return `M${ax},${ay} Q${ax + r},${ay} ${ax + r},${ay + s} V${rail - s} Q${ax + r},${rail} ${ax + 2 * r},${rail} H${bx - 2 * r} Q${bx - r},${rail} ${bx - r},${rail + t} V${by - t} Q${bx - r},${by} ${bx},${by}`;
}

export type Edge = { from: string; to: string; d: string; cross: boolean; color: string };

export function measureEdges(body: HTMLElement, byId: Map<string, WallNode>) {
  const boxes = new Map<string, Box>();
  // Card offsetParent is its positioned row, whose offsetParent is the SVG's
  // container. Layout offsets are independent of zoom, pan and entry animation.
  for (const row of body.querySelectorAll<HTMLElement>('[data-lane-row]')) {
    const rowTop = row.offsetTop, rowBottom = rowTop + row.offsetHeight;
    const color = row.style.getPropertyValue('--raw');
    let previousLeft = -1, occupiedIndex = -1;
    for (const el of row.querySelectorAll<HTMLElement>('[data-node-id]')) {
      const node = byId.get(el.dataset.nodeId!)!;
      const top = rowTop + el.offsetTop, left = el.offsetLeft;
      if (left !== previousLeft) { occupiedIndex++; previousLeft = left; }
      boxes.set(node.id, {
        node, rowTop, rowBottom, color, top, left, occupiedIndex, columnWidth: el.parentElement!.offsetWidth,
        bottom: top + el.offsetHeight, right: left + el.offsetWidth,
      });
    }
  }
  const edges: Edge[] = [];
  for (const [to, target] of boxes) {
    for (const from of target.node.parents) {
      const source = boxes.get(from);
      if (!source) continue;
      const cross = source.node.laneId !== target.node.laneId;
      edges.push({ from, to, cross, color: target.color, d: curve(source, target) });
    }
  }
  return edges;
}
