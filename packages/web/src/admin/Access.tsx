import { useRef, useState } from 'react';
import { Copy, KeyRound } from 'lucide-react';
import type { Actor, Grant, Project } from '@braidwall/shared';
import { api } from '../api.ts';
import { Collection, Confirm, RemoteList, text, useAdmin } from './common.tsx';

const origins = { admin: '管理员', actor: '自主登记', key: 'Write Key 别名', snapshot: '快照历史署名' };

export function Actors() {
  const { run, refresh } = useAdmin();
  return <RemoteList<Actor> path="/actors">{(rows, update) =>
    <Collection rows={rows} id={a => a.id} name={a => a.name} color={a => a.color}
      search={a => `${a.name} ${a.slug} ${a.id}`} info={a => <>{origins[a.origin]} · {a.slug}{a.revoked && ' · 已吊销'}</>}
      editor={(actor, back) => {
        if (!actor) return null;
        const editable = !actor.revoked && (actor.origin === 'actor' || actor.origin === 'key');
        const save = (value: Pick<Actor, 'name' | 'color'> | { revoked: true }) => {
          run(async () => {
            const result = await api<Actor>(`/actors/${actor.id}`, 'PATCH', {
              expectedName: actor.name, expectedColor: actor.color, ...value,
            });
            update(rows.map(a => a.id === result.id ? result : a));
            back(); refresh();
          }, 'revoked' in value ? '署名已吊销' : '署名已保存');
        };
        return <form className="adm-stack" onSubmit={e => {
          e.preventDefault();
          const data = new FormData(e.currentTarget);
          save({ name: text(data, 'name'), color: text(data, 'color') });
        }}>
          <p className="adm-info">{origins[actor.origin]} · <code>{actor.slug}</code><br/>ID：<code>{actor.id}</code></p>
          <fieldset className="adm-grid" disabled={!editable}>
            <label>显示名<input required name="name" maxLength={80} defaultValue={actor.name}/></label>
            <label>署名颜色<input type="color" name="color" defaultValue={actor.color}/></label>
          </fieldset>
          {editable ? <div className="adm-actions">
            <Confirm title={actor.name} label="吊销署名" onConfirm={() => save({ revoked: true })}>
              此身份将不能再用于写入，历史记录保留。此操作无法撤销。
              {actor.origin === 'key' && '如需停用整个 Write Key，请在「授权」中吊销密钥。'}
            </Confirm>
            <button className="primary" type="submit">保存署名</button>
          </div> : <p className="adm-info">{actor.revoked ? '已吊销，无法恢复。' : '此来源仅供查看。'}</p>}
        </form>;
      }}/>
  }</RemoteList>;
}

const kinds = { join: 'Join Token', write_key: 'Write Key', tv: 'TV 配对' };
const lifetimes = { join: 86400, write_key: 31536000, tv: 600 };
type Issued = { kind: Grant['kind']; secret: string; publicUrl: string; projectId: string; id: string };

function CopyField({ label, value, rows }: { label: string; value: string; rows: number }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState('');
  return <div className="adm-stack">
    <label>{label}<textarea ref={field} readOnly spellCheck={false} rows={rows} value={value}
      autoComplete="off" onFocus={e => e.currentTarget.select()}/></label>
    <div className="adm-toolbar">
      <button type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setFeedback('已复制');
        } catch {
          field.current?.focus(); field.current?.select(); setFeedback('请手动复制所选内容');
        }
      }}><Copy size={15}/>复制{label}</button>
      <span className="adm-info" role="status">{feedback}</span>
    </div>
  </div>;
}

