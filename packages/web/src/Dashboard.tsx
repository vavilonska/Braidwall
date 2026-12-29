import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { GitFork, Maximize, Plus, ScanSearch, X } from 'lucide-react';
import { duration, type Board, type Identity, type NowItem, type Project, type WallNode } from '@braidwall/shared';
import { AdminDrawer, type EditorTarget, type Manage } from './AdminDrawer.tsx';
import type { Camera } from './canvas/camera.ts';
import { ServerClock, useToday } from './clock.tsx';
import { CodeMapView, home as mapHome, type MapRoute } from './code/CodeMapView.tsx';
import { LinkedCode, useCodeLinks } from './code/Links.tsx';
import { FilterTools, Header, initialFilters, ViewSwitch, type Filters, type View } from './Header.tsx';
import { useLiveActivity } from './live-activity.ts';
import { useLiveBoard } from './live.ts';
import { MobileFeed } from './MobileFeed.tsx';
import { NodeDialog } from './NodeDialog.tsx';
import { OverviewNow, Summary } from './OverviewNow.tsx';
import { SwimlaneCanvas, Zoom } from './SwimlaneCanvas.tsx';
import { GateFrame } from './theme/Appearance.tsx';
import { indexBoard, label } from './ui.tsx';
import { WorkView } from './work/WorkView.tsx';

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
type Editor = { identity: Identity; target: EditorTarget };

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
  projects: Project[];
  switchTo: (id: string) => void;
  view: View;
  chooseView: (view: View) => void;
  filters: Filters;
  filter: (changes: Partial<Filters>) => void;
  activeCount: number;
  manage?: Manage;
  initialNodeId?: string;
  onConsumedNode?: () => void;
}

function Empty({ board, manage, reset }: Pick<BoardProps, 'board' | 'manage'> & { reset: () => void }) {
  const hasLane = board.lanes.length > 0;
  return board.nodes.length ? <div className="empty" role="status">
    <ScanSearch size={29} aria-hidden/><strong>没有匹配的节点</strong>
    <button type="button" className="subtle" onClick={reset}><X size={14} aria-hidden/>清除筛选</button>
  </div> : <div className="empty new-board" role="status">
    <GitFork size={28} aria-hidden/><strong>{hasLane ? '这个项目还没有时间轴节点' : '这个项目还没有泳道'}</strong>
    {manage && <button type="button" className="primary" onClick={() => manage(hasLane
      ? { section:'节点', create:true } : { section:'泳道', create:true })}>
      <Plus size={16} aria-hidden/>{hasLane ? '补录第一个节点' : '新建第一条泳道'}</button>}
  </div>;
}

type Page = Exclude<View, 'map'> | MapRoute;

function sameStop(from: Page, to: Page) {
  // Switching between ordinary board views does not add history entries.
  if (typeof from === 'string' || typeof to === 'string') return typeof from === typeof to;
  if (from.view !== to.view || from.revision !== to.revision || (from.depth ?? 1) !== (to.depth ?? 1)) return false;
  // A double click inspects a neighbour before expanding it. Keep one stop.
  if (to.symbol && !to.inspected && from.inspected?.id === to.symbol) return true;
  return from.directory === to.directory && from.file === to.file && from.symbol === to.symbol &&
    (from.inspected?.id ?? from.symbol) === (to.inspected?.id ?? to.symbol);
}

