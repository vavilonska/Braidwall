import type {
  ActivityClient, ActivityInstance, ActivityPhase, ActivitySnapshot, Project,
} from '@braidwall/shared';
import type { Box, Rect, Scene } from '../canvas/scene.ts';

export type WorkMode = 'tree' | 'time';
export type ProjectTone = 'atlas' | 'tide' | 'ops' | 'plum';

export type WorkProjectMeta = {
  key: string;
  projectId: string | null;
  slug: string;
  name: string;
  note: string;
  tone: ProjectTone;
  current: boolean;
};

export type WorkOptions = {
  mode: WorkMode;
  project: string;
  client: ActivityClient | 'all';
  phase: ActivityPhase | 'all';
  focus: string;
  folded: string[];
  expandedDone?: ReadonlySet<string>;
  collapsedDone?: ReadonlySet<string>;
};

export type WorkBox = Box & {
  stack?: {
    project: WorkProjectMeta;
    expanded: boolean;
    count: number;
    latest: ActivityInstance;
    parent?: ActivityInstance;
  };
  parentId?: string;
  depth: number;
  pending: number;
  context: boolean;
  compact: boolean;
  projectSlug: string;
  projectTone: ProjectTone;
};

export type WorkIsland = Rect & {
  project: WorkProjectMeta;
  headerY: number;
  headerH: number;
  standalone: boolean;
  count: number;
  running: number;
  pending: number;
  actual: number;
  tokens: number;
  unlinked: number;
  columns: { x: number; w: number; depth: number; label: string }[];
};

export type WorkLayout = Scene<WorkBox> & {
  edges: { from: string; to: string; d: string; dispatch: boolean; x: number; y: number }[];
  axis: { x: number; width: number; start: number; end: number };
  islands: WorkIsland[];
  projects: WorkProjectMeta[];
};

const TONES: ProjectTone[] = ['tide', 'ops', 'plum', 'atlas'];

export function projectKeyOf(instance: Pick<ActivityInstance, 'projectId' | 'projectSlug'>): string {
  return instance.projectId ?? `unmapped:${instance.projectSlug}`;
}

export function buildWorkProjects(
  instances: ActivityInstance[],
  authorizedProjects: Project[],
  currentProjectId?: string,
): WorkProjectMeta[] {
  const byId = new Map(authorizedProjects.map(p => [p.id, p]));
  const seen = new Map<string, WorkProjectMeta>();
  const orderedKeys: string[] = [];

  for (const item of instances) {
    const key = projectKeyOf(item);
    if (seen.has(key)) continue;
    const project = item.projectId ? byId.get(item.projectId) : undefined;
    const current = Boolean(currentProjectId && item.projectId === currentProjectId);
    seen.set(key, {
      key,
      projectId: item.projectId,
      slug: project?.slug ?? item.projectSlug,
      name: project?.name ?? item.projectName,
      note: project?.description
        ? project.description
        : item.projectId === null
          ? '本机未绑定 .braidwall.json 的独立会话'
          : '并行推进项目',
      tone: current ? 'atlas' : 'tide',
      current,
    });
    orderedKeys.push(key);
  }

  // Keep the current board project first, then deterministic project slug order, then unmapped last.
  orderedKeys.sort((a, b) => {
    const pa = seen.get(a)!;
    const pb = seen.get(b)!;
    if (pa.current !== pb.current) return pa.current ? -1 : 1;
    if ((pa.projectId === null) !== (pb.projectId === null)) return pa.projectId === null ? 1 : -1;
    return pa.slug.localeCompare(pb.slug, 'en');
  });

  let toneCursor = 0;
  return orderedKeys.map(key => {
    const meta = seen.get(key)!;
    if (!meta.current) {
      meta.tone = meta.projectId === null ? 'ops' : TONES[toneCursor++ % 3]!;
    }
    return meta;
  });
}

function preorderInstances(instances: ActivityInstance[]): ActivityInstance[] {
  const byId = new Map(instances.map(item => [item.instanceId, item]));
  const children = new Map<string, ActivityInstance[]>();
  const roots: ActivityInstance[] = [];
  for (const item of instances) {
    if (item.parentId && byId.has(item.parentId) && item.parentId !== item.instanceId) {
      const list = children.get(item.parentId);
      if (list) list.push(item);
      else children.set(item.parentId, [item]);
    } else {
      roots.push(item);
    }
  }
  const sortStable = (list: ActivityInstance[]) =>
    list.sort((a, b) => (a.startedAt ?? a.lastSeenAt) - (b.startedAt ?? b.lastSeenAt) || a.instanceId.localeCompare(b.instanceId, 'en'));
  sortStable(roots);
  for (const list of children.values()) sortStable(list);

  const ordered: ActivityInstance[] = [];
  const visited = new Set<string>();
  function visit(item: ActivityInstance) {
    if (visited.has(item.instanceId)) return;
    visited.add(item.instanceId);
    ordered.push(item);
    for (const child of children.get(item.instanceId) ?? []) visit(child);
  }
  for (const root of roots) visit(root);
  for (const item of instances) visit(item);
  return ordered;
}

