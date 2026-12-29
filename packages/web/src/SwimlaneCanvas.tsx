import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactElement, type RefObject } from 'react';
import {
  Archive, ArrowDownLeft, ArrowRightToLine, ArrowUpRight, BookOpen, CalendarDays, ChevronsRight,
  CircleCheck, CircleDashed, CirclePause, CircleX, Clock3, Expand, Eye, Focus, Layers, Minus, Plus,
  Sparkles, TriangleAlert, UserRound, X,
} from 'lucide-react';
import type { Board, Lane, Status, WallNode } from '@braidwall/shared';
import { classes, Tool } from './controls.tsx';
import type { Camera } from './canvas/camera.ts';
import {
  causalLineage, layoutCausalWall, routeGap, WALL_RAIL_H, WALL_RAIL_W,
  type CausalBox, type CausalLayout, type SpreadCell,
} from './canvas/causal.ts';
import { InfiniteCamera } from './canvas/InfiniteCamera.tsx';
import type { CameraApi, Lod, Rect } from './canvas/scene.ts';
import { dayName, elapsed, indexBoard, label as statusTextOf } from './ui.tsx';

type Controls = { camera: RefObject<Camera | null>; readout: RefObject<HTMLSpanElement | null> };

export function Zoom({ camera, readout, graph }: Controls & { graph?: boolean }) {
  return <div role="group" className="zoom" aria-label="画布缩放">
    <Tool label="缩小画布" icon={Minus} size={15} onClick={() => camera.current?.zoomBy(-.12)}/>
    <button type="button" className="scale" title="重置缩放" aria-label="重置缩放" onClick={() => camera.current?.zoomBy(0)}>
      <span ref={readout}>100%</span>
    </button>
    <Tool label="放大画布" icon={Plus} size={15} onClick={() => camera.current?.zoomBy(.12)}/>
    <span className="divider"/>
    {graph ? <button type="button" className="quiet" onClick={() => camera.current?.fit()}>适配</button>
      : <Tool label="全览画布" icon={Focus} onClick={() => camera.current?.fit()}/>}
    <Tool label={graph ? '定位图谱中心' : '定位最新'} icon={graph ? Focus : ArrowRightToLine} onClick={() => camera.current?.latest()}/>
  </div>;
}

const statusIcons = {
  active: CircleDashed, running: ChevronsRight, paused: CirclePause,
  done: CircleCheck, sealed: Archive, rejected: CircleX,
};

const place = ({ x, y, w, h }: Rect) => ({ left: x, top: y, width: w, height: h });
const shortDate = (date: string) => date.slice(5).replace('-', '/');

function burstOrigin(button: HTMLButtonElement) {
  const rect = button.getBoundingClientRect();
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

type RulerIndex = {
  lanes: Map<string, { count: number; active: number }>;
  cells: Map<string, Map<string, number>>;
};

function indexWall(layout: CausalLayout, nodes: Map<string, WallNode>) {
  const boxes = new Map<string, CausalBox>();
  const lanes: RulerIndex['lanes'] = new Map();
  const cells: RulerIndex['cells'] = new Map();
  const clusters = new Map<string, Map<Status, number>>();
  const incoming = new Map<string, number>();
  for (const box of layout.boxes) {
    const counts = box.kind === 'cluster' ? new Map<Status, number>() : null;
    for (const id of box.members) {
      boxes.set(id, box);
      if (counts) {
        const status = nodes.get(id)?.status;
        if (status) counts.set(status, (counts.get(status) ?? 0) + 1);
      }
    }
    if (counts) clusters.set(box.id, counts);
    const lane = lanes.get(box.laneId) ?? { count: 0, active: 0 };
    lane.count += box.members.length;
    lane.active += box.active;
    lanes.set(box.laneId, lane);
    const day = cells.get(box.date) ?? new Map<string, number>();
    day.set(box.laneId, (day.get(box.laneId) ?? 0) + box.members.length);
    cells.set(box.date, day);
  }
  for (const edge of layout.edges) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + edge.count);
  const skipped = new Map<string, Set<string>>();
  const paths = layout.gaps.map(gap => {
    const from = boxes.get(gap.from);
    const to = boxes.get(gap.to);
    if (!from || !to) return { ...gap, d: '' };
    const via = skipped.get(to.id) ?? new Set<string>();
    for (const id of gap.via) via.add(id);
    skipped.set(to.id, via);
    return { ...gap, d: from === to ? '' : routeGap(from, to) };
  });
  return { boxes, lanes, cells, incoming, skipped, paths, clusters };
}