function useMapRoute(view: View, chooseView: BoardProps['chooseView'], admin: boolean, setDetail: (value: null) => void) {
  const [route, setRoute] = useState(mapHome);
  if (view !== 'map' && route !== mapHome) setRoute(mapHome);
  const page = view === 'map' ? route : view;
  // Only an opaque cursor goes into browser history. Paths, symbols and pins
  // live in this project board and disappear on project/session/binding changes.
  const [trail] = useState(() => ({ id:'', index:0, pages:[page] }));
  const navigate = useCallback((next: MapRoute, reset = false) => {
    if (reset) {
      trail.id = '';
      trail.index = 0;
      trail.pages = [next];
    }
    setRoute(next);
  }, [trail]);
  useLayoutEffect(() => {
    const current = trail.pages[trail.index];
    if (!admin || current === page) return;
    if (sameStop(current, page)) {
      trail.pages[trail.index] = page;
      return;
    }
    if (!trail.id) {
      trail.id = crypto.getRandomValues(new Uint32Array(2)).join('-');
      history.replaceState({ ...history.state, bwMap:trail.id, bwStep:0 }, '');
    }
    trail.pages.length = ++trail.index;
    trail.pages.push(page);
    history.pushState({ ...history.state, bwMap:trail.id, bwStep:trail.index }, '');
  }, [admin, page, trail]);
  useEffect(() => {
    if (!admin) return;
    function restore({ state }: PopStateEvent) {
      if (!trail.id || state?.bwMap !== trail.id) return;
      trail.index = state.bwStep;
      const target = trail.pages[trail.index];
      setDetail(null);
      setRoute(typeof target === 'string' ? mapHome : target);
      chooseView(typeof target === 'string' ? target : 'map');
    }
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, [admin, chooseView, setDetail, trail]);
  return { route, navigate };
}

function ProjectBoard({ board, projects, switchTo, view, chooseView, filters, filter, activeCount, manage, initialNodeId, onConsumedNode }: BoardProps) {
  const today = useToday();
  const tv = view === 'tv', feed = view === 'feed', map = view === 'map' && !!manage;
  const camera = useRef<Camera | null>(null), readout = useRef<HTMLSpanElement>(null);
  const enterDisplay = useRef<HTMLButtonElement>(null);
  const returnPosition = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!tv && returnPosition.current !== null) {
      window.scrollTo(0, returnPosition.current);
      enterDisplay.current?.focus({ preventScroll:true });
      returnPosition.current = null;
    }
  }, [tv]);
  const [detail, setDetail] = useState<Detail | null>(null);
  useEffect(() => {
    if (!initialNodeId) return;
    if (board.nodes.some(node => node.id === initialNodeId)) {
      setDetail({ nodeId: initialNodeId });
      onConsumedNode?.();
    }
  }, [initialNodeId, board.nodes, onConsumedNode]);
  const { route, navigate } = useMapRoute(view, chooseView, !!manage, setDetail);
  const { nodes, lanes, runs } = useMemo(() => map ? { nodes: [], lanes: [], runs: [] }
    : filterBoard(board, filters, today), [map, board, filters, today]);
  const openNode = useCallback((node: WallNode) => setDetail({ nodeId: node.id }), []);
  const item = detail && ('nodeId' in detail ? board.nodes.find(node => node.id === detail.nodeId)
    : board.now.find(run => run.runId === detail.runId));
  if (detail && !item) setDetail(null);
  const links = useCodeLinks(board.project, !!manage && !tv && (map || !!item));
  const filtered = !!(filters.actor || filters.status || filters.lane || filters.days || filters.search.trim());
  const reset = () => filter(initialFilters);
  return <>{map ? <CodeMapView board={board} projects={projects} switchTo={switchTo} manage={manage}
    route={route} navigate={navigate} links={links} onOpen={setDetail}/> : <main className="workspace limit">
    {!tv && <Summary board={board} projects={projects} switchTo={switchTo} activeCount={activeCount} manage={manage}/>}
    <OverviewNow board={board} runs={runs} display={tv} manage={manage} onOpen={run => setDetail({runId:run.runId})}/>
    <section className="timeline" aria-label="项目时间轴">
      <div className="toolbar" hidden={tv && !filtered}>
        <div className="timeline-lead">
          <h2>{feed ? '项目动态' : tv ? '筛选结果' : '演进时间轴'}</h2>
          <span className="totals" role="status">{lanes.length} 条泳道<i/>{nodes.length} 个节点</span>
        </div>
        {tv ? <button type="button" className="subtle" onClick={reset}>清除筛选</button>
          : <FilterTools board={board} f={filters} set={filter}/>}
        {!feed && !!nodes.length && <div className="wall-tools" hidden={tv}>
          <Zoom camera={camera} readout={readout}/>
          <button type="button" ref={enterDisplay} className="enter-display" aria-label="进入大屏模式"
            title="大屏展示当前泳道（Esc 退出）" onClick={() => {
              returnPosition.current = window.scrollY;
              chooseView('tv');
            }}>
            <Maximize size={16} aria-hidden/><span>大屏</span>
          </button>
        </div>}
      </div>
      {!nodes.length ? <Empty board={board} manage={tv ? undefined : manage} reset={reset}/>
        : feed ? <MobileFeed board={board} nodes={nodes} onOpen={openNode}/>
        : <SwimlaneCanvas board={board} nodes={nodes} lanes={lanes} tv={tv} today={today}
          filtered={filtered} selectedId={detail && 'nodeId' in detail ? detail.nodeId : ''}
          camera={camera} readout={readout} onOpen={openNode}
          onReveal={node => { reset(); setDetail({ nodeId: node.id }); }}/>}
    </section>
    {!tv && <footer className="foot">
      <span>{feed ? '按日期倒序排列 · 点击记录追溯上下游' : '拖动平移　·　滚轮缩放　·　点击叠层原位爆开　·　悬停查看因果脉络'}</span>
      <span>按 / 搜索</span>
    </footer>}
  </main>}
    {item && <NodeDialog board={board} item={item} onJump={openNode} onClose={() => setDetail(null)}
      onEdit={manage && !tv ? edit => {
        setDetail(null);
        manage('runId' in edit ? {section:'NOW', item:edit} : {section:'节点', item:edit});
      } : undefined}>
      {manage && !tv && <LinkedCode links={links} item={item} onOpen={ref => {
        setDetail(null);
        navigate({ view:ref.symbol ? 'calls' : 'modules', revision:ref.revision, file:ref.path, symbol:ref.symbol });
        chooseView('map');
      }}/>}
    </NodeDialog>}
  </>;
}

