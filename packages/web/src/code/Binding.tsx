import { useEffect, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { RefreshCw } from 'lucide-react';
import { codeBind, type CodeBind, type CodeBindingInfo, type CodeBindingResult, type Project } from '@braidwall/shared';
import { api, ApiError } from '../api.ts';
import { Modal } from '../ui.tsx';
import { failureText, useAdminRead } from './data.ts';

export const providerNames = { git:'Git', gitea:'Gitea', local:'本地' };
const providers = Object.keys(providerNames) as CodeBind['provider'][];

// The drawer and map may both be mounted. A binding change need not advance
// boardVersion, so invalidate readers of this project independently of SSE.
const changes = new EventTarget();
export function useRepositoryChanges(projectId: string, onChanged: () => void) {
  useEffect(() => {
    changes.addEventListener(projectId, onChanged);
    return () => changes.removeEventListener(projectId, onChanged);
  }, [projectId, onChanged]);
}

export function RepositorySource({ binding }: { binding: CodeBindingInfo | CodeBind }) {
  return <span className="binding-source">{providerNames[binding.provider]} · <code>{binding.remote ?? binding.repository ?? 'local'}</code>
    {binding.provider !== 'local' && <> · 分支 <code>{binding.branch || 'main'}</code></>}</span>;
}

export function RepositoryManager({ project, onChanged }: { project: Project; onChanged: () => void }) {
  const { value, error, invalidate } = useAdminRead<CodeBindingResult>(`/projects/${project.id}/code/binding`);
  const [editing, edit] = useState<string>();
  useRepositoryChanges(project.id, () => { edit(undefined); invalidate(); onChanged(); });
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

// A healthy map already has the repository ID. Fetch the full source only
// when opening its editor, and never silently edit a newer binding.
export function BindingDialog({ project, target, close }: {
  project: Project; target: CodeBindingInfo | null | string; close: () => void;
}) {
  const base = `/projects/${project.id}/code`;
  const read = useAdminRead<CodeBindingResult>(typeof target === 'string' ? base + '/binding' : undefined);
  const current = typeof target === 'string' ? read.value?.binding : target;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<number>();
  const stale = error === 409 || read.error === 409 || (typeof target === 'string' && current !== undefined && current?.repositoryId !== target);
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
      else await api<CodeBindingResult>(base + '/bind', 'POST', binding);
    } catch (reason) {
      setSaving(false);
      setError(reason instanceof ApiError ? reason.status : 0);
      return;
    }
    changed();
  }
  // Keep the shared dialog independent of drawer scroll and map header styles.
  return createPortal(<Modal title={target ? '管理仓库' : '绑定代码仓库'} onClose={stale ? changed : close}>
    <div className="adm-root binding-body">
      <p className="binding-project">项目 · {project.name}</p>
      {stale ? <>
        <p role="alert">仓库绑定已变更。请重新读取并核对当前仓库后再操作。</p>
        <div className="adm-actions"><button type="button" className="primary" onClick={changed}>重新读取</button></div>
      </> : current !== undefined ? <BindingForm current={current} close={close} save={save} saving={saving} error={error}/>
        : read.error === undefined ? <p role="status">正在读取仓库绑定…</p> : <>
          <p role="alert">{read.error === 404 ? '索引服务未配置。' : failureText(read.error)}</p>
          <div className="adm-actions"><button type="button" className="subtle" onClick={read.invalidate}>重试</button></div>
        </>}
    </div>
  </Modal>, document.body);
}

