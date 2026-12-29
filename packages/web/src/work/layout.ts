import type {
  ActivityActionRecord, ActivityClient, ActivityInstance, ActivityPhase, ActivitySnapshot, Project,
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
};

export type WorkBox = Box & {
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

function tallyProject(
  project: WorkProjectMeta,
  memberIds: string[],
  agents: Map<string, ActivityInstance>,
  actions: ActivityActionRecord[],
) {
  let running = 0, actualCents = 0, tokensSum = 0, unlinked = 0;
  const set = new Set(memberIds);
  for (const id of set) {
    const a = agents.get(id);
    if (!a) continue;
    if (a.phase === 'running') running++;
    if (a.unlinked) unlinked++;
    if (a.spend.kind === 'actual') actualCents += Math.round(a.spend.value * 100);
    if (a.spend.kind === 'tokens') tokensSum += a.spend.value;
  }
  const pending = actions.filter(ac => set.has(ac.instanceId)).length;
  return { project, count: set.size, running, pending, actual: actualCents / 100, tokens: tokensSum, unlinked };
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
  const projectMap = new Map(projectList.map(p => [p.key, p]));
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

  const parents = new Set<string>();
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
    if (agent.parentId && agents.has(agent.parentId)) parents.add(agent.parentId);
    const key = projectKeyOf(agent);
    if (opts.project !== 'all' && opts.project !== key) continue;
    if (opts.client !== 'all' && opts.client !== agent.client) continue;
    if (opts.phase !== 'all' && opts.phase !== agent.phase) continue;
    matches.add(agent.instanceId);
    includeChain(agent.instanceId, visible);
  }

  const chain = new Set<string>();
  if (visible.has(opts.focus)) includeChain(opts.focus, chain);
  const folded = new Set(opts.folded);
  const boxes: WorkBox[] = [];
  const owner = new Map<string, WorkBox>();
  const time = opts.mode === 'time';

  const fixedH = timeScaleH + Math.max(1, projectList.length) * (timeGroupH + 4)
    + Math.max(0, projectList.length - 1) * groupGap
    + Math.max(0, ordered.length - projectList.length) * timeGap;
  const minTimeH = fixedH + minRowH * Math.max(1, ordered.length);
  const fit = Math.min(1, Math.max(.8, viewportHeight / Math.max(1, minTimeH)));
  const width = time ? Math.max(1060, (viewportWidth - 28) / fit) : Math.max(1320, viewportWidth - 28);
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
    x: focusStrip ? 40 : 504,
    width: Math.max(400, width - 544),
    start: earliest - pad,
    end: latest + pad,
  };

  const byProject = new Map<string, WorkBox[]>();
  for (const agent of ordered) {
    const id = agent.instanceId;
    if (!visible.has(id)) continue;
    const key = projectKeyOf(agent);
    const meta = projectMap.get(key)!;
    const ancestor = agent.parentId ? owner.get(agent.parentId) : undefined;
    // Only nest within the same project island.
    const sameProjectAncestor = ancestor && ancestor.projectSlug === meta.slug ? ancestor : undefined;
    if (sameProjectAncestor && (sameProjectAncestor.compact || (!chain.size && folded.has(sameProjectAncestor.id)))) {
      sameProjectAncestor.members.push(id);
      owner.set(id, sameProjectAncestor);
      continue;
    }
    const depth = sameProjectAncestor ? sameProjectAncestor.depth + 1 : 0;
    const compact = chain.size > 0 && !chain.has(id);
    const box: WorkBox = {
      id, depth, compact,
      projectSlug: meta.slug,
      projectTone: meta.tone,
      members: [id],
      pending: 0,
      context: !matches.has(id),
      x: 0, y: 0, w: 0, h: 0,
    };
    owner.set(id, box);
    boxes.push(box);
    const list = byProject.get(key);
    if (list) list.push(box);
    else byProject.set(key, [box]);
  }
  for (const action of snapshot.actions) {
    const box = owner.get(action.instanceId);
    if (box) box.pending++;
  }

  const orderedProjects = projectList.filter(p => byProject.has(p.key));
  const islands: WorkIsland[] = [];

  if (time) {
    const labelStart = focusStrip ? width - 464 : 16;
    const rowH = Math.max(minRowH, Math.min(40, Math.floor((viewportHeight - fixedH) / Math.max(1, ordered.length))));
    let y = timeScaleH;
    for (const [idx, project] of orderedProjects.entries()) {
      if (idx > 0) y += groupGap;
      const groupBoxes = byProject.get(project.key)!;
      const topY = y;
      const headerY = y;
      y += timeGroupH + 2;
      for (const box of groupBoxes) {
        box.x = labelStart + box.depth * 20;
        box.w = Math.max(220, 448 - box.depth * 20);
        box.h = focusStrip && !box.compact ? rowH + 18 : box.members.length > 1 && box.compact ? 40 : rowH;
        box.y = y;
        y += box.h + timeGap;
      }
      y += 2 - timeGap;
      const memberIds = groupBoxes.flatMap(b => b.members);
      islands.push({
        ...tallyProject(project, memberIds, agents, snapshot.actions),
        standalone: false,
        x: 4, y: topY, w: width - 8, h: y - topY,
        headerY, headerH: timeGroupH, columns: [],
      });
    }
    return { boxes, axis, edges: [], islands, projects: projectList, width, height: Math.max(220, y) };
  }

  // Tree mode: full-width responsive multi-project islands.
  // With 2-3 projects, keep the classic 60/40 main-left + right-stack layout.
  // With 4+ projects, balance islands evenly across two full-width columns so neither side sits empty.
  const hasMultiple = orderedProjects.length > 1;
  const primaryProject = hasMultiple
    ? (orderedProjects.find(p => p.current)
      ?? orderedProjects.reduce((best, p) => (byProject.get(p.key)!.length > byProject.get(best.key)!.length ? p : best), orderedProjects[0]!))
    : orderedProjects[0];
  const split = hasMultiple && !!primaryProject;
  const balanced = split && orderedProjects.length >= 4;
  const sideW = split ? Math.round(width * (balanced ? .492 : .397)) : width;
  const leftW = split ? width - sideW - islandGap : width;
  const extra = Math.max(0, Math.min(24, Math.floor((width - 1360) / 20), Math.floor((viewportHeight - 580) / 7)));
  let leftY = 0;
  let rightY = 0;

  for (const project of orderedProjects) {
    const groupBoxes = byProject.get(project.key)!;
    const isPrimary = split && project.key === primaryProject?.key;
    const placeLeft = !split || isPrimary || (balanced && leftY <= rightY);
    const w = !split ? width : placeLeft ? leftW : sideW;
    const x = placeLeft ? 0 : width - w;
    const y = placeLeft ? leftY : rightY;
    const standalone = groupBoxes.every(box => !parents.has(box.id) && !box.depth);
    const lanes: WorkBox[][] = [];
    for (const box of groupBoxes) {
      (lanes[box.depth] ??= []).push(box);
      const normalH = standalone ? 38 : isPrimary ? (box.depth < 2 ? 96 : 76) : (box.depth ? 68 : 96);
      box.h = box.compact ? (standalone ? 36 : 44) : normalH + extra;
    }
    const headerH = !isPrimary && w < 860 ? 54 : 42;
    const bodyTop = y + headerH + (standalone ? 10 : 28);
    const rowGap = standalone ? 6 : isPrimary ? 10 : 8;
    const heights = lanes.map(lane => lane.reduce((h, box) => h + box.h + rowGap, -rowGap));
    const bodyH = Math.max(40, ...heights);
    const gaps = lanes.map((lane, depth) => {
      if (!depth) return 0;
      return lane.some(({ id }) => {
        const agent = agents.get(id)!;
        const parent = agent.parentId ? agents.get(agent.parentId) : undefined;
        return parent ? parent.client !== agent.client : false;
      }) ? dispatchGap : spawnGap;
    });
    const laneW = Math.max(180, (w - 2 * islandInset - gaps.reduce<number>((a, b) => a + b, 0)) / Math.max(1, lanes.length));
    const columns: WorkIsland['columns'] = [];
    let left = x + islandInset;
    for (const [depth, lane] of lanes.entries()) {
      left += gaps[depth]!;
      const label = depth
        ? (depth === 1 ? '一级分支' : `${depth} 级分支`)
        : standalone ? '独立并行实例' : `${agents.get(lane[0]!.id)!.client} 主线`;
      columns.push({ x: left, w: laneW, depth, label });
      let top = bodyTop + (bodyH - heights[depth]!) / 2;
      for (const box of lane) {
        box.x = left;
        box.y = top;
        box.w = laneW;
        top += box.h + rowGap;
      }
      left += laneW;
    }
    const h = bodyTop - y + bodyH + 10;
    islands.push({
      ...tallyProject(project, groupBoxes.flatMap(b => b.members), agents, snapshot.actions),
      standalone,
      x, y, w, h, headerY: y, headerH, columns,
    });
    if (placeLeft) leftY = y + h + 12;
    else rightY = y + h + 12;
  }

  const edges: WorkLayout['edges'] = [];
  for (const child of boxes) {
    if (!child.depth) continue;
    const agent = agents.get(child.id)!;
    const parent = agent.parentId ? owner.get(agent.parentId) : undefined;
    if (!parent || parent === child) continue;
    const parentAgent = agents.get(parent.id);
    const from = parent.x + parent.w, cy = parent.y + parent.h / 2, ty = child.y + child.h / 2;
    const branch = from + 11;
    const r = Math.sign(ty - cy) * Math.min(7, Math.abs(ty - cy) / 2);
    const d = r === 0 ? `M${from} ${cy}H${child.x}`
      : `M${from} ${cy}H${branch - Math.abs(r)}Q${branch} ${cy} ${branch} ${cy + r}V${ty - r}Q${branch} ${ty} ${branch + Math.abs(r)} ${ty}H${child.x}`;
    edges.push({
      from: parent.id, to: child.id, d,
      dispatch: parentAgent ? agent.client !== parentAgent.client : false,
      x: (branch + child.x) / 2 - 3, y: ty,
    });
  }

  const height = Math.max(240, ...islands.map(i => i.y + i.h));
  return { boxes, axis, edges, islands, projects: projectList, width, height };
}
