import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { api, ApiError, readAdmin } from '../api.ts';
import { Confirm, message, useAdmin } from './common.tsx';

const path = '/admin/site-access';
const modes = { protected: '受保护', open: '公开只读' };
type Policy = {
  mode: keyof typeof modes; viewerEnabled: boolean; viewerConfigured: boolean; managed: boolean; version: number;
};

function AccessEditor({ current, update, reload }: { current: Policy; update: (next: Policy) => void; reload: () => void }) {
  const { run, clearNotice } = useAdmin();
  const [mode, setMode] = useState(current.mode);
  const [viewerEnabled, setViewer] = useState(current.viewerEnabled);
  const open = mode === 'open';
  const disablingViewer = current.viewerEnabled && !viewerEnabled;
  const unchanged = current.managed && mode === current.mode && viewerEnabled === current.viewerEnabled;
  function save() {
    run(async () => {
      try {
        update(await api<Policy>(path, 'PATCH', {
          expectedVersion: current.version, mode, viewerEnabled, ...(open && { confirmPublic: true }),
        }));
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
        reload();
        throw new Error('站点访问设置已变更，本次修改未保存。请核对最新状态后再操作。');
      }
    }, '站点访问已保存');
  }
  return <div className="adm-stack">
    <h3>站点访问 · {modes[current.mode]}</h3>
    <p className="adm-info" role="status">当前访客口令登录：{current.viewerEnabled ? '已启用' : '已停用'} · v{current.version}<br/>
      {current.managed ? '使用已保存的策略，重启后仍然生效。' : '当前沿用启动配置和已有口令。首次保存后，两项设置不再随启动配置变化。'}</p>
    <fieldset className="adm-stack">
      <legend>看板可见性</legend>
      <div className="adm-toolbar adm-kind">
        {(['protected', 'open'] as const).map(key => <button key={key} type="button" aria-pressed={mode === key}
          onClick={() => { clearNotice(); setMode(key); }}>{modes[key]}</button>)}
      </div>
      {open ? <p className="adm-warning">任何人无需登录即可查看所有未归档项目（含未来项目）的看板和实时更新。停用访客口令登录也不会限制公开访问。</p>
        : <p className="adm-info">仅允许已登录或已获授权的身份访问。切换为受保护时，匿名订阅将立即断开。</p>}
    </fieldset>
    <div>
      <label className="adm-check"><input type="checkbox" checked={viewerEnabled} disabled={!current.viewerConfigured}
        onChange={e => { clearNotice(); setViewer(e.target.checked); }}/>启用访客口令登录</label>
      <p className="adm-info">{current.viewerConfigured
        ? '访客可只读查看全部未归档项目。停用后立即注销所有访客会话，保留口令。'
        : '尚未设置访客口令，请先在「密码」中设置。'}管理员、已授权的 Agent 和 TV 会话不受影响。</p>
    </div>
    <div className="adm-actions">
      <Confirm label="保存站点访问" title={open ? '确认公开所有未归档看板？' : '确认使用受保护模式？'}
        danger={open || disablingViewer} disabled={unchanged} onConfirm={save}>
        {open ? <p>所有人都能看到当前及未来未归档项目的正文、署名、附件链接和实时更新。请确认这些内容适合公开。不会授予写入、导出或代码访问权限。</p>
          : <p>匿名访问将被拒绝，已有匿名订阅将立即断开。</p>}
        <p>访客口令登录：{viewerEnabled ? '启用' : '停用'}。{disablingViewer && '所有访客会话和订阅将立即失效。'}保存后重启仍然生效。</p>
      </Confirm>
    </div>
  </div>;
}

export function SiteAccess() {
  const [current, update] = useState<Policy>();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  function reload() {
    update(undefined);
    setError('');
    retry(n => n + 1);
  }
  useEffect(() => {
    const request = new AbortController();
    readAdmin<Policy>(path, request.signal).then(data => {
      if (!request.signal.aborted) update(data);
    }, error => {
      if (!request.signal.aborted) setError(message(error));
    });
    return () => request.abort();
  }, [attempt]);
  if (error) return <div className="adm-stack"><p role="alert">{error}</p>
    <button type="button" onClick={reload}><RefreshCw size={16}/>重试</button></div>;
  return current ? <AccessEditor key={current.version} current={current} update={update} reload={reload}/>
    : <p className="adm-empty" role="status">正在加载站点访问设置…</p>;
}
