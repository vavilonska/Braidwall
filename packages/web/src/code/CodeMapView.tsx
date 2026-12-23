import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUp, ChevronDown, Download, FolderTree, Network, PanelRightOpen, RefreshCw } from 'lucide-react';
import type { Board, CodeBindingResult, CodeStatus, CodeSymbol, MapInput, Project } from '@braidwall/shared';
import type { Manage } from '../AdminDrawer.tsx';
import { ProjectPicker } from '../OverviewNow.tsx';
import { Choice, Pop, Tool } from '../controls.tsx';
import { timestamp } from '../clock.tsx';
import { BindingDialog, providerNames, RepositorySource, useRepositoryChanges } from './Binding.tsx';
import { Explorer, MapSearch, PageActions } from './Explorer.tsx';
import { GraphCanvas, GraphList } from './GraphCanvas.tsx';
import { Inspector } from './Inspector.tsx';
import type { Links, OpenItem } from './Links.tsx';
import { LocalUpload } from './LocalUpload.tsx';
import { failureText, useAdminRead, useCodeSync, useMap } from './data.ts';
import { activeAreas, indexedAtFor, viewNames, type GraphView, type Scope } from './model.ts';

export interface MapRoute extends Scope {
  view: GraphView; revision?: string; repositoryId?: string; depth?: number;
  inspected?: { id: string; offset: number };
}

interface MapProps {
  board: Board; projects: Project[]; switchTo: (id: string) => void; manage?: Manage;
  links: Links; onOpen: OpenItem; route: MapRoute; navigate: (route: MapRoute, reset?: boolean) => void;
}

const stateNames = { empty:'等待索引', syncing:'同步中', ready:'已同步', stale:'索引落后', error:'同步失败' };
export const home: MapRoute = { view:'modules' };

function Versions({ status, pinned, select }: { status: CodeStatus; pinned?: string; select: (revision?: string) => void }) {
  const revision = pinned ?? status.revision;
  const historical = pinned && pinned !== status.revision;
  return <div className="map-version">
    <Pop label="选择索引版本" title={revision} className="subtle" trigger={<>
      <span className="cut">{historical ? '历史版本' : status.branch || '当前版本'}</span><ChevronDown size={14} aria-hidden/>
    </>}>
      {close => <>
        <div className="menu-title">当前分支 · {status.branch || '本地'}</div>
        <Choice active={!pinned} onClick={() => { close(); select(); }}>
          最新索引 <code>{status.revision?.slice(0, 8)}</code></Choice>
        {!!status.versions.length && <div className="menu-title">固定版本 · 索引时间</div>}
        {status.versions.map(({ revision, indexedAt }) => <Choice key={revision} active={revision === pinned}
          onClick={() => { close(); select(revision); }}>
          <span className="map-version-item"><code title={revision}>{revision.slice(0, 12)}</code><small>{timestamp(indexedAt)}</small></span>
        </Choice>)}
      </>}
    </Pop>
    <code title={revision}>{revision?.slice(0, 8)}</code>
  </div>;
}

function MapUnavailable({ project, failure, reload }: { project: Project; failure?: number; reload: () => void }) {
  const { value, error } = useAdminRead<CodeBindingResult>(failure === undefined ? undefined : `/projects/${project.id}/code/binding`);
  const [editing, edit] = useState(false);
  return <div className="map-sheet map-message"><Network size={30} aria-hidden/>
    {!value && error === undefined ? <p role="status">正在读取仓库状态…</p> : <>
      {value?.binding === null ? <>
        <h2>此项目尚未绑定仓库</h2><p>绑定 Git、Gitea 或本地仓库，建立项目的代码地图。</p>
      </> : error === 404 ? <>
        <h2>尚未配置索引服务</h2>
        <p>请先启用独立索引器，并在服务端配置索引器地址和双方共用的密钥。</p>
      </> : <>
        <h2>无法读取代码地图</h2>
        {value?.binding && <RepositorySource binding={value.binding}/>}
        <p role="alert">{value && failure === 404 ? '仓库已绑定，暂时无法读取索引状态。' : failureText(error ?? failure!)}</p>
      </>}
      <div className="map-recover">
        {value && <button className="primary" type="button" onClick={() => edit(true)}>{value.binding ? '管理仓库' : '绑定仓库'}</button>}
        <button className="subtle" type="button" onClick={reload}><RefreshCw size={15} aria-hidden/>重新读取</button>
      </div>
      {editing && value && <BindingDialog project={project} target={value.binding} close={() => edit(false)}/>}
    </>}
  </div>;
}