function Ink({ id }: { id: string }) {
  return <defs>
    <marker id={`${id}-arrow`} markerWidth="8" markerHeight="8" refX="7.5" refY="4" orient="auto" markerUnits="userSpaceOnUse">
      <path fill="context-stroke" d="M0 0.5 7.5 4 0 7.5 1.8 4Z" />
    </marker>
    <marker id={`${id}-port`} markerWidth="8" markerHeight="8" refX="4" refY="4" markerUnits="userSpaceOnUse">
      <circle cx="4" cy="4" r="2.7" fill="var(--panel)" stroke="context-stroke" strokeWidth="1.4" />
    </marker>
    <symbol id={`${id}-sprig`} viewBox="0 0 68 44" fill="currentColor">
      <path fill="none" stroke="currentColor" strokeWidth="1.1" d="M71 47Q49 19 15 21M59 34Q46 27 42 6M45 26Q35 23 20 31M63 39Q58 27 63 11" />
      <path d="M49 25Q34 17 32 6Q43 12 49 25M44 14Q39 8 43 0Q48 8 44 14M46 20Q46 11 54 6Q52 16 46 20M41 25Q28 25 17 37Q32 34 41 25M33 23Q23 13 11 15Q23 23 33 23M24 21Q12 18 1 26Q15 27 24 21M55 31Q39 27 33 41Q48 38 55 31M61 34Q61 24 52 17Q52 27 61 34M62 24Q57 14 64 5Q67 12 62 24M62 32Q63 22 71 20L71 26Z" />
    </symbol>
  </defs>;
}

function WorldGuides({ layout, cursor, today }: { layout: CausalLayout; cursor: string; today: string }) {
  const first = layout.days[0];
  const left = layout.rows[0];
  if (!first || !left) return null;
  const last = layout.rows[layout.rows.length - 1]!;
  const end = layout.days[layout.days.length - 1]!;
  const bottom = last.y + last.h;
  const right = end.x + end.w;

  return <>
    {layout.days.map(day => (
      <i key={day.date} className="wa-pointer" data-cursor={day.date === cursor}
        data-frontier={day.date === today || day === end}
        style={{ left: day.x, top: 0, width: day.w, height: bottom }} aria-hidden />
    ))}
    {layout.rows.map(row => (
      <div key={row.laneId} className="wa-row" style={{ left: 0, top: row.y, width: right, height: row.h }} />
    ))}
  </>;
}

