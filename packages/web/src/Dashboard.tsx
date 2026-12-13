import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { duration, type Board, type Identity, type NowItem, type WallNode } from '@braidwall/shared';
import { AdminDrawer } from './AdminDrawer.tsx';
import { ServerClock, useToday } from './clock.tsx';
import { Header, initialFilters, LaneBar, type Filters, type View } from './Header.tsx';
import { useLiveBoard } from './live.ts';
import { MobileFeed } from './MobileFeed.tsx';
import { NodeDialog } from './NodeDialog.tsx';
import { OverviewNow } from './OverviewNow.tsx';
import { SwimlaneCanvas } from './SwimlaneCanvas.tsx';
import { indexBoard, label } from './ui.tsx';

const narrow = window.matchMedia('(max-width: 767.98px)');
function subscribeWidth(change: () => void) {
  narrow.addEventListener('change', change);
  return () => narrow.removeEventListener('change', change);
}

interface DashboardProps {
  identity: Identity;
  invalidate: () => void;
  onLogin: () => void;
  onLogout: () => void;
  signingOut: boolean;
  error: string;
}

type Detail = { nodeId: string } | { runId: string };
type Editor = { identity: Identity; edit?: WallNode | NowItem };

function filterBoard(board: Board, filters: Filters, today: string) {
  const { actors, lanes } = indexBoard(board);
  const { lane, actor, status, days } = filters;
  const q = filters.search.trim().toLowerCase();
  // ISO calendar days rather than elapsed hours: a DST boundary may be 23 or 25 hours.
  const from = days ? new Date(Date.parse(today) - (days - 1) * 86_400_000).toISOString().slice(0, 10) : '';
  const matches = (value?: string) => value?.toLowerCase().includes(q);
  function common(item: WallNode | NowItem) {
    if ((lane && item.laneId !== lane) || (actor && !item.actors.includes(actor))) return false;
    if (!q || matches(item.title) || matches(item.slug) || matches(item.summary)) return true;
    const route = item.laneId ? lanes.get(item.laneId) : undefined;
    if (matches(route?.name) || matches(route?.slug) || item.actors.some(id => {
      const owner = actors.get(id);
      return matches(owner?.name) || matches(owner?.slug);
    })) return true;
    return 'date' in item && (matches(item.why) || matches(item.conclusion) || matches(item.nextStep)
      || matches(item.date) || matches(label(board.project, item.status)) || item.artifacts.some(matches)
      || (item.durationMs !== null && matches(duration(item.durationMs))));
  }
  const nodes = !lane && !status && !actor && !days && !q ? board.nodes : board.nodes.filter(node =>
    (!status || node.status === status) && (!days || (node.date >= from && node.date <= today)) && common(node));
  const runs = !lane && !actor && !q ? board.now : board.now.filter(common);
  return { nodes, runs, lanes: lane ? board.lanes.filter(row => row.id === lane) : board.lanes };
}

interface BoardProps {
  board: Board;
  view: View;
  chooseView: (view: View) => void;
  filters: Filters;
  filter: (changes: Partial<Filters>) => void;
  activeCount: number;
  onEdit: ((edit: WallNode | NowItem) => void) | undefined;
}

