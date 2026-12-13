import { useLayoutEffect, useRef, useState } from 'react';
import type { Actor, ManagedActor, Project } from '@braidwall/shared';
import { api, ApiError, readAdmin } from '../api.ts';
import { timestamp } from '../clock.tsx';
import { noPermissions, ProjectFields, scope } from './Access.tsx';
import { Confirm, useAdmin } from './common.tsx';

const listPath = '/admin/requests';
const windowPath = '/admin/request-window';
type RequestWindow = { mode: 'closed' | 'timed' | 'open'; untilMs: number | null; version: number };
type Access = Pick<ManagedActor, 'allProjects' | 'projects' | 'canCreateProjects'>;
type Entry = Pick<Actor, 'slug' | 'name' | 'color' | 'icon'> & {
  requestId: string; code: string; version: number; sourceIp: string; createdAt: number; expiresAt: number;
} & ({ status: 'pending' } | ({ status: 'approved' } & Access));
type Inbox = { serverTime: number; window: RequestWindow; requests: Entry[] };
type Receipt = { requestId: string; status: 'claimed'; claimedActorId: string; claimedAt: number; version: number };

// Drawer lifetime, not the selected project, SSE stream or currently visible tab.
export function useRequests(refresh: () => void): Controls {
  const [inbox, setInbox] = useState<Inbox | null>();
  const owner = useRef<{ signal: AbortSignal; write: (path: string, body: object) => Promise<void> } | null>(null);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    let reading: AbortController | null = null;
    let writing = false;
    async function pull() {
      if (reading || writing || lifetime.signal.aborted) return;
      const request = new AbortController();
      reading = request;
      try {
        const data = await readAdmin<Inbox>(listPath, request.signal);
        if (!request.signal.aborted) setInbox(data);
      } catch {
        if (!request.signal.aborted) setInbox(null);
      } finally {
        if (reading === request) reading = null;
      }
    }
    owner.current = {
      signal: lifetime.signal,
      async write(path, body) {
        // Never publish a pre-write read over the authoritative reload.
        writing = true;
        reading?.abort();
        reading = null;
        try {
          await api(path, path === windowPath ? 'PATCH' : 'POST', body, lifetime.signal);
        } finally {
          writing = false;
          await pull();
        }
      },
    };
    void pull();
    const timer = window.setInterval(pull, 5000);
    return () => {
      window.clearInterval(timer);
      lifetime.abort();
      reading?.abort();
      owner.current = null;
    };
  }, []);
  return {
    inbox,
    async change(path, body) {
      const session = owner.current!;
      try {
        await session.write(path, body);
      } catch (error) {
        if (session.signal.aborted || !(error instanceof ApiError) || ![404, 409].includes(error.status)) throw error;
        if (path === windowPath) throw new Error('申请窗口已变更。本次操作未保存，请核对最新状态后再操作。');
        refresh();
        throw new Error('操作未生效。请重新核对申请状态、终端码、署名占用和项目是否已归档。');
      }
    },
    receipt: (id: string) => readAdmin<Receipt>(`${listPath}/${id}`, owner.current!.signal),
  };
}

interface Controls {
  inbox: Inbox | null | undefined;
  change: (path: string, body: object) => Promise<void>;
  receipt: (id: string) => Promise<Receipt>;
}

function WindowControls({ state, change }: { state: RequestWindow; change: Controls['change'] }) {
  const { run } = useAdmin();
  const label = state.mode === 'closed' ? '已关闭' : state.mode === 'open' ? '常开限流' : `开放至 ${timestamp(state.untilMs!)}`;
  function setWindow(command: { mode: 'open' | 'closed' } | { mode: 'timed'; minutes: 10 | 30 }) {
    run(() => change(windowPath, { expectedVersion: state.version, ...command }), '申请窗口已更新');
  }
  return <div className="adm-stack">
    <h3>申请窗口 · {label}</h3>
    <div className="adm-grid adm-window">
      <button type="button" onClick={() => setWindow({ mode: 'closed' })}>随时关闭</button>
      <button type="button" onClick={() => setWindow({ mode: 'timed', minutes: 10 })}>10 分钟</button>
      <button type="button" onClick={() => setWindow({ mode: 'timed', minutes: 30 })}>30 分钟</button>
      <button type="button" onClick={() => setWindow({ mode: 'open' })}>常开限流</button>
    </div>
    <p className="adm-info">关窗只阻止新申请。每单自提交起 10 分钟有效，批准不延长领取期限。</p>
  </div>;
}