function PinnedAxes({ lanes, layout, today, expand, index, cursor, onHoverDay }: {
  lanes: Lane[]; layout: CausalLayout; today: string;
  expand: (cell: SpreadCell) => void; index: RulerIndex; cursor: string;
  onHoverDay: (date: string) => void;
}) {
  const first = layout.days[0];
  const left = layout.rows[0];
  if (!first || !left) return null;
  const end = layout.days[layout.days.length - 1]!;
  const year = first.date.slice(0, 4);
  const lastYear = end.date.slice(0, 4);
  const railW = layout.inset?.left ?? WALL_RAIL_W;
  const railH = layout.inset?.top ?? WALL_RAIL_H;

  return <div className="wa-pinned-axes" style={{ '--wa-rail-w': `${railW}px`, '--wa-rail-h': `${railH}px` } as CSSProperties}>
    <div className="wa-corner">
      <CalendarDays size={16} aria-hidden />{year === lastYear ? `${year} 年` : `${year}–${lastYear}`}
    </div>
    <div className="wa-date-rail">
      <div className="wa-date-track">
        {layout.days.map(day => {
          const counts = index.cells.get(day.date);
          let lane: Lane | undefined;
          let max = 0;
          for (const item of lanes) {
            const count = counts?.get(item.id) ?? 0;
            if (count > max) { lane = item; max = count; }
          }
          const laneId = lane?.id;
          const tip = lane ? `原位展开 ${day.date} · ${lane.name} · ${max} 项` : day.date;
          const caption = <>
            <time dateTime={day.date}>{shortDate(day.date)}</time>
            <span>{dayName(day.date)}</span>
            {day.date === today ? <b>今天</b> : day.date === end.date && <b>最新</b>}
          </>;
          return <div key={day.date} className="wa-day-slot"
            data-cursor={day.date === cursor}
            style={{ '--dx': `${day.x}px`, '--dw': `${day.w}px` } as CSSProperties}
            onMouseEnter={() => onHoverDay(day.date)}
            onMouseLeave={() => onHoverDay('')}>
            {laneId ? <button type="button" className="wa-label" data-box={`day:${day.date}`} aria-label={tip} title={tip}
              onClick={e => expand({ laneId, date: day.date, origin: burstOrigin(e.currentTarget) })}>
              {caption}<BookOpen className="wa-open" size={15} aria-hidden />
            </button> : <div className="wa-label">{caption}</div>}
            {day.gap > 1 && <span className="wa-leap" aria-label={`距前一日 ${day.gap} 天`}>+{day.gap} 天</span>}
          </div>;
        })}
      </div>
    </div>
    <div className="wa-lane-rail">
      <div className="wa-lane-track">
        {layout.rows.map(row => {
          const position = lanes.findIndex(item => item.id === row.laneId);
          const lane = lanes[position];
          if (!lane) return null;
          const tally = index.lanes.get(row.laneId);
          return <div key={row.laneId} className="wa-lane-slot"
            style={{ '--ry': `${row.y}px`, '--rh': `${row.h}px` } as CSSProperties}>
            <div className="wa-lane">
              <h3><i>{String(position + 1).padStart(2, '0')}</i><span className="cut" title={lane.name}>{lane.name}</span></h3>
              {lane.description && <p title={lane.description}>{lane.description}</p>}
              <span>{!!tally?.active && <em>活跃 {tally.active}</em>}共 {tally?.count ?? 0} 项</span>
            </div>
          </div>;
        })}
      </div>
    </div>
  </div>;
}

function NodeFace({ node, box, board, ownerLabel, lod, ink, hasGap }: {
  node: WallNode; box: CausalBox; board: Board; ownerLabel: string; lod: Lod; ink: string; hasGap: boolean;
}) {
  const Icon = statusIcons[node.status];
  const mark = lod === 'mark';
  return <>
    {!mark && <svg className="wa-sprig" width="65" height="42" aria-hidden><use href={`#${ink}-sprig`} /></svg>}
    <span className="wa-line">
      <span className="wa-status"><Icon size={mark ? 24 : 14} aria-hidden />{statusTextOf(board.project, node.status)}</span>
      {!mark && node.durationMs !== null && <span className="duration"><Clock3 size={12} aria-hidden />{elapsed(node.durationMs)}</span>}
    </span>
    <strong className="wa-title cut">{node.title}</strong>
    {lod === 'detail' && node.summary && <span className="wa-abstract cut">{node.summary}</span>}
    {!mark && <span className="wa-line wa-foot">
      {box.warning ? <span className="wa-warning"><TriangleAlert size={13} aria-hidden />{box.warning}</span>
        : <span className="wa-owner"><i><UserRound size={12} aria-hidden /></i><span className="cut">{ownerLabel}</span></span>}
      {!hasGap && box.wave !== undefined && <span className="wa-wave">第 {box.wave} 层</span>}
    </span>}
  </>;
}

