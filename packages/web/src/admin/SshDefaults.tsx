import { useState } from 'react';
import { Plus } from 'lucide-react';
import { sshDefault, type SshDefault, type SshState } from '@braidwall/shared';
import { Confirm } from './common.tsx';
import type { SshControls } from './SshCredentials.tsx';

function availableSites(state: SshState) {
  return state.hosts.filter(host => state.origins.includes(host.origin) && !state.defaults.some(rule => rule.origin === host.origin));
}

function Scope({ state, rule }: { state: SshState; rule: SshDefault }) {
  const key = state.keys.find(item => item.id === rule.keyId);
  return <div className="adm-grow">
    {rule.origin} · <strong>{key?.name ?? rule.keyId}</strong>
    <span className="adm-info">组织：{rule.organizations.join('、')}</span>
  </div>;
}

export function SshDefaults({ state, send, edit }: SshControls & { edit: (rule?: SshDefault) => void }) {
  const canAdd = state.keys.length > 0 && availableSites(state).length > 0;
  return <section className="adm-stack ssh-defaults">
    <div className="row"><h3>站点默认密钥</h3>
      <button type="button" className="subtle" disabled={!canAdd} onClick={() => edit()}><Plus size={15} aria-hidden/>新增规则</button>
    </div>
    <p className="adm-info">每站点一条规则，仅匹配所列组织的直接子仓库。组织名区分大小写，单仓库映射优先。
      {!canAdd && (!state.keys.length ? '请先生成密钥。' : !state.hosts.some(host => state.origins.includes(host.origin))
        ? '请先核对已批准站点的主机指纹。' : '已配置的站点可直接编辑。')}</p>
    {!!state.defaults.length && <div className="adm-list">
      {state.defaults.map(rule => {
        const approved = state.origins.includes(rule.origin);
        return <div key={rule.origin} className="ssh-row">
          <Scope state={state} rule={rule}/>
          {!approved && <span className="adm-info">站点未获批准</span>}
          <div className="ssh-links">
            <button type="button" disabled={!approved} onClick={() => edit(rule)}>编辑</button>
            <Confirm label="移除" title="移除站点默认密钥" onConfirm={() => send({ action: 'removeDefault',
              expectedVersion: state.version, origin: rule.origin })}>
              <Scope state={state} rule={rule}/>
              <p>这些组织的仓库将不再自动使用此密钥。密钥和单仓库映射会保留。</p>
            </Confirm>
          </div>
        </div>;
      })}
    </div>}
  </section>;
}

export function DefaultEditor({ state, send, rule }: SshControls & { rule?: SshDefault }) {
  const sites = rule ? [rule] : availableSites(state);
  const [origin, setOrigin] = useState(sites[0].origin);
  const [keyId, setKeyId] = useState(rule?.keyId ?? (state.keys.length === 1 ? state.keys[0].id : ''));
  const [text, setText] = useState(rule?.organizations.join('\n') ?? '');
  const organizations = text.trim().split(/[,，\n]/).map(name => name.trim());
  const input = sshDefault.safeParse({ origin, keyId, organizations });
  const invalidNames = !input.success && input.error.issues.some(issue => issue.path[0] === 'organizations');
  return <>
    <label>已信任的 SSH 站点<select disabled={!!rule} value={origin} onChange={e => setOrigin(e.target.value)}>
      {sites.map(site => <option key={site.origin} value={site.origin}>{site.origin}</option>)}
    </select></label>
    <label>默认密钥<select value={keyId} onChange={e => setKeyId(e.target.value)}>
      {!keyId && <option value="" disabled>请选择密钥</option>}
      {state.keys.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    <label>组织列表<textarea rows={3} required spellCheck={false} autoCapitalize="none" value={text}
      placeholder="每行一个组织，也可用逗号分隔" onChange={e => setText(e.target.value)}/></label>
    <p className="adm-info">填写 1–64 个组织名，区分大小写，不可重复或使用通配符。仅匹配「组织/仓库」。</p>
    {text && invalidNames && <p role="alert">请检查空项、重复项和数量。每项限 1–64 个英文字母、数字、下划线、短横线或点，点不能连续或位于首尾。</p>}
    <div className="adm-actions">
      <Confirm label="保存规则" title="确认站点默认密钥" danger={false} disabled={!input.success}
        onConfirm={() => { if (input.success) send({ action: 'setDefault', expectedVersion: state.version, ...input.data }); }}>
        {rule && <><p>原规则</p><Scope state={state} rule={rule}/><p>替换为</p></>}
        {input.success && <Scope state={state} rule={input.data}/>}
        <p>请确认这是专用只读机器人的密钥。所有项目均可在绑定上述组织的直接子仓库时使用它，已有单仓库映射仍优先。</p>
      </Confirm>
    </div>
  </>;
}
