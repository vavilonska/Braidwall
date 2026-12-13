import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ArrowRight, Clock3, CornerDownRight, Hand, Minus, Move, Plus } from 'lucide-react';
import { duration, type Board, type Lane, type WallNode } from '@braidwall/shared';
import { ActorChips, LaneIcon, StatusBadge, statusColors } from './ui.tsx';
import { installCamera, type Camera } from './canvas/camera.ts';
import { measureEdges, timeline, type Edge } from './canvas/timeline.ts';
import './canvas/wall.css';

type Props = {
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
  return <button type="button" data-node-id={node.id} data-status={node.status} data-latest={latest || undefined}
    className={`timeline-node${related ? ' is-related' : ''}`}
    style={{ '--node-color': statusColors[node.status] } as CSSProperties}
    onMouseEnter={() => highlight(node.id)} onMouseLeave={() => highlight(null)}
    onFocus={() => highlight(node.id)} onBlur={() => highlight(null)} onClick={() => onOpen(node)}>
    <span className="cw-sr">{lane.name}，{node.date.slice(0, 4)} 年 </span>
    <span className="cw-card-head">
      <StatusBadge project={board.project} status={node.status} />
      <time dateTime={node.date}>{node.date.slice(5).replace('-', '/')}</time>
    </span>
    <strong className="cw-title">{node.title}</strong>
    {node.summary && <span className="cw-summary">{node.summary}</span>}
    {branch && <span className="cw-branch"><CornerDownRight aria-hidden size={13}/>派生自：{branch}</span>}
    <span className="cw-card-foot">
      <ActorChips board={board} ids={node.actors} limit={3}/>
      {node.durationMs !== null && <span className="cw-duration"><Clock3 aria-hidden size={12}/>{duration(node.durationMs)}</span>}
    </span>
  </button>;
});