const islandInset = 12;
const islandGap = 14;
const spawnGap = 62;
const dispatchGap = 94;
const timeScaleH = 52;
const timeGroupH = 26;
const groupGap = 5;
const timeGap = 1;
const minRowH = 26;

function tallyProject(project: WorkProjectMeta, instances: ActivityInstance[], boxes: WorkBox[]) {
  let running = 0, actualCents = 0, tokensSum = 0, unlinked = 0;
  for (const a of instances) {
    if (a.phase === 'running') running++;
    if (a.unlinked) unlinked++;
    if (a.spend.kind === 'actual') actualCents += Math.round(a.spend.value * 100);
    if (a.spend.kind === 'tokens') tokensSum += a.spend.value;
  }
  const pending = boxes.reduce((total, box) => total + box.pending, 0);
  return { project, count: instances.length, running, pending, actual: actualCents / 100, tokens: tokensSum, unlinked };
}

// A closed stack owns the archived instances for camera lookup. Once opened it
// is just a disclosure row: every real instance must have exactly one owner.
function projectBoxes(project: WorkProjectMeta, instances: ActivityInstance[], agents: Map<string, ActivityInstance>,
  matches: Set<string>, chain: Set<string>, folded: Set<string>, opts: WorkOptions, pending: Map<string, number>) {
  const owner = new Map<string, WorkBox>();
  const children = new Map<string, WorkBox[]>();
  const roots: WorkBox[] = [];
  const gaps = [0];
  const base = {
    projectSlug: project.slug, projectTone: project.tone, pending: 0,
    depth: 0, compact: false, context: false, x: 0, y: 0, w: 0, h: 0,
  };
  const done = instances.filter(a => a.phase === 'done');
  const expanded = opts.phase === 'done' ? !opts.collapsedDone?.has(project.key) : !!opts.expandedDone?.has(project.key);
  let stack: WorkBox | undefined;
  if (done.length) {
    const latest = done.reduce((a, b) => (a.endedAt ?? a.lastSeenAt) > (b.endedAt ?? b.lastSeenAt) ? a : b);
    stack = {
      ...base, id: `@done:${project.key}`, members: expanded ? [] : done.map(a => a.instanceId),
      stack: { project, expanded, latest, count: done.length },
      context: done.every(a => !matches.has(a.instanceId)),
    };
  }

  for (const agent of instances) {
    const id = agent.instanceId;
    const count = pending.get(id) ?? 0;
    if (stack && !expanded && agent.phase === 'done') {
      stack.pending += count;
      owner.set(id, stack);
      continue;
    }
    // The owner map is local to this island; cross-project links stay in the inspector.
    const parent = agent.parentId ? owner.get(agent.parentId) : undefined;
    if (parent && (folded.has(parent.id) || (!stack && parent.compact))) {
      parent.pending += count;
      parent.members.push(id);
      owner.set(id, parent);
      continue;
    }
    const box: WorkBox = {
      ...base, id, members: [id], context: !matches.has(id),
      compact: chain.size > 0 && !chain.has(id), pending: count,
    };
    owner.set(id, box);
    if (!parent) {
      roots.push(box);
      continue;
    }
    const source = agents.get(agent.parentId!)!;
    if (parent.stack) parent.stack.parent ??= source;
    box.parentId = parent.id;
    box.depth = parent.depth + 1;
    const siblings = children.get(parent.id);
    if (siblings) siblings.push(box);
    else children.set(parent.id, [box]);
    gaps[box.depth] = Math.max(gaps[box.depth] ?? 0, source.client !== agent.client ? dispatchGap : spawnGap);
  }

  // Lay out whole branches in preorder, including children reattached to the
  // stack. Independent finished rows come immediately after the disclosure.
  const boxes: WorkBox[] = [];
  function visit(box: WorkBox) {
    boxes.push(box);
    children.get(box.id)?.forEach(visit);
  }
  if (stack) visit(stack);
  if (expanded) for (const root of roots) {
    if (agents.get(root.id)!.phase === 'done') visit(root);
  }
  for (const root of roots) {
    if (!expanded || agents.get(root.id)!.phase !== 'done') visit(root);
  }
  const gapWidth = gaps.reduce((sum, gap) => sum + gap, 0);
  const minWidth = Math.max(412, 2 * islandInset + 220 * gaps.length + gapWidth);
  return { project, instances, boxes, children, gaps, gapWidth, minWidth, owner };
}

