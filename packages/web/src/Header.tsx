import { useState, type ReactNode } from 'react';
import { LogIn, LogOut, Monitor, Search, Settings, SlidersHorizontal } from 'lucide-react';
import { statuses, type Board, type Identity, type Project, type Status } from '@braidwall/shared';
import { label, LaneIcon, statusColors } from './ui.tsx';
import { useNow } from './clock.tsx';

export interface Filters {
  actor: string;
  status: Status | '';
  lane: string;
  days: 0 | 14 | 30;
  search: string;
}
export const initialFilters: Filters = { actor: '', status: '', lane: '', days: 0, search: '' };
export type View = 'wall' | 'feed' | 'tv';

interface HeaderProps {
  identity: Identity;
  projects: Project[];
  selected: string | undefined;
  board: Board | null;
  activeCount: number;
  switchProject: (id: string) => void;
  view: View;
  chooseView: (view: View) => void;
  onAdmin: () => void;
  onLogin: () => void;
  onLogout: () => void;
  signingOut: boolean;
  filters: Filters;
  filter: (changes: Partial<Filters>) => void;
}

function LiveClock() {
  const now = useNow();
  return <div className="bw-clock"><time>{new Date(now).toTimeString().slice(0, 8)}</time>
    <span>Braidwall</span></div>;
}

function Dot({ color }: { color: string }) {
  return <span className="bw-dot" style={{ color }} aria-hidden="true" />;
}

function FilterBar({ board, filters, filter, expanded }: Pick<HeaderProps, 'filters' | 'filter'> & {
  board: Board; expanded: boolean;
}) {
  return <div className="bw-toolbar" data-expanded={expanded} id="toolbar-row">
    <div className="bw-strip bw-status-filters" role="group" aria-label="按状态筛选">
      <button aria-pressed={!filters.status} onClick={() => filter({ status: '' })}>全部状态</button>
      {statuses.map(status => <button key={status} aria-pressed={filters.status === status}
        onClick={() => filter({ status })}>
        <Dot color={statusColors[status]} />{label(board.project, status)}
      </button>)}
    </div>
    <div className="bw-filter-tools">
      <select aria-label="按负责方筛选" value={filters.actor} onChange={event => filter({ actor: event.target.value })}>
        <option value="">全部负责方</option>
        {board.actors.map(actor => <option key={actor.id} value={actor.id} title={actor.id}>
          {actor.origin === 'key' ? '写钥 · ' : ''}{actor.name} · {actor.slug}
        </option>)}
      </select>
      <div className="bw-switch" role="group" aria-label="时间跨度">
        {([14, 30, 0] as const).map(days => <button key={days} aria-pressed={filters.days === days}
          onClick={() => filter({ days })}>{days === 0 ? '全部历史' : `近${days}天`}</button>)}
      </div>
      <label className="bw-search">
        <Search size={15} aria-hidden="true" />
        <input type="search" aria-label="搜索节点、路线、负责方或结论" placeholder="搜路线 / 负责方 / 结论…"
          value={filters.search} onChange={event => filter({ search: event.target.value })} />
      </label>
    </div>
  </div>;
}

export function Header({ identity, projects, selected, board, activeCount, switchProject, view, chooseView,
  onAdmin, onLogin, onLogout, signingOut, filters, filter }: HeaderProps) {
  const [expanded, setExpanded] = useState(false);
  const badge = [filters.actor, filters.status, filters.search.trim(), filters.days].filter(Boolean).length;
  const tv = view === 'tv';
  return <header className="bw-header">
    <div className="bw-wrap">
      <div className="bw-top">
        <div className="bw-brand"><span aria-hidden="true" className={board ? 'bw-dot bw-live' : 'bw-dot'} />项目态势墙</div>
        <nav aria-label="项目切换" className="bw-strip bw-tabs">
          {projects.map(project => !project.archived && <button type="button" key={project.id}
            aria-current={selected === project.id ? 'page' : undefined} onClick={() => switchProject(project.id)}>
            <span className="bw-truncate">{project.name}</span>
            {board?.project.id === project.id && <small>{activeCount ? `${activeCount} 活跃` : `${board.lanes.length} 线`}</small>}
          </button>)}
        </nav>
        <div className="bw-views">
          <div className="bw-switch" role="group" aria-label="视图切换">
            <button aria-pressed={view !== 'feed'} onClick={() => chooseView(tv ? 'tv' : 'wall')}>泳道墙</button>
            <button aria-pressed={view === 'feed'} onClick={() => chooseView('feed')}>动态流</button>
          </div>
          {!tv && board && <button className="bw-filter-toggle" aria-expanded={expanded} aria-controls="toolbar-row"
            onClick={() => setExpanded(!expanded)}>
            <SlidersHorizontal size={14} aria-hidden="true" />筛选{badge > 0 && <small>{badge}</small>}
          </button>}
        </div>
        <div className="bw-actions">
          <button aria-pressed={tv} aria-label="电视墙模式" title="电视墙模式" onClick={() => chooseView(tv ? 'wall' : 'tv')}>
            <Monitor aria-hidden="true" size={15} /><span>电视墙模式</span>
          </button>
          {identity.role === 'admin' && <button aria-label="管理" onClick={onAdmin}>
            <Settings aria-hidden="true" size={15} />管理</button>}
          {identity.role === 'open'
            ? <button onClick={onLogin}><LogIn aria-hidden="true" size={15} />登录</button>
            : <button aria-label="退出登录" title="退出登录" onClick={onLogout} disabled={signingOut}>
              <LogOut aria-hidden="true" size={15} /></button>}
        </div>
        <LiveClock />
      </div>
      {!tv && board && <FilterBar board={board} filter={filter} filters={filters} expanded={expanded} />}
    </div>
  </header>;
}

export function LaneBar({ board, filters, filter, children }: Pick<HeaderProps, 'filters' | 'filter'> & {
  board: Board; children?: ReactNode;
}) {
  return <section className="bw-lanes" aria-label="路线快速筛选">
    <div className="bw-strip">
      <button aria-pressed={!filters.lane} onClick={() => filter({ lane: '' })}>全部路线 ({board.lanes.length})</button>
      {board.lanes.map(lane => <button key={lane.id} aria-pressed={filters.lane === lane.id}
        style={filters.lane === lane.id ? { borderColor: lane.color } : undefined} onClick={() => filter({ lane: lane.id })}>
        <LaneIcon lane={lane} /><span className="bw-truncate">{lane.name}</span>
        <span className="bw-truncate" style={{ color: statusColors[lane.status] }}>{label(board.project, lane.status)}</span>
      </button>)}
    </div>
    {children}
    <div className="bw-legend">{statuses.map(status => <span key={status}>
      <Dot color={statusColors[status]} /><span className="bw-truncate">{label(board.project, status)}</span>
    </span>)}</div>
  </section>;
}
