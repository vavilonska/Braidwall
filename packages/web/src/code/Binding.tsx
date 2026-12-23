import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw } from 'lucide-react';
import { codeBind, type CodeBind, type CodeBindingInfo, type CodeBindingResult, type Project, type SshBranches } from '@braidwall/shared';
import { api, ApiError } from '../api.ts';
import { Modal } from '../ui.tsx';
import { failureText, useAdminRead } from './data.ts';

export const providerNames = { git:'Git', gitea:'Gitea', local:'本地' };
const providers = Object.keys(providerNames) as CodeBind['provider'][];

// The drawer and map may both be mounted. A binding change need not advance
// boardVersion, so invalidate readers of this project independently of SSE.
const changes = new EventTarget();
export function useRepositoryChanges(projectId: string | undefined, onChanged: () => void) {
  useEffect(() => {
    if (!projectId) return;
    changes.addEventListener(projectId, onChanged);
    return () => changes.removeEventListener(projectId, onChanged);
  }, [projectId, onChanged]);
}

export function RepositorySource({ binding }: { binding: CodeBindingInfo | CodeBind }) {
  return <span className="binding-source">{providerNames[binding.provider]} · <code>{binding.remote ?? binding.repository ?? 'local'}</code>
    {binding.provider !== 'local' && <> · {binding.branch ? <>分支 <code>{binding.branch}</code></> : '自动选择远端默认分支（HEAD）'}</>}</span>;
}

export function RepositoryManager({ project }: { project: Project }) {
  const { value, error, invalidate } = useAdminRead<CodeBindingResult>(`/projects/${project.id}/code/binding`);
  const [editing, edit] = useState<string>();
  useRepositoryChanges(project.id, () => { edit(undefined); invalidate(); });
  return <div className="adm-stack">
    <h3 className="list-title">代码仓库</h3>
    {value ? <>
      {value.binding ? <RepositorySource binding={value.binding}/> : <p>此项目尚未绑定仓库。</p>}
      <div className="adm-toolbar">
        <button type="button" className="primary" onClick={() => edit(project.id)}>{value.binding ? '管理仓库' : '绑定仓库'}</button>
        <button type="button" className="subtle" onClick={invalidate}><RefreshCw size={15} aria-hidden/>重新读取</button>
      </div>
      {editing === project.id && <BindingDialog project={project} target={value.binding} close={() => edit(undefined)}/>}
    </> : error === undefined ? <p role="status">正在读取仓库绑定…</p> : <>
      <p role="alert">{error === 404 ? '尚未配置索引服务，请先在服务端启用索引器。' : failureText(error)}</p>
      <div className="adm-toolbar"><button type="button" className="subtle" onClick={invalidate}>重试</button></div>
    </>}
  </div>;
}

interface MappedSource { remote: string; tested?: SshBranches }
type BindingTarget = { target: CodeBindingInfo | null | string; mapping?: never } | { target?: never; mapping: MappedSource };
type BindingError = Pick<ApiError, 'status' | 'reason'>;

// A healthy map already has the repository ID. Fetch the full source only
// when opening its editor, and never silently edit a newer binding.
export function BindingDialog({ project, target, mapping, close }: BindingTarget & { project: Project; close: () => void }) {
  const base = `/projects/${project.id}/code`;
  // A saved SSH mapping is an initial-bind proposal, never authority to edit a binding.
  const lookup = target === undefined || typeof target === 'string';
  const read = useAdminRead<CodeBindingResult>(lookup ? base + '/binding' : undefined);
  const [created, setCreated] = useState<CodeBindingInfo>();
  const current = lookup ? created ?? read.value?.binding : target;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<BindingError>();
  const stale = error?.status === 409 || read.error === 409 || (typeof target === 'string' && current !== undefined && current?.repositoryId !== target);
  function changed() {
    close();
    changes.dispatchEvent(new Event(project.id));
  }
  async function save(binding: CodeBind | null) {
    if (saving) return;
    setSaving(true);
    setError(undefined);
    try {
      if (current) await api<CodeBindingResult>(base + '/binding', 'PATCH', { expectedRepositoryId:current.repositoryId, binding });
      else {
        const result = await api<CodeBindingResult>(base + '/bind', 'POST', binding);
        if (mapping && result.binding) {
          setCreated(result.binding);
          changes.dispatchEvent(new Event(project.id));
          return;
        }
      }
    } catch (reason) {
      setSaving(false);
      setError(reason instanceof ApiError ? { status: reason.status, reason: reason.reason } : { status: 0 });
      return;
    }
    changed();
  }
  // Keep the shared dialog independent of drawer scroll and map header styles.
  return createPortal(<Modal title={target ? '管理仓库' : '绑定代码仓库'} onClose={stale ? changed : close}>
    <div className="adm-root binding-body">
      <p className="binding-project">项目 · {project.name}{mapping && ` · ${project.slug}`}</p>
      {stale ? <>
        <p role="alert">仓库绑定已变更。请重新读取并核对当前仓库后再操作。</p>
        <div className="adm-actions"><button type="button" className="primary" onClick={mapping ? () => {
          setError(undefined);
          read.invalidate();
          changes.dispatchEvent(new Event(project.id));
        } : changed}>重新读取</button></div>
      </> : mapping && current ? <>
        <p role="status">{current.remote === mapping.remote ? '此项目已绑定该地址。'
          : '此项目已绑定其他仓库，未换绑。如需变更，请在该项目的「管理仓库」中操作。'}</p>
        <p>当前仓库 · <RepositorySource binding={current}/></p>
        {current.remote !== mapping.remote && <p className="binding-source">映射地址 · <code>{mapping.remote}</code></p>}
        <div className="adm-actions"><button type="button" className="primary" onClick={close}>完成</button></div>
      </> : current !== undefined ? <BindingForm current={current} mapping={mapping} project={project} close={close} save={save} saving={saving} error={error}/>
        : read.error === undefined ? <p role="status">正在读取仓库绑定…</p> : <>
          <p role="alert">{read.error === 404 ? '索引服务未配置。' : failureText(read.error)}</p>
          <div className="adm-actions"><button type="button" className="subtle" onClick={read.invalidate}>重试</button></div>
        </>}
    </div>
  </Modal>, document.body);
}