function Receipt({ issue, close }: { issue: Issued; close: () => void }) {
  const { kind, secret, publicUrl, projectId } = issue;
  const guide = kind === 'join' ? [
    `下载 ${publicUrl}/agent-kit/braidwall.mjs 和 ${publicUrl}/agent-kit/SKILL.md`,
    '使用 Node.js 24 或更高版本。为每个 Agent 替换独立的 profile、slug 和显示名。',
    `node braidwall.mjs enroll --url ${publicUrl} --profile my-agent --slug my-agent --name "My Agent"`,
    '按提示在隐藏输入中粘贴 Join Token，不要写入命令、仓库或聊天记录。',
    `node braidwall.mjs --profile my-agent --project ${projectId} project board`,
  ].join('\n') : kind === 'write_key' ? [
    `API：${publicUrl}/api/v1/projects/${projectId}`,
    '通过安全的环境变量读取密钥，使用 Authorization: Bearer <密钥>。',
    '请求头 X-Braidwall-Actor 必须填写 ASCII 标识，如 build-bot。写入时可在 JSON 的 displayName 字段设置中文显示名。',
    '密钥下的别名与已登记署名相互独立。不要把密钥写入仓库或日志。',
  ].join('\n') : '在目标副屏的独立浏览器中打开配对链接，确认站点后点击「配对此设备」。链接只能兑换一次，请勿公开。配对后的设备可持续只读查看，管理员可在「授权」中吊销。';
  return <div className="adm-stack adm-receipt">
    <h3>{kinds[kind]} 已签发</h3>
    <p className="adm-info">授权 ID：<code>{issue.id}</code></p>
    <p>仅显示这一次。切换栏目或关闭后不能再次查看。请通过安全渠道单独传递凭据。</p>
    <CopyField label={kind === 'tv' ? '配对链接' : kinds[kind]} value={secret} rows={3}/>
    <CopyField label="接入指引（不含凭据）" value={guide} rows={kind === 'tv' ? 4 : 8}/>
    <button type="button" className="primary" onClick={close}>已保存，隐藏凭据</button>
  </div>;
}

function IssueForm({ projects, current, onIssued }: {
  projects: Project[]; current?: string; onIssued: (grant: Grant, issue: Issued) => void;
}) {
  const { run } = useAdmin();
  const [kind, setKind] = useState<Grant['kind']>('join');
  const [unlimited, setUnlimited] = useState(false);
  const available = projects.filter(p => !p.archived);
  if (!available.length) return <p className="adm-empty">创建或恢复项目后才可签发授权。</p>;
  return <form className="adm-stack" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const ids = data.getAll('projects').map(String);
    run(async () => {
      if (!ids.length) throw new Error('请至少选择一个授权项目。');
      const { token, url, publicUrl, ...grant } = await api<Grant & { token: string; url?: string; publicUrl: string }>('/tokens', 'POST', {
        kind, projects: ids, ttlSec: Number(data.get('ttlSec')),
        ...(kind === 'join' && { maxUses: unlimited ? null : Number(data.get('maxUses')) }),
      });
      onIssued(grant, { kind, secret: kind === 'tv' ? url! : token, publicUrl, projectId: ids[0]!, id: grant.id });
    });
  }}>
    <div className="adm-toolbar">
      {(Object.keys(kinds) as Grant['kind'][]).map(key => <button key={key} type="button" aria-pressed={kind === key}
        onClick={() => { setKind(key); setUnlimited(false); }}>{kinds[key]}</button>)}
    </div>
    <p className="adm-info">{kind === 'join' ? '授权 Agent 自行登记新署名，不能认领已有署名。'
      : kind === 'write_key' ? '适合脚本和定时任务。持有密钥的客户端能以自报别名写入指定项目。'
      : '一次性只读配对。有效期仅限制首次兑换，配对后会话最长保留 365 天。'}</p>
    <fieldset className="adm-stack">
      <legend>授权项目</legend>
      <div className="adm-options">{available.map(p => <label className="adm-check" key={p.id}>
        <input type="checkbox" name="projects" value={p.id} defaultChecked={p.id === current}/>{p.name} · {p.slug}
      </label>)}</div>
    </fieldset>
    <div className="adm-grid">
      <label>有效期（秒）<input key={kind} type="number" name="ttlSec" required min={1}
        max={kind === 'tv' ? 86400 : 31536000} defaultValue={lifetimes[kind]}/></label>
      {kind === 'join' && <label>最多登记次数<input type="number" name="maxUses" min={1} max={1000000} defaultValue={1} required disabled={unlimited}/></label>}
    </div>
    {kind === 'join' && <label className="adm-check"><input type="checkbox" checked={unlimited} onChange={e => setUnlimited(e.target.checked)}/>不限制登记次数</label>}
    <button className="primary" type="submit"><KeyRound size={16}/>签发{kinds[kind]}</button>
    {kind !== 'tv' && <div className="adm-toolbar">
      <a href="/agent-kit/braidwall.mjs" download>下载 CLI</a><a href="/agent-kit/SKILL.md" download>下载 SKILL.md</a><a href="/agent-kit/SHA256SUMS" download>校验清单</a>
    </div>}
  </form>;
}