export function SwimlaneCanvas({ board, nodes, lanes, tv, today, onOpen }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const live = useRef<HTMLSpanElement>(null);
  const camera = useRef<Camera | null>(null);
  const previous = useRef({ tv, nodes, lanes, version: board.project.boardVersion });
  const marker = useId();
  const [active, highlight] = useState<string | null>(null);
  const [edges, setEdges] = useState<Edge[]>([]);
  const graph = useMemo(() => timeline(board.nodes, nodes, lanes), [board.nodes, nodes, lanes]);
  const { dates, rows, byId } = graph;
  const related = useMemo(() => active && nodes.some(n => n.id === active) ? graph.lineage(active) : null, [active, graph, nodes]);
  const empty = !dates.length;

  useLayoutEffect(() => {
    const control = installCamera(viewport.current!, stage.current!, readout.current!, live.current!);
    camera.current = control;
    return () => {
      control.dispose();
      camera.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const prev = previous.current;
    const version = board.project.boardVersion;
    const filtered = version === prev.version && (nodes.length !== prev.nodes.length || lanes.length !== prev.lanes.length ||
      nodes.some((n, i) => prev.nodes[i].id !== n.id) || lanes.some((l, i) => prev.lanes[i].id !== l.id));
    previous.current = { tv, nodes, lanes, version };
    camera.current!.layout(tv !== prev.tv || filtered);
    const container = body.current!;
    if (empty) {
      setEdges([]);
      return;
    }
    // Fonts, actor wraps and changing column widths can resize one cell without
    // changing the whole wall. Watch cards as well as rows, not the SVG paths.
    const measure = () => setEdges(measureEdges(container, byId));
    measure();
    const observer = new ResizeObserver(measure);
    container.querySelectorAll('[data-node-id], [data-lane-row]').forEach(el => observer.observe(el));
    return () => observer.disconnect();
  }, [byId, tv, lanes, nodes, board.project.boardVersion, empty]);

  return <section aria-label="可拖拽多路线泳道画布" className={`cw-wall${tv ? ' cw-tv' : ''}`}>
    <div className="cw-bar">
      <div className="cw-bar-info">
        <span className="cw-tag"><Move size={13} aria-hidden/>可抓取画布</span>
        <span>{lanes.length} 条路线 · {nodes.length} 个节点</span>
        <span className="cw-how">· 拖拽画布平移，Ctrl + 滚轮或双指缩放</span>
      </div>
      <div className="cw-actions">
        <button type="button" disabled={empty} title="缩放以全览所有路线与节点" onClick={() => camera.current!.fit()}>全览</button>
        <button type="button" disabled={empty} title="定位最新日期" onClick={() => camera.current!.latest()}>最新 <ArrowRight size={14} aria-hidden/></button>
      </div>
    </div>
    <div className="cw-frame">
      <div role="group" aria-label="画布缩放" className="cw-hud" hidden={empty}>
        <button type="button" aria-label="缩小画布" onClick={() => camera.current!.zoomBy(-0.14)}><Minus aria-hidden size={16}/></button>
        <button type="button" aria-label="重置缩放为 100%" onClick={() => camera.current!.zoomBy(0)}><span ref={readout}>100%</span></button>
        <button type="button" aria-label="放大画布" onClick={() => camera.current!.zoomBy(0.14)}><Plus aria-hidden size={16}/></button>
      </div>
      <div ref={viewport} className={`canvas-viewport${empty ? ' cw-empty' : ''}`} tabIndex={empty ? -1 : 0}
        role="region" aria-label="项目演进泳道画布。方向键平移，加减键缩放，0 重置缩放，Home 全览，End 最新。Tab 聚焦节点，回车查看详情。">
        <div ref={stage} className="canvas-stage" hidden={empty} style={{ '--days': dates.length } as CSSProperties}>
          <div className="canvas-sticky-y">
            <div className="canvas-sticky-x cw-corner">路线泳道 ({lanes.length})</div>
            {dates.map(date => <time key={date} dateTime={date} aria-current={date === today ? 'date' : undefined}>
              <span>{date.slice(5).replace('-', '/')} <small>{date.slice(0, 4)}</small></span>
              {date === today && <b>今日</b>}
            </time>)}
          </div>
          <div ref={body} className={`cw-lanes${related ? ' lineage-dimmed' : ''}`}>
            <div className="cw-grid" aria-hidden>
              {dates.map(date => <span className={date === today ? 'cw-today' : undefined} key={date}/>)}
            </div>
            <svg className="cw-forks" aria-hidden focusable="false" width="100%" height="100%">
              <defs>
                <marker id={marker} refX="6" refY="3" markerUnits="userSpaceOnUse" orient="auto" markerWidth="6" markerHeight="6">
                  <path d="M0 0L6 3L0 6Z" fill="context-stroke"/>
                </marker>
              </defs>
              {edges.map(edge => {
                const lit = related?.has(edge.from) && related.has(edge.to);
                return <path key={`${edge.from}/${edge.to}`} data-from={edge.from} data-to={edge.to}
                  className={`fork-edge${edge.cross ? ' cw-cross' : ''}${lit ? ' is-related' : ''}`}
                  fill="none" stroke={edge.color} d={edge.d} markerEnd={`url(#${marker})`}/>;
              })}
            </svg>
            {rows.map(({ lane, occupied }) => {
              const first = occupied[0]?.index ?? 0;
              const last = occupied.at(-1)?.index ?? 0;
              return <div key={lane.id} data-lane-row={lane.id} className="cw-row" role="group" aria-label={lane.name}
                style={{ '--lane-color': lane.color } as CSSProperties}>
                <div className="canvas-sticky-x cw-label">
                  <div className="cw-lane-title"><LaneIcon lane={lane} size={tv ? 19 : 16}/><strong>{lane.name}</strong></div>
                  {lane.description && <span className="cw-lane-sub">{lane.description}</span>}
                  <StatusBadge project={board.project} status={lane.status}/>
                </div>
                {last > first && <span className="cw-track" aria-hidden style={{
                  left: `calc(var(--lane-w) + var(--day-w) * ${first + 0.5})`, width: `calc(var(--day-w) * ${last - first})`,
                  borderTopStyle: lane.status === 'rejected' || lane.status === 'sealed' ? 'dashed' : 'solid',
                }}/>}
                {occupied.map(({ date, skip, cards }) => <div key={date} className="cw-cell" style={{ marginLeft: `calc(var(--day-w) * ${skip})` }}>
                  {cards.map(node => {
                    const source = node.parents.find(id => byId.get(id)?.laneId !== node.laneId);
                    return <Card key={node.id} node={node} lane={lane} board={board} onOpen={onOpen}
                      related={!!related?.has(node.id)} highlight={highlight} latest={date === dates.at(-1)}
                      branch={source ? byId.get(source)?.title : undefined}/>;
                  })}
                </div>)}
              </div>;
            })}
          </div>
        </div>
        {empty && <p role="status">{board.nodes.length ? '没有匹配的时间轴节点，试试清空筛选条件。' : '项目还没有时间轴节点。'}</p>}
      </div>
      {!empty && <div className="cw-hint" aria-hidden><Hand size={14}/>拖拽平移 · ⌘/Ctrl + 滚轮缩放 · 悬停高亮分叉</div>}
    </div>
    <span ref={live} className="cw-sr" role="status" aria-live="polite" aria-atomic="true"/>
  </section>;
}
