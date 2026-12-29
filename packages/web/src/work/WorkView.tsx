import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Activity, ArrowUpRight, Bell, ChevronDown, ChevronRight, ChevronUp, CircleCheck, Clock3, CloudCog,
  Eye, FolderKanban, GitBranch, Hourglass, Layers, MessageCircleQuestion, Orbit, Radio, RefreshCw,
  ShieldQuestion, SquareTerminal, Timer, Triangle, TriangleAlert, Unplug, WifiOff, X,
} from 'lucide-react';
import {
  activityClients, activityPhases,
  type ActivityClient, type ActivityInstance, type ActivityPhase, type ActivitySnapshot, type ActivitySpend,
  type Board, type Project,
} from '@braidwall/shared';
import { useNow } from '../clock.tsx';
import { InfiniteCamera } from '../canvas/InfiniteCamera.tsx';
import type { CameraApi, Lod } from '../canvas/scene.ts';
import type { ActivityConnection } from '../live-activity.ts';
import {
  layoutLiveWork, projectKeyOf,
  type WorkBox, type WorkIsland, type WorkLayout, type WorkMode, type WorkOptions,
} from './layout.ts';

export const phaseLabel: Record<ActivityPhase, string> = {
  running: '运行中', waiting_user: '待回答', approval: '待审批', upstream: '等上游',
  async: '异步中', done: '已完成', lost: '失联', observed: '待确认',
};

