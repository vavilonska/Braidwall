import { useEffect, useRef } from 'react';
import {
  Activity, Filter, GitBranch, List, LogIn, LogOut, Minimize, Network, RotateCcw, Search, Settings2, SlidersHorizontal, X, type LucideIcon,
} from 'lucide-react';
import { statuses, type Board, type Identity, type Status } from '@braidwall/shared';
import { useNow } from './clock.tsx';
import { classes, Pop, Tool, tone } from './controls.tsx';
import { Brand, ModeSwitch, PaperSettings } from './theme/Appearance.tsx';
import { StatusBadge, timeOf } from './ui.tsx';

export interface Filters {
  actor: string;
  status: Status | '';
  lane: string;
  days: 0 | 14 | 30;
  search: string;
}
export const initialFilters: Filters = { actor: '', status: '', lane: '', days: 0, search: '' };
export type View = 'wall' | 'work' | 'feed' | 'map' | 'tv';

const views: [View, LucideIcon, string][] = [
  ['wall', GitBranch, '泳道墙'],
  ['work', Activity, '工作现场'],
  ['feed', List, '动态流'],
  ['map', Network, '代码地图'],
];

function Clock() {
  return <span className="clock" title="当前时间"><i className="signal"/><time>{timeOf(useNow())}</time></span>;
}
export function ViewSwitch({ view, setView, admin }: {view: View; setView: (view: View) => void; admin: boolean}) {
  return <nav className="view-switch" aria-label="视图切换">
    {views.map(([id, Icon, title]) => (id !== 'map' || admin) && <button type="button" key={id} aria-pressed={view === id}
      onClick={() => setView(id)}>
      <Icon size={16} aria-hidden/>{title}
    </button>)}
  </nav>;
}
interface HeaderProps {
  identity: Identity;
  view: View;
  setView: (view: View) => void;
  onAdmin: () => void;
  onLogin: () => void;
  onLogout: () => void;
  signingOut: boolean;
  project?: string;
}

export function Header({ identity, view, setView, project, onAdmin, onLogin, onLogout, signingOut }: HeaderProps) {
  if (view === 'tv') return <header className="top display-head">
    <div className="limit">
      <Brand/>
      <h1 className="cut" title={project}>{project ?? '项目态势墙'}</h1>
      <Clock/>
      <ModeSwitch/>
      <button type="button" className="leave-display" onClick={() => setView('wall')}
        title="退出大屏模式（Esc）" aria-label="退出大屏模式">
        <Minimize size={17} aria-hidden/>退出大屏 <kbd>Esc</kbd>
      </button>
    </div>
  </header>;
  return <header className="top">
    <div className="limit">
      <Brand/><ViewSwitch view={view} setView={setView} admin={identity.role === 'admin'}/>
      <Clock/>
      <div className="top-actions">
        <PaperSettings/>
        <ModeSwitch/>
        {identity.role === 'admin' && <button type="button" aria-label="管理" className="primary manage" onClick={onAdmin}>
          <Settings2 size={17} aria-hidden/>管理
        </button>}
        {identity.role === 'open'
          ? <button type="button" className="subtle" onClick={onLogin}><LogIn aria-hidden size={15}/>登录</button>
          : <Tool icon={LogOut} label="退出登录" onClick={onLogout} disabled={signingOut}/>}
      </div>
    </div>
  </header>;
}

export function FilterTools({ board, f, set }: {
  board: Board; f: Filters; set: (values: Partial<Filters>) => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const active = [f.lane, f.status, f.actor, f.days].filter(Boolean).length;
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || e.isComposing ||
        document.querySelector('dialog[open], button[aria-expanded=true]') ||
        (e.target as Element)?.matches('input, select, textarea, [contenteditable]')) return;
      e.preventDefault();
      search.current?.focus();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  return <div className="filters">
    <label className="search">
      <Search size={16} aria-hidden/>
      <input ref={search} type="search" placeholder="搜索节点、负责方…" aria-label="搜索节点、泳道、负责方或结论"
        value={f.search} onChange={e => set({ search: e.target.value })}/>
      {!f.search && <kbd>/</kbd>}
    </label>
    <Pop label="筛选" align="right" className={classes('filter-button', !!active && 'applied')} wide
      trigger={<><SlidersHorizontal size={15} aria-hidden/>筛选{!!active && <b>{active}</b>}</>}>
      {close => <div className="filter-box">
        <div className="row"><strong><Filter size={15} aria-hidden/>筛选条件</strong>
          <Tool icon={X} label="关闭筛选" onClick={close}/></div>
        <section><h3>泳道</h3><div className="chips" role="group" aria-label="按泳道筛选">
          <button type="button" aria-pressed={!f.lane} onClick={() => set({lane:''})}>全部</button>
          {board.lanes.map(l => <button key={l.id} type="button" aria-pressed={f.lane === l.id}
            onClick={() => set({lane:l.id})} title={l.name}><i className="dot" style={tone(l.color)}/><span className="cut">{l.name}</span></button>)}
        </div></section>
        <section><h3>节点状态</h3><div className="chips" role="group" aria-label="按状态筛选">
          <button type="button" aria-pressed={!f.status} onClick={() => set({status:''})}>全部状态</button>
          {statuses.map(s => <button key={s} type="button" aria-pressed={s === f.status} onClick={() => set({status: s === f.status ? '' : s})}>
            <StatusBadge project={board.project} status={s} plain/></button>)}
        </div></section>
        <section><h3>负责方</h3><select className="pick" aria-label="按负责方筛选" value={f.actor} onChange={e => set({actor:e.target.value})}>
          <option value="">全部负责方</option>
          {board.actors.map(a => <option key={a.id} value={a.id}>{a.origin === 'key' ? '写钥 · ' : ''}{a.name} · {a.slug}</option>)}
        </select></section>
        <section><h3>节点日期</h3><div className="segments" role="group" aria-label="时间跨度">
          {([14,30,0] as const).map(days => <button key={days} type="button" aria-pressed={days === f.days}
            onClick={() => set({ days })}>{days === 0 ? '全部历史' : '近' + days + '天'}</button>)}
        </div></section>
        <div className="row"><button type="button" className="quiet" onClick={() => set(initialFilters)}><RotateCcw size={14}/>重置</button>
          <button type="button" className="primary" onClick={close}>完成</button></div>
      </div>}
    </Pop>
    {!!active && <Tool label="清除筛选" icon={X} onClick={() => set(initialFilters)}/>}
  </div>;
}
