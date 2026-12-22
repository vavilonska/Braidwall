import { useLayoutEffect, useRef, useState } from 'react';
import { FolderOpen, Upload } from 'lucide-react';
import type { CodeStatus, Project } from '@braidwall/shared';
import { ApiError } from '../api.ts';
import { Modal } from '../ui.tsx';
import { failureText } from './data.ts';
import { canPublish, publishLocal, reviewLocal, type Review } from './localPublish.ts';
import { LocalUploadError } from './localSource.ts';
import './local-upload.css';

interface LocalUploadProps { project: Project; status: CodeStatus; onPublished: () => void }

export function LocalUpload(props: LocalUploadProps) {
  const { project, status } = props;
  if (project.archived || !canPublish(status)) return null;
  // A new binding or revision must never inherit a picker, review or approval.
  return <Launcher key={`${project.id}/${status.repositoryId}/${status.revision}/${status.indexedAt}`} {...props}/>;
}

function Launcher(props: LocalUploadProps) {
  const [open, setOpen] = useState(false);
  const busy = props.status.state === 'syncing';
  return <>
    <button type="button" className="subtle local-upload-trigger" aria-label="发布本地索引" title="发布本地索引"
      disabled={busy} onClick={() => setOpen(true)}>
      <Upload size={16} aria-hidden/><span>发布本地索引</span>
    </button>
    {open && !busy && <PublishDialog {...props} close={() => setOpen(false)}/>}
  </>;
}

function Paths({ rows, label, removing }: { rows: (string | { path: string })[]; label: string; removing?: boolean }) {
  const [start, setStart] = useState(0);
  const end = Math.min(start + 8, rows.length);
  return <details className="local-paths" open={removing}>
    <summary>{label}</summary>
    <ul>{rows.slice(start, end).map(row => {
      const path = typeof row === 'string' ? row : row.path;
      return <li key={path}><bdi>{path}</bdi></li>;
    })}</ul>
    {rows.length > 8 && <div className="local-pages">
      <button type="button" className="quiet" disabled={!start} onClick={() => setStart(start - 8)}>上一页</button>
      <span aria-live="polite">{start + 1}–{end} / {rows.length}</span>
      <button type="button" className="quiet" disabled={end === rows.length} onClick={() => setStart(end)}>下一页</button>
    </div>}
  </details>;
}

function errorText(error: unknown) {
  if (error instanceof LocalUploadError) return error.message;
  if (error instanceof ApiError) {
    if (error.status === 404 || error.status === 409) return '绑定、版本或上传凭据已失效，请刷新状态后重新选择目录。';
    if (error.status === 413) return '文件过大或索引服务的暂存空间不足，请检查范围后重试。';
    return failureText(error.status);
  }
  return '无法完成操作，请检查文件和网络。若已提交发布，请先刷新索引状态。';
}

function PublishDialog({ project, status, onPublished, close }: LocalUploadProps & { close: () => void }) {
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<AbortController | null>(null);
  const [review, setReview] = useState<Review>();
  const [approved, approve] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  useLayoutEffect(() => () => active.current?.abort(), []);

  function choose() {
    const input = picker.current!;
    if (!input.webkitdirectory) return setError('此浏览器不支持目录选择，请改用支持目录选择的浏览器。');
    approve(false);
    input.click();
  }

  async function run(selection?: FileList) {
    if (active.current || (!selection && (!review || !approved))) return;
    const controller = active.current = new AbortController();
    const { signal } = controller;
    setError('');
    approve(false);
    try {
      if (selection) {
        setReview(undefined);
        setNote('正在本地筛选源码…');
        const next = await reviewLocal(selection, { projectId:project.id, origin:location.origin, status }, signal, setNote);
        if (!signal.aborted) setReview(next);
      } else if (review) {
        setNote('正在核对绑定和索引版本…');
        await publishLocal(review, signal, setNote);
        if (!signal.aborted) {
          close();
          onPublished();
        }
      }
    } catch (reason) {
      if (!signal.aborted) {
        setReview(undefined);
        setError(errorText(reason));
      }
    } finally {
      active.current = null;
      if (selection && picker.current) picker.current.value = '';
      if (!signal.aborted) setNote('');
    }
  }

  return <Modal title="发布本地索引" onClose={close}>
    <div className="local-upload">
      <div className="local-destination">
        <strong><bdi>{project.name}</bdi> · <bdi>{status.repository}</bdi></strong>
        <span>{location.host} / {project.slug} · {status.revision ? `当前版本 ${status.revision.slice(0, 12)}` : '首次发布'}</span>
      </div>
      <p>请选择项目根目录。浏览器会按各级 .gitignore 筛选 1 MiB 以内的 UTF-8 源码，也会包含未跟踪文件。过滤不能识别所有凭据，请先移除私密内容。</p>
      <div className="local-pick">
        <input ref={picker} type="file" webkitdirectory="" multiple hidden aria-label="选择项目根目录"
          onChange={e => { const files = e.currentTarget.files; if (files) void run(files); }}/>
        <button type="button" className="subtle" disabled={!!note} onClick={choose}>
          <FolderOpen size={16} aria-hidden/>{review ? '重新选择' : '选择项目目录'}
        </button>
        {review ? <span><bdi>{review.root}</bdi> · 已跳过 {review.total - review.files.size} 个文件</span>
          : !note && <span>确认发布前，不会发送本地文件名或内容。</span>}
      </div>
      {review && <>
        <div className="local-scope">
          <Paths rows={review.plan.files} label={`发布范围：${review.files.size} 个文件 · ${review.bytes.toLocaleString('zh-CN')} 字节`}/>
          {review.deleted.length ? <Paths removing rows={review.deleted} label={`将从共享索引移除 ${review.deleted.length} 个文件`}/>
            : <p>没有需要移除的文件。</p>}
        </div>
        {!note && <label className="local-approve">
          <input type="checkbox" checked={approved} onChange={e => approve(e.currentTarget.checked)}/>
          <span>我已核对范围，同意上传清单和缺失的源码，{status.revision ? '替换当前共享索引' : '建立共享索引'}。{review.deleted.length > 0 && '移除只影响索引，不删除本地文件。'}</span>
        </label>}
      </>}
      {note && <p role="status">{note}</p>}
      {error && <p role="alert">{error}</p>}
      <div className="local-actions">
        <button type="button" className="quiet" onClick={close}>{note ? '关闭' : '取消'}</button>
        <button type="button" className="primary" disabled={!review || !approved || !!note} onClick={() => void run()}>确认发布</button>
      </div>
    </div>
  </Modal>;
}
