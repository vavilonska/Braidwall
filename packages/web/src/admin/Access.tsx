import { useRef, useState } from 'react';
import { Copy, KeyRound } from 'lucide-react';
import type { Grant, ManagedActor, Project } from '@braidwall/shared';
import { api, ApiError } from '../api.ts';
import { PasswordField } from '../controls.tsx';
import { Icons, Palette } from './Fields.tsx';
import { Collection, Confirm, RemoteList, text, useAdmin } from './common.tsx';

const origins = { admin: '管理员', actor: '自主登记', key: 'Write Key 别名', snapshot: '快照历史署名' };

type Permissions = Pick<ManagedActor, 'allProjects' | 'canCreateProjects'>;
export const noPermissions: Permissions = { allProjects: false, canCreateProjects: false };

export function ProjectFields({ projects, current, assigned, permissions, onChange }: {
  projects: Project[]; current?: string; assigned?: string[]; permissions: Permissions;
  onChange?: (value: Permissions) => void;
}) {
  const { allProjects, canCreateProjects } = permissions;
  const existing = new Set(assigned);
  const options = new Map<string, string>();
  for (const p of projects) {
    if (!p.archived || existing.has(p.id)) options.set(p.id, `${p.name} · ${p.slug}${p.archived ? '（已归档）' : ''}`);
  }
  // A new binding can arrive before the next project list refresh.
  for (const id of existing) if (!options.has(id)) options.set(id, `${id}（不在当前列表）`);
  return <fieldset className="adm-stack">
    <legend>授权项目</legend>
    {onChange && <p className="adm-info">登记署名可查看授权项目的代码图谱和源码，并同步索引。</p>}
    {onChange && <label className="adm-check">
      <input type="checkbox" name="allProjects" checked={allProjects}
        onChange={e => onChange({ allProjects: e.target.checked, canCreateProjects })}/>全部项目（含未来项目）
    </label>}
    <fieldset disabled={allProjects} hidden={allProjects}>
      {options.size > 0 && <div className="adm-options">{Array.from(options, ([id, label]) =>
        <label className="adm-check" key={id}>
          <input type="checkbox" name="projects" value={id} defaultChecked={existing.has(id) || id === current}/>{label}
        </label>)}</div>}
      {assigned ? <p className="adm-info">不勾选任何项目将清空项目授权。</p>
        : !options.size && <p className="adm-info">{onChange ? '暂无可选项目，可勾选「全部项目」授权。' : '请先创建或恢复项目。'}</p>}
    </fieldset>
    {assigned && allProjects && <p className="adm-info">保存后将清除原有的逐项授权，改回指定项目时需重新选择。</p>}
    {onChange && <label className="adm-check">
      <input type="checkbox" name="canCreateProjects" checked={canCreateProjects}
        onChange={e => onChange({ allProjects, canCreateProjects: e.target.checked })}/>允许创建项目（与项目范围独立）
    </label>}
    {onChange && allProjects && canCreateProjects && <p className="adm-info">
      两项权限同时启用时，登记署名可为尚未绑定的项目直接绑定仓库。只有管理员可以换绑或解绑。
    </p>}
  </fieldset>;
}

function ActorIcon({ initial }: { initial: ManagedActor['icon'] }) {
  const [icon, setIcon] = useState(initial);
  return <Icons label="署名图标" value={icon} set={setIcon}/>;
}

function ActorProjects({ actor, projects }: { actor: ManagedActor; projects: Project[] }) {
  const [permissions, setPermissions] = useState<Permissions>(actor);
  return <ProjectFields projects={projects} assigned={actor.projects} permissions={permissions} onChange={setPermissions}/>;
}

export function scope(data: FormData) {
  const allProjects = data.has('allProjects');
  const projects = allProjects ? [] : data.getAll('projects').map(String);
  if (projects.length > 512) throw new Error('最多可指定 512 个项目。');
  return { allProjects, projects, canCreateProjects: data.has('canCreateProjects') };
}