export function layoutLiveWork(
  snapshot: ActivitySnapshot,
  authorizedProjects: Project[],
  currentProjectId: string | undefined,
  opts: WorkOptions,
  nowMs: number,
  viewportWidth = 1440,
  viewportHeight = 714,
): WorkLayout {
  const ordered = preorderInstances(snapshot.instances);
  const projectList = buildWorkProjects(ordered, authorizedProjects, currentProjectId);
  const agents = new Map(ordered.map(a => [a.instanceId, a]));

  if (!ordered.length) {
    return {
      width: Math.max(960, viewportWidth - 28),
      height: Math.max(320, viewportHeight - 60),
      boxes: [],
      edges: [],
      axis: { x: 480, width: Math.max(400, viewportWidth - 544), start: nowMs - 300_000, end: nowMs },
      islands: [],
      projects: [],
    };
  }

  const matches = new Set<string>();
  const visible = new Set<string>();
  function includeChain(id: string, set: Set<string>) {
    let current = agents.get(id);
    while (current && !set.has(current.instanceId)) {
      set.add(current.instanceId);
      current = current.parentId ? agents.get(current.parentId) : undefined;
    }
  }
  for (const agent of ordered) {
    const key = projectKeyOf(agent);
    if (opts.project !== 'all' && opts.project !== key) continue;
    if (opts.client !== 'all' && opts.client !== agent.client) continue;
    if (opts.phase !== 'all' && opts.phase !== agent.phase) continue;
    matches.add(agent.instanceId);
    if (opts.phase === 'done') visible.add(agent.instanceId);
    else includeChain(agent.instanceId, visible);
  }

  const chain = new Set<string>();
  if (visible.has(opts.focus)) includeChain(opts.focus, chain);
  const folded = new Set(chain.size || opts.phase === 'done' ? [] : opts.folded);
  // Keep live path context, but don't turn filtered-out parents into archive
  // entries. Their children remain reachable as roots and via the inspector.
  const byProject = Map.groupBy(ordered.filter(a => a.phase === 'done'
    ? matches.has(a.instanceId) : visible.has(a.instanceId)), projectKeyOf);
  const pending = new Map<string, number>();
  for (const { instanceId } of snapshot.actions) pending.set(instanceId, (pending.get(instanceId) ?? 0) + 1);
  const groups = [];
  for (const project of projectList) {
    const instances = byProject.get(project.key);
    if (instances) groups.push(projectBoxes(project, instances, agents, matches, chain, folded, opts, pending));
  }
  const boxes = groups.flatMap(group => group.boxes);
  const islands: WorkIsland[] = [];
  const time = opts.mode === 'time';
  const width = time ? Math.max(1060, viewportWidth) : Math.max(1080, viewportWidth);
  const focusStrip = time && chain.size > 0;

  let earliest = nowMs - 300_000;
  let latest = nowMs;
  for (const agent of ordered) {
    const t0 = agent.startedAt ?? agent.lastSeenAt;
    if (t0 < earliest) earliest = t0;
    if (agent.lastSeenAt > latest) latest = agent.lastSeenAt;
    if (agent.endedAt && agent.endedAt > latest) latest = agent.endedAt;
  }
  const span = Math.max(300_000, latest - earliest);
  const pad = Math.round(span * 0.04);
  const axis = {
    x: 504,
    width: Math.max(400, width - 544 - (focusStrip ? 396 : 0)),
    start: earliest - pad,
    end: latest + pad,
  };

  if (time) {
    const fixedH = timeScaleH + groups.length * (timeGroupH + 4) + Math.max(0, groups.length - 1) * groupGap
      + Math.max(0, boxes.length - groups.length) * timeGap;
    const rowH = Math.max(minRowH, Math.min(40, Math.floor((viewportHeight - fixedH) / Math.max(1, boxes.length))));
    let y = timeScaleH;
    for (const [idx, { project, instances, boxes: groupBoxes }] of groups.entries()) {
      if (idx > 0) y += groupGap;
      const topY = y;
      const headerY = y;
      y += timeGroupH + 2;
      for (const box of groupBoxes) {
        const indent = Math.min(160, box.depth * 20);
        box.x = 16 + indent;
        box.w = 448 - indent;
        box.h = box.stack ? (box.stack.expanded ? 34 : 46) : focusStrip && !box.compact ? rowH + 18 : rowH;
        box.y = y;
        y += box.h + timeGap;
      }
      y += 2 - timeGap;
      islands.push({
        ...tallyProject(project, instances, groupBoxes),
        standalone: false,
        x: 0, y: topY, w: width, h: y - topY,
        headerY, headerH: timeGroupH, columns: [],
      });
    }
    return { boxes, axis, edges: [], islands, projects: projectList, width, height: Math.max(220, y) };
  }

  // Keep the existing 60/40 (or balanced) split when both columns fit.
  // Deep trees need room for their real dispatch gaps as well as the cards.
  const primary = groups.find(g => g.project.current)
    ?? groups.reduce((best, g) => g.instances.length > best.instances.length ? g : best, groups[0]);
  const balanced = groups.length >= 4;
  const rightMin = Math.max(0, ...groups.filter(g => g !== primary).map(g => g.minWidth));
  const leftMin = Math.max(primary?.minWidth ?? 0, balanced ? rightMin : 0);
  const split = groups.length > 1 && leftMin + rightMin + islandGap <= width;
  const sideW = split ? Math.min(width - islandGap - leftMin, Math.max(rightMin, Math.round(width * (balanced ? .492 : .397)))) : 0;
  const leftW = split ? width - sideW - islandGap : Math.max(width, leftMin, rightMin);
  const extra = Math.max(0, Math.min(24, Math.floor((width - 1360) / 20), Math.floor((viewportHeight - 580) / 7)));
  let leftY = 12;
  let rightY = 12;

  for (const group of groups) {
    const { project, instances, boxes: groupBoxes, children, gaps, gapWidth } = group;
    const isPrimary = split && group === primary;
    const placeLeft = !split || isPrimary || (leftY < rightY && leftY > 12 && group.minWidth <= leftW);
    const w = placeLeft ? leftW : sideW;
    const x = placeLeft ? 0 : width - w;
    const y = placeLeft ? leftY : rightY;
    const standalone = gaps.length === 1 && groupBoxes.every(box => box.stack || box.members.length === 1);
    const headerH = w < 860 ? 54 : 42;
    const bodyTop = y + headerH + (standalone ? 10 : 28);
    const rowGap = standalone ? 6 : isPrimary ? 10 : 8;
    const laneW = (w - 2 * islandInset - gapWidth) / gaps.length;
    let left = x + islandInset;
    const columns = gaps.map((gap, depth) => {
      left += gap;
      const label = depth ? (depth === 1 ? '一级分支' : `${depth} 级分支`)
        : standalone ? (groupBoxes[0].stack?.count === instances.length ? '全部完成' : '独立并行实例')
          : groupBoxes[0].stack ? '项目主线' : `${agents.get(groupBoxes[0].id)!.client} 主线`;
      const column = { x: left, w: laneW, depth, label };
      left += laneW;
      return column;
    });

    // Give each subtree its own vertical interval. A centered per-column
    // layout can put the first stack below its children or cross other roots.
    function place(box: WorkBox, top: number): number {
      const branches = children.get(box.id);
      box.x = columns[box.depth].x;
      box.w = box.stack && !branches ? w - 2 * islandInset : laneW;
      const normalH = standalone ? 38 : box.depth === 0 || isPrimary && box.depth === 1 ? 96 : 76;
      box.h = box.stack ? (box.stack.expanded ? 38 : 64) : box.compact ? (standalone ? 36 : 44) : normalH + extra;
      let end = top;
      if (branches) for (const child of branches) end = place(child, end) + rowGap;
      const height = Math.max(box.h, end - rowGap - top);
      box.y = box.stack ? top : top + (height - box.h) / 2;
      return top + height;
    }
    let top = bodyTop;
    for (const box of groupBoxes) if (!box.parentId) top = place(box, top) + rowGap;
    const h = top - rowGap - y + 10;
    islands.push({
      ...tallyProject(project, instances, groupBoxes),
      standalone,
      x, y, w, h, headerY: y, headerH, columns,
    });
    if (placeLeft) leftY = y + h + 12;
    else rightY = y + h + 12;
  }

  const edges: WorkLayout['edges'] = [];
  for (const group of groups) for (const child of group.boxes) {
    if (!child.parentId) continue;
    const agent = agents.get(child.id)!;
    const parent = group.owner.get(agent.parentId!)!;
    const parentAgent = agents.get(agent.parentId!)!;
    const from = parent.x + parent.w, cy = parent.y + parent.h / 2, ty = child.y + child.h / 2;
    const branch = from + 11;
    const r = Math.sign(ty - cy) * Math.min(7, Math.abs(ty - cy) / 2);
    const d = r === 0 ? `M${from} ${cy}H${child.x}`
      : `M${from} ${cy}H${branch - Math.abs(r)}Q${branch} ${cy} ${branch} ${cy + r}V${ty - r}Q${branch} ${ty} ${branch + Math.abs(r)} ${ty}H${child.x}`;
    edges.push({
      from: parent.id, to: child.id, d,
      dispatch: agent.client !== parentAgent.client,
      x: (branch + child.x) / 2 - 3, y: ty,
    });
  }

  const height = Math.max(240, ...islands.map(i => i.y + i.h)) + 16;
  return { boxes, axis, edges, islands, projects: projectList, width: Math.max(width, leftW), height };
}