function ClusterFace({ box, counts, incoming, lod, linked, hasGap }: {
  box: CausalBox; counts: Map<Status, number>; incoming: number; lod: Lod; linked: number; hasGap: boolean;
}) {
  if (lod === 'mark') return <>
    <strong className="wa-total"><Layers size={25} aria-hidden />{box.members.length} 项</strong>
    <span>活跃 {box.active}{!hasGap && ` · 入边 ${incoming}`}</span>
  </>;
  return <>
    <span className="wa-line"><Layers size={16} aria-hidden /><strong className="cut">{box.label}</strong><Sparkles className="wa-burst-hint" size={14} aria-hidden /></span>
    <span className="wa-metrics">活跃 {box.active}<span>入边 {incoming}</span>
      {!hasGap && (linked ? <b>关联 {linked}</b> : <span>{box.wave == null ? '多层' : `层 ${box.wave}`}</span>)}
    </span>
    <span className="wa-strip" aria-hidden>{Array.from(counts, ([status, count]) =>
      <i key={status} data-status={status} style={{ flex: count }} />)}</span>
  </>;
}

function BurstHeader({ board, spread, burstBoxes, onExpandDay, onSelectExternal, onClose }: {
  board: Board; spread: SpreadCell; burstBoxes: CausalBox[];
  onExpandDay: () => void; onSelectExternal: (node: WallNode) => void; onClose: () => void;
}) {
  const lane = board.lanes.find(l => l.id === spread.laneId);
  const allInDay = board.nodes.filter(n => n.laneId === spread.laneId && n.date === spread.date);
  const inside = new Set(burstBoxes.flatMap(b => b.members));
  const upstream: WallNode[] = [];
  const downstream: WallNode[] = [];
  const upSet = new Set<string>();
  for (const node of board.nodes) {
    if (inside.has(node.id)) {
      for (const p of node.parents) if (!inside.has(p)) upSet.add(p);
    } else if (node.parents.some(p => inside.has(p))) {
      downstream.push(node);
    }
  }
  for (const node of board.nodes) if (upSet.has(node.id)) upstream.push(node);
  const partialCluster = !!spread.members?.length && spread.members.length < allInDay.length;

  return <div className="wa-burst-bar" role="toolbar" aria-label="原位爆炸展开控制">
    <div className="wa-burst-meta">
      <Sparkles size={15} aria-hidden/>
      <strong>{spread.members && spread.label ? spread.label : `${shortDate(spread.date)} · ${lane?.name ?? ''}`}</strong>
      <span className="wa-burst-count">{spread.members && spread.label && spread.members.length === inside.size ? '' : `${inside.size} 项`}原位展开</span>
    </div>
    {(upstream.length > 0 || downstream.length > 0) && <div className="wa-burst-links">
      {upstream.slice(0, 2).map(n => <button key={'u:' + n.id} type="button" className="wa-burst-chip" onClick={() => onSelectExternal(n)}
        title={`来自 ${n.date} · ${n.title}`}>
        <ArrowDownLeft size={13} aria-hidden/><span>{n.title}</span>
      </button>)}
      {downstream.slice(0, 2).map(n => <button key={'d:' + n.id} type="button" className="wa-burst-chip" onClick={() => onSelectExternal(n)}
        title={`去往 ${n.date} · ${n.title}`}>
        <ArrowUpRight size={13} aria-hidden/><span>{n.title}</span>
      </button>)}
    </div>}
    <div className="wa-burst-actions">
      {partialCluster && <button type="button" className="wa-burst-btn" onClick={onExpandDay}>
        <Expand size={14} aria-hidden/>展开本日全部 {allInDay.length} 项
      </button>}
      <button type="button" className="wa-burst-btn wa-burst-close" onClick={onClose}>
        <X size={14} aria-hidden/>收起 <kbd>Esc</kbd>
      </button>
    </div>
  </div>;
}