function Review({ row, projects, change }: { row: Entry; projects: Project[]; change: Controls['change'] }) {
  const { run } = useAdmin();
  const [permissions, setPermissions] = useState(noPermissions);
  const [verified, setVerified] = useState(false);
  const path = `${listPath}/${row.requestId}`;
  const expectedVersion = row.version;
  const pending = row.status === 'pending';
  const label = pending ? '拒绝申请' : '撤销批准';
  const reject = <Confirm label={label} title={label} onConfirm={() => run(
    () => change(`${path}/${pending ? 'reject' : 'revoke'}`, { expectedVersion }),
    pending ? '申请已拒绝' : '批准已撤销',
  )}>
    <p>核对码：<code>{row.code}</code> · <code>{row.slug}</code></p>
    此申请将不能再领取，需重新申请。
  </Confirm>;
  if (row.status === 'approved') {
    const names = new Map(projects.map(p => [p.id, `${p.name} · ${p.slug}`]));
    return <>
      <p>授权范围：{row.allProjects ? '全部项目（含未来项目）' : row.projects.map(id => names.get(id) ?? id).join('、')}
        {row.canCreateProjects ? ' · 允许创建项目' : ' · 不允许创建项目'}</p>
      <div className="adm-actions">{reject}</div>
    </>;
  }
  return <form className="adm-stack" autoComplete="off" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    run(async () => {
      if (!verified || data.get('code') !== row.code) throw new Error('请先核对发起终端的核对码。');
      const access = scope(data);
      if (!access.allProjects && !access.projects.length) throw new Error('请至少选择一个授权项目。');
      setVerified(false);
      await change(`${path}/approve`, { expectedVersion, code: row.code, ...access });
    }, '已批准，等待原终端领取');
  }}>
    <ProjectFields projects={projects} permissions={permissions} onChange={setPermissions}/>
    <label className="adm-check">
      <input type="checkbox" name="code" value={row.code} required checked={verified} onChange={e => setVerified(e.target.checked)}/>
      <span>我已逐位核对发起终端的核对码，确认与 <code>{row.code}</code> 一致</span>
    </label>
    <div className="adm-actions">
      {reject}
      <button className="primary" type="submit" disabled={!verified}>批准申请</button>
    </div>
  </form>;
}

function ClaimLookup({ receipt }: { receipt: Controls['receipt'] }) {
  const { run, clearNotice } = useAdmin();
  const [result, setResult] = useState<Receipt>();
  return <details className="adm-refs">
    <summary>查询领取回执（保留 24 小时）</summary>
    <form className="adm-stack" autoComplete="off" onSubmit={e => {
      e.preventDefault();
      const id = String(new FormData(e.currentTarget).get('requestId')).trim().toLowerCase();
      setResult(undefined);
      run(async () => {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) {
          throw new Error('请填写完整申请 ID（UUID），不能用核对码或署名查询。');
        }
        try {
          const data = await receipt(id);
          if (data.requestId !== id || data.status !== 'claimed') throw new Error('回执与申请不匹配。');
          setResult(data);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) throw new Error('本站未找到有效领取回执。请核对站点和完整申请 ID。');
          throw error;
        }
      });
    }}>
      <label>完整申请 ID<input required name="requestId" spellCheck={false} onChange={() => { setResult(undefined); clearNotice(); }}/></label>
      <button type="submit">查询回执</button>
      {result && <div className="adm-receipt" role="status">
        <strong>已领取 · {timestamp(result.claimedAt)}</strong>
        <p>申请 ID：<code>{result.requestId}</code> · 申请版本 v{result.version}</p>
        <p>Actor ID：<code>{result.claimedActorId}</code></p>
      </div>}
      <p className="adm-info">请确认终端站点为 <code>{location.origin}</code>，先查本地档案和 whoami。仅在「署名」按回执的 Actor ID 核对当前档案和版本、确认凭据遗失后才可吊销。切勿按同名或核对码猜测。</p>
    </form>
  </details>;
}

export function Requests({ projects, inbox, change, receipt }: Controls & { projects: Project[] }) {
  const { clearNotice } = useAdmin();
  const [selected, select] = useState<string>();
  if (inbox === undefined) return <p className="adm-empty" role="status">正在加载申请…</p>;
  if (!inbox) return <p className="adm-warning" role="alert">申请刷新失败，正在自动重试…</p>;
  return <div className="adm-stack">
    <WindowControls state={inbox.window} change={change}/>
    <h3>接入申请 · {inbox.requests.length}</h3>
    <p className="adm-info">每 5 秒刷新 · 服务器时间 {timestamp(inbox.serverTime)}</p>
    <div className="adm-list">
      {!inbox.requests.length && <p className="adm-empty">暂无待审或待领取的申请</p>}
      {inbox.requests.map(row => {
        const key = `${row.requestId}:${row.version}`;
        const open = selected === key;
        const pending = row.status === 'pending';
        return <div className="adm-row" key={key}>
          <div className="adm-grow adm-stack">
            <div className="adm-toolbar">
              <div className="adm-grow">
                <strong>{pending ? '待审批' : '已批准，待领取'} · <code>{row.code}</code></strong>
                <p>显示名：<bdi>{row.name}</bdi></p>
                <p>标识：<code>{row.slug}</code></p>
                <p className="adm-info">来源 IP：<code>{row.sourceIp}</code><br/>到期：{timestamp(row.expiresAt)}</p>
              </div>
              <button type="button" aria-expanded={open} onClick={() => { clearNotice(); select(open ? undefined : key); }}>
                {open ? '收起' : pending ? '审核' : '查看授权'}
              </button>
            </div>
            {open && <>
              <p className="adm-info">申请 ID：<code>{row.requestId}</code> · v{row.version}<br/>
                提交：{timestamp(row.createdAt)} · 图标：{row.icon} · 颜色：{row.color}</p>
              <Review row={row} projects={projects} change={change}/>
            </>}
          </div>
        </div>;
      })}
    </div>
    <ClaimLookup receipt={receipt}/>
  </div>;
}
