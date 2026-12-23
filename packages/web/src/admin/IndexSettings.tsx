import { useState } from 'react';
import { codeSettingsUpdate, type CodeIndexSettings, type Project, type SshMapping } from '@braidwall/shared';
import { api, ApiError } from '../api.ts';
import { failureText, useAdminRead } from '../code/data.ts';
import { Confirm, useAdmin } from './common.tsx';
import { SshCredentials } from './SshCredentials.tsx';

const path = '/admin/code/settings';

export function IndexSettings({ projects, current }: { projects: Project[]; current?: string }) {
  const { clearNotice } = useAdmin();
  const [ssh, setSsh] = useState(false);
  const [draft, setDraft] = useState<SshMapping>({ projectId: current ?? projects[0]?.id ?? '', remote: '', keyId: '' });
  const { value, error, pending, reload } = useAdminRead<CodeIndexSettings>(path);
  function select(next: boolean) {
    if (ssh === next) return;
    clearNotice();
    setSsh(next);
    if (!next) reload();
  }
  return <div className="adm-stack">
    <h3 className="list-title">索引设置</h3>
    <div className="adm-kind" role="group" aria-label="索引设置">
      <button type="button" aria-pressed={!ssh} onClick={() => select(false)}>同步策略</button>
      <button type="button" aria-pressed={ssh} onClick={() => select(true)}>SSH 凭据</button>
    </div>
    <div hidden={ssh}>
      {value ? <SettingsForm key={value.version} current={value} reload={reload} loading={pending}/>
        : pending ? <p role="status">正在读取索引设置…</p>
        : <div className="adm-stack">
          <p role="alert">{error === 404 ? '尚未启用索引服务。请先部署并连接索引器。' : failureText(error ?? 0)}</p>
          <button type="button" onClick={reload}>重新读取</button>
        </div>}
    </div>
    {ssh && <SshCredentials projects={projects} draft={draft} setDraft={setDraft} onPolicy={() => select(false)}/>}
  </div>;
}

function SettingsForm({ current, reload, loading }: { current: CodeIndexSettings; reload: () => void; loading: boolean }) {
  const { run, clearNotice } = useAdmin();
  const [poll, setPoll] = useState(String(current.pollSeconds));
  const [ttl, setTtl] = useState(String(current.workspaceTtlSeconds));
  const [origins, setOrigins] = useState(current.gitOrigins.join('\n'));
  const [conflict, setConflict] = useState(false);
  const gitOrigins = origins.split('\n').map(line => line.trim().replace(/\/$/, '')).filter(Boolean);
  const added = gitOrigins.filter(origin => !current.gitOrigins.includes(origin));
  const changed = Number(poll) !== current.pollSeconds || Number(ttl) !== current.workspaceTtlSeconds ||
    gitOrigins.join('\n') !== current.gitOrigins.join('\n');
  const input = codeSettingsUpdate.safeParse({
    expectedVersion: current.version, pollSeconds: Number(poll), workspaceTtlSeconds: Number(ttl), gitOrigins,
  });
  function save() {
    if (!input.success) return;
    run(async () => {
      try {
        await api(path, 'PATCH', input.data);
      } catch (error) {
        if (error instanceof ApiError && error.status === 409) {
          setConflict(true);
          throw new Error('设置已变更，或移除的站点仍有仓库绑定或受信任的指纹。请重新读取并核对。');
        }
        if (error instanceof ApiError && error.status === 422) throw new Error('请先换绑或解绑仍使用该站点的仓库。');
        throw new Error(failureText(error instanceof ApiError ? error.status : 0));
      }
      reload();
    }, '索引设置已保存');
  }
  return <div className="adm-stack">
    <p className="adm-info">对全站项目生效。Git 仓库会按间隔检查新提交；工作区到期后需要重新同步，已发布的项目索引不受影响。</p>
    <fieldset disabled={loading || conflict} className="adm-stack">
      <div className="adm-grid">
        <label>自动拉取间隔（秒）<input type="number" required min={30} max={86400} value={poll} onChange={e => setPoll(e.target.value)}/></label>
        <label>新工作区有效期（秒）<input type="number" required min={60} max={604800} value={ttl} onChange={e => setTtl(e.target.value)}/></label>
      </div>
      <label>可信 Git 站点<textarea rows={5} value={origins} spellCheck={false} autoCapitalize="none" placeholder="https://git.example.org" onChange={e => setOrigins(e.target.value)}/></label>
      <p className="adm-info">每行一个站点，HTTPS 和 SSH 分开授权。使用 SSH 请先添加并保存 ssh://host:2222（默认端口 22），再到「SSH 凭据」核对指纹。不要填写 git@、仓库路径或凭据。
        网页和完全授权的 Agent 只能绑定受信任的站点，留空仅允许本地绑定。</p>
      {!input.success && <p className="adm-warning" role="alert">{input.error.issues.some(i => i.path[0] === 'gitOrigins')
        ? '请填写小写的 HTTPS 或 SSH 站点地址，不带用户名、路径或凭据，不能重复，最多 64 个。' : '拉取间隔为 30–86400 秒，工作区有效期为 60–604800 秒，请输入整数。'}</p>}
      <div className="adm-actions">
        {added.length && input.success ? <Confirm label="保存索引设置" title="新增可信 Git 站点" danger={false} onConfirm={save}>
          <p>索引器将获准从以下站点拉取仓库，请确认它们受信任：</p>
          {added.map(origin => <p key={origin}><code>{origin}</code></p>)}
        </Confirm> : <button type="button" className="primary" disabled={!changed || !input.success} onClick={save}>保存索引设置</button>}
      </div>
    </fieldset>
    {conflict && <button type="button" disabled={loading} onClick={() => { clearNotice(); setConflict(false); reload(); }}>重新读取设置</button>}
  </div>;
}