export function CodeMapView(props: MapProps) {
  const { board, projects, switchTo, manage, links, navigate } = props;
  const base = `/projects/${board.project.id}/code`;
  const { value:status, pending, error, reload, invalidate } = useAdminRead<CodeStatus>(base + '/status');
  const [last, remember] = useState<string | null>();
  const refreshLinks = useRef(false);
  const repository = status?.repositoryId ?? (error === 404 ? null : undefined);
  const switched = repository !== undefined && ((last !== undefined && repository !== last) ||
    (props.route.repositoryId !== undefined && repository !== props.route.repositoryId));
  useRepositoryChanges(board.project.id, () => {
    refreshLinks.current = false;
    remember(undefined);
    invalidate();
    links.invalidate();
    navigate(home, true);
  });
  // Manual refresh can discover a rebind made by another administrator.
  // Never issue a map query for the new repository with the old route.
  useLayoutEffect(() => {
    if (pending) return;
    // Wait for status before requesting links: a faster links response must
    // not paint the new repository's work on top of the previous graph.
    if (refreshLinks.current || switched) {
      refreshLinks.current = false;
      links.invalidate();
    }
    if (repository !== undefined && repository !== last) remember(repository);
    if (switched) navigate(home, true);
  }, [pending, repository, last, switched, links.invalidate, navigate]);
  const project = <div className="project-name">
    <ProjectPicker project={board.project} projects={projects} switchTo={switchTo} manage={manage}/>
  </div>;
  const refresh = () => { refreshLinks.current = true; reload(); };
  return <main className="code-view limit">
    {status && !switched ? <BoundMap key={status.repositoryId} {...props} base={base} status={status}
      navigate={route => navigate({ ...route, repositoryId:status.repositoryId })}
      project={project} pending={pending} reload={reload} refresh={refresh}/> : <>
      <div className="map-top">{project}</div>
      <MapUnavailable project={board.project} failure={error} reload={refresh}/>
    </>}
  </main>;
}

function BoundMap({ base, status, project, pending, reload, refresh, ...props }: MapProps & {
  base: string; status: CodeStatus; project: React.ReactNode; pending: boolean; reload: () => void; refresh: () => void;
}) {
  const { board } = props;
  const [editing, edit] = useState(false);
  const [queued, setQueued] = useState(false);
  const sync = useCodeSync(base, setQueued);
  useEffect(() => {
    if (pending || (!queued && status.state !== 'syncing')) return;
    const timer = setTimeout(() => { setQueued(false); reload(); }, 2200);
    return () => clearTimeout(timer);
  }, [queued, pending, status, reload]);
  const revision = props.route.revision ?? status.revision;
  const remote = status.provider !== 'local';
  const pulling = sync.pending || queued || status.state === 'syncing';
  const bar = <>
    {project}
    <div className="map-repository"><code className="cut" title={status.repository}>{status.repository}</code>
      <span>{providerNames[status.provider]}</span>
      {remote && !revision && <code className="cut" title={status.branch}>{status.branch}</code>}</div>
    {revision && <Versions status={status} pinned={props.route.revision}
      select={revision => props.navigate({ ...props.route, revision, inspected:undefined })}/>}
    <div className="map-sync">
      <span role="status" data-state={status.state}><i/>{sync.pending ? '请求中' : queued ? '已排队' : pending ? '读取中' : stateNames[status.state]}</span>
      <Tool label="刷新索引状态" icon={RefreshCw} size={15} disabled={pending} onClick={refresh}/>
      {remote && <Tool icon={Download} size={16} label="手动拉取" onClick={sync.send} disabled={pulling || pending}/>}
    </div>
    <div className="map-binding-actions">
      <button type="button" className="subtle" onClick={() => edit(true)}>管理仓库</button>
      {!remote && revision && <LocalUpload project={board.project} status={status} onPublished={refresh}/>}
    </div>
  </>;
  const notice = sync.error !== undefined ? <p className="map-note" role="alert">拉取请求失败。{failureText(sync.error)}</p>
    : status.state === 'error' ? <p className="map-note" role="alert">同步失败，请检查索引服务及其仓库连接配置。{revision && '当前显示已保存的索引。'}</p>
    : status.state === 'stale' ? <p className="map-note" role="status">索引尚未跟上最新提交，当前显示已保存的版本。</p> : null;
  return <>
    {editing && <BindingDialog project={board.project} target={status.repositoryId} close={() => edit(false)}/>}
    {revision ? <Repository {...props} base={base} status={status} revision={revision}
      bar={bar} notice={notice}/> : <>
      <div className="map-top">{bar}</div>
      <div className="map-sheet map-message"><Network size={30} aria-hidden/>
        <h2>{pulling ? '正在准备代码索引' : '仓库尚无可查看的版本'}</h2>
        {notice}
        {!pulling && (remote ? <button type="button" className="primary" disabled={pending} onClick={sync.send}>
          <Download size={16} aria-hidden/>拉取并建立索引</button>
          : <LocalUpload project={board.project} status={status} onPublished={refresh}/>)}
      </div>
    </>}
  </>;
}