function ProjectBoard({ board, view, chooseView, filters, filter, activeCount, onEdit }: BoardProps) {
  const today = useToday();
  const [detail, setDetail] = useState<Detail | null>(null);
  const { nodes, lanes, runs } = useMemo(() => filterBoard(board, filters, today), [board, filters, today]);
  const openNode = useCallback((node: WallNode) => setDetail({ nodeId: node.id }), []);
  const item = detail && ('nodeId' in detail ? board.nodes.find(node => node.id === detail.nodeId)
    : board.now.find(run => run.runId === detail.runId));
  if (detail && !item) setDetail(null);
  const filtered = !!(filters.actor || filters.status || filters.lane || filters.days || filters.search.trim());
  return <>
    <OverviewNow board={board} runs={runs} activeCount={activeCount} onOpen={run => setDetail({ runId: run.runId })} />
    <LaneBar board={board} filters={filters} filter={filter}>
      {filtered && <button className="bw-clear" onClick={() => filter(initialFilters)}>清除筛选</button>}
    </LaneBar>
    {view === 'feed'
      ? <MobileFeed board={board} nodes={nodes} laneId={filters.lane} onLane={lane => filter({ lane })}
        onOpen={openNode} onWall={() => chooseView('wall')} />
      : <SwimlaneCanvas key={board.project.id} board={board} nodes={nodes} lanes={lanes} tv={view === 'tv'}
        today={today} onOpen={openNode} />}
    {item && <NodeDialog board={board} item={item} onJump={openNode} onClose={() => setDetail(null)}
      onEdit={onEdit && (edit => { setDetail(null); onEdit(edit); })} />}
  </>;
}

export function Dashboard({ identity, invalidate, onLogin, onLogout, signingOut, error }: DashboardProps) {
  const { connection, controls } = useLiveBoard(identity, invalidate);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [choice, chooseView] = useState<View | null>(identity.role === 'tv_session' ? 'tv' : null);
  const small = useSyncExternalStore(subscribeWidth, () => narrow.matches);
  const view = choice ?? (small ? 'feed' : 'wall');
  const [selection, setSelection] = useState<{ projectId: string; filters: Filters } | null>(null);
  const refresh = useCallback((id?: string) => controls.current?.refresh(id), [controls]);
  const board = typeof connection === 'string' ? null : connection.board;
  const activeCount = useMemo(() => board?.nodes.reduce((count, node) =>
    count + Number(node.status === 'active' || node.status === 'running'), 0) ?? 0, [board]);

  if (editor && (typeof connection === 'string' || signingOut || editor.identity !== identity)) setEditor(null);
  if (typeof connection === 'string') return <main className="bw-gate"><section className="bw-card">
    {connection === 'connecting' ? <p role="status">正在连接项目态势墙…</p> : <>
      <p role="alert">实时连接中断，已隐藏看板。正在重新验证访问权限…</p>
      <button onClick={() => controls.current?.retry()}>立即重连</button>
    </>}
  </section></main>;

  const { selected, projects, clockOffset } = connection;
  const filters = selection && selection.projectId === selected ? selection.filters : initialFilters;
  function filter(changes: Partial<Filters>) {
    if (selected) setSelection({ projectId: selected, filters: { ...filters, ...changes } });
  }
  if (board && ((filters.lane && !indexBoard(board).lanes.has(filters.lane))
    || (filters.actor && !indexBoard(board).actors.has(filters.actor)))) {
    filter({ lane: '', actor: '' });
  }
  const admin = identity.role === 'admin';
  const showAdmin = () => setEditor({ identity });
  return <ServerClock offset={clockOffset}>
    <div className={view === 'tv' ? 'bw-shell tv-mode' : 'bw-shell'}>
      <Header board={board} projects={projects} selected={selected} identity={identity} view={view} chooseView={chooseView}
        switchProject={refresh}
        onAdmin={showAdmin} onLogin={onLogin} onLogout={onLogout} signingOut={signingOut}
        filters={filters} filter={filter} activeCount={activeCount} />
      <main className="bw-wrap bw-main">
        {error && <p role="alert">{error}</p>}
        {board ? <ProjectBoard key={board.project.id} board={board} view={view} chooseView={chooseView}
          filters={filters} filter={filter} activeCount={activeCount} onEdit={admin ? edit => setEditor({ identity, edit }) : undefined} />
          : <section className="bw-card bw-empty">
            <p role="status">{selected ? '正在同步看板…' : '暂无可展示的项目。'}</p>
            {admin && !selected && <button className="primary" onClick={showAdmin}>管理项目</button>}
          </section>}
      </main>
      {admin && editor && <AdminDrawer board={board} projects={projects} refresh={refresh}
        onClose={() => setEditor(null)} edit={editor.edit} />}
    </div>
  </ServerClock>;
}