export function Actors({ projects }: { projects: Project[] }) {
  const { run, refresh } = useAdmin();
  return <RemoteList<ManagedActor> path="/actors">{(rows, update) =>
    <Collection rows={rows} id={a => a.id} name={a => a.name} color={a => a.color} version={a => a.profileVersion}
      search={a => `${a.name} ${a.slug} ${a.id}`} info={a => <>{origins[a.origin]} · {a.slug}{a.revoked && ' · 已吊销'}</>}
      editor={(actor, back) => {
        if (!actor) return null;
        const editable = !actor.revoked && (actor.origin === 'actor' || actor.origin === 'key');
        const save = (change: FormData | 'revoke') => {
          run(async () => {
            const color = change !== 'revoke' && text(change, 'color');
            const value = change === 'revoke' ? { revoked: true } : {
              name: text(change, 'name'), icon: text(change, 'icon'),
              ...(color !== actor.color.toLowerCase() && { color }),
              ...(actor.origin === 'actor' && scope(change)),
            };
            let result: ManagedActor;
            try {
              result = await api<ManagedActor>(`/actors/${actor.id}`, 'PATCH', {
                expectedVersion: actor.profileVersion, ...value,
              });
            } catch (error) {
              if (!(error instanceof ApiError) || error.status !== 409) throw error;
              refresh();
              update(await api<ManagedActor[]>('/actors'));
              throw new Error('署名已变更，本次修改未保存。请核对草稿，载入新版本后再合并修改。');
            }
            update(rows.map(a => a.id === result.id ? result : a));
            back(); refresh();
          }, change === 'revoke' ? '署名已吊销' : '署名已保存');
        };
        return <form className="adm-stack" onSubmit={e => {
          e.preventDefault();
          save(new FormData(e.currentTarget));
        }}>
          <p className="adm-info">{origins[actor.origin]} · <code>{actor.slug}</code> · 档案版本 v{actor.profileVersion}<br/>ID：<code>{actor.id}</code></p>
          <fieldset className="adm-stack" disabled={!editable}>
            <label>显示名<input required name="name" maxLength={80} defaultValue={actor.name}/></label>
            <Palette initial={actor.color} name="署名颜色"/>
            {editable && <ActorIcon initial={actor.icon}/>}
          </fieldset>
          {actor.origin === 'actor' && <fieldset disabled={!editable}><ActorProjects actor={actor} projects={projects}/></fieldset>}
          {editable ? <div className="adm-actions">
            <Confirm title={actor.name} label="吊销署名" onConfirm={() => save('revoke')}>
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
type Issued = { grant: Grant; secret: string; publicUrl: string };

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
  const { grant, secret, publicUrl } = issue;
  const { kind, projects, canCreateProjects } = grant;
  const projectId = projects[0];
  const guide = kind === 'join' ? [
    `下载 ${publicUrl}/agent-kit/braidwall.mjs 和 ${publicUrl}/agent-kit/SKILL.md`,
    '使用 Node.js 24 或更高版本。为每个 Agent 替换独立的 profile、slug 和显示名。',
    `node braidwall.mjs enroll --url ${publicUrl} --profile my-agent --slug my-agent --name "My Agent"`,
    '按提示在隐藏输入中粘贴 Join Token，不要写入命令、仓库或聊天记录。',
    'node braidwall.mjs whoami --profile my-agent',
    'node braidwall.mjs project list --profile my-agent',
    ...(canCreateProjects ? [
      '如需创建项目，请替换 SLUG、NAME 和唯一的 KEY，仅在重试同一请求时复用 KEY。',
      'node braidwall.mjs project create --profile my-agent --slug SLUG --name "NAME" --idempotency-key KEY',
    ] : []),
    ...(projectId ? [`node braidwall.mjs --profile my-agent --project ${projectId} project board`]
      : ['列表为空时请等待项目可用。查看看板时，用 --project 显式指定列表中的项目 ID。']),
  ].join('\n') : kind === 'write_key' ? [
    `API：${publicUrl}/api/v1/projects/${projectId}`,
    '通过安全的环境变量读取密钥，使用 Authorization: Bearer <密钥>。',
    '请求头 X-Braidwall-Actor 必须填写 ASCII 标识，如 build-bot。写入时可在 JSON 的 displayName 字段设置中文显示名。',
    '密钥下的别名与已登记署名相互独立。不要把密钥写入仓库或日志。',
  ].join('\n') : '在目标副屏的独立浏览器中打开配对链接，确认站点后点击「配对此设备」。链接只能兑换一次，请勿公开。配对后的设备可持续只读查看，管理员可在「授权」中吊销。';
  return <div className="adm-stack adm-receipt">
    <h3>{kinds[kind]} 已签发</h3>
    <p className="adm-info">授权 ID：<code>{grant.id}</code></p>
    <p>仅显示这一次。切换栏目或关闭后不能再次查看。请通过安全渠道单独传递凭据。</p>
    <CopyField label={kind === 'tv' ? '配对链接' : kinds[kind]} value={secret} rows={3}/>
    <CopyField label="接入指引（不含凭据）" value={guide} rows={kind === 'tv' ? 4 : 8}/>
    <button type="button" className="primary" onClick={close}>已保存，隐藏凭据</button>
  </div>;
}

function IssueForm({ projects, current, onIssued }: {
  projects: Project[]; current?: string; onIssued: (issue: Issued) => void;
}) {
  const { run, clearNotice } = useAdmin();
  const [kind, setKind] = useState<Grant['kind']>('join');
  const [unlimited, setUnlimited] = useState(false);
  const [permissions, setPermissions] = useState(noPermissions);
  const singleUse = permissions.allProjects || permissions.canCreateProjects;
  const canIssue = permissions.allProjects || projects.some(p => !p.archived);
  return <form className="adm-stack" onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const ttlSec = Number(data.get('ttlSec'));
    run(async () => {
      const access = scope(data);
      if (!access.allProjects && !access.projects.length) throw new Error('请至少选择一个授权项目。');
      const { token, url, publicUrl, ...grant } = await api<Grant & { token: string; url?: string; publicUrl: string }>('/tokens', 'POST', {
        kind, ttlSec, ...(kind === 'join' ? {
          ...access, maxUses: singleUse ? 1 : unlimited ? null : Number(data.get('maxUses')),
        } : { projects: access.projects }),
      });
      onIssued({ grant, secret: kind === 'tv' ? url! : token, publicUrl });
    });
  }}>
    <div className="adm-toolbar adm-kind" role="group" aria-label="授权类型">
      {(Object.keys(kinds) as Grant['kind'][]).map(key => <button key={key} type="button" aria-pressed={kind === key}
        onClick={() => {
          if (kind === key) return;
          clearNotice(); setKind(key); setUnlimited(false); setPermissions(noPermissions);
        }}>{kinds[key]}</button>)}
    </div>
    <p className="adm-info">{kind === 'join' ? '授权 Agent 自行登记新署名，不能认领已有署名。'
      : kind === 'write_key' ? '适合脚本和定时任务。持有密钥的客户端能以自报别名写入指定项目。'
      : '一次性只读配对。有效期仅限制首次兑换，配对后会话最长保留 365 天。'}</p>
    <ProjectFields key={kind} projects={projects} current={current} permissions={permissions}
      onChange={kind === 'join' ? value => {
        setPermissions(value);
        if (value.allProjects || value.canCreateProjects) setUnlimited(false);
      } : undefined}/>
    <div className="adm-grid">
      <label>有效期（秒）<input key={kind} type="number" name="ttlSec" required min={1}
        max={kind === 'tv' ? 86400 : 31536000} defaultValue={lifetimes[kind]}/></label>
      {kind === 'join' && <label>最多登记次数<input key={String(singleUse)} type="number" name="maxUses" min={1} max={1000000} defaultValue={1} required disabled={singleUse || unlimited}/></label>}
    </div>
    {kind === 'join' && (singleUse ? <p className="adm-info">授权全部项目或允许创建项目时，只能登记一次。</p>
      : <label className="adm-check"><input type="checkbox" checked={unlimited} onChange={e => setUnlimited(e.target.checked)}/>不限制登记次数</label>)}
    <button className="primary" type="submit" disabled={!canIssue}><KeyRound size={16}/>签发{kinds[kind]}</button>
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
      : <IssueForm projects={projects} current={current} onIssued={receipt => { update([receipt.grant, ...rows]); setIssue(receipt); }}/>}
    <h3>授权记录 · {rows.length}</h3>
    <div className="adm-list">
      {rows.map(grant => {
        const state = grant.revoked ? '已吊销' : grant.kind === 'tv' && grant.usesCount ? '已兑换'
          : grant.expiresAt <= Date.now() ? '已过期' : grant.maxUses !== null && grant.usesCount >= grant.maxUses ? '已用尽' : '可用';
        return <div className="adm-row" key={grant.id}>
          <div className="adm-grow">
            <strong>{kinds[grant.kind]} · {state}</strong>
            <p>{grant.allProjects ? '全部项目（含未来项目）' : grant.projects.map(id => names.get(id) ?? id).join('、')}
              {grant.canCreateProjects && ' · 允许创建项目'}</p>
            <p className="adm-info">{grant.kind === 'tv' ? '票据' : '凭据'}到期：{new Date(grant.expiresAt).toLocaleString()}
              {grant.kind === 'join' && ` · 已登记 ${grant.usesCount} / ${grant.maxUses ?? '不限'}`}</p>
            {grant.kind === 'tv' && !!grant.usesCount && !grant.revoked && <p className="adm-info">兑换记录不代表设备仍在线。</p>}
            <code className="adm-info">{grant.id}</code>
          </div>
          {!grant.revoked && <Confirm label="吊销" title={`吊销 ${kinds[grant.kind]}`} onConfirm={() => run(async () => {
            await api(`/tokens/${grant.id}`, 'DELETE', {});
            update(rows.map(g => g.id === grant.id ? { ...g, revoked: true } : g));
            if (issue?.grant.id === grant.id) setIssue(undefined);
          }, '授权已吊销')}>
            <p>授权 ID：<code>{grant.id}</code></p>
            {grant.kind === 'tv' ? '此票据及其已兑换的副屏会话将立即失效。' : grant.kind === 'join' ? '此凭据将不能再登记新署名，不影响已登记的署名。' : '使用该密钥的所有别名都将失去访问权限。'}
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
    <h3>修改登录口令</h3>
    <div className="adm-toolbar adm-kind" role="group" aria-label="账户">
      <button type="button" aria-pressed={role === 'viewer'} onClick={() => setRole('viewer')}>只读访客</button>
      <button type="button" aria-pressed={role === 'admin'} onClick={() => setRole('admin')}>管理员</button>
    </div>
    <input type="hidden" name="username" autoComplete="username" value={role}/>
    <PasswordField label="新密码" name="password" autoComplete="new-password" required minLength={8} maxLength={256}/>
    <PasswordField label="确认新密码" name="repeat" autoComplete="new-password" required minLength={8} maxLength={256}/>
    <p className="adm-info">{role === 'admin' ? '修改后所有管理员会话将失效，包括当前会话。请使用新密码重新登录。'
      : '修改后所有访客会话将失效。尚未保存站点访问策略时，首次设置口令会启用访客登录。已在「站点访问」停用的登录不会自动恢复。'}</p>
    <button type="submit" className="primary">修改{role === 'admin' ? '管理员' : '访客'}密码</button>
  </form>;
}
