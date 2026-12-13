import { useMemo, useState } from 'react';
import { ArrowRight, CornerDownRight } from 'lucide-react';
import type { Board, WallNode } from '@braidwall/shared';
import { ActorChips, indexBoard, LaneIcon, StatusBadge, statusColors } from './ui.tsx';
import { Elapsed } from './OverviewNow.tsx';

interface FeedProps {
  board: Board;
  nodes: WallNode[];
  laneId: string;
  onLane: (id: string) => void;
  onOpen: (node: WallNode) => void;
  onWall: () => void;
}

const batchSize = 60;

export function MobileFeed({ board, nodes, laneId, onLane, onOpen, onWall }: FeedProps) {
  const [count, setCount] = useState(batchSize);
  const { lanes } = indexBoard(board);
  const sorted = useMemo(() => [...nodes].sort((a, b) => b.date.localeCompare(a.date)), [nodes]);
  const names = useMemo(() => new Map(board.nodes.map(node => [node.id, node.title])), [board]);
  return <section className="bw-feed" aria-label="竖向时间动态流">
    <div className="bw-lane-cards">
      {board.lanes.map(lane => <button key={lane.id} className="bw-entry" style={{ borderLeftColor: lane.color }}
        aria-pressed={laneId === lane.id} onClick={() => onLane(lane.id === laneId ? '' : lane.id)}>
        <span className="bw-between">
          <strong className="bw-truncate"><LaneIcon lane={lane} /> {lane.name}</strong>
          <StatusBadge project={board.project} status={lane.status} />
        </span>
        {lane.description && <span className="bw-clamp">{lane.description}</span>}
      </button>)}
    </div>
    <div className="bw-card">
      <div className="bw-between bw-feed-head">
        <h2>时间轴记录（最新在上）<span role="status">{sorted.length} 条记录</span></h2>
        <button onClick={onWall}>切到泳道画布 <ArrowRight size={14} aria-hidden="true" /></button>
      </div>
      {!sorted.length && <p className="bw-empty">没有匹配的记录。</p>}
      <ol>
        {sorted.slice(0, count).map(node => {
          const lane = lanes.get(node.laneId);
          return <li key={node.id}>
            <span className="bw-dot" aria-hidden="true" style={{ color: statusColors[node.status] }} />
            <button className="bw-entry" onClick={() => onOpen(node)}>
              <span className="bw-between">
                <time>{node.date}</time>
                {lane && <span className="bw-truncate"><LaneIcon lane={lane} /> {lane.name}</span>}
                <StatusBadge project={board.project} status={node.status} />
              </span>
              <strong>{node.title}</strong>
              {node.summary && <span className="bw-clamp">{node.summary}</span>}
              <span className="bw-between bw-entry-foot">
                <ActorChips board={board} ids={node.actors} limit={3} />
                {node.durationMs !== null && <Elapsed ms={node.durationMs} />}
              </span>
              {node.parents.length > 0 && <span className="bw-clamp">
                <CornerDownRight aria-hidden="true" size={13} /> 承接自：{node.parents.map(id => names.get(id)).join(' / ')}
              </span>}
            </button>
          </li>;
        })}
      </ol>
      {sorted.length > count && <button onClick={() => setCount(current => current + batchSize)}>加载更多记录</button>}
    </div>
  </section>;
}
