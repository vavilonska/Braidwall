import { useMemo, useState } from 'react';
import { ChevronRight, Network } from 'lucide-react';
import { isStale, type Board, type CodeLink, type CodeRef, type NowItem, type Project, type WallNode } from '@braidwall/shared';
import { useNow } from '../clock.tsx';
import { indexBoard } from '../ui.tsx';
import { failureText, useAdminRead, type ReadResult } from './data.ts';
import { relatedCode, type Scope } from './model.ts';

export function useCodeLinks(project: Project, enabled: boolean) {
  return useAdminRead<CodeLink[]>(enabled ? `/projects/${project.id}/code/links` : undefined, project.boardVersion);
}

export type Links = ReadResult<CodeLink[]>;
export type OpenItem = (target: { nodeId: string } | { runId: string }) => void;

function LinkStatus({ links }: { links: Links }) {
  return links.error !== undefined ? <div className="map-feedback" role="alert">
    <span>关联读取失败。{failureText(links.error)}</span><button type="button" className="quiet" onClick={links.reload}>重试</button>
  </div> : <p role="status" className="muted">读取代码关联…</p>;
}

export function LinkedCode({ item, links, onOpen }: {
  item: NowItem | WallNode; links: Links; onOpen: (ref: CodeRef) => void;
}) {
  if (links.error === 404) return null;
  if (!links.value) return <LinkStatus links={links}/>;
  const entry = links.value.find(link => 'runId' in item ? link.target === 'run' && link.id === item.runId
    : link.target === 'node' && link.id === item.id);
  return entry?.refs.length ? <section className="bw-links map-references">
    <h3>代码地图 · 回看当时版本</h3>
    {entry.refs.map((ref, index) => <button type="button" key={index} onClick={() => onOpen(ref)}>
      <Network size={15} aria-hidden/><span><code>{ref.path}</code>{ref.symbol && <small>符号 · {ref.symbol}</small>}</span>
      <code title={ref.revision}>{ref.revision.slice(0, 8)}</code><ChevronRight size={14} aria-hidden/>
    </button>)}
  </section> : null;
}

function RunActivity({ run }: { run: NowItem }) {
  const stale = isStale(run, useNow());
  return stale ? <em className="map-unconfirmed">待确认</em> : <i aria-hidden/>;
}

export function WorkLinks({ board, links, scope, onOpen }: {
  board: Board; links: Links; scope: Scope; onOpen: OpenItem;
}) {
  const [limit, setLimit] = useState(12);
  const { directory, file, symbol } = scope;
  const matches = useMemo(() => {
    if (!links.value) return;
    const { runs, nodes } = relatedCode(links.value, { directory, file, symbol });
    return {
      runs:board.now.filter(run => runs.has(run.runId)),
      runRevisions:runs,
      milestones:board.nodes.filter(node => nodes.has(node.id)).sort((a, b) => b.date.localeCompare(a.date)),
      revisions:nodes,
    };
  }, [board, links.value, directory, file, symbol]);
  if (!matches) return <LinkStatus links={links}/>;
  const { actors } = indexBoard(board);
  return <>
    <section className="map-related">
      <h3>当前工作</h3>
      {!matches.runs.length && <p className="muted">暂无关联的 NOW</p>}
      {matches.runs.slice(0, limit).map(run => <button type="button" key={run.runId} onClick={() => onOpen({ runId:run.runId })}>
        <RunActivity run={run}/><span>{run.title}<small>
          {run.actors.map(id => actors.get(id)?.name).filter(Boolean).join('、') || '未署名'} · 关联版本
          {[...matches.runRevisions.get(run.runId)!].map(revision =>
            <code key={revision} title={revision}>{revision.slice(0, 8)}</code>)}
        </small></span>
        <ChevronRight size={15} aria-hidden/>
      </button>)}
    </section>
    <section className="map-related">
      <h3>关联里程碑</h3>
      {!matches.milestones.length && <p className="muted">暂无关联的里程碑</p>}
      {matches.milestones.slice(0, limit).map(node => <button type="button" key={node.id} onClick={() => onOpen({ nodeId:node.id })}>
        <span>{node.title}<small>{[...matches.revisions.get(node.id)!].map(revision =>
          <code key={revision} title={revision}>{revision.slice(0, 8)}</code>)}</small></span>
        <ChevronRight size={15} aria-hidden/>
      </button>)}
    </section>
    {Math.max(matches.runs.length, matches.milestones.length) > limit && <button type="button" className="quiet"
      onClick={() => setLimit(limit + 12)}>显示更多关联</button>}
  </>;
}
