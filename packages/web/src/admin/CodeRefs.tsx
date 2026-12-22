import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { codePath, type CodeLink, type CodeRef, type CodeStatus } from '@braidwall/shared';
import { failureText, useAdminRead } from '../code/data.ts';
import { savedLinks } from './codeLinks.ts';
import './codeRefs.css';

export function CodeRefs({ projectId, runId, nodeId, promote }: {
  projectId: string; runId?: string; nodeId?: string; promote?: boolean;
}) {
  const base = `/projects/${projectId}/code`;
  const [attempt, retry] = useState(0);
  const status = useAdminRead<CodeStatus>(`${base}/status`, attempt);
  const repositoryId = status.value?.repositoryId;
  const path = repositoryId && (runId || nodeId) ? `${base}/links?repositoryId=${encodeURIComponent(repositoryId)}` : undefined;
  const links = useAdminRead<CodeLink[]>(path, attempt);
  const error = status.error ?? links.error;
  if (error !== undefined) return <div className="adm-toolbar">
    <span className="adm-info adm-grow" role="status">{status.error === 404 ? '未绑定仓库或代码地图未启用。' : `无法读取私有代码关联。${failureText(error)}`}
      {promote ? '仍可沉淀，默认沿用 NOW 关联。' : '仍可保存其他内容。'}</span>
    <button type="button" onClick={() => retry(attempt + 1)}>重试</button>
  </div>;
  if (!status.value || (path && !links.value)) return <p className="adm-info" role="status">正在读取私有代码关联…</p>;
  return <Editor key={`${projectId}/${repositoryId}/${runId}/${nodeId}/${promote}`} status={status.value}
    {...savedLinks(links.value ?? [], runId, nodeId)} promote={promote}/>;
}

function Editor({ status, initial, replaced, promote }: {
  status: CodeStatus; initial: CodeRef[]; replaced?: CodeRef[]; promote?: boolean;
}) {
  const [rows, setRows] = useState(() => initial.map((ref, key) => ({ ref, key })));
  const [changed, setChanged] = useState(false);
  const nextKey = (rows.at(-1)?.key ?? -1) + 1;
  const revision = status.revision ?? status.versions[0]?.revision;
  function replace(refs: CodeRef[], dirty = true) {
    // Fresh keys also discard edits and validation errors in uncontrolled inputs.
    setRows(refs.map((ref, i) => ({ ref, key: nextKey + i })));
    setChanged(dirty);
  }
  return <fieldset className="adm-stack adm-code-refs" onChange={() => setChanged(true)}>
    <legend>代码关联 · 私有 · {rows.length} / 32</legend>
    {changed && <input type="hidden" name="codeRepositoryId" value={status.repositoryId}/>}
    <p className="adm-info"><code>{status.repository}</code> · 仅有代码读取权限的成员可见。
      {promote && !changed && (replaced ? `默认用 NOW 关联替换目标节点的 ${replaced.length} 条关联。` : '默认沿用 NOW 关联，若无则保留节点原关联。')}
      {changed && !rows.length && '保存后将清空关联。'}
    </p>
    {rows.map(({ key, ref }, i) => <div className="adm-stack adm-code-row" key={key}>
      <div className="adm-toolbar">
        <label className="adm-grow">相对路径 {i + 1}
          <input name="codePath" defaultValue={ref.path} required maxLength={768} autoComplete="off" spellCheck={false}
            placeholder="src/main.ts" onChange={e => e.target.setCustomValidity(codePath.safeParse(e.target.value).success ? '' : '请输入有效的仓库相对路径，目录之间用 / 分隔。')}/>
        </label>
        <button type="button" aria-label={`移除代码关联 ${i + 1}`} onClick={() => {
          setRows(rows.filter(row => row.key !== key)); setChanged(true);
        }}><X size={16} aria-hidden/></button>
      </div>
      <div className="adm-grid">
        <label>索引版本<select name="codeRevision" defaultValue={ref.revision} required>
          {status.revision && <option value={status.revision} title={status.revision}>当前 · {status.revision.slice(0, 12)}</option>}
          {status.versions.map(({ revision, indexedAt }) => revision !== status.revision &&
            <option key={revision} value={revision} title={revision}>{revision.slice(0, 12)} · {new Date(indexedAt).toLocaleDateString()}</option>)}
          {ref.revision !== status.revision && !status.versions.some(v => v.revision === ref.revision) &&
            <option value={ref.revision} title={ref.revision}>原版本 · {ref.revision.slice(0, 12)}</option>}
        </select></label>
        <label>符号 ID（可选）<input name="codeSymbol" maxLength={256} autoComplete="off" spellCheck={false} defaultValue={ref.symbol}/></label>
      </div>
    </div>)}
    {!revision && <p className="adm-info">暂无索引版本，请先在代码地图同步仓库。</p>}
    <div className="adm-toolbar">
      {revision && rows.length < 32 && <button type="button" onClick={() => {
        setRows([...rows, { ref: { path: '', revision }, key: nextKey }]); setChanged(true);
      }}><Plus size={16} aria-hidden/>添加代码关联</button>}
      {replaced && <button type="button" onClick={() => replace(replaced)}>使用目标节点原关联</button>}
      {!!rows.length && <button type="button" className="adm-danger" onClick={() => replace([])}>清空关联</button>}
      {changed && <button type="button" className="subtle" onClick={() => replace(initial, false)}>撤销关联修改</button>}
    </div>
  </fieldset>;
}