function BindingForm({ current, close, save, saving, error }: {
  current: CodeBindingInfo | null; close: () => void; save: (binding: CodeBind | null) => void; saving: boolean; error?: number;
}) {
  const [provider, choose] = useState<CodeBind['provider']>(current?.provider ?? 'git');
  const [remote, setRemote] = useState(current?.remote ?? '');
  const [branch, setBranch] = useState(current?.provider !== 'local' && current?.branch || 'main');
  const [repository, setRepository] = useState(current?.provider === 'local' ? current.repository : '');
  const [invalid, setInvalid] = useState('');
  const [proposal, confirm] = useState<CodeBind | null>();
  const local = provider === 'local';
  const branchOnly = current && !local && current.provider === provider && current.remote === remote.trim() && current.branch !== (branch.trim() || 'main');
  const action = current ? branchOnly ? '修改分支' : '换绑仓库' : local ? '绑定仓库' : '绑定并建立索引';
  function submit(event: FormEvent) {
    event.preventDefault();
    const result = codeBind.safeParse(local ? { provider, repository:repository.trim() || undefined }
      : { provider, remote, branch:branch.trim() || 'main' });
    if (!result.success) {
      setInvalid(local ? '仓库名称须以字母或数字开头，可包含空格、点、下划线或短横线，不能填写路径。'
        : '请输入完整的 HTTPS 克隆地址，不得包含用户名、密码、令牌、查询参数或片段。');
      return;
    }
    if (current) confirm(result.data);
    else save(result.data);
  }
  return <form onSubmit={submit} autoComplete="off">
    <fieldset className="binding-fields" disabled={saving}>
      {current && <p className="adm-info">当前仓库 · <RepositorySource binding={current}/></p>}
      <div className="segments" role="group" aria-label="仓库来源">{providers.map(item =>
        <button type="button" key={item} aria-pressed={provider === item} onClick={() => { choose(item); setInvalid(''); }}>
          {providerNames[item]}</button>)}</div>
      {local ? <div className="binding-field">
        <label>仓库名称（可选）<input maxLength={180} value={repository} placeholder="local" onChange={e => {
          setRepository(e.target.value); setInvalid('');
        }}/></label>
        <p className="adm-info">仅建立绑定，不会读取或上传文件。发布本地索引时再选择目录并确认上传。</p>
      </div> : <>
        <div className="binding-field">
          <label>仓库地址<input inputMode="url" spellCheck={false} autoCapitalize="none" required maxLength={512} value={remote}
            placeholder={`https://${provider === 'gitea' ? 'gitea.com' : 'github.com'}/owner/repo.git`}
            onChange={e => { setRemote(e.target.value); setInvalid(''); }}/></label>
          <p className="adm-info">使用 HTTPS 克隆地址，不要填写用户名、密码或令牌。可信来源在「管理 → 索引设置」中配置。</p>
        </div>
        <div className="binding-field">
          <label>跟踪分支<input spellCheck={false} autoCapitalize="none" maxLength={255} value={branch} placeholder="main"
            onChange={e => setBranch(e.target.value)}/></label>
          <p className="adm-info">绑定后，项目内的登记署名可查看源码并同步索引。</p>
        </div>
      </>}
      {invalid ? <p role="alert">{invalid}</p> : error !== undefined && <p role="alert">{
        error === 422 ? '请核对仓库地址，并在「管理 → 索引设置」中检查可信来源。'
        : error === 400 ? '仓库信息无效，请检查名称、地址和跟踪分支。'
        : error === 404 ? '索引服务未配置。' : failureText(error)}</p>}
      <div className="adm-actions">
        {current && <button type="button" className="adm-danger" onClick={() => confirm(null)}>解绑</button>}
        <button type="button" className="subtle" onClick={close}>取消</button>
        <button type="submit" className="primary">{saving ? '正在提交…' : action}</button>
      </div>
    </fieldset>
    {current && proposal !== undefined && <Modal title={proposal ? `确认${action}？` : '确认解绑仓库？'} onClose={() => confirm(undefined)}>
      <div className="adm-root adm-stack">
        <p>当前仓库 · <RepositorySource binding={current}/></p>
        {proposal && <p>变更为 · <RepositorySource binding={proposal}/></p>}
        <p>原仓库的索引和代码关联会被隔离，不会删除。{proposal && '新绑定需要重新建立索引。'}</p>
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
