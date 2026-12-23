import { useEffect, useState } from 'react';
import { ChevronRight, ExternalLink, X } from 'lucide-react';
import type { Board, CodeAnswer, CodeMap, CodeStatus, CodeSymbol } from '@braidwall/shared';
import { ApiError, readAdmin } from '../api.ts';
import { Modal } from '../ui.tsx';
import { failureText } from './data.ts';
import { Tool } from '../controls.tsx';
import { timestamp } from '../clock.tsx';
import { WorkLinks, type Links, type OpenItem } from './Links.tsx';
import { evidenceNames, giteaSource, type Scope } from './model.ts';

interface InspectorProps {
  board: Board; status: CodeStatus; revision: string; indexedAt?: number; map?: CodeMap; node?: CodeSymbol; scope: Scope;
  links: Links; onOpen: OpenItem; close: () => void; expand: (node: CodeSymbol) => void;
}

function Relations({ map, node, expand }: { map: CodeMap; node: CodeSymbol; expand: (node: CodeSymbol) => void }) {
  const edges = map.edges.filter(edge => edge.source === node.id || edge.target === node.id);
  if (!edges.length) return null;
  const names = new Map(map.nodes.map(item => [item.id, item]));
  return <details className="map-relations"><summary>关系证据 · {edges.length}</summary>
    {edges.map((edge, i) => {
      const outgoing = edge.source === node.id;
      const neighbour = names.get(outgoing ? edge.target : edge.source);
      if (!neighbour) return null;
      return <button type="button" key={i} onClick={() => expand(neighbour)}>
        <code>{outgoing ? node.name : neighbour.name} → {outgoing ? neighbour.name : node.name}</code>
        <small>{edge.kind} · {evidenceNames[edge.evidence]}{edge.line ? ` · L${edge.line}` : ''}</small>
      </button>;
    })}
  </details>;
}

function SourceExcerpt({ projectId, repositoryId, revision, node }: {
  projectId: string; repositoryId: string; revision: string; node: CodeSymbol;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<string>();
  const [context, setContext] = useState<string>();
  const answer = expanded ? context : preview;
  const [error, setError] = useState<number>();
  useEffect(() => {
    if (!open || answer !== undefined) return;
    const controller = new AbortController();
    const path = `/projects/${projectId}/code/explore?repositoryId=${encodeURIComponent(repositoryId)}`;
    readAdmin<CodeAnswer>(path, controller.signal, {
      query: node.path, symbol: node.id, revision, source: true, mode: 'quick', budget: 8192,
      sourceLines: expanded ? 40 : 3,
    }).then(result => {
      if (controller.signal.aborted) return;
      if (result.revision !== revision) setError(409);
      else if (result.outcome === 'miss') setError(404);
      else if (expanded) setContext(result.text);
      else setPreview(result.text);
    }, reason => {
      if (!controller.signal.aborted) setError(reason instanceof ApiError ? reason.status : 0);
    });
    return () => controller.abort();
  }, [open, expanded, answer, projectId, repositoryId, revision, node.id, node.path]);
  return <>
    <button type="button" className="subtle" onClick={() => {
      setError(undefined); setExpanded(false); setOpen(true);
    }}>查看源码片段</button>
    {open && <Modal title="源码片段" onClose={() => setOpen(false)}>
      {(node.kind === 'file' || node.end >= node.line + 3) && <div className="map-source-actions">
        <button type="button" className="subtle" aria-expanded={expanded} onClick={() => {
          setError(undefined); setExpanded(!expanded);
        }}>{expanded ? '收起定义上下文' : '展开定义上下文'}</button>
        {expanded && node.end >= node.line + 40 && <span className="muted">仅显示定义前 40 行</span>}
      </div>}
      {error !== undefined ? <p role="alert">{failureText(error)}</p>
        : answer === undefined ? <p role="status">正在读取…</p> : <pre>{answer}</pre>}
    </Modal>}
  </>;
}

export function Inspector({ board, status, revision, indexedAt, map, node, scope, links, onOpen, close, expand }: InspectorProps) {
  const { file, symbol, directory } = scope;
  const href = file && giteaSource(status, revision, file, node?.line);
  const stats = status.stats;
  return <aside className="map-detail" aria-label="代码详情" key={symbol || file || directory}>
    <div className="map-title"><h2 tabIndex={-1}>{symbol ? '符号详情' : file ? '文件详情' : directory ? '模块详情' : '仓库概览'}</h2>
      {node && <span className="map-evidence" data-kind={node.evidence}>{evidenceNames[node.evidence]}</span>}
      <Tool label="收起详情" size={15} icon={X} onClick={close}/>
    </div>
    <section className="map-object">
      {node ? <>
        <h3>{node.name}</h3>
        <code>{node.path}:{node.line}</code>
        {node.signature && <pre>{node.signature}</pre>}
        {node.doc && <p>{node.doc}</p>}
        {status.permissions.includes('code.source') && <SourceExcerpt key={`${status.repositoryId}/${revision}/${indexedAt}/${node.id}`}
          projectId={board.project.id} repositoryId={status.repositoryId} revision={revision} node={node}/>}
        {node.evidence === 'name' && <p className="muted">仅按名称匹配，请在源码中核对。</p>}
        {map && node.id !== map.root && <button type="button" className="subtle" onClick={() => expand(node)}>
          以此符号展开<ChevronRight size={14} aria-hidden/></button>}
      </> : file ? <><h3>{file.split('/').at(-1)}</h3><code>{file}</code>
        {symbol && <p className="muted">引用的符号：<code>{symbol}</code></p>}</>
        : <><h3>{directory || status.repository}</h3>
          <code title={revision}>{revision.slice(0, 12)}</code>
          {indexedAt !== undefined && <p className="muted">索引于 {timestamp(indexedAt)}</p>}
          {revision === status.revision && !directory && <dl className="map-counts">
            <div><dt>文件</dt><dd>{status.files}</dd></div><div><dt>符号</dt><dd>{status.symbols}</dd></div>
            <div><dt>关系</dt><dd>{status.edges}</dd></div>
          </dl>}
          {!directory && <details className="map-query-stats">
            <summary>查询效果 · 索引服务启动以来</summary>
            <dl>
              <div><dt>命中 / 查询</dt><dd>{stats.hits} / {stats.queries} 次</dd></div>
              <div><dt>回答 token</dt><dd>{stats.tokens}</dd></div>
              <div><dt>建议回退</dt><dd>{stats.fallbacks} 次</dd></div>
              <div><dt>自报实际回退</dt><dd>{stats.reportedFallbacks ? `${stats.reportedFallbacks} 次` : '暂无回执'}</dd></div>
            </dl>
            <p className="muted">仅统计本仓库。实际回退只计带回执的自报，未上报不代表未发生。</p>
          </details>}
        </>}
      {href && <a className="primary" href={href} target="_blank" rel="noopener noreferrer">在 Gitea 查看<ExternalLink size={14} aria-hidden/></a>}
      {map && node && <Relations map={map} node={node} expand={expand}/>}
    </section>
    <WorkLinks board={board} links={links} scope={scope} onOpen={onOpen}/>
  </aside>;
}
