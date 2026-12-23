import { useState } from 'react';
import type { SshHostKey, SshState } from '@braidwall/shared';
import { Confirm } from './common.tsx';
import type { SshControls } from './SshCredentials.tsx';

export function SshHosts({ state, check, onPolicy }: { state: SshState; check: (origin: string) => void; onPolicy: () => void }) {
  const next = state.origins.find(origin => !state.hosts.some(host => host.origin === origin)) ?? state.origins[0];
  return <section className="adm-stack">
    <div className="row"><h3>主机信任</h3>
      {next ? <button type="button" className="subtle" onClick={() => check(next)}>核对指纹</button>
        : <button type="button" className="subtle" onClick={onPolicy}>前往同步策略</button>}
    </div>
    {!next && <p className="adm-info">先在同步策略中添加 SSH 站点，如 <code>ssh://git.example.org:2222</code>。</p>}
    {next && !state.hosts.length && <p className="adm-info">尚未信任任何主机，请先取得并独立核对主机指纹。</p>}
    {!!state.hosts.length && <div className="adm-list">
      {state.hosts.map(host => <div key={host.origin} className="ssh-row">
        <span className="ssh-origin">{host.origin}</span>
        {state.origins.includes(host.origin) ? <span className="ssh-ok">已核对</span> : <span className="adm-info">站点未获批准</span>}
        {state.defaults.some(rule => rule.origin === host.origin) && <span className="adm-info">已设默认密钥</span>}
        <div className="ssh-links"><button type="button" onClick={() => check(host.origin)}>查看</button></div>
      </div>)}
    </div>}
  </section>;
}

function Fingerprint({ host }: { host: SshHostKey }) {
  return <div><span className="adm-info">{host.algorithm}</span><code>{host.fingerprint}</code></div>;
}

export function HostCheck({ state, send, initial }: SshControls & { initial: string }) {
  const [origin, setOrigin] = useState(initial);
  const [found, setFound] = useState<SshHostKey[]>();
  const trusted = state.hosts.find(host => host.origin === origin);
  const rule = state.defaults.find(item => item.origin === origin);
  const approved = state.origins.includes(origin);
  const target = { expectedVersion: state.version, origin };
  function discover() {
    setFound(undefined);
    send({ action: 'discover', ...target }, result => {
      if (result.kind === 'fingerprints' && result.origin === origin) setFound(result.fingerprints);
    });
  }
  return <>
    {approved ? <label>已批准的 SSH 站点<select value={origin} onChange={e => { setOrigin(e.target.value); setFound(undefined); }}>
      {state.origins.map(value => <option key={value} value={value}>{value}</option>)}
    </select></label> : <p>{origin} · 站点未获批准</p>}
    {trusted && <div className="adm-stack">
      <strong>已信任的主机指纹</strong>
      <Fingerprint host={trusted}/>
      {rule && <p className="adm-info">站点默认密钥：{state.keys.find(key => key.id === rule.keyId)?.name}。移除信任前，请先移除本站点的默认密钥规则。</p>}
      <div className="adm-actions">
        <Confirm label="移除信任" title="移除主机信任" disabled={!!rule} onConfirm={() => send({ action: 'forget', ...target })}>
          <p>{origin}</p><Fingerprint host={trusted}/><p>移除后需重新核对指纹才能再次信任此主机。</p>
        </Confirm>
      </div>
    </div>}
    {approved && <>
      <div className="adm-toolbar">
        <button type="button" onClick={discover}>{trusted ? '重新核对指纹' : found ? '重新获取指纹' : '获取指纹'}</button>
      </div>
      {found && <>
        {trusted ? found.some(host => host.fingerprint === trusted.fingerprint && host.algorithm === trusted.algorithm)
          ? <p className="ssh-ok" role="status">主机提供了已信任的指纹。</p>
          : <p className="adm-warning" role="alert">本次未找到已信任的指纹，原信任未变。请先向 Git 服务管理员独立核实更换原因和完整指纹。</p>
          : <p>请通过独立渠道向 Git 服务管理员核对算法和完整 SHA256 指纹。仅信任完全一致的一项。</p>}
        {found.map(host => <div className="ssh-fingerprint" key={host.fingerprint}>
          <Fingerprint host={host}/>
          {host.fingerprint !== trusted?.fingerprint && <Confirm label={trusted ? '替换为此指纹' : '信任此指纹'}
            title={trusted ? '确认更换主机指纹' : '确认已独立核对'} danger={!!trusted}
            onConfirm={() => send({ action: 'trust', ...target, fingerprint: host.fingerprint })}>
            <p>{origin}</p>
            {trusted && <><p>原指纹</p><Fingerprint host={trusted}/><p>替换后，该站点的默认密钥和单仓库映射将使用以下新指纹：</p></>}
            <Fingerprint host={host}/>
            <p>请确认已通过独立渠道核对以上主机、算法和完整指纹。未经核实请取消。</p>
          </Confirm>}
        </div>)}
      </>}
    </>}
  </>;
}