type Pane = 'files' | 'graph' | 'detail';
const panes: [Pane, string][] = [['files', '文件'], ['graph', '图谱'], ['detail', '详情']];
const modes = Object.keys(viewNames) as GraphView[];
const singlePane = window.matchMedia('(max-width: 980px)');
function watchWidth(change: () => void) {
  singlePane.addEventListener('change', change);
  return () => singlePane.removeEventListener('change', change);
}

function Repository({ base, board, status, revision, bar, notice, links, onOpen, route, navigate }: MapProps & {
  base: string; status: CodeStatus; revision: string; bar: React.ReactNode; notice: React.ReactNode;
}) {
  const compact = useSyncExternalStore(watchWidth, () => singlePane.matches);
  const Scene = compact ? GraphList : GraphCanvas;
  const sheet = useRef<HTMLElement>(null);
  const focus = useRef<'graph' | 'waiting' | 'detail' | 'return' | null>(null);
  const { view, directory, file, symbol, inspected, depth = 1 } = route;
  const [pane, switchPane] = useState<Pane>(inspected ? 'detail' : 'graph');
  const [files, showFiles] = useState(true), [detail, showDetail] = useState(true);
  const [query, search] = useState('');
  const [previous, remember] = useState(route);
  if (previous !== route) {
    remember(route); search(''); switchPane(inspected ? 'detail' : 'graph'); showDetail(true);
  }
  const input: MapInput = symbol && view !== 'modules' ? { view, symbol, depth }
    : file || view !== 'modules' ? { view:'symbols', path:file } : { view:'modules', path:directory };
  const indexedAt = indexedAtFor(status, revision);
  const page = useMap(base, { ...input, revision, limit:36 }, indexedAt);
  const map = page.value;
  const root = symbol ? map?.nodes.find(node => node.id === symbol) : undefined;
  const selected = inspected && root ? map?.nodes.find(node => node.id === inspected.id) ?? root : root;
  useEffect(() => {
    // Restore a neighbour selected on a later page after a same-SHA rebuild.
    // If it disappeared, never search beyond the pages the user had opened.
    if (inspected && root && selected?.id !== inspected.id && !page.pending && page.error === undefined &&
      map?.nextOffset !== undefined && map.nextOffset <= inspected.offset) page.more();
  }, [inspected, root, selected, map, page]);
  const location = file ?? directory;
  const parent = location?.includes('/') ? location.slice(0, location.lastIndexOf('/')) : undefined;
  const graphView = input.view as GraphView | 'symbols';
  const activity = useMemo(() => activeAreas(board.now, links.value, status.revision,
    { revision, view:graphView, path:directory }), [board.now, links.value, status.revision, revision, graphView, directory]);
  useLayoutEffect(() => {
    const move = focus.current;
    if (!move) return;
    focus.current = null;
    const graph = sheet.current!.querySelector<HTMLElement>('.map-graph')!;
    if (move === 'detail') {
      sheet.current!.querySelector<HTMLElement>('.map-detail h2')?.focus({ preventScroll:true });
      return;
    }
    // During a read the originating search result or node no longer exists.
    // Transfer focus again on arrival only if the user hasn't moved elsewhere.
    if (move === 'waiting' && document.activeElement !== graph) return;
    if (page.pending && !map) {
      focus.current = 'waiting';
      graph.focus({ preventScroll:true });
      return;
    }
    const target = (move === 'return' && graph.querySelector<HTMLElement>('[data-map-node][aria-pressed=true]'))
      || graph.querySelector<HTMLElement>('[data-map-root]')
      || graph.querySelector<HTMLElement>('[data-map-node], .map-message button') || graph;
    target.focus({ preventScroll:true });
    if (compact && target !== graph) target.scrollIntoView({ block:'nearest' });
  });
  function go(next: MapRoute) {
    focus.current = 'graph';
    navigate({ depth, ...next, revision:route.revision });
  }
  function openFile(file: string) {
    go({ view, file });
  }
  function openSymbol(node: CodeSymbol) {
    go({ view:view === 'impact' ? 'impact' : 'calls', file:node.path, symbol:node.id });
  }
  function expand(node: CodeSymbol) {
    if (graphView === 'modules') {
      if (node.kind === 'module') go({ view:'modules', directory:node.path });
      else openFile(node.path);
    } else if (node.id === symbol && depth < 4) {
      go({ ...route, depth:depth + 1, inspected:undefined });
    } else openSymbol(node);
  }
  function mode(next: GraphView) {
    if (next === 'modules') go({ view:next, directory:file ? parent : directory });
    else go({ view:next, file:selected?.path ?? file, symbol:selected?.id ?? symbol });
  }
  const queryText = query.trim();
  const active = selected?.path ?? file;
  const missing = !!symbol && !!map && !root;
  return <>
    <div className="map-top">{bar}
      <MapSearch value={query} change={value => {
        search(value);
        if (value.trim()) { switchPane('files'); showFiles(true); }
      }}/>
    </div>
    <section key={revision} ref={sheet} className="map-sheet" aria-label="代码地图" data-pane={pane} data-files={files} data-detail={detail}>
      <nav aria-label="代码地图面板" className="map-panes">{panes.map(([key, label]) =>
        <button type="button" key={key} aria-pressed={pane === key} onClick={() => switchPane(key)}>{label}</button>)}</nav>
      {notice}
      <Explorer base={base} revision={revision} indexedAt={indexedAt} active={active} file={openFile} symbol={openSymbol} query={queryText}
        confirmed={!!selected || (!!file && graphView === 'symbols' && !!map?.nodes.length)}
        collapse={() => showFiles(false)} clear={() => search('')}/>
      <section className="map-graph" tabIndex={-1} aria-label="关系视图">
        <div className="map-mode">
          {!files && <Tool className="map-wide" icon={FolderTree} label="显示文件树" onClick={() => showFiles(true)}/>}
          <div className="segments" role="group" aria-label="图谱模式">{modes.map(next => <button key={next} type="button"
            aria-pressed={view === next} onClick={() => mode(next)}>{viewNames[next]}</button>)}</div>
          {symbol && <Pop label="展开深度" className="quiet map-depth" align="right"
            trigger={<>展开 {depth} 层<ChevronDown size={14} aria-hidden/></>}>
            {close => [1, 2, 3, 4].map(n => <Choice key={n} active={n === depth} onClick={() => {
              close(); go({ ...route, depth:n, inspected:undefined });
            }}>展开 {n} 层</Choice>)}
          </Pop>}
          {!detail && <Tool className="map-wide" icon={PanelRightOpen} label="显示详情" onClick={() => showDetail(true)}/>}
        </div>
        {(!symbol && (location || view !== 'modules')) && <div className="map-breadcrumb">
          {location && <Tool icon={ArrowUp} size={15} label="返回上级目录" onClick={() => go({ view:'modules', directory:parent })}/>}
          <button type="button" onClick={() => go(home)}>根目录</button>
          {location && <code className="cut" title={location}>/ {location}</code>}
          {graphView === 'symbols' && <span>选择符号</span>}
        </div>}
        {map?.nodes.length && !missing ? <>
          <Scene map={map} view={graphView} activity={activity} selected={selected?.id} expand={expand} inspect={node => {
            if (compact) focus.current = 'detail';
            navigate({ ...route, inspected:{ id:node.id, offset:page.offset } });
          }}/>
          {(page.pending || page.error !== undefined || map.nextOffset !== undefined || map.truncated) &&
            <div className="map-next"><PageActions page={page} noun="节点"/></div>}
        </> : <div className="map-message">
          {map && <p role="status">{missing ? '此版本中未找到引用的符号。' : graphView === 'symbols' ? '此范围内没有可展示的符号。' : '此目录没有已索引的文件。'}</p>}
          <PageActions page={page} noun="图谱"/>
          {(map || page.error !== undefined) && (location || route.revision) && <div className="map-recover">
            {symbol && file && <button className="quiet" type="button" onClick={() => openFile(file)}>查看文件符号</button>}
            <button className="quiet" type="button" onClick={() => navigate(home)}>返回最新版本根目录</button>
          </div>}
        </div>}
      </section>
      <Inspector board={board} status={status} revision={revision} indexedAt={map?.indexedAt ?? indexedAt} map={map} node={selected}
        scope={{ directory, file:active, symbol:selected?.id ?? symbol }} links={links} onOpen={onOpen}
        close={() => { focus.current = 'return'; showDetail(false); switchPane('graph'); }} expand={expand}/>
    </section>
    <footer className="foot"><span>{compact ? '点选查看详情或展开关系' : '拖动平移　·　Ctrl / ⌘ + 滚轮缩放　·　双击节点展开'}</span>
      <span>{revision === status.revision ? '当前索引' : '历史版本'} · <code title={revision}>{revision.slice(0, 8)}</code></span>
    </footer>
  </>;
}
