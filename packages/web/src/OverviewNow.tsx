import { ArrowUpRight, ChevronDown, Clock, Clock3, PanelRight, Plus, TriangleAlert } from 'lucide-react';
import { duration, isStale, type Board, type NowItem, type Project } from '@braidwall/shared';
import { timestamp, useNow } from './clock.tsx';
import { Choice, Pop, Tool, tone } from './controls.tsx';
import { ActorChips, elapsed, Emblem, indexBoard, timeOf } from './ui.tsx';
import { ProjectArt } from './theme/ProjectArt.tsx';
import type { Manage } from './AdminDrawer.tsx';

export function Elapsed({ ms }: { ms: number }) {
  return <span className="duration"><Clock aria-hidden size={13}/>{duration(Math.max(0, ms))}</span>;
}

export function Stale() {
  return <span className="expired"><TriangleAlert size={13} aria-hidden/>疑似滞留 / 待确认</span>;
}

export function ProjectPicker({ project, projects, switchTo, manage }: {
  project: Project; projects: Project[]; switchTo: (id: string) => void; manage?: Manage;
}) {
  return <h1 aria-label={project.name}><Pop label="切换项目" className="project-picker" title={project.name + ' · 切换项目'}
    trigger={<><span className="cut">{project.name}</span><ChevronDown size={18} aria-hidden/></>}>
    {close => <><div className="menu-title">切换项目</div>
      {projects.filter(p => !p.archived).map(p => <Choice key={p.id} active={p.id === project.id} onClick={() => { close(); switchTo(p.id); }}>
        <span className="cut" title={p.name}>{p.name}</span><code className="muted cut" title={p.slug}>{p.slug}</code></Choice>)}
      {manage && <button type="button" className="choice add-project" onClick={() => { close(); manage({ section:'项目', create:true }); }}>
        <Plus size={16} aria-hidden/>新建项目</button>}</>}
  </Pop></h1>;
}

export function Summary({ board, projects, switchTo, activeCount, manage }: {
  board: Board; projects: Project[]; switchTo: (id: string) => void; activeCount: number; manage?: Manage;
}) {
  const { project, lanes, nodes } = board;
  const metrics = [
    ['泳道', lanes.length], ['活跃', activeCount],
    ['完成 / 封存', nodes.filter(n => n.status === 'done' || n.status === 'sealed').length],
    [project.statusLabels.rejected ?? '终止', nodes.filter(n => n.status === 'rejected').length],
  ] as const;
  return <section className="summary" aria-label="项目概览">
    <ProjectArt id={project.id}/>
    {manage && <button type="button" className="art-link" aria-label="设置项目题图"
      title="项目设置 · 预览或更换题图" onClick={() => manage({section:'项目', item: project})}/>}
    <div className="identity">
      <div className="project-name">
        <ProjectPicker project={project} projects={projects} switchTo={switchTo} manage={manage}/>
        <code className="slug cut" title={project.slug}>{project.slug}</code>
      </div>
      {project.description && <p title={project.description}>{project.description}</p>}
    </div>
    <dl className="metrics">{metrics.map(([name, value], i) =>
      <div key={i}><dt className="cut" title={name}>{name}</dt><dd>{value}</dd></div>)}</dl>
  </section>;
}

interface RunsProps {
  board: Board;
  runs: NowItem[];
  display: boolean;
  onOpen: (run: NowItem) => void;
  manage?: Manage;
}

function RunCard({ board, run, display, onOpen }: Omit<RunsProps, 'runs' | 'manage'> & {run: NowItem}) {
  const lane = run.laneId ? indexBoard(board).lanes.get(run.laneId) : undefined;
  const now = useNow();
  const stale = isStale(run, now);
  const text = elapsed(now - run.startedAt, true);
  const staleLabel = <span className="expired" title="疑似滞留，等待确认"><TriangleAlert size={13} aria-hidden/>待确认</span>;
  if (display) return <button type="button" className="display-job" style={tone(lane?.color)}
    title={(lane?.name ?? '未指定泳道') + ' · ' + run.title} onClick={() => onOpen(run)}>
    <Emblem lane={lane} small/><strong className="cut">{run.title}</strong>
    {stale ? staleLabel : <time>{text}</time>}
  </button>;
  return <button type="button" className="run" data-stale={stale} style={tone(lane?.color)} onClick={() => onOpen(run)}>
    <span className="run-lane">
      <Emblem lane={lane} small/><span className="cut" title={lane?.name}>{lane?.name ?? '未指定泳道'}</span>
    </span>
    <span className="run-text"><strong className="cut" title={run.title}>{run.title}</strong>
      <span className="run-desc cut" title={run.summary}>{run.summary}</span>
    </span>
    <span className="run-foot"><ActorChips board={board} ids={run.actors}/>
      {stale ? staleLabel : <time><Clock3 aria-hidden size={13}/>{text}</time>}
    </span>
    <ArrowUpRight size={15} aria-hidden className="run-go"/>
  </button>;
}

export function OverviewNow({ board, runs, display, manage, onOpen }: RunsProps) {
  const cards = runs.map(run => <RunCard key={run.runId} run={run} board={board} display={display} onOpen={onOpen}/>);
  if (display) return runs.length ? <section className="display-strip" aria-label="当前任务">
    <h2>NOW <span>正在推进</span></h2><div>{cards}</div>
  </section> : null;
  return <section className="running" aria-label="当前任务">
    <div className="running-head">
      <h2><span>NOW</span> 正在推进 {runs.length > 3 && <small>{runs.length}</small>}</h2>
      <span className="refreshed" title={timestamp(board.project.updatedAt)}>更新于 {timeOf(board.project.updatedAt).slice(0,5)}</span>
      {manage && <Tool label="管理 NOW" icon={PanelRight} size={15} onClick={() => manage({ section:'NOW' })}/>}
    </div>
    <div className="runs" data-count={runs.length}>
      {cards}
      {!runs.length && <div className="no-runs">{board.now.length ? '没有匹配的运行任务' : '当前没有运行任务'}</div>}
    </div>
  </section>;
}
