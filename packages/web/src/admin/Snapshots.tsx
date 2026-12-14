import { useEffect, useState } from 'react';
import { Download, FileSearch } from 'lucide-react';
import { maxJsonBytes, snapshotSchema, snapshotText, type Board, type Preview, type Snapshot } from '@braidwall/shared';
import { api } from '../api.ts';
import { Confirm, useAdmin } from './common.tsx';

function SnapshotView({ snapshot, download = false }: { snapshot: Snapshot; download?: boolean }) {
  const [json] = useState(() => snapshotText(snapshot));
  const [url, setUrl] = useState('');
  useEffect(() => {
    if (!download) return;
    const objectURL = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    setUrl(objectURL);
    return () => URL.revokeObjectURL(objectURL);
  }, [download, json]);
  return <div className="adm-stack">
    <p><strong>{snapshot.project.name}</strong> · {snapshot.project.slug} · 看板 v{snapshot.project.boardVersion}</p>
    <p className="adm-info">{snapshot.lanes.length} 条泳道 · {snapshot.nodes.length} 个节点 · {snapshot.now.length} 条 NOW · {snapshot.actors.length} 个署名</p>
    <pre className="adm-json" tabIndex={0} aria-label="快照 JSON 预览">{json}</pre>
    {download && url && <a className="adm-download" href={url} download="braidwall.snapshot.json">
      <Download size={16}/>下载 braidwall.snapshot.json
    </a>}
  </div>;
}

type Mode = 'merge' | 'replace';

export function Snapshots({ board }: { board: Board }) {
  const { run, refresh, clearNotice } = useAdmin();
  const [outgoing, setOutgoing] = useState<Snapshot>();
  const [file, setFile] = useState<File>();
  const [mode, setMode] = useState<Mode>('merge');
  const [review, setReview] = useState<{ snapshot: Snapshot; preview: Preview }>();
  const [typed, setTyped] = useState('');
  const { project } = board;
  const path = `/projects/${project.id}/snapshot`;
  const stale = review && project.boardVersion > review.preview.boardVersion;
  const replace = mode === 'replace';
  function reset() {
    clearNotice(); setReview(undefined); setTyped('');
  }
  function preview(file: File) {
    reset();
    run(async () => {
      if (file.size > maxJsonBytes) throw new Error('文件超过 8 MiB 上限。');
      const source = await file.text();
      let parsed: unknown;
      try { parsed = JSON.parse(source); }
      catch { throw new Error('文件不是有效的 JSON。请选择 Braidwall 导出的快照。'); }
      const result = snapshotSchema.safeParse(parsed);
      if (!result.success) {
        const issue = result.error.issues[0]!;
        throw new Error(`快照不符合 braidwall.snapshot/v1 格式。${issue.path.join('.') || '根对象'}：${issue.message}`);
      }
      const snapshot = result.data;
      const preview = await api<Preview>(`${path}/preview`, 'POST', { mode, snapshot });
      setReview({ snapshot, preview });
    });
  }
  return <div className="adm-stack">
    <h3>导出快照</h3>
    <p className="adm-info">快照不含系统凭据或会话，但正文、路径或附件链接中可能有敏感信息。请在提交到 Git 或分享前复核。</p>
    <button type="button" onClick={() => run(async () => {
      setOutgoing(undefined);
      setOutgoing(snapshotSchema.parse(await api<Snapshot>(path)));
    })}><FileSearch size={16}/>{outgoing ? '重新生成预览' : '预览导出'}</button>
    {outgoing && <>
      {outgoing.project.boardVersion < project.boardVersion && <p role="alert">预览后看板已有更新，下载的是预览时的版本。</p>}
      <SnapshotView key={outgoing.project.boardVersion} snapshot={outgoing} download/>
    </>}
    <h3>导入快照</h3>
    <label>选择 JSON 文件<input type="file" accept=".json,application/json" onChange={e => {
      reset(); setFile(e.target.files?.[0]);
    }}/></label>
    <div className="adm-toolbar adm-kind" role="group" aria-label="导入方式">
      <button type="button" aria-pressed={!replace} onClick={() => { reset(); setMode('merge'); }}>合并</button>
      <button type="button" aria-pressed={replace} onClick={() => { reset(); setMode('replace'); }}>替换</button>
    </div>
    <p className={replace ? 'adm-warning' : 'adm-info'}>{replace
      ? `替换「${project.name}」的现有内容，快照中没有的记录将被移除。请先导出备份。`
      : '仅合并无冲突的快照。发现版本、标识或引用冲突时，整次导入都会停止。'}</p>
    <button type="button" disabled={!file} onClick={() => file && preview(file)}>预览导入并检查冲突</button>
    {review && <>
      <SnapshotView snapshot={review.snapshot}/>
      <p>目标：{project.name} · <code>{project.slug}</code> · 看板 v{review.preview.boardVersion}</p>
      {stale ? <p className="adm-warning" role="alert">目标看板已变更，请重新预览。</p>
        : review.preview.conflicts.length ? <div role="alert" className="adm-warning">
          <strong>发现 {review.preview.conflicts.length} 项冲突，无法导入</strong>
          <ul>{review.preview.conflicts.map((conflict, i) => <li key={i}>{conflict}</li>)}</ul>
        </div> : <>
          <p className="adm-info">预览无冲突。导入的活跃 NOW 将使用新的运行 ID，陌生署名仅作为历史记录保留。</p>
          {replace && <label>输入目标项目标识 {project.slug} 以确认替换
            <input value={typed} autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={e => setTyped(e.target.value)}/>
          </label>}
          <Confirm title={`导入至 ${project.name}`} label={replace ? '替换项目内容' : '合并快照'} danger={replace}
            disabled={replace && typed !== project.slug}
            onConfirm={() => run(async () => {
              const { boardVersion, confirmation } = review.preview;
              setReview(undefined); setTyped('');
              await api<Board>(`${path}/import`, 'POST', { mode, snapshot: review.snapshot, boardVersion, confirmation });
              setOutgoing(undefined); refresh();
            }, '快照已导入')}>
            将「{review.snapshot.project.name}」{replace ? '替换写入' : '合并至'}「{project.name}」（{project.slug}）的看板 v{review.preview.boardVersion}。
            {replace && '原有内容无法自动恢复。'}
          </Confirm>
        </>}
    </>}
  </div>;
}