const emblems = { AGY: Triangle, OMP: Orbit, Codex: SquareTerminal };
const stamps = {
  done: CircleCheck, approval: ShieldQuestion, waiting_user: MessageCircleQuestion,
  upstream: Hourglass, async: CloudCog, lost: Unplug, observed: Eye,
};
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
const tokenCount = new Intl.NumberFormat('en-US');
const shortCount = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const spendKind = { actual: '实计', partial: '部分汇总', estimate: '估算', subscription: '订阅', tokens: '仅 Token' };
const clockFmt = new Intl.DateTimeFormat('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });

function clockTime(ms: number): string {
  return clockFmt.format(new Date(ms));
}

function spendText({ kind, value }: ActivitySpend, full = false) {
  switch (kind) {
    case 'tokens': return `${(full ? tokenCount : shortCount).format(value)} Token`;
    case 'subscription': return '订阅制';
    case 'partial': return `部分 ${money.format(value)}`;
    case 'estimate': return `估 ${money.format(value)}`;
    case 'actual': return money.format(value);
  }
}

function formatDurationMs(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const pad = (v: number) => String(Math.floor(v)).padStart(2, '0');
  return `${seconds >= 3600 ? `${pad(seconds / 3600)}:` : ''}${pad(seconds / 60 % 60)}:${pad(seconds % 60)}`;
}

function stoppedAt(agent: ActivityInstance): number | null {
  if (agent.phase === 'lost') return agent.lastSeenAt;
  if (agent.phase === 'done') return agent.endedAt ?? agent.lastSeenAt;
  return agent.endedAt;
}

function ClientMark({ client }: { client: ActivityClient }) {
  const Icon = emblems[client];
  return <span className="wk-client" data-client={client}><Icon size={15} aria-hidden />{client}</span>;
}

function PhaseStamp({ phase }: { phase: ActivityPhase }) {
  const Icon = phase === 'running' ? null : stamps[phase];
  return <span className="wk-phase" data-phase={phase}>
    {Icon ? <Icon size={14} aria-hidden /> : <i className="wk-signal" aria-hidden><i /><i /><i /><i /></i>}
    {phaseLabel[phase]}
  </span>;
}

function Ticking({ start }: { start: number }) {
  const now = useNow();
  return <>{formatDurationMs(now - start)}</>;
}

function VisibleTimer({ start }: { start: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new IntersectionObserver(([entry]) => setVisible(Boolean(entry?.isIntersecting)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  return <span className="wk-timer" ref={ref}>{visible ? <Ticking start={start} /> : '—'}</span>;
}

function Duration({ agent, short = false }: { agent: ActivityInstance; short?: boolean }) {
  if (agent.startedAt === null) return null;
  const stop = stoppedAt(agent);
  return <span className="wk-duration" title={agent.phase === 'lost' ? '截至失联前最后心跳' : '历时'}>
    {!short && (agent.phase === 'done' ? '历时 ' : <Timer size={14} aria-hidden />)}
    {stop === null ? <VisibleTimer start={agent.startedAt} /> : formatDurationMs(stop - agent.startedAt)}
  </span>;
}

function Readings({ agent }: { agent: ActivityInstance }) {
  const { startedAt, spend } = agent;
  return <span className="wk-readings">
    {agent.phase === 'observed' ? <span>最近观测 {clockTime(agent.lastSeenAt)}</span> : <>
      <span title="开始时间"><Clock3 size={13} aria-hidden />{startedAt === null ? '开始未知' : clockTime(startedAt)}</span>
      <Duration agent={agent} />
    </>}
    <span className="wk-cost" title={`${spendKind[spend.kind]} · ${spend.note}`}>{spendText(spend)}</span>
  </span>;
}

function DoneStack({ box, stack, toggle }: {
  box: WorkBox; stack: NonNullable<WorkBox['stack']>; toggle: () => void;
}) {
  const { expanded, count, project, latest, parent } = stack;
  const hint = parent ? `父项 · ${parent.title}` : `最近 · ${latest.title}`;
  const action = expanded ? '收起' : '展开';
  const Chevron = expanded ? ChevronUp : ChevronDown;
  return <button type="button" className="wk-stack" data-box={box.id} data-tone={box.projectTone}
    style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
    data-layers={Math.min(3, count)} aria-expanded={expanded} onClick={toggle}
    aria-label={`${action}${project.name}的 ${count} 个已完成实例`} title={hint}>
    <span className="wk-cover">
      <span className="wk-stack-icon"><Layers size={21} aria-hidden /></span>
      <span className="wk-stack-info">
        <span className="wk-stack-label">已完成 <b>{count}</b></span>
        {!expanded && <span className="wk-last-done">{hint}</span>}
      </span>
      <span className="wk-disclose">{action}<Chevron size={15} aria-hidden /></span>
    </span>
  </button>;
}

function WorkCard({ agent, box, standalone, canFold, select, fold, options, selected, lod, agents }: {
  agent: ActivityInstance; box: WorkBox; standalone: boolean; canFold: boolean;
  select: (id: string) => void; fold: (id: string) => void;
  options: WorkOptions; selected: string; lod: Lod; agents: Map<string, ActivityInstance>;
}) {
  const { instanceId: id, phase, title, host, mode, unlinked } = agent;
  const time = options.mode === 'time';
  const row = !time && standalone;
  const hidden = box.members.length - 1;
  const short = box.compact || time;
  const full = !short && lod !== 'mark';
  const count = hidden ? `+${hidden}${box.pending ? ` · ${box.pending} 待办` : ''}` : '';
  const tally = box.compact && hidden ? new Map<ActivityPhase, number>() : null;
  if (tally) for (const member of box.members) {
    const state = agents.get(member)?.phase;
    if (state) tally.set(state, (tally.get(state) ?? 0) + 1);
  }
  const foldLabel = hidden ? `展开 ${title} 收起的 ${hidden} 个实例` : `收起 ${title} 的分支`;
  const tags = <span className="wk-tags">
    {unlinked && <b>未关联</b>}
    {!hidden && box.pending > 0 && phase === 'running' && <b>有提问</b>}
    {box.context && !(hidden && box.pending) && <span>路径</span>}
    {options.focus === id && <span>焦点</span>}
    {full && <><span className="wk-host">{host}</span><span className="wk-mode">{mode}</span></>}
  </span>;

  return <div className="wk-card" style={{ left: box.x, top: box.y, width: box.w, height: box.h }}
    data-tone={box.projectTone} data-row={row} data-phase={phase}
    data-nested={time && box.depth > 0}
    data-short={short} data-context={box.context} data-selected={box.members.includes(selected)}
    data-fold={canFold ? (hidden && box.pending ? 'pending' : 'yes') : undefined}>
    <button type="button" className="wk-open" data-box={id} onClick={() => select(id)}
      aria-label={`查看 ${agent.projectName} · ${agent.client} · ${title}，${phaseLabel[phase]}`}
      title={`${agent.projectName} · ${title}`}>
      <span className="wk-head">
        <ClientMark client={agent.client} /><strong className="cut">{title}</strong>
        {(time || row) && tags}
        <PhaseStamp phase={phase} />
        {time && (phase === 'running' || phase === 'done') && <Duration agent={agent} short />}
        {time && <span className="wk-cost" title={`${spendKind[agent.spend.kind]} · ${agent.spend.note}`}>
          {spendText(agent.spend)}
        </span>}
        {short && !canFold && count && <span className="wk-count">{count}</span>}
      </span>
      {short && !time && !row && tags}
      {tally && <span className="wk-tally">{[...tally].map(([p, n]) => `${phaseLabel[p]} ${n}`).join(' · ')}</span>}
      {full && <Readings agent={agent} />}
      {!time && !row && !short && <span className="wk-foot">
        {tags}
        {lod === 'detail' && !box.context && box.w >= (canFold ? 370 : 300) && <span className="wk-card-workspace">{agent.projectName}</span>}
        {!canFold && count && <span className="wk-count">{count}</span>}
      </span>}
    </button>
    {canFold && <button type="button" data-box={id} className="wk-fold" onClick={() => fold(id)}
      aria-expanded={!hidden} aria-label={foldLabel} title={foldLabel}>
      {hidden ? <ChevronRight size={15} aria-hidden /> : <ChevronDown size={15} aria-hidden />}
      {hidden ? count : '收起'}
    </button>}
  </div>;
}

function IslandStats({ island }: { island: WorkIsland }) {
  return <span className="wk-island-stats">
    <span><b>{island.count}</b> 实例</span>
    {island.running > 0 && <span>运行 <b>{island.running}</b></span>}
    {island.pending > 0 && <span className="wk-stat-pending">待处理 <b>{island.pending}</b></span>}
    {island.unlinked > 0 && <span className="wk-stat-warn">未关联 <b>{island.unlinked}</b></span>}
    {island.actual > 0 && <span>实计 <b>{money.format(island.actual)}</b></span>}
    {island.tokens > 0 && <span>Token <b>{shortCount.format(island.tokens)}</b></span>}
  </span>;
}

function ProjectIslands({ layout, agents }: { layout: WorkLayout; agents: Map<string, ActivityInstance> }) {
  const arrow = useId();
  return <>
    {layout.islands.map(island => (
      <section key={island.project.key} className="wk-island" data-tone={island.project.tone}
        aria-label={`项目 ${island.project.name}`}
        style={{ left: island.x, top: island.y, width: island.w, height: island.h }}>
        <header className="wk-island-head" data-compact={island.headerH > 50} style={{ height: island.headerH }}>
          <span className="wk-island-title">
            <i className="wk-island-mark" aria-hidden><FolderKanban size={15} /></i>
            <h3 className="cut">{island.project.name}</h3>
            <code>{island.project.slug}</code>
            <b className={island.project.current ? 'wk-proj-badge is-current' : 'wk-proj-badge'}>
              {island.project.current ? '当前看板项目' : island.project.projectId === null ? '本机未绑定' : '独立并行项目'}
            </b>
            {island.standalone && island.columns[0] && <span className="wk-independent"><Layers size={14} aria-hidden />{island.columns[0].label}</span>}
          </span>
          <IslandStats island={island} />
        </header>
        {!island.standalone && island.columns.map(col => (
          <div className="wk-column" key={`${island.project.key}:${col.x}`}
            style={{ left: col.x - island.x - 4, top: island.headerH + 4, width: col.w }}>
            {col.depth ? <GitBranch size={14} aria-hidden /> : <Layers size={14} aria-hidden />}{col.label}
          </div>
        ))}
      </section>
    ))}
    <svg className="wk-edges" width={layout.width} height={layout.height} aria-hidden>
      <defs><marker id={arrow} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
        <path d="M0 0 8 4 0 8 2 4Z" fill="var(--accent)" />
      </marker></defs>
      {layout.edges.map(edge => <g key={edge.to}>
        <path d={edge.d} className={edge.dispatch ? 'wk-dispatch' : 'wk-spawn'}
          fill="none" markerEnd={`url(#${arrow})`} />
        {!edge.dispatch && agents.get(edge.to)?.phase === 'running' &&
          <path d={edge.d} className="wk-pulse" fill="none" />}
      </g>)}
    </svg>
    {layout.edges.map(edge => <span key={edge.to} className="wk-plaque" data-dispatch={edge.dispatch}
      style={{ left: edge.x, top: edge.y }}>{edge.dispatch ? '派单 · 桥接' : '派生'}</span>)}
  </>;
}

type Axis = WorkLayout['axis'];
function point(axis: Axis, at: number) {
  return ((at - axis.start) * axis.width) / Math.max(1, axis.end - axis.start);
}

function TimeScale({ axis, height, children }: { axis: Axis; height: number; children: ReactNode }) {
  const now = useNow();
  const clamped = Math.max(axis.start, Math.min(axis.end, now));
  return <div className="wk-scale" style={{ left: axis.x, width: axis.width, height, '--wk-now': `${point(axis, clamped)}px` } as CSSProperties}>
    {children}
    <div className="wk-cursor" aria-hidden><span>{clockTime(now)}</span></div>
  </div>;
}

const legend = [
  ['running', '运行'], ['waiting_user', '人工等待'], ['upstream', '等待上游'], ['async', '异步'], ['observed', '最近观测 · 待确认'],
] as const;

const intervalLabel = { ...phaseLabel, running: '运行', approval: '等待审批', waiting_user: '等待答复', upstream: '等待上游', async: '异步' };

function Timeline({ layout, agents, selected, select }: {
  layout: WorkLayout; agents: Map<string, ActivityInstance>; selected: string; select: (id: string) => void;
}) {
  const { axis, boxes, height, islands } = layout;
  const span = Math.max(60_000, axis.end - axis.start);
  const rawStep = span / Math.max(3, Math.floor(axis.width / 130));
  const stepOptions = [60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000, 7_200_000];
  const step = stepOptions.find(s => s >= rawStep) ?? 7_200_000;
  const firstTick = Math.ceil(axis.start / step) * step;
  const ticks = [];
  for (let at = firstTick; at <= axis.end; at += step) {
    ticks.push(<span key={at} className="wk-tick" style={{ left: point(axis, at) }}>
      <span>{clockTime(at).slice(0, 5)}</span>
    </span>);
  }

  return <>
    {islands.map(island => (
      <div key={island.project.key} className="wk-time-band" data-tone={island.project.tone}
        style={{ left: island.x, top: island.y, width: island.w, height: island.h }}>
        <div className="wk-time-group" style={{ height: island.headerH }}>
          <span className="wk-island-title">
            <i className="wk-island-mark" aria-hidden><FolderKanban size={14} /></i>
            <strong>{island.project.name}</strong>
            <code>{island.project.slug}</code>
            <b className={island.project.current ? 'wk-proj-badge is-current' : 'wk-proj-badge'}>
              {island.project.current ? '当前看板' : island.project.projectId === null ? '本机未绑定' : '并行项目'}
            </b>
          </span>
          <IslandStats island={island} />
        </div>
      </div>
    ))}
    {boxes[0] && <div className="wk-time-title" style={{ left: boxes[0].x, width: boxes[0].w }}><GitBranch size={17} aria-hidden />分项目实例层级</div>}
    <TimeScale axis={axis} height={height}>
      <div className="wk-legend">{legend.map(([phase, label]) => <span key={phase}>
        <i className="wk-band" data-phase={phase} />{label}
      </span>)}</div>
      {ticks}
      {boxes.map(box => {
        if (box.stack) {
          const { latest } = box.stack;
          return <div key={box.id} className="wk-track" style={{ top: box.y, height: box.h }}>
            <span className="wk-range-summary"><CircleCheck size={14} aria-hidden />
              最后完成 <time>{clockTime(latest.endedAt ?? latest.lastSeenAt)}</time>
            </span>
          </div>;
        }
        const agent = agents.get(box.id)!;
        const inspect = () => select(agent.instanceId);
        const last = point(axis, agent.lastSeenAt);
        const segments = agent.segments.length
          ? agent.segments
          : agent.startedAt !== null && agent.phase !== 'observed'
            ? [{ from: agent.startedAt, to: stoppedAt(agent), phase: agent.phase }]
            : agent.phase === 'done' ? [{ from: stoppedAt(agent)!, to: stoppedAt(agent), phase: agent.phase }] : [];
        return <div key={agent.instanceId} className="wk-track" data-phase={agent.phase} data-selected={box.members.includes(selected)}
          style={{ top: box.y, height: box.h }}>
          {agent.phase === 'observed' ? <button type="button" tabIndex={-1} className="wk-point" onClick={inspect}
            style={{ left: last }} aria-label={`查看 ${agent.title} 最近观测`}>
            <i className="wk-band" data-phase="observed" />
            <span data-left={last > axis.width / 2}>最近观测 {clockTime(agent.lastSeenAt)} · 待确认</span>
          </button> : segments.map(({ from, to: end, phase }, index) => {
            const to = end ?? stoppedAt(agent);
            const label = `${intervalLabel[phase]} · ${clockTime(from)} — ${to === null ? '当前' : clockTime(to)}`;
            const left = Math.max(0, point(axis, from));
            const right = to === null ? undefined : Math.min(axis.width, point(axis, to));
            return <button key={`${from}:${phase}:${index}`} type="button" className="wk-band" data-phase={phase} data-open={to === null}
              tabIndex={-1} onClick={inspect} title={label} aria-label={`${agent.title}，${label}`}
              style={{ left, width: right === undefined ? `max(4px, calc(var(--wk-now) - ${left}px))` : Math.max(4, right - left) }} />;
          })}
        </div>;
      })}
    </TimeScale>
  </>;
}

function ActivityInspector({ agent, snapshot, board, onSelect, onJumpNode, onClose }: {
  agent: ActivityInstance; snapshot: ActivitySnapshot; board: Board | null;
  onSelect: (id: string) => void; onJumpNode: (projectId: string, nodeId: string) => void; onClose: () => void;
}) {
  const now = useNow();
  const parent = agent.parentId ? snapshot.instances.find(item => item.instanceId === agent.parentId) : undefined;
  const children = snapshot.instances.filter(item => item.parentId === agent.instanceId);
  const actions = snapshot.actions.filter(action => action.instanceId === agent.instanceId);
  const recent = agent.events.slice(-6).reverse();
  const stop = stoppedAt(agent);
  const ageSec = Math.max(0, Math.floor((now - agent.lastSeenAt) / 1000));
  const pointOnly = agent.phase === 'observed';

  return <aside className="wk-inspector" aria-label="实例详情">
    <div className="wk-ins-head">
      <span>实例详情</span>
      <button type="button" className="wk-icon-btn" onClick={onClose} aria-label="关闭详情"><X size={16} /></button>
    </div>
    <div className="wk-ins-body">
      <h2 className="ins-title">{agent.title}</h2>
      <p className="ins-sub wk-detail-head"><ClientMark client={agent.client} /><PhaseStamp phase={agent.phase} /><span>{agent.mode}</span></p>
      {actions.map(action => <div key={action.id} className="wk-action">
        <b>{action.kind === 'approval' ? '待审批' : '待回答'} · {clockTime(action.at)}</b>
        <p>{action.title}</p><span>仅供检视，请回到原客户端处理。</span>
      </div>)}
      <section className="ins-section"><h3>实例信息</h3>
        <dl className="ins-kv">
          <dt>所属项目</dt><dd>{agent.projectName} <code>{agent.projectSlug}</code></dd>
          <dt>宿主</dt><dd>{agent.host}</dd>
          <dt>开始</dt><dd>{agent.startedAt === null ? '未知' : clockTime(agent.startedAt)}</dd>
          <dt>历时</dt><dd>{agent.startedAt === null || pointOnly ? '无法确认' : formatDurationMs((stop ?? now) - agent.startedAt)}
            {agent.phase === 'lost' && ' · 截至最后心跳'}</dd>
          {agent.endedAt !== null && <><dt>结束</dt><dd>{clockTime(agent.endedAt)}</dd></>}
          <dt>{pointOnly ? '最近观测' : '最后心跳'}</dt><dd>{clockTime(agent.lastSeenAt)} · {ageSec ? `${ageSec} 秒前` : '刚刚'}</dd>
        </dl>
      </section>
      <section className="ins-section"><h3>费用拆解</h3>
        <dl className="ins-kv">
          <dt>{spendKind[agent.spend.kind]}</dt><dd>{spendText(agent.spend, true)}</dd>
          <dt>计入口径</dt><dd>{agent.spend.kind === 'actual' ? '计入实计金额' : agent.spend.kind === 'tokens' ? '单列 Token，不折算金额' : '不计入实计金额'}</dd>
        </dl>
        {agent.spend.note && <p className="wk-note">{agent.spend.note}</p>}
      </section>
      <section className="ins-section"><h3>关联泳道节点</h3>
        {!agent.nodeIds.length && <p className="wk-note">无显式关联节点</p>}
        {agent.nodeIds.map(nodeId => {
          const node = board && agent.projectId === board.project.id
            ? board.nodes.find(item => item.id === nodeId)
            : undefined;
          return agent.projectId ? <button type="button" className="ins-link" key={nodeId}
            onClick={() => onJumpNode(agent.projectId!, nodeId)}>
            <span>{node ? `${node.title} · ${node.date}` : `跳转项目节点 · ${nodeId}`}</span><ArrowUpRight size={15} aria-hidden />
          </button> : <p key={nodeId} className="wk-note">{nodeId}</p>;
        })}
      </section>
      <section className="ins-section"><h3>父子关系</h3>
        {parent ? <button type="button" className="ins-link" onClick={() => onSelect(parent.instanceId)}>
          <span>父 · {parent.client !== agent.client ? '派单 · 桥接' : '派生'} · {parent.client}<br />{parent.title}</span>
          <ChevronRight size={15} aria-hidden />
        </button> : <p className="wk-note">{agent.unlinked ? '未关联 · 独立会话' : children.length ? '项目根实例' : '独立实例'}</p>}
        {children.map(child => <button type="button" key={child.instanceId} className="ins-link" onClick={() => onSelect(child.instanceId)}>
          <span>子 · {child.client !== agent.client ? '派单 · 桥接' : '派生'} · {child.client}<br />{child.title}</span>
          <ChevronRight size={15} aria-hidden />
        </button>)}
      </section>
      <section className="ins-section"><h3>最近事件</h3>
        {recent.length ? recent.map(({ at, label }, i) => <p className="wk-event" key={`${at}:${i}`}><span>{clockTime(at)}</span>{label}</p>)
          : <p className="wk-note">暂无事件记录</p>}
      </section>
    </div>
  </aside>;
}

export function WorkView({
  connection, retry, projects, currentProjectId, board, onJumpNode,
}: {
  connection: ActivityConnection;
  retry: () => void;
  projects: Project[];
  currentProjectId?: string;
  board: Board | null;
  onJumpNode: (projectId: string, nodeId: string) => void;
}) {
  const cameraApi = useRef<CameraApi | null>(null);
  const barInnerRef = useRef<HTMLDivElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState({ w: 1440, h: 714 });
  const [mode, setMode] = useState<WorkMode>('tree');
  const [project, setProject] = useState('all');
  const [client, setClient] = useState<ActivityClient | 'all'>('all');
  const [phase, setPhase] = useState<ActivityPhase | 'all'>('all');
  const [selected, setSelected] = useState('');
  const [folded, setFolded] = useState<string[]>([]);
  const [expandedDone, setExpandedDone] = useState(() => new Set<string>());
  // Done-only starts open, with its own per-visit exceptions.
  const [collapsedDone, setCollapsedDone] = useState(() => new Set<string>());
  const [showInbox, setShowInbox] = useState(false);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    const barInner = barInnerRef.current;
    if (!field) return;
    const update = () => {
      let contentW = field.clientWidth;
      if (barInner) {
        const cs = getComputedStyle(barInner);
        const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        const innerW = Math.round(barInner.clientWidth - padX);
        if (innerW > 0) contentW = innerW;
      }
      setViewport({ w: Math.max(640, contentW), h: Math.max(360, field.clientHeight) });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(field);
    if (barInner) observer.observe(barInner);
    return () => observer.disconnect();
  }, []);

  const snapshot = connection.status === 'ready' ? connection.snapshot : null;
  const options: WorkOptions = useMemo(
    () => ({ mode, project, client, phase, focus: selected, folded, expandedDone, collapsedDone }),
    [mode, project, client, phase, selected, folded, expandedDone, collapsedDone],
  );

  const layout = useMemo(
    () => snapshot ? layoutLiveWork(snapshot, projects, currentProjectId, options, snapshot.serverTime, viewport.w, viewport.h) : null,
    [snapshot, projects, currentProjectId, options, viewport.w, viewport.h],
  );

  const agents = useMemo(
    () => new Map((snapshot?.instances ?? []).map(a => [a.instanceId, a])),
    [snapshot],
  );
  const selectedAgent = selected ? agents.get(selected) : undefined;
  const onlineCollectors = snapshot?.collectors.filter(c => c.online).length ?? 0;
  const totalCollectors = snapshot?.collectors.length ?? 0;

  // The camera must see the newly expanded scene before resolving a hidden id.
  useLayoutEffect(() => {
    if (selected) cameraApi.current?.locate(selected, true);
  }, [selected]);

  function changePhase(next: ActivityPhase | 'all') {
    setSelected('');
    if (phase === 'done') setCollapsedDone(new Set());
    setPhase(next);
  }

  function showDone(key: string, open: boolean) {
    const filtered = phase === 'done';
    (filtered ? setCollapsedDone : setExpandedDone)(prev => {
      if (prev.has(key) === (filtered ? !open : open)) return prev;
      const next = new Set(prev);
      if (filtered ? !open : open) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function toggleStack(box: WorkBox) {
    const { project, expanded } = box.stack!;
    if (expanded && selectedAgent?.phase === 'done' && projectKeyOf(selectedAgent) === project.key) setSelected('');
    if (!expanded && folded.length && phase !== 'done') {
      // Open only those manual folds that would still conceal archived rows.
      const reveal = new Set<string>();
      for (const id of box.members) {
        let item = agents.get(id);
        while (item && projectKeyOf(item) === project.key && !reveal.has(item.instanceId)) {
          reveal.add(item.instanceId);
          item = item.parentId ? agents.get(item.parentId) : undefined;
        }
      }
      setFolded(prev => prev.filter(id => !reveal.has(id)));
    }
    showDone(project.key, !expanded);
  }

  function pick(id: string) {
    const agent = agents.get(id);
    if (!agent) return;
    const key = projectKeyOf(agent);
    if (!layout?.boxes.some(box => box.id === id || box.members.includes(id))) {
      if (project !== 'all' && project !== key) setProject('all');
      if (client !== 'all' && client !== agent.client) setClient('all');
      if (phase !== 'all' && phase !== agent.phase) changePhase('all');
    }
    if (agent.phase === 'done') showDone(key, true);
    if (selected === id) cameraApi.current?.locate(id, true);
    setSelected(id);
    setShowInbox(false);
  }

  function toggleFold(id: string) {
    setFolded(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  }

  const standaloneSlugs = useMemo(
    () => new Set((layout?.islands ?? []).filter(i => i.standalone).map(i => i.project.slug)),
    [layout],
  );

  return <main className="wk-workspace">
    <div className="wk-bar">
      <div className="wk-bar-inner limit" ref={barInnerRef}>
      <div className="wk-modes" role="group" aria-label="现场布局">
        <button type="button" aria-pressed={mode === 'tree'} onClick={() => setMode('tree')}>
          <GitBranch size={14} aria-hidden />分项目树
        </button>
        <button type="button" aria-pressed={mode === 'time'} onClick={() => setMode('time')}>
          <Clock3 size={14} aria-hidden />时间轴
        </button>
      </div>

      <label className="wk-choice">
        <FolderKanban size={14} aria-hidden />
        <span>{project === 'all' ? '全部项目' : layout?.projects.find(p => p.key === project)?.name ?? '项目'}</span>
        <ChevronDown size={13} aria-hidden />
        <select aria-label="按项目筛选" value={project} onChange={e => { setSelected(''); setProject(e.target.value); }}>
          <option value="all">全部项目</option>
          {(layout?.projects ?? []).map(p => <option key={p.key} value={p.key}>{p.name} ({p.slug})</option>)}
        </select>
      </label>

      <label className="wk-choice">
        <span>{client === 'all' ? '全部客户端' : client}</span>
        <ChevronDown size={13} aria-hidden />
        <select aria-label="按客户端筛选" value={client} onChange={e => { setSelected(''); setClient(e.target.value as ActivityClient | 'all'); }}>
          <option value="all">全部客户端</option>
          {activityClients.map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      </label>

      <label className="wk-choice">
        <span>{phase === 'all' ? '全部状态' : phaseLabel[phase]}</span>
        <ChevronDown size={13} aria-hidden />
        <select aria-label="按状态筛选" value={phase} onChange={e => changePhase(e.target.value as ActivityPhase | 'all')}>
          <option value="all">全部状态</option>
          {activityPhases.map(p => <option key={p} value={p}>{phaseLabel[p]}</option>)}
        </select>
      </label>

      <div className="wk-inbox-host">
        <button type="button" className="wk-pill-btn" aria-expanded={showInbox} onClick={() => setShowInbox(v => !v)}>
          <Bell size={14} aria-hidden /><span>待处理</span>
          <b data-empty={!snapshot?.actions.length}>{snapshot?.actions.length ?? 0}</b>
        </button>
        {showInbox && <div className="wk-pop" role="dialog" aria-label="待人工处理列表">
          <h3>待人工处理 · {snapshot?.actions.length ?? 0}</h3>
          {!snapshot?.actions.length
            ? <p className="wk-note">当前没有等待审批或等待答复的实例。</p>
            : snapshot.actions.map(action => {
              const target = agents.get(action.instanceId);
              return <button type="button" key={`${action.instanceId}:${action.id}`} className="wk-pop-item"
                onClick={() => pick(action.instanceId)}>
                <TriangleAlert size={15} aria-hidden />
                <span>
                  <b>{action.kind === 'approval' ? '待审批' : '待回答'}</b> · {target?.title ?? action.instanceId}
                  <small>{action.title} · {clockTime(action.at)}</small>
                </span>
              </button>;
            })}
        </div>}
      </div>

      <span className="wk-collector-badge" data-online={onlineCollectors > 0}
        title={snapshot?.collectors.map(c => `${c.label}: ${c.online ? '在线' : '离线'} (${c.sources.map(s => `${s.client}:${s.ok ? '正常' : '异常'}`).join(', ')})`).join('\n') || '尚无本机采集器上报'}>
        {onlineCollectors > 0 ? <Radio size={13} aria-hidden /> : <WifiOff size={13} aria-hidden />}
        {totalCollectors === 0 ? '采集器未接入' : onlineCollectors > 0 ? `采集器在线 · ${onlineCollectors}/${totalCollectors}` : '采集器离线'}
      </span>

      {snapshot && <div className="wk-totals" title="只合计各实例的直接实付，不重复计入父级汇总。Token 只统计单独上报的用量。">
        <span>实计 <b>{money.format(snapshot.totals.actual)}</b></span>
        <span>未计入实付 · {snapshot.totals.unpriced} 项</span>
        <span>Token <b>{tokenCount.format(snapshot.totals.tokens)}</b></span>
      </div>}
      </div>
    </div>

    <div className="wk-field" ref={fieldRef}>
      {connection.status === 'loading' && <div className="wk-empty" role="status">
        <Activity size={28} aria-hidden />
        <strong>正在连接工作现场实时通道…</strong>
      </div>}
      {connection.status === 'disconnected' && <div className="wk-empty" role="alert">
        <WifiOff size={28} aria-hidden />
        <strong>工作现场实时连接已中断</strong>
        <button type="button" className="subtle" onClick={retry}><RefreshCw size={14} aria-hidden />重新连接</button>
      </div>}
      {snapshot && layout && !snapshot.instances.length && <div className="wk-empty" role="status">
        <Radio size={30} aria-hidden />
        <strong>尚无 Agent 现场上报</strong>
        <p>在开发机运行 <code>braidwall relay --profile &lt;profile&gt;</code>，即可自动汇总本机 AGY、OMP 与 Codex 实时状态。</p>
      </div>}
      {snapshot && layout && snapshot.instances.length > 0 && !layout.boxes.length && <div className="wk-empty" role="status">
        <strong>当前筛选条件下没有匹配的实例</strong>
        <button type="button" className="subtle" onClick={() => { setProject('all'); setClient('all'); changePhase('all'); }}>
          清除筛选
        </button>
      </div>}
      {snapshot && layout && layout.boxes.length > 0 && <InfiniteCamera
        api={cameraApi}
        scene={layout}
        selected={selected}
        latest={snapshot.actions[0]?.instanceId ?? layout.boxes[0]?.id ?? ''}
        variant={mode}
        filter={`${mode}:${project}:${client}:${phase}`}>
        {lod => {
          const visibleParents = new Set<string>();
          for (const box of layout.boxes) {
            if (box.parentId) visibleParents.add(box.parentId);
          }
          const focused = !!selected && layout.boxes.some(box => box.id === selected);
          return <div className="wk-scene" data-mode-work={mode} data-lod={lod}>
            {mode === 'tree' ? <ProjectIslands layout={layout} agents={agents} />
              : <Timeline layout={layout} agents={agents} selected={selected} select={pick} />}
            {layout.boxes.map(box => {
              if (box.stack) return <DoneStack key={box.id} box={box} stack={box.stack} toggle={() => toggleStack(box)} />;
              const agent = agents.get(box.id)!;
              return <WorkCard key={box.id} agent={agent} agents={agents} box={box} options={options}
                standalone={standaloneSlugs.has(box.projectSlug)}
                canFold={phase !== 'done' && !focused && (visibleParents.has(box.id) || box.members.length > 1)}
                selected={selected} lod={lod} select={pick} fold={toggleFold} />;
            })}
          </div>;
        }}
      </InfiniteCamera>}

      {selectedAgent && snapshot && <ActivityInspector
        agent={selectedAgent}
        snapshot={snapshot}
        board={board}
        onSelect={pick}
        onJumpNode={onJumpNode}
        onClose={() => setSelected('')}
      />}
    </div>
  </main>;
}