export function Dashboard({ identity, invalidate, onLogin, onLogout, signingOut, error }: DashboardProps) {
  const { connection, controls } = useLiveBoard(identity, invalidate);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [bindingVersion, setBindingVersion] = useState(0);
  const [choice, chooseView] = useState<View | null>(identity.role === 'tv_session' ? 'tv' : null);
  const [pendingNode, setPendingNode] = useState<{ projectId: string; nodeId: string } | null>(null);
  const small = useSyncExternalStore(subscribeWidth, () => narrow.matches);
  const view = choice ?? (small ? 'feed' : 'wall');
  const activity = useLiveActivity(identity, invalidate, view === 'work' && !signingOut);
  const [selection, setSelection] = useState<{ projectId: string; filters: Filters } | null>(null);
  const refresh = useCallback((id?: string) => controls.current?.refresh(id), [controls]);
  const clearPendingNode = useCallback(() => setPendingNode(null), []);
  const board = typeof connection === 'string' ? null : connection.board;
  const activeCount = useMemo(() => board?.nodes.reduce((count, node) =>
    count + Number(node.status === 'active' || node.status === 'running'), 0) ?? 0, [board]);

  useEffect(() => {
    if (view !== 'tv') return;
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('dialog[open]')) chooseView('wall');
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [view]);

  if (editor && (typeof connection === 'string' || signingOut || editor.identity !== identity)) setEditor(null);
  if (typeof connection === 'string') return <GateFrame>
    {connection === 'connecting' ? <p role="status">正在连接项目态势墙…</p> : <>
      <p role="alert">实时连接中断，已隐藏看板。正在重新验证访问权限…</p>
      <button onClick={() => controls.current?.retry()}>立即重连</button>
    </>}
  </GateFrame>;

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
  const manage: Manage | undefined = admin ? target => setEditor({ identity, target }) : undefined;
  const settings = () => manage?.(board?.lanes.length
    ? { section:'泳道', item:board.lanes[0] } : { section:'项目' });
  const effectiveOffset = view === 'work' && activity.state.status === 'ready'
    ? activity.state.clockOffset : clockOffset;
  return <ServerClock offset={effectiveOffset}>
    <div className={'app view-' + view}>
      <Header identity={identity} view={view} setView={chooseView} project={board?.project.name}
        onAdmin={settings} onLogin={onLogin} onLogout={onLogout} signingOut={signingOut}/>
      {error && <p className="global-error" role="alert">{error}</p>}
      {signingOut ? <main className="empty limit" role="status">正在退出登录…</main>
        : view === 'work' ? <WorkView
          connection={activity.state}
          retry={activity.retry}
          projects={projects}
          currentProjectId={selected}
          board={board}
          onJumpNode={(projectId, nodeId) => {
            setPendingNode({ projectId, nodeId });
            if (projectId !== selected) refresh(projectId);
            chooseView('wall');
          }}
        />
        : board ? <ProjectBoard key={`${board.project.id}/${bindingVersion}`} board={board} projects={projects} switchTo={refresh}
        view={view} chooseView={chooseView} filters={filters} filter={filter} activeCount={activeCount} manage={manage}
        initialNodeId={pendingNode?.projectId === board.project.id ? pendingNode.nodeId : undefined}
        onConsumedNode={clearPendingNode}/>
        : <main className="empty limit">
          <p role="status">{selected ? '正在同步看板…' : '暂无可展示的项目。'}</p>
          {admin && !selected && <button type="button" className="primary" onClick={settings}>管理项目</button>}
        </main>}
      {view !== 'tv' && <div className="mobile-switch"><ViewSwitch view={view} setView={chooseView} admin={admin}/></div>}
      {admin && editor && <AdminDrawer board={board} projects={projects} refresh={refresh}
        onBindingChanged={() => setBindingVersion(v => v + 1)}
        onClose={() => setEditor(null)} start={editor.target}/>}
    </div>
  </ServerClock>;
}
