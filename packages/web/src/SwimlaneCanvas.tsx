import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { ArrowRightToLine, CalendarDays, Clock3, Focus, GitFork, Minus, Plus } from 'lucide-react';
import type { Board, Lane, WallNode } from '@braidwall/shared';
import { ActorChips, dayName, elapsed, pad, StatusBadge } from './ui.tsx';
import { classes, Tool, tone } from './controls.tsx';
import { installCamera, type Camera } from './canvas/camera.ts';
import { measureEdges, timeline, type Edge } from './canvas/timeline.ts';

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

type Props = Controls & {
  board: Board;
  nodes: WallNode[];
  lanes: Lane[];
  tv: boolean;
  today: string;
  onOpen: (node: WallNode) => void;
};

const Card = memo(function Card({ node, lane, board, branch, related, latest, onOpen, highlight }: {
  node: WallNode;
  lane: Lane;
  board: Board;
  branch?: string;
  related: boolean;
  latest: boolean;
  onOpen: Props['onOpen'];
  highlight: (id: string | null) => void;
}) {
  return <button type="button" data-node-id={node.id} data-state={node.status} data-latest={latest || undefined}
    className={classes('timeline-node', related && 'lit')}
    onMouseEnter={() => highlight(node.id)} onMouseLeave={() => highlight(null)}
    onFocus={e => { if (e.currentTarget.matches(':focus-visible')) highlight(node.id); }} onBlur={() => highlight(null)}
    onClick={() => onOpen(node)}>
    <span className="sr">{lane.name}，{node.date}，</span>
    <span className="node-title cut" title={node.title}>{node.title}</span>
    <span className="node-summary cut" title={node.summary}>{node.summary}</span>
    <span className="node-meta">
      <StatusBadge project={board.project} status={node.status}/>
      {node.durationMs !== null && <span className="duration"><Clock3 size={12} aria-hidden/>{elapsed(node.durationMs)}</span>}
    </span>
    <span className="node-bottom">
      <ActorChips board={board} ids={node.actors}/>
      {(branch || node.parents.length > 1) && <span className="branch-count"
        title={branch ? '派生自 ' + branch : node.parents.length + ' 个上游节点'}>
        <GitFork size={13} aria-hidden/>{node.parents.length}
      </span>}
    </span>
  </button>;
});

