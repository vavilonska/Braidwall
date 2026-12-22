import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Pencil } from 'lucide-react';
import { artifactUrl, isStale, type Board, type NowItem, type WallNode } from '@braidwall/shared';
import { timestamp, useNow } from './clock.tsx';
import { ActorChips, indexBoard, LaneIcon, Modal, StatusBadge } from './ui.tsx';
import { Elapsed, Stale } from './OverviewNow.tsx';

interface Props {
  board: Board;
  item: WallNode | NowItem;
  onJump: (node: WallNode) => void;
  onEdit?: (item: WallNode | NowItem) => void;
  onClose: () => void;
  children?: ReactNode;
}

function RunTiming({ run }: { run: NowItem }) {
  const now = useNow();
  return <section className="bw-detail-section">
    <div className="bw-detail-tags">
      <Elapsed ms={now - run.startedAt} />{isStale(run, now) && <Stale />}
    </div>
    <p>开始时间：{timestamp(run.startedAt)}</p>
    <p>最近心跳：{timestamp(run.lastHeartbeatAt)}</p>
    <p>心跳间隔超过 {run.staleAfterSec} 秒将标记为疑似滞留，不会自动结束任务。</p>
  </section>;
}

function NodeContent({ board, node, onJump }: { board: Board; node: WallNode; onJump: Props['onJump'] }) {
  const parents = board.nodes.filter(n => node.parents.includes(n.id));
  const children = board.nodes.filter(n => n.parents.includes(node.id));
  return <>
    <div className="bw-detail-grid">
      <section className="bw-detail-section"><h3>为什么要做这一步</h3><p>{node.why || '未填写'}</p></section>
      <section className="bw-detail-section"><h3>核心结论 / 裁决</h3><p>{node.conclusion || '未填写'}</p></section>
    </div>
    <section className="bw-detail-section"><h3>下一步 / 后续去向</h3><p>{node.nextStep || '未填写'}</p></section>
    {node.artifacts.length > 0 && <section>
      <h3>关联代码 / 文档 / 证据入口</h3>
      <div className="bw-detail-tags bw-artifacts">{node.artifacts.map((value, index) => {
        const href = artifactUrl(value);
        return href ? <a key={index} target="_blank" href={href} rel="noopener noreferrer">{value}</a>
          : <code key={index}>{value}</code>;
      })}</div>
    </section>}
    <div className="bw-detail-grid">
      {([['上游来源', parents, ArrowLeft, '本路线起点'], ['下游派生', children, ArrowRight, '当前末端节点']] as const)
        .map(([name, nodes, Icon, empty]) => <section className="bw-links" key={name}>
          <h3>{name} ({nodes.length})</h3>
          {!nodes.length && <p>{empty}</p>}
          {nodes.map(next => <button key={next.id} onClick={() => onJump(next)}>
            <Icon size={15} aria-hidden="true" /><span>{next.title}</span><time>{next.date.slice(5)}</time>
          </button>)}
        </section>)}
    </div>
  </>;
}

export function NodeDialog({ board, item, onJump, onEdit, onClose, children }: Props) {
  const { lanes, actors } = indexBoard(board);
  const lane = item.laneId ? lanes.get(item.laneId) : undefined;
  const author = actors.get(item.submittedBy);
  const id = 'id' in item ? item.id : item.runId;
  const top = useRef<HTMLDivElement>(null);
  const previous = useRef(id);
  useLayoutEffect(() => {
    if (id === previous.current) return;
    previous.current = id;
    const body = top.current!.parentElement!;
    body.scrollTop = 0;
    body.closest('dialog')?.querySelector('h2')?.focus({ preventScroll: true });
  }, [id]);

  return <Modal title={item.title} onClose={onClose}>
    <div className="bw-detail" ref={top}>
      <div className="bw-detail-tags">
        {lane && <span><LaneIcon lane={lane} /> {lane.name}</span>}
        <StatusBadge project={board.project} status={'status' in item ? item.status : 'active'} />
        {'date' in item && <time>{item.date}</time>}
        {'durationMs' in item && item.durationMs !== null && <Elapsed ms={item.durationMs} />}
        {onEdit && <button className="primary bw-edit" onClick={() => onEdit(item)}><Pencil size={14} aria-hidden="true" />编辑 / 补录</button>}
      </div>
      <div className="bw-attribution">
        <div>负责方（贡献署名）{item.actors.length ? <ActorChips board={board} ids={item.actors} all /> : '未署名'}</div>
        <div>真实提交者 <span>{author?.origin === 'key' && '写钥 · '}{author?.name} · <code>{item.submittedBy}</code></span></div>
      </div>
      <section className="bw-detail-section"><h3>一句话摘要</h3><p>{item.summary || '未填写'}</p></section>
      {children}
      {'runId' in item ? <RunTiming run={item} /> : <NodeContent board={board} node={item} onJump={onJump} />}
      <footer className="bw-between"><code>{'runId' in item ? '运行' : '节点'} {item.slug} · {id}</code>
        <button className="subtle" onClick={onClose}>关闭</button>
      </footer>
    </div>
  </Modal>;
}