function CausalScene({
  board, layout, lod, burst, selectedId, hoveredId, onHoverNode, guides, index: sharedIndex, onOpen, expand, reveal,
}: {
  board: Board; layout: CausalLayout; lod: Lod; burst?: boolean; selectedId: string;
  hoveredId?: string; onHoverNode?: (id: string) => void; guides?: ReactElement;
  index?: ReturnType<typeof indexWall>;
  onOpen: (node: WallNode) => void; expand: (cell: SpreadCell) => void; reveal?: (node: WallNode) => void;
}) {
  const ink = useId();
  const { actors } = useMemo(() => indexBoard(board), [board]);
  const nodes = useMemo(() => new Map(board.nodes.map(node => [node.id, node])), [board.nodes]);
  const ownIndex = useMemo(() => sharedIndex ?? indexWall(layout, nodes), [sharedIndex, layout, nodes]);
  const [localHovered, setLocalHovered] = useState('');
  const hovered = hoveredId ?? localHovered;
  const setHovered = onHoverNode ?? setLocalHovered;
  const focus = selectedId || (ownIndex.boxes.has(hovered) ? hovered : '');
  const family = useMemo(() => focus ? causalLineage(board.nodes, focus) : null, [board.nodes, focus]);

  const quiet: ReactElement[] = [];
  const lit: ReactElement[] = [];
  for (const edge of layout.edges) {
    const hit = family && edge.pairs.some(([a, b]) => family.has(a) && family.has(b));
    const flow = !edge.reverse && edge.pairs.some(([a, b]) => {
      if (family && !(family.has(a) && family.has(b))) return false;
      const status = nodes.get(b)?.status;
      const boxA = ownIndex.boxes.get(a);
      const boxB = ownIndex.boxes.get(b);
      return (status === 'running' || status === 'active') && !!boxA && !!boxB && boxA.x < boxB.x;
    });
    const history = !edge.reverse && !flow && edge.pairs.every(([, to]) => {
      const status = nodes.get(to)?.status;
      return status === 'done' || status === 'sealed';
    });
    const group = hit ? lit : quiet;
    const key = `${edge.from}:${edge.to}`;
    group.push(<path key={key} d={edge.d} data-cross={edge.cross} data-flow={flow} data-history={history}
      data-reverse={edge.reverse} data-bundle={edge.count > 1} />);
    if (flow && !edge.cross) group.push(<path key={`pulse:${key}`} d={edge.d} className="wa-pulse" />);
  }
  for (const path of ownIndex.paths) {
    if (!path.d) continue;
    const hit = family && family.has(path.from) && family.has(path.to) && path.via.every(id => family.has(id));
    (hit ? lit : quiet).push(<path key={`gap:${path.from}:${path.to}:${path.via.join('/')}`} className="wa-skip" d={path.d} />);
  }

  const cx = layout.width / 2;
  const cy = layout.height / 2;
  return <div className="wa-scene" data-lod={lod} data-tracing={!!family}
    data-burst={burst ? 'true' : undefined}
    style={{ width: layout.width, height: layout.height }}>
    {guides}
    <svg className="wa-edges" width={layout.width} height={layout.height} aria-hidden>
      <Ink id={ink} />
      <g fill="none" markerStart={`url(#${ink}-port)`} markerEnd={`url(#${ink}-arrow)`}>
        <g className="wa-rest">{quiet}</g><g className="wa-lit">{lit}</g>
      </g>
    </svg>
    {layout.boxes.map((box, idx) => {
      const node = box.kind === 'node' ? nodes.get(box.id) : undefined;
      const via = ownIndex.skipped.get(box.id);
      const hiddenId = via?.values().next().value;
      const hiddenNode = hiddenId ? nodes.get(hiddenId) : undefined;
      const active = !!selectedId && box.members.includes(selectedId);
      const linked = family ? box.members.reduce((n, id) => n + Number(family.has(id)), 0) : 0;
      const incoming = ownIndex.incoming.get(box.id) ?? 0;
      const counts = ownIndex.clusters.get(box.id);
      const ownerLabel = node
        ? node.actors.map(id => actors.get(id)?.name).filter(Boolean).slice(0, 2).join(' · ') || '未署名'
        : '';
      const tip = node
        ? `${node.title} · ${statusTextOf(board.project, node.status)} · ${ownerLabel}${node.summary ? `\n${node.summary}` : ''}${box.warning ? `\n${box.warning}` : ''}`
        : `点击原位爆开 ${box.label} · 活跃 ${box.active} · 入边 ${incoming}\n${Array.from(counts!, ([s, n]) => `${statusTextOf(board.project, s)} ${n}`).join(' · ')}`;
      const burstStyle: CSSProperties = burst ? {
        ...place(box),
        '--bx': `calc(var(--origin-x, ${cx}px) - ${box.x + box.w / 2}px)`,
        '--by': `calc(var(--origin-y, ${cy}px) - ${box.y + box.h / 2}px)`,
        '--bi': `${Math.min(idx, 18) * 6}ms`,
      } as CSSProperties : place(box);
      return <div className={burst ? 'wa-box wa-burst-item' : 'wa-box'} style={burstStyle} key={box.id}
        data-status={node?.status} data-related={!!linked} data-selected={active} data-gap={!!hiddenNode}>
        <button type="button" className={node ? 'wa-face' : 'wa-face wa-cluster'} data-box={box.id}
          aria-pressed={node ? active : undefined}
          data-stamp={node ? node.title.slice(0, 4) : `${box.members.length} 项`}
          aria-label={tip} title={tip}
          onMouseEnter={() => { if (node) setHovered(node.id); }}
          onMouseLeave={() => setHovered('')}
          onFocus={() => { if (node) setHovered(node.id); }}
          onBlur={() => setHovered('')}
          onClick={e => node ? onOpen(node) : expand({
            origin: burstOrigin(e.currentTarget),
            laneId: box.laneId, date: box.date, clusterId: box.id, members: box.members,
            label: `${shortDate(box.date)} · ${box.label}`,
          })}>
          {node ? <NodeFace node={node} box={box} board={board} ownerLabel={ownerLabel} lod={lod} ink={ink} hasGap={!!hiddenNode} />
            : <ClusterFace box={box} counts={counts!} incoming={incoming} lod={lod} linked={linked} hasGap={!!hiddenNode} />}
        </button>
        {hiddenNode && via && reveal && <button type="button" className="wa-reveal" data-box={`via:${box.id}`}
          onClick={() => reveal(hiddenNode)}
          title={`清除筛选并查看 ${hiddenNode.title}`} aria-label={`隔 ${via.size} 项，清除筛选并查看 ${hiddenNode.title}`}>
          <Eye size={13} aria-hidden />隔 {via.size} 项
        </button>}
      </div>;
    })}
  </div>;
}

