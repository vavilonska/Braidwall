import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, Plus, RefreshCw } from 'lucide-react';
import { api, ApiError } from '../api.ts';
import { Tool } from '../controls.tsx';
import { Modal } from '../ui.tsx';

export function message(error: unknown) {
  if (error instanceof ApiError && error.conflicts.length) return [error.message, ...error.conflicts].join('\n');
  return error instanceof Error ? error.message : String(error);
}

interface AdminActions {
  run: (job: () => Promise<void>, success?: string) => void;
  refresh: (projectId?: string) => void;
  clearNotice: () => void;
}
export const AdminContext = createContext<AdminActions | null>(null);
export function useAdmin() {
  return useContext(AdminContext)!;
}

export function text(data: FormData, key: string) {
  return String(data.get(key) ?? '');
}

export function Confirm({ label, title, children, onConfirm, disabled, danger = true, blocked }: {
  label: string; title: string; children: ReactNode; onConfirm: () => void; disabled?: boolean; danger?: boolean; blocked?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const style = danger ? 'adm-danger' : 'primary';
  return <>
    <button type="button" className={style} disabled={disabled} onClick={() => setOpen(true)}>{label}</button>
    {open && <Modal title={title} onClose={() => setOpen(false)}>
      <div className="adm-root adm-stack">
        <div>{children}</div>
        <div className="adm-actions">
          <button type="button" className="subtle" onClick={() => setOpen(false)}>{blocked ? '知道了' : '取消'}</button>
          {!blocked && <button type="button" className={style} onClick={() => { setOpen(false); onConfirm(); }}>确认{label}</button>}
        </div>
      </div>
    </Modal>}
  </>;
}

// Editors retain the exact record the user opened, not the latest SSE version.
export function Collection<T extends object>({ rows, id, name, info, color, search, initial, create, editor, version, startNew, noun }: {
  rows: T[]; id: (item: T) => string; name: (item: T) => string; info: (item: T) => ReactNode;
  color?: (item: T) => string; search: (item: T) => string; initial?: T; create?: string; startNew?: boolean; noun?: string;
  editor: (item: T | undefined, back: () => void) => ReactNode; version?: (item: T) => number;
}) {
  const [selection, select] = useState<{ record?: T } | null>(initial ? { record: initial } : startNew ? {} : null);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(50);
  const { clearNotice } = useAdmin();
  const back = () => { clearNotice(); select(null); };
  const start = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selection) {
      start.current?.focus({ preventScroll: true });
      start.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [selection]);
  if (selection) {
    const item = selection.record;
    const current = item && rows.find(row => id(row) === id(item));
    const stale = item && version && (!current || version(current) !== version(item));
    return <div className="adm-stack adm-edit">
      <div className="adm-toolbar form-title" ref={start} tabIndex={-1}>
        <Tool icon={ArrowLeft} label="返回列表" onClick={back}/>
        <h3>{item ? (noun ? '编辑' + noun : name(item)) : create}</h3>
        {noun && <div className="record-switch">
          {item && current && rows.length <= 60 && <select aria-label={'切换' + noun} value={id(item)}
            onChange={e => {
              const next = rows.find(row => id(row) === e.target.value);
              if (next) { clearNotice(); select({ record: next }); }
            }}>
            {rows.map(row => <option key={id(row)} value={id(row)}>{name(row)}</option>)}
          </select>}
          {create && item && <Tool label={create} icon={Plus} onClick={() => { clearNotice(); select({}); }}/>}
        </div>}
      </div>
      {stale && <div role="alert" className="adm-warning">
        {current ? <>这条记录已有新版本。当前草稿仍基于 v{version(item)}。
          <button type="button" onClick={() => { clearNotice(); select({ record: current }); }}>放弃草稿，载入 v{version(current)}</button></>
          : '这条记录已不在当前列表。请返回列表确认后再操作。'}
      </div>}
      <fieldset key={item ? id(item) + '/' + version?.(item) : 'new'} disabled={!!stale}>{editor(item, back)}</fieldset>
    </div>;
  }
  const needle = query.trim().toLowerCase();
  const results = needle ? rows.filter(row => search(row).toLowerCase().includes(needle)) : rows;
  return <div className="adm-stack">
    {noun && <h3 className="list-title">{noun}列表</h3>}
    <div className="adm-toolbar">
      <input type="search" aria-label="搜索列表" placeholder={`搜索 · ${rows.length} 条记录`} value={query}
        onChange={e => { setQuery(e.target.value); setLimit(50); }}/>
      {create && <button type="button" className="primary" onClick={() => { clearNotice(); select({}); }}><Plus size={16}/>{create}</button>}
    </div>
    <div className="adm-list">
      {results.slice(0, limit).map(row => <button key={id(row)} type="button" className="adm-row"
        onClick={() => { clearNotice(); select({ record: row }); }}>
        {color && <span className="adm-dot" style={{ backgroundColor: color(row) }}/>}
        <span className="adm-grow"><strong>{name(row)}</strong><span className="adm-info">{info(row)}</span></span>
        <ChevronRight size={16} aria-hidden="true"/>
      </button>)}
      {!results.length && <p className="adm-empty">{needle ? '未找到匹配记录' : '暂无记录'}</p>}
    </div>
    {limit < results.length && <button type="button" onClick={() => setLimit(limit + 50)}>显示更多（还剩 {results.length - limit} 条）</button>}
  </div>;
}

export function RemoteList<T>({ path, children }: {
  path: string; children: (rows: T[], update: (rows: T[]) => void) => ReactNode;
}) {
  const [rows, update] = useState<T[]>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    api<T[]>(path).then(data => { if (active) update(data); }, e => { if (active) setError(message(e)); });
    return () => { active = false; };
  }, [path, attempt]);
  if (error) return <div className="adm-stack"><p role="alert">{error}</p>
    <button type="button" onClick={() => { setError(''); retry(attempt + 1); }}><RefreshCw size={16}/>重试</button></div>;
  return rows ? children(rows, update) : <p className="adm-empty" role="status">正在加载…</p>;
}