function bindingFailure({ status, reason }: BindingError, ssh: boolean) {
  if (status === 422) {
    switch (reason) {
      case 'git_origin_denied': return '此 Git 站点未获批准。请在「管理 → 索引设置 → 同步策略」中核对协议、主机和端口。';
      case 'ssh_host_untrusted': return '此 SSH 主机尚未受信任。请在「索引设置 → SSH 凭据」中向 Git 服务管理员独立核实指纹后再信任。';
      case 'ssh_mapping_missing': return '没有可用的 SSH 凭据。请在「索引设置 → SSH 凭据」中核对站点默认密钥的组织范围，或为此项目和完整仓库地址测试并保存映射。';
      case 'git_remote_unreadable': return '无法读取远端仓库。请核对仓库地址、索引服务的网络连接和仓库读取权限。';
      case 'git_branch_missing': return '远端没有此分支。请核对分支名和大小写，或留空使用远端默认分支。';
      case 'git_default_missing': return '无法从远端 HEAD 确认默认分支。请手动指定已有的跟踪分支。';
      case 'git_empty': return '远端仓库尚无可跟踪的分支。请先在仓库中创建分支并提交代码。';
      default: return '请核对 origin 地址和「管理 → 索引设置」中的可信 Git 站点。' +
        (ssh ? '请在「SSH 凭据」中核对主机指纹、站点默认密钥的组织范围或此项目的完整地址映射。' : '');
    }
  }
  return status === 400 ? '仓库信息无效，请检查名称、地址和跟踪分支。'
    : status === 404 ? '索引服务未配置。' : failureText(status);
}

