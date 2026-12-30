import { useRef, useState } from 'react';
import { matchSshDefault, parseGitRemote, sshRemote, type Project, type SshBranches, type SshMapping } from '@braidwall/shared';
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

function Branches({ result: { branches, truncated, defaultBranch } }: { result: SshBranches }) {
  const [open, setOpen] = useState(false);
  const label = `可读取 · ${truncated ? '仅显示前 ' : ''}${branches.length} 个分支`;
  const head = defaultBranch ? ` · 默认分支：${defaultBranch}` : '';
  if (!truncated && branches.length <= 2 && branches.every(name => name.length <= 16)) {
    return <span className="ssh-ok" role="status">{label}{branches.length ? '：' + branches.join('、') : ''}{head}</span>;
  }
  return <details onToggle={e => setOpen(e.currentTarget.open)}>
    <summary className="ssh-ok">{label}{head}</summary>
    {open && <pre className="adm-json" tabIndex={0}>{branches.join('\n')}</pre>}
  </details>;
}

export function SshMappings({ state, send, projects, draft, setDraft, check, onPolicy }: Props) {
  const { clearNotice } = useAdmin();
  const heading = useRef<HTMLHeadingElement>(null);
  const [tested, setTested] = useState<Test>();
  const [bindingVersion, setBindingVersion] = useState<number>();
  const [manual, setManual] = useState<{ version: number; keyId: string }>();
  const { projectId, remote } = draft;
  const project = projects.find(item => item.id === projectId);
  const parsed = remote && sshRemote.safeParse(remote);
  const origin = parsed && parsed.success && parsed.data === remote ? parseGitRemote(remote)?.origin : undefined;
  const approved = origin && state.origins.includes(origin);
  const trusted = approved && state.hosts.some(host => host.origin === origin);
  const existing = state.mappings.find(item => item.projectId === projectId && item.remote === remote);
  const matched = !existing && trusted ? matchSshDefault(state.defaults, remote) : undefined;
  const source = existing ?? matched;
  const scope = matched?.scope === 'machine' ? '机器密钥' : '指定组织 · 只读机器人';
  // A key chosen before the address was known is not an instruction to override its credential.
  const override = source && manual?.version === state.version ? manual.keyId : '';
  const keyId = override || source?.keyId || draft.keyId || state.keys[0]?.id || '';
  const target = { projectId, remote, keyId };
  const key = state.keys.find(item => item.id === keyId);
  const sourceName = source && state.keys.find(item => item.id === source.keyId)?.name;
  const canTest = !!project && !!key && !!trusted;
  const canBind = canTest && !!source && !override;
  const verified = canTest && tested?.version === state.version && tested.projectId === projectId &&
    tested.keyId === keyId && tested.remote === remote ? tested.result : undefined;
  const canSave = !!verified && !canBind;

  function change(next: SshMapping, selected?: string) {
    clearNotice();
    setTested(undefined);
    setBindingVersion(undefined);
    setManual(selected ? { version: state.version, keyId: selected } : undefined);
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
        <label>项目<select value={project ? projectId : ''} onChange={e => change({ ...draft, projectId: e.target.value })}>
          {!project && <option value="" disabled>{projects.length ? '请选择项目' : '暂无可用项目'}</option>}
          {projects.map(project => <option key={project.id} value={project.id}>{project.name} · {project.slug}</option>)}
        </select></label>
        <label>SSH 密钥<select value={source ? override : key?.id ?? ''} onChange={e => source
          ? change(draft, e.target.value) : change({ ...draft, keyId: e.target.value })}>
          {source ? <option value="">{existing ? '已保存映射' : `站点默认 · ${scope}`} · {sourceName}</option>
            : !key && <option value="" disabled>{state.keys.length ? '请选择密钥' : '请先生成密钥'}</option>}
          {state.keys.map(item => item.id !== existing?.keyId &&
            <option key={item.id} value={item.id}>{source && '手动指定 · '}{item.name}</option>)}
        </select></label>
      </div>
      <label>仓库地址<input className="ssh-remote" type="text" value={remote} spellCheck={false} autoCapitalize="none" autoComplete="off"
        placeholder="ssh://git@git.example.org:2222/team/notes.git" onChange={e => change({ ...draft, remote: e.target.value })}/></label>
      {remote && (!origin ? <p role="alert">请填写完整 SSH 地址，如 ssh://git@host:2222/team/repo.git 或 git@host:team/repo.git，不含空格或凭据。</p>
        : !approved ? <div className="ssh-hint">{origin} 未获批准。<button type="button" onClick={onPolicy}>前往同步策略</button></div>
        : !trusted ? <div className="ssh-hint">{origin} 尚未信任。<button type="button" onClick={() => check(origin)}>核对指纹</button></div>
        : null)}
      <p className="adm-info">{override ? `手动覆盖：保存后，此项目将固定使用「${key?.name}」，替代${existing ? '原映射' : '站点默认密钥'}「${sourceName}」。`
        : existing ? `已保存单仓库映射「${sourceName}」，优先于站点默认密钥。`
        : matched ? `自动匹配站点默认密钥「${sourceName}」（${scope}），无需另建映射。如需覆盖，请在 SSH 密钥中手动指定。`
        : '保存只授权所选项目使用此原文地址和密钥，不会绑定仓库。'}</p>
      <div className="ssh-test">
        {verified && <Branches result={verified}/>}
        <div className="adm-actions">
          <button type="button" className="subtle" disabled={!canTest} onClick={test}>测试连接</button>
          {canBind ? <button type="button" className="primary" onClick={() => {
            clearNotice();
            setBindingVersion(state.version);
          }}>继续绑定仓库</button> : override ? <Confirm label="保存映射" title="确认手动覆盖" danger={false} disabled={!canSave} onConfirm={save}>
            <p>{project?.name} · {project?.slug}</p><code>{remote}</code>
            <p>使用「{key?.name}」{existing ? '替换原映射' : '建立单仓库映射，今后不再跟随站点默认密钥'}，不更改仓库绑定。</p>
          </Confirm> : <button type="button" className="primary" disabled={!canSave} onClick={save}>保存映射</button>}
        </div>
      </div>
    </section>
    {bindingVersion === state.version && canBind && project && <BindingDialog project={project}
      mapping={{ remote, tested: verified }} close={() => setBindingVersion(undefined)}/>}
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
              <p>{caption}</p><code>{item.remote}</code><p>移除后，后续绑定可按站点默认规则匹配。已绑定且仍在使用的映射不能移除。</p>
            </Confirm>
          </div>
        </div>;
      })}
    </section>}
  </>;
}