type Props = Controls & {
  board: Board;
  nodes: WallNode[];
  lanes: Lane[];
  tv: boolean;
  today: string;
  filtered?: boolean;
  selectedId?: string;
  onOpen: (node: WallNode) => void;
  onReveal?: (node: WallNode) => void;
};

export function SwimlaneCanvas({
  board, nodes, lanes, tv, today, filtered = false, selectedId = '', onOpen, onReveal, camera, readout,
}: Props) {
  const innerCamera = useRef<CameraApi | null>(null);
  const burstCamera = useRef<CameraApi | null>(null);
  const [spread, setSpread] = useState<SpreadCell | null>(null);
  const [closing, setClosing] = useState(false);
  const [hoveredNode, setHoveredNode] = useState('');
  const [hoveredDay, setHoveredDay] = useState('');
  const closeTimer = useRef<number | undefined>(undefined);

  // Sync the outer toolbar Zoom ref (`Camera`) with the active InfiniteCamera (`CameraApi`).
  useEffect(() => {
    camera.current = {
      layout: () => {},
      fit: () => (spread ? burstCamera.current : innerCamera.current)?.fit(),
      latest: () => (spread ? burstCamera.current : innerCamera.current)?.latest(),
      zoomBy: (delta: number) => (spread ? burstCamera.current : innerCamera.current)?.zoomBy(delta),
      dispose: () => {},
    };
    return () => { camera.current = null; };
  }, [camera, spread]);

  // Reset burst overlay when project switches.
  useEffect(() => {
    window.clearTimeout(closeTimer.current);
    setSpread(null);
    setClosing(false);
  }, [board.project.id]);

  useEffect(() => () => window.clearTimeout(closeTimer.current), []);

  function dismissBurst() {
    if (!spread || closing) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
      setSpread(null);
      return;
    }
    setClosing(true);
    closeTimer.current = window.setTimeout(() => {
      setSpread(null);
      setClosing(false);
    }, 170);
  }

  useEffect(() => {
    if (!spread) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
        e.preventDefault();
        e.stopPropagation();
        dismissBurst();
      }
    }
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [spread, closing]);

  const layout = useMemo(
    () => layoutCausalWall(board.nodes, nodes, lanes, { selected: selectedId, spread: null, filtered }),
    [board.nodes, nodes, lanes, selectedId, filtered],
  );
  const burstLayout = useMemo(
    () => spread ? layoutCausalWall(board.nodes, nodes, lanes, { selected: selectedId, spread, filtered }) : null,
    [board.nodes, nodes, lanes, selectedId, spread, filtered],
  );
  const allNodesMap = useMemo(() => new Map(board.nodes.map(n => [n.id, n])), [board.nodes]);
  const wallIndex = useMemo(() => indexWall(layout, allNodesMap), [layout, allNodesMap]);
  const focusId = selectedId || (wallIndex.boxes.has(hoveredNode) ? hoveredNode : '');
  const wallCursor = hoveredDay || allNodesMap.get(focusId)?.date || layout.days.at(-1)?.date || today;

  const latestId = useMemo(() => {
    const lastDay = layout.days.at(-1)?.date;
    if (!lastDay) return '';
    return layout.boxes.findLast(b => b.date === lastDay)?.id ?? '';
  }, [layout]);

  const filterKey = `${board.project.id}:${nodes.length}:${lanes.length}:${filtered}`;

  function openSpread(cell: SpreadCell) {
    window.clearTimeout(closeTimer.current);
    setClosing(false);
    setSpread(cell);
  }

  return <div className={classes('frame', tv && 'cw-tv')}>
    <div className={classes('wa-wall-backdrop', !!spread && 'is-blurred')} inert={!!spread || undefined}>
      <InfiniteCamera
        api={innerCamera}
        readout={spread ? undefined : readout}
        scene={layout}
        selected={selectedId}
        latest={latestId}
        variant="wall"
        filter={filterKey}
        overlay={<PinnedAxes
          lanes={lanes}
          layout={layout}
          today={today}
          expand={openSpread}
          index={wallIndex}
          cursor={wallCursor}
          onHoverDay={setHoveredDay}
        />}>
        {lod => <CausalScene
          board={board} layout={layout} lod={lod}
          selectedId={selectedId}
          hoveredId={hoveredNode}
          onHoverNode={setHoveredNode}
          guides={<WorldGuides layout={layout} cursor={wallCursor} today={today} />}
          index={wallIndex}
          onOpen={onOpen}
          expand={openSpread}
          reveal={onReveal} />}
      </InfiniteCamera>
    </div>

    {spread && burstLayout && <div className={classes('wa-burst-overlay', closing && 'is-closing')}
      role="dialog" aria-modal="false" aria-label="原位集群展开">
      <div className="wa-burst-scrim" onClick={dismissBurst} aria-hidden />
      <BurstHeader
        board={board}
        spread={spread}
        burstBoxes={burstLayout.boxes}
        onExpandDay={() => setSpread({ laneId: spread.laneId, date: spread.date, origin: spread.origin })}
        onSelectExternal={node => {
          setSpread(null);
          setClosing(false);
          onOpen(node);
          innerCamera.current?.locate(node.id, true);
        }}
        onClose={dismissBurst}
      />
      <div className="wa-burst-stage">
        <InfiniteCamera
          api={burstCamera}
          readout={readout}
          scene={burstLayout}
          selected={selectedId}
          latest={burstLayout.boxes.at(-1)?.id ?? ''}
          variant="spread"
          filter={`${spread.laneId}:${spread.date}:${spread.members?.length ?? 'all'}`}
          origin={spread.origin}>
          {lod => <CausalScene
            board={board} layout={burstLayout} lod={lod} burst
            selectedId={selectedId}
            onOpen={node => onOpen(node)}
            expand={setSpread}
            reveal={node => { setSpread(null); onReveal?.(node); }} />}
        </InfiniteCamera>
      </div>
    </div>}
  </div>;
}