function BindingForm({ current, mapping, project, close, save, saving, error }: {
  current: CodeBindingInfo | null; mapping?: MappedSource; project: Project;
  close: () => void; save: (binding: CodeBind | null) => void; saving: boolean; error?: BindingError;
}) {
  const branchList = useId();
  const [provider, choose] = useState<CodeBind['provider'] | undefined>(mapping ? undefined : current?.provider ?? 'git');
  const [address, setRemote] = useState(current?.remote ?? '');
  const remote = mapping?.remote ?? address;
  const [branch, setBranch] = useState(current && current.provider !== 'local' ? current.branch : '');
  const branchName = branch.trim();
  const options = useMemo(() => mapping?.tested?.branches.map(name => <option key={name} value={name}/>), [mapping?.tested]);
  const [repository, setRepository] = useState(current?.provider === 'local' ? current.repository : '');
  const [invalid, setInvalid] = useState('');
  const [proposal, confirm] = useState<CodeBind | null>();
  const local = provider === 'local';
  const ssh = !local && /^(?:ssh:\/\/|git@)/.test(remote.trimStart());
  const branchOnly = current && !local && current.provider === provider && current.remote === remote.trim() && current.branch !== branchName;
  const action = current ? branchOnly ? '修改分支' : '换绑仓库' : local ? '绑定仓库' : '绑定并建立索引';
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!provider) return;
    const result = codeBind.safeParse(local ? { provider, repository:repository.trim() || undefined }
      : { provider, remote, ...(branchName && { branch: branchName }) });
    if (!result.success) {
      setInvalid(local ? '仓库名称须以字母或数字开头，可包含空格、点、下划线或短横线，不能填写路径。'
        : result.error.issues.some(issue => issue.path[0] === 'branch') ? '请输入有效的跟踪分支名称。'
        : '请填写完整的 HTTPS 或 SSH 仓库地址。仅 SSH 可带 git@，不能包含凭据、查询参数或片段。');
      return;
    }
    if (current || mapping) confirm(result.data);
    else save(result.data);
  }
  return <form onSubmit={submit} autoComplete="off">
    <fieldset className="binding-fields" disabled={saving}>
      {current && <p className="adm-info">当前仓库 · <RepositorySource binding={current}/></p>}
      {mapping && <p className="adm-info">请选择 Git 或 Gitea，再核对仓库地址和分支选择。</p>}
      <div className="segments" role="group" aria-label="仓库来源">{providers.map(item => mapping && item === 'local' ? null :
        <button type="button" key={item} aria-pressed={provider === item} onClick={() => { choose(item); setInvalid(''); }}>
          {providerNames[item]}</button>)}</div>
      {local ? <div className="binding-field">
        <label>仓库名称（可选）<input maxLength={180} value={repository} placeholder="local" onChange={e => {
          setRepository(e.target.value); setInvalid('');
        }}/></label>
        <p className="adm-info">仅建立绑定，不会读取或上传文件。发布本地索引时再选择目录并确认上传。</p>
      </div> : <>
        {mapping ? <p className="binding-source">仓库地址 · <code>{remote}</code></p> : <div className="binding-field">
          <label>仓库地址<input inputMode="url" spellCheck={false} autoCapitalize="none" required maxLength={512} value={remote}
            placeholder={`https://${provider === 'gitea' ? 'gitea.com' : 'github.com'}/owner/repo.git`}
            onChange={e => {
              const next = e.target.value.trim();
              if (next !== remote.trim()) setBranch(next === current?.remote ? current.branch : '');
              setRemote(e.target.value); setInvalid('');
            }}/></label>
          <p className="adm-info">原样填写仓库的 HTTPS 或 SSH origin 地址，勿填密码、令牌或密钥。<br/>
            SSH 示例：ssh://git@host:2222/<wbr/>team/repo.git 或 git@host:<wbr/>team/repo.git。优先使用项目的完整地址映射，否则按站点和组织匹配默认密钥。</p>
        </div>}
        <div className="binding-field">
          <label>跟踪分支<input spellCheck={false} autoCapitalize="none" maxLength={255} value={branch}
            placeholder="留空使用远端默认分支" list={options ? branchList : undefined}
            onChange={e => { setBranch(e.target.value); setInvalid(''); }}/></label>
          {options && <datalist id={branchList}>{options}</datalist>}
          <p className="adm-info">
            {mapping?.tested?.defaultBranch && <>测试时的默认分支：<code>{mapping.tested.defaultBranch}</code>。<br/></>}
            留空时，索引服务会在绑定前核验远端 HEAD，跟踪当时的默认分支。无法确认时请手动指定。
          </p>
          <p className="adm-info">绑定后，项目内的登记署名可查看源码并同步索引。</p>
        </div>
      </>}
      {invalid ? <p role="alert">{invalid}</p> : error && <p role="alert">{bindingFailure(error, ssh)}</p>}
      <div className="adm-actions">
        {current && <button type="button" className="adm-danger" onClick={() => confirm(null)}>解绑</button>}
        <button type="button" className="subtle" onClick={close}>取消</button>
        <button type="submit" className="primary" disabled={!provider}>{saving ? '正在提交…' : mapping ? '核对绑定' : action}</button>
      </div>
    </fieldset>
    {proposal !== undefined && <Modal title={proposal ? `确认${action}？` : '确认解绑仓库？'} onClose={() => confirm(undefined)}>
      <div className="adm-root adm-stack">
        {current ? <p>当前仓库 · <RepositorySource binding={current}/></p> : <p>项目 · {project.name} · {project.slug}</p>}
        {proposal && <p>{current ? '变更为' : '绑定仓库'} · <RepositorySource binding={proposal}/></p>}
        {current && <p>原仓库的索引和代码关联会被隔离，不会删除。{proposal && '新绑定需要重新建立索引。'}</p>}
        <div className="adm-actions">
          <button type="button" className="subtle" onClick={() => confirm(undefined)}>取消</button>
          <button type="button" className={proposal ? 'primary' : 'adm-danger'} onClick={() => {
            confirm(undefined); save(proposal);
          }}>{proposal ? `确认${action}` : '确认解绑'}</button>
        </div>
      </div>
    </Modal>}
  </form>;
}
