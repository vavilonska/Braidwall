import { Clock, TriangleAlert } from 'lucide-react';
import { duration, isStale, type Board, type NowItem } from '@braidwall/shared';
import { timestamp, useNow } from './clock.tsx';
import { ActorChips, indexBoard, label, StatusBadge } from './ui.tsx';

export function Elapsed({ ms }: { ms: number }) {
  return <span className="bw-elapsed"><Clock aria-hidden="true" size={13} />{duration(Math.max(0, ms))}</span>;
}

export function Stale() {
  return <span className="bw-stale"><TriangleAlert size={13} aria-hidden="true" />疑似滞留 / 待确认</span>;
}

interface RunsProps {
  board: Board;
  runs: NowItem[];
  onOpen: (run: NowItem) => void;
}

function Runs({ board, runs, onOpen }: RunsProps) {
  const now = useNow();
  const { lanes } = indexBoard(board);
  return <div className="bw-runs">
    {runs.map(run => {
      const stale = isStale(run, now);
      const lane = run.laneId ? lanes.get(run.laneId) : undefined;
      return <button className="bw-run bw-entry" key={run.runId} data-stale={stale} onClick={() => onOpen(run)}>
        <span className="bw-between">
          <span className="bw-truncate">{lane?.name ?? '未指定路线'}</span>
          {stale ? <Stale /> : <StatusBadge project={board.project} status="active" />}
        </span>
        <strong className="bw-clamp">{run.title}</strong>
        {run.summary && <span className="bw-clamp">{run.summary}</span>}
        <span className="bw-between bw-entry-foot">
          <ActorChips board={board} ids={run.actors} limit={2} />
          <Elapsed ms={now - run.startedAt} />
        </span>
      </button>;
    })}
    {!runs.length && <p className="bw-empty">{board.now.length ? '没有匹配的运行任务。' : '当前没有运行任务。'}</p>}
  </div>;
}

export function OverviewNow({ board, runs, onOpen, activeCount }: RunsProps & { activeCount: number }) {
  const { project, nodes, lanes } = board;
  const metrics = [
    ['项目路线', lanes.length, 'var(--text)'],
    [`${label(project, 'active')} / ${label(project, 'running')}`, activeCount, 'var(--success)'],
    [`${label(project, 'done')} / ${label(project, 'sealed')}`, nodes.filter(n => n.status === 'done' || n.status === 'sealed').length, 'var(--accent)'],
    [label(project, 'rejected'), nodes.filter(n => n.status === 'rejected').length, 'var(--danger)'],
  ] as const;
  return <section className="bw-overview" aria-label="当前项目概览与进行中任务">
    <div className="bw-card bw-summary">
      <div>
        <div className="bw-project-title"><h1 className="bw-truncate">{project.name}</h1>
          <span className="bw-truncate">{project.slug}</span></div>
        {project.description && <p className="bw-clamp" title={project.description}>{project.description}</p>}
      </div>
      <dl className="bw-kpis">
        {metrics.map(([text, count, color]) => <div key={color}>
          <dt title={text}>{text}</dt><dd style={{ color }}>{count}</dd>
        </div>)}
      </dl>
    </div>
    <div className="bw-card bw-now">
      <div className="bw-now-head">
        <h2><span className={runs.length ? 'bw-dot bw-live' : 'bw-dot'} aria-hidden="true" />NOW · 此刻推进中</h2>
        <span>当前负责方与已推进耗时 · 点击查看详情</span>
        <time title={timestamp(project.updatedAt)}>更新：{timestamp(project.updatedAt).slice(5, 16)}</time>
      </div>
      <Runs board={board} runs={runs} onOpen={onOpen} />
    </div>
  </section>;
}