export function SwimlaneCanvas({ board, nodes, lanes, tv, today, onOpen, camera, readout }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const live = useRef<HTMLSpanElement>(null);
  const previous = useRef({ nodes, lanes, version: board.project.boardVersion });
  const marker = useId();
  const [active, highlight] = useState<string | null>(null);
  const [edges, setEdges] = useState<Edge[]>([]);
  const graph = useMemo(() => timeline(board.nodes, nodes, lanes), [board.nodes, nodes, lanes]);
  const { dates, rows, byId } = graph;
  const related = useMemo(() => active && nodes.some(n => n.id === active) ? graph.lineage(active) : null, [active, graph, nodes]);

  useLayoutEffect(() => {
    const control = installCamera(viewport.current!, stage.current!, readout.current!, live.current!);
    camera.current = control;
    return () => {
      control.dispose();
      camera.current = null;
    };
  }, [camera, readout]);

  useLayoutEffect(() => {
    const prev = previous.current;
    const version = board.project.boardVersion;
    const filtered = version === prev.version && (nodes.length !== prev.nodes.length || lanes.length !== prev.lanes.length ||
      nodes.some((n, i) => prev.nodes[i].id !== n.id) || lanes.some((l, i) => prev.lanes[i].id !== l.id));
    previous.current = { nodes, lanes, version };
    // Presentation is a resize. Preserve manual pan and zoom during view changes.
    camera.current!.layout(filtered);
    const container = body.current!;
    // Fonts, actor wraps and changing column widths can resize one cell without
    // changing the whole wall. Watch cards as well as rows, not the SVG paths.
    const measure = () => setEdges(measureEdges(container, byId));
    measure();
    const observer = new ResizeObserver(measure);
    container.querySelectorAll('[data-node-id], [data-lane-row]').forEach(el => observer.observe(el));
    return () => observer.disconnect();
  }, [byId, tv, lanes, nodes, board.project.boardVersion, camera]);

  const multipleYears = dates[0].slice(0, 4) !== dates.at(-1)!.slice(0, 4);
  return <div className={classes('frame', tv && 'cw-tv')}>
    <div ref={viewport} role="region" aria-label="项目演进泳道画布。方向键平移，加减键缩放，0 重置缩放，Home 全览，End 最新。Tab 聚焦节点，回车查看详情。"
      tabIndex={0} className="viewport canvas-viewport">
      <div ref={stage} className="stage canvas-stage" style={{ '--days': dates.length, '--tracks': lanes.length } as CSSProperties}>
        <div className="canvas-sticky-y ruler">
          <div className="canvas-sticky-x corner"><CalendarDays size={15}/>{dates[0].slice(0,4) + (multipleYears ? ' – ' + dates.at(-1)!.slice(0,4) : '')} 年</div>
          {dates.map(date => <time key={date} dateTime={date} aria-current={date === today ? 'date' : undefined}>
            <span>{date.slice(5).replace('-', ' / ')}</span><small>{multipleYears ? date.slice(0,4) : dayName(date)}</small>{date === today && <b>今天</b>}
          </time>)}
        </div>
        <div ref={body} className={classes('surface', !!related && 'tracing')}>
          <div className="columns" aria-hidden>
            {dates.map(date => <i key={date} className={date === today ? 'today' : undefined}/>)}
          </div>
          <svg className="routes" width="100%" height="100%" aria-hidden>
            <defs>
              <marker id={marker+'port'} orient="auto" viewBox="0 0 10 10" refX="5" refY="5" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10">
                <circle cx="5" cy="5" r="3" fill="var(--panel)" stroke="context-stroke" strokeWidth="1.6"/>
              </marker>
              <marker id={marker+'arrive'} orient="auto" refX="8" refY="4" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="8">
                <path d="M0 0L8 4L0 8L2 4Z" fill="context-stroke"/>
              </marker>
            </defs>
            {edges.map(({ from: source, to: target, d, color, cross }) =>
              <path key={source+'/'+target} data-from={source} data-to={target} d={d} style={tone(color)} stroke="var(--lane)" markerStart={'url(#'+marker+'port)'} markerEnd={'url(#'+marker+'arrive)'}
                className={classes('route', cross && 'across', !!related?.has(source) && related.has(target) && 'lit')}/>)}
          </svg>
          {rows.map(({ lane, occupied }, index) => <div key={lane.id} data-lane-row={lane.id} className="lane-row" style={tone(lane.color)} role="group" aria-label={lane.name}>
            <div className="canvas-sticky-x lane-heading">
              <div className="lane-title"><span className="lane-index">{pad(index + 1)}</span>
                <strong className="cut" title={lane.name}>{lane.name}</strong>
              </div>
              <span className="lane-note" title={lane.description}>{lane.description}</span>
              <StatusBadge project={board.project} status={lane.status} plain/>
            </div>
            {occupied.map(({ date, skip, cards }) => <div key={date} className="cell"
              style={{ marginLeft: 'calc(var(--day-w) * ' + skip + ')' }}>
              {cards.map(node => <Card key={node.id} node={node} board={board} lane={lane}
                latest={date === dates.at(-1)} related={!!related?.has(node.id)} highlight={highlight} onOpen={onOpen}
                branch={byId.get(node.parents.find(id => byId.get(id)?.laneId !== lane.id) ?? '')?.title}/>)}
            </div>)}
          </div>)}
        </div>
      </div>
    </div>
    <span ref={live} className="sr" role="status" aria-live="polite"/>
  </div>;
}