export function Grants({ projects, current }: { projects: Project[]; current?: string }) {
  const { run } = useAdmin();
  const [issue, setIssue] = useState<Issued>();
  const names = new Map(projects.map(p => [p.id, p.name]));
  return <RemoteList<Grant> path="/tokens">{(rows, update) => <div className="adm-stack">
    {issue ? <Receipt issue={issue} close={() => setIssue(undefined)}/>
      : <IssueForm projects={projects} current={current} onIssued={(grant, receipt) => { update([grant, ...rows]); setIssue(receipt); }}/>}
    <h3>授权记录 · {rows.length}</h3>
    <div className="adm-list">
      {rows.map(grant => {
        const state = grant.revoked ? '已吊销' : grant.kind === 'tv' && grant.usesCount ? '已配对'
          : grant.expiresAt <= Date.now() ? '已过期' : grant.maxUses !== null && grant.usesCount >= grant.maxUses ? '已用尽' : '可用';
        return <div className="adm-row" key={grant.id}>
          <div className="adm-grow">
            <strong>{kinds[grant.kind]} · {state}</strong>
            <p>{grant.projects.map(id => names.get(id) ?? id).join('、')}</p>
            <p className="adm-info">{grant.kind === 'tv' ? '票据' : '凭据'}到期：{new Date(grant.expiresAt).toLocaleString()}
              {grant.kind === 'join' && ` · 已登记 ${grant.usesCount} / ${grant.maxUses ?? '不限'}`}</p>
            <code className="adm-info">{grant.id}</code>
          </div>
          {!grant.revoked && <Confirm label="吊销" title={`吊销 ${kinds[grant.kind]}`} onConfirm={() => run(async () => {
            await api(`/tokens/${grant.id}`, 'DELETE', {});
            update(rows.map(g => g.id === grant.id ? { ...g, revoked: true } : g));
            if (issue?.id === grant.id) setIssue(undefined);
          }, '授权已吊销')}>
            <p>授权 ID：<code>{grant.id}</code></p>
            {grant.kind === 'tv' ? '已配对的副屏会立即断开，未兑换的链接也将失效。' : grant.kind === 'join' ? '此凭据将不能再登记新署名。' : '使用该密钥的所有别名都将失去访问权限。'}
          </Confirm>}
        </div>;
      })}
    </div>
  </div>}</RemoteList>;
}

export function Password() {
  const { run } = useAdmin();
  const [role, setRole] = useState<'admin' | 'viewer'>('viewer');
  return <form className="adm-stack" key={role} onSubmit={e => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const password = text(data, 'password');
    run(async () => {
      if (password !== text(data, 'repeat')) throw new Error('两次输入的密码不一致。');
      await api('/auth/password', 'POST', { role, password });
      form.reset();
      if (role === 'admin') window.location.reload();
    }, '密码已修改');
  }}>
    <label>账户<select value={role} onChange={e => setRole(e.target.value as 'admin' | 'viewer')}>
      <option value="viewer">只读访客</option><option value="admin">管理员</option>
    </select></label>
    <label>新密码<input type="password" name="password" autoComplete="new-password" required minLength={8} maxLength={256}/></label>
    <label>确认新密码<input type="password" name="repeat" autoComplete="new-password" required minLength={8} maxLength={256}/></label>
    <p className="adm-info">{role === 'admin' ? '修改后所有管理员会话将失效，包括当前会话。请使用新密码重新登录。' : '修改后所有只读访客会话将失效。'}</p>
    <button type="submit" className="primary">修改{role === 'admin' ? '管理员' : '访客'}密码</button>
  </form>;
}
