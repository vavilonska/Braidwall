import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Copy, Plus } from 'lucide-react';
import { sshAction, type SshMaterial, type SshState } from '@braidwall/shared';
import { Confirm } from './common.tsx';
import type { SshControls } from './SshCredentials.tsx';

type Key = SshState['keys'][number];
type KeyActions = SshControls & { view: (id: string, manual?: boolean) => void; generate: () => void };

export function SshKeys({ state, send, view, generate }: KeyActions) {
  const [copied, setCopied] = useState('');
  const counts = new Map<string, number>();
  for (const { keyId } of state.mappings) counts.set(keyId, (counts.get(keyId) ?? 0) + 1);
  const organizations = new Map<string, number>();
  const machines = new Map<string, number>();
  for (const { keyId, scope } of state.defaults) {
    const sites = scope === 'machine' ? machines : organizations;
    sites.set(keyId, (sites.get(keyId) ?? 0) + 1);
  }
  return <section className="adm-stack">
    <div className="row"><h3>SSH 密钥</h3>
      <button type="button" className="subtle" onClick={generate}><Plus size={15} aria-hidden/>生成密钥</button>
    </div>
    {state.keys.length ? <div className="adm-list">
      {state.keys.map(item => <div className="ssh-row" key={item.id}>
        <button type="button" className="ssh-name" onClick={() => view(item.id)} aria-label={'查看公钥：' + item.name}>
          <strong>{item.name}</strong><ChevronRight size={14} aria-hidden/>
        </button>
        <span className="adm-info">ED25519 · {counts.get(item.id) ?? 0} 条映射
          {organizations.has(item.id) && ` · 只读机器人 ${organizations.get(item.id)} 站`}
          {machines.has(item.id) && ` · 机器密钥 ${machines.get(item.id)} 站`}</span>
        <div className="ssh-links">
          <button type="button" aria-live="polite" onBlur={() => setCopied('')} onClick={async () => {
            try {
              await navigator.clipboard.writeText(item.active.publicKey);
              setCopied(item.active.publicKey);
            } catch { view(item.id, true); }
          }}>{copied === item.active.publicKey ? '已复制' : item.pending ? '复制原公钥' : '复制公钥'}</button>
          {item.pending ? <button type="button" onClick={() => view(item.id)}>继续轮换</button>
            : <button type="button" onClick={() => send({ action: 'prepareRotation', expectedVersion: state.version, keyId: item.id })}>轮换</button>}
        </div>
      </div>)}
    </div> : <p className="adm-info">生成 Ed25519 密钥后，将公钥添加到 Git 服务并授予仓库读取权限。</p>}
  </section>;
}

export function GenerateKey({ state, send }: SshControls) {
  const [name, setName] = useState('');
  const input = sshAction.safeParse({ action: 'generate', expectedVersion: state.version, name });
  return <form className="adm-stack" onSubmit={e => { e.preventDefault(); if (input.success) send(input.data); }}>
    <label>密钥名称<input required maxLength={64} autoComplete="off" value={name} onChange={e => setName(e.target.value)} placeholder="笔记部署密钥"/></label>
    {name && !input.success && <p role="alert">请以字母、汉字或数字开头，可包含空格、点、下划线和短横线。</p>}
    <p className="adm-info">索引器生成 Ed25519 密钥，私钥不离开服务器。</p>
    <div className="adm-actions"><button className="primary" type="submit" disabled={!input.success}>生成密钥</button></div>
  </form>;
}

function PublicKey({ label, material, manual }: { label: string; material: SshMaterial; manual?: boolean }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [feedback, setFeedback] = useState('');
  function select() {
    field.current?.focus();
    field.current?.select();
    setFeedback('请手动复制所选内容');
  }
  useEffect(() => { if (manual) select(); }, [manual]);
  return <div className="adm-stack">
    <label>{label}<textarea ref={field} readOnly rows={3} spellCheck={false} value={material.publicKey}
      onFocus={e => e.currentTarget.select()}/></label>
    <code>{material.fingerprint}</code>
    <div className="adm-toolbar">
      <button type="button" onClick={async () => {
        try { await navigator.clipboard.writeText(material.publicKey); setFeedback('已复制'); }
        catch { select(); }
      }}><Copy size={15} aria-hidden/>复制{label}</button>
      <span className="adm-info" role="status">{feedback}</span>
    </div>
  </div>;
}

export function KeyDetails({ state, send, item, manual }: SshControls & { item: Key; manual?: boolean }) {
  const count = state.mappings.filter(entry => entry.keyId === item.id).length;
  const defaults = state.defaults.filter(entry => entry.keyId === item.id);
  const target = { expectedVersion: state.version, keyId: item.id };
  const sites = defaults.map(rule => <p key={rule.origin}>{rule.origin} · {rule.scope === 'machine'
    ? '机器密钥 · 个人 Git 账号' : `只读机器人 · 组织：${rule.organizations.join('、')}`}</p>);
  return <>
    {!!defaults.length && <div className="adm-info">以下站点使用此默认密钥，删除密钥前请先更改或移除规则：
      {sites}
    </div>}
    {item.pending && <>
      <p>请先把候选公钥添加到 Git 服务，保留原公钥。{count > 0 && `索引器会验证全部 ${count} 条单仓库映射。`}</p>
      {!!defaults.length && <p>以上站点的默认密钥将一并轮换。对于默认规则，索引器只验证已绑定且依赖此密钥的仓库，不会遍历账号可读的全部仓库。</p>}
      <PublicKey label="候选公钥" material={item.pending}/>
      <div className="adm-actions">
        <Confirm label="取消轮换" title="放弃候选密钥" onConfirm={() => send({ action: 'cancelRotation', ...target })}>
          仅删除「{item.name}」的候选密钥。原密钥仍可用，请从 Git 服务移除已添加的候选公钥。
        </Confirm>
        <Confirm label="验证并启用" title="启用候选密钥" danger={false} onConfirm={() => send({ action: 'activateRotation', ...target })}>
          <p>确认已在 Git 服务中添加「{item.name}」的候选公钥：</p><code>{item.pending.fingerprint}</code>
          <p>{count || defaults.length ? '有待验证的仓库时，全部通过才会切换。' : '没有待验证的仓库。'}启用成功后原密钥将失效。</p>
          {!!defaults.length && <><p>以下站点的默认密钥将一并轮换。请确认候选公钥已添加到对应账号，并能读取所需仓库。</p>{sites}</>}
        </Confirm>
      </div>
    </>}
    <PublicKey label={item.pending ? '原公钥' : '公钥'} material={item.active} manual={manual}/>
    {!item.pending && <p className="adm-info">请将公钥添加到 Git 服务并授予仓库读取权限。</p>}
    {!count && !defaults.length && !item.pending && <div className="adm-actions">
      <Confirm label="删除密钥" title="删除未使用的密钥" onConfirm={() => send({ action: 'deleteKey', ...target })}>
        「{item.name}」既未用于单仓库映射，也不是站点默认密钥。删除后无法恢复，请同时从 Git 服务移除对应公钥。
      </Confirm>
    </div>}
  </>;
}
