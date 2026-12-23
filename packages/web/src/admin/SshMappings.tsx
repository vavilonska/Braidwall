import { useRef, useState } from 'react';
import { parseGitRemote, sshRemote, type Project, type SshBranches, type SshMapping } from '@braidwall/shared';
import { BindingDialog } from '../code/Binding.tsx';
import { Confirm, useAdmin } from './common.tsx';
import type { SshControls } from './SshCredentials.tsx';

interface Props extends SshControls {
  projects: Project[];
  draft: SshMapping;
  setDraft: (draft: SshMapping) => void;
  check: (origin: string) => void;
  onPolicy: () => void;
}
interface Test extends SshMapping { version: number; result: SshBranches }

function Branches({ result: { branches, truncated } }: { result: SshBranches }) {
  const [open, setOpen] = useState(false);
  const label = `可读取 · ${truncated ? '仅显示前 ' : ''}${branches.length} 个分支`;
  if (!truncated && branches.length <= 2 && branches.every(name => name.length <= 16)) {
    return <span className="ssh-ok" role="status">{label}{branches.length ? '：' + branches.join('、') : ''}</span>;
  }
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="ssh-ok">{label}</summary>
    {open && <pre className="adm-json" tabIndex={0}>{branches.join('\n')}</pre>}
  </details>;
}

export function SshMappings({ state, send, projects, draft, setDraft, check, onPolicy }: Props) {
  const { clearNotice } = useAdmin();
  const heading = useRef<HTMLHeadingElement>(null);
  const [tested, setTested] = useState<Test>();
  const [binding, setBinding] = useState<SshMapping>();
  const { projectId, remote } = draft;
  const keyId = draft.keyId || state.keys[0]?.id || '';
  const target = { projectId, remote, keyId };
  const project = projects.find(item => item.id === projectId);
  const validKey = state.keys.some(item => item.id === keyId);
  const parsed = remote && sshRemote.safeParse(remote);
  const origin = parsed && parsed.success && parsed.data === remote ? parseGitRemote(remote)?.origin : undefined;
  const approved = origin && state.origins.includes(origin);
  const trusted = approved && state.hosts.some(host => host.origin === origin);
  const existing = state.mappings.find(item => item.projectId === projectId && item.remote === remote);
  const canTest = !!project && validKey && trusted;
  const saved = canTest && existing?.keyId === keyId;
  const verified = canTest && tested?.version === state.version && tested.projectId === projectId &&
    tested.keyId === keyId && tested.remote === remote ? tested.result : undefined;
  const canSave = !!verified && existing?.keyId !== keyId;

  function change(next: SshMapping) {
    clearNotice();
    setTested(undefined);
    setBinding(undefined);
    setDraft(next);
  }
  function test() {
    if (!canTest) return;
    setTested(undefined);
    send({ action: 'test', expectedVersion: state.version, ...target }, result => {
      if (result.kind === 'branches') setTested({ ...target, version: state.version, result });
    });
  }
  function save() {
    if (!canSave) return;
    setTested(undefined);
    send({ action: 'map', expectedVersion: state.version, ...target }, result => {
      // The server retests the same target on save. Keep the branch suggestions for this mapping only.
      if (result.kind === 'state') setTested({ ...target, version: result.version, result: verified });
    });
  }
  return <>
    <section className="adm-stack">
      <h3 ref={heading} tabIndex={-1}>仓库凭据</h3>
      <div className="adm-grid">
        <label>项目<select value={project ? projectId : ''} onChange={e => change({ ...target, projectId: e.target.value })}>
          {!project && <option value="" disabled>{projects.length ? '请选择项目' : '暂无可用项目'}</option>}
          {projects.map(project => <option key={project.id} value={project.id}>{project.name} · {project.slug}</option>)}
        </select></label>
        <label>SSH 密钥<select value={validKey ? keyId : ''} onChange={e => change({ ...target, keyId: e.target.value })}>
          {!validKey && <option value="" disabled>{state.keys.length ? '请选择密钥' : '请先生成密钥'}</option>}
          {state.keys.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
      </div>
      <label>仓库地址<input className="ssh-remote" type="text" value={remote} spellCheck={false} autoCapitalize="none" autoComplete="off"
        placeholder="ssh://git@git.example.org:2222/team/notes.git" onChange={e => change({ ...target, remote: e.target.value })}/></label>
      {remote && (!origin ? <p role="alert">请填写完整 SSH 地址，如 ssh://git@host:2222/team/repo.git 或 git@host:team/repo.git，不含空格或凭据。</p>
        : !approved ? <div className="ssh-hint">{origin} 未获批准。<button type="button" onClick={onPolicy}>前往同步策略</button></div>
        : !trusted ? <div className="ssh-hint">{origin} 尚未信任。<button type="button" onClick={() => check(origin)}>核对指纹</button></div>
        : null)}
      <p className="adm-info">{saved ? '此映射已保存。继续绑定时需核对服务商和分支，不会替换已有绑定。'
        : existing && existing.keyId !== keyId ? '保存将替换此地址的原密钥，不会修改仓库绑定。'
        : '保存只授权所选项目使用此原文地址和密钥，不会绑定仓库。'}</p>
      <div className="ssh-test">
        {verified && <Branches result={verified}/>}
        <div className="adm-actions">
          <button type="button" className="subtle" disabled={!canTest} onClick={test}>测试连接</button>
          {saved ? <button type="button" className="primary" onClick={() => {
            clearNotice();
            setBinding(existing);
          }}>继续绑定仓库</button> : <button type="button" className="primary" disabled={!canSave} onClick={save}>保存映射</button>}
        </div>
      </div>
    </section>
    {binding && binding === existing && saved && project && <BindingDialog project={project}
      mapping={{ remote: binding.remote, tested: verified }} close={() => setBinding(undefined)}/>}
    {!!state.mappings.length && <section className="ssh-mappings">
      <h4>已有映射</h4>
      {state.mappings.map(item => {
        const project = projects.find(value => value.id === item.projectId);
        const name = state.keys.find(value => value.id === item.keyId)?.name;
        const caption = `${project ? project.name + ' · ' + project.slug : item.projectId} · ${name ?? item.keyId}`;
        return <div className="ssh-row" key={item.projectId + ':' + item.remote}>
          <div className="adm-grow">{caption}<code className="adm-info">{item.remote}</code></div>
          <div className="ssh-links">
            <button type="button" disabled={!project} onClick={() => {
              change(item);
              heading.current?.focus({ preventScroll: true });
              heading.current?.scrollIntoView({ block: 'start' });
            }}>编辑</button>
            <Confirm label="移除" title="移除凭据映射" onConfirm={() => send({ action: 'unmap', expectedVersion: state.version,
              projectId: item.projectId, remote: item.remote })}>
              <p>{caption}</p><code>{item.remote}</code><p>移除后，此项目将不能再通过该映射使用密钥。</p>
            </Confirm>
          </div>
        </div>;
      })}
    </section>}
  </>;
}
