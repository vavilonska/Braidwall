import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import type { CodeAccess, CodePermission, CodeStatus, ManagedActor, Project } from '@braidwall/shared';
import { Modal } from '../ui.tsx';
import { failureText, useAdminRead, useCodeAction } from './data.ts';
import { changeGrant } from './model.ts';

const permissions: [CodePermission, string][] = [
  ['code.read', '图谱'], ['code.source', '源码'], ['code.sync', '同步'],
];

export function AccessDialog({ project, status, close, refresh }: {
  project: Project; status: CodeStatus; close: () => void; refresh: () => void;
}) {
  const path = `/projects/${project.id}/code/access`;
  const access = useAdminRead<CodeAccess>(path);
  const actors = useAdminRead<ManagedActor[]>('/actors');
  const failure = access.error ?? actors.error;
  const reload = () => { access.reload(); actors.reload(); };
  return <Modal title="仓库代码权限" onClose={close}>
    <div className="map-access">
      <p>{project.name} · <code>{status.repository}</code></p>
      {failure !== undefined ? <div className="map-feedback" role="alert">{failureText(failure)}
        <button type="button" className="subtle" onClick={reload}>重试</button></div>
        : access.pending || actors.pending || !access.value || !actors.value ? <p role="status">正在读取署名和权限…</p>
        : access.value.repositoryId !== status.repositoryId ? <div className="map-feedback" role="alert">项目绑定的仓库已变更。
          <button type="button" className="subtle" onClick={() => { close(); refresh(); }}>重新读取仓库</button></div>
        : <AccessForm initial={access.value} path={path} projectId={project.id} actors={actors.value} reload={reload}/>}
    </div>
  </Modal>;
}

function AccessForm({ initial, path, projectId, actors, reload }: {
  initial: CodeAccess; path: string; projectId: string; actors: ManagedActor[]; reload: () => void;
}) {
  const [base, setBase] = useState(initial);
  const [grants, setGrants] = useState(initial.grants);
  const [query, search] = useState('');
  const [limit, setLimit] = useState(50);
  const save = useCodeAction<CodeAccess>(path, 'PATCH', next => { setBase(next); setGrants(next.grants); });
  const available = useMemo(() => actors.filter(a => a.origin === 'actor' && !a.revoked &&
    (a.allProjects || a.projects.includes(projectId))), [actors, projectId]);
  const assigned = new Map(grants.map(row => [row.actorId, row.permissions]));
  const ids = new Set(available.map(a => a.id));
  const unavailable = grants.filter(row => !ids.has(row.actorId));
  const needle = query.trim().toLowerCase();
  const rows = needle ? available.filter(a => `${a.name} ${a.slug} ${a.id}`.toLowerCase().includes(needle)) : available;
  const conflict = save.error === 409;
  return <form onSubmit={event => {
    event.preventDefault();
    void save.send({ repositoryId:base.repositoryId, expectedVersion:base.version, grants });
  }}>
    <p className="muted">仅限已获本项目权限的登记署名。源码包括签名、注释和正文；同步允许提交索引变更。撤销图谱读取会一并撤销这两项。</p>
    <label className="search"><Search size={15} aria-hidden/>
      <input type="search" placeholder="搜索署名或 Actor ID" aria-label="搜索署名或 Actor ID" value={query}
        onChange={event => { search(event.target.value); setLimit(50); }}/>
    </label>
    <fieldset disabled={save.pending || conflict}>
      {!!unavailable.length && <div className="map-feedback" role="alert">
        以下署名已不具备项目资格，保存前请移除其授权：{unavailable.map(row => row.actorId).join('、')}
        <button className="subtle" type="button" onClick={() => setGrants(grants.filter(row => ids.has(row.actorId)))}>移除失效授权</button>
      </div>}
      <div className="map-grants">
        <div className="map-grant"><b>署名</b>{permissions.map(([key, title]) => <span key={key}>{title}<code>{key}</code></span>)}</div>
        {!rows.length && <p className="muted">{needle ? '没有匹配的署名。' : '暂无可授权的署名。请先在「管理 → 署名」中确认登记和项目范围。'}</p>}
        {rows.slice(0, limit).map(actor => {
          const rights = assigned.get(actor.id);
          return <div className="map-grant" key={actor.id}>
            <span>{actor.name} · {actor.slug}<code>{actor.id}</code></span>
            {permissions.map(([key, title]) => <label key={key} title={title + ' · ' + key}>
              <input type="checkbox" aria-label={`${actor.name} · ${actor.slug} · ${key}`} checked={!!rights?.includes(key)}
                disabled={key !== 'code.read' && !rights?.includes('code.read')}
                onChange={event => setGrants(changeGrant(grants, actor.id, key, event.target.checked))}/>
            </label>)}
          </div>;
        })}
        {rows.length > limit && <button type="button" className="quiet" onClick={() => setLimit(limit + 50)}>显示更多署名</button>}
      </div>
    </fieldset>
    {save.error !== undefined && <p role="alert">{conflict ? '权限或仓库已变更。本次编辑未保存，请重新载入后核对。' : failureText(save.error)}</p>}
    <div className="row">
      <span className="muted" role="status">{base !== initial && grants === base.grants ? '已保存 · ' : ''}{grants.length} 个授权 · v{base.version}</span>
      {conflict ? <button type="button" className="subtle" onClick={reload}>放弃草稿并重新载入</button>
        : <button className="primary" type="submit" disabled={save.pending || grants === base.grants || !!unavailable.length}>
          {save.pending ? '正在保存…' : '保存代码权限'}</button>}
    </div>
  </form>;
}
