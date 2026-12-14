import { useMemo, useState } from 'react';
import { Clock3, CornerDownRight } from 'lucide-react';
import type { Board, WallNode } from '@braidwall/shared';
import { useToday } from './clock.tsx';
import { ActorChips, dayName, elapsed, Emblem, indexBoard, StatusBadge } from './ui.tsx';
import { tone } from './controls.tsx';

interface FeedProps {
  board: Board;
  nodes: WallNode[];
  onOpen: (node: WallNode) => void;
}

const batchSize = 60;

export function MobileFeed({ board, nodes, onOpen }: FeedProps) {
  const [count, setCount] = useState(batchSize);
  const { lanes } = indexBoard(board);
  const today = useToday();
  const sorted = useMemo(() => [...nodes].sort((a, b) => b.date.localeCompare(a.date)), [nodes]);
  const names = useMemo(() => new Map(board.nodes.map(node => [node.id, node.title])), [board.nodes]);
  const days = useMemo(() => {
    const groups = new Map<string, WallNode[]>();
    for (const node of sorted.slice(0, count)) {
      const group = groups.get(node.date);
      if (group) group.push(node);
      else groups.set(node.date, [node]);
    }
    return [...groups];
  }, [sorted, count]);
  return <section className="feed" aria-label="竖向时间动态流">
    {days.map(([date, entries]) => <section key={date} className="day">
      <h3><time dateTime={date} title={date}>
        {date === today ? '今天' : date.slice(0,4) === today.slice(0,4) ? date.slice(5).replace('-', ' / ') : date}
      </time> {dayName(date)}</h3>
      <div>{entries.map(node => {
        const lane = lanes.get(node.laneId);
        const parents = node.parents.map(id => names.get(id) ?? id).join(' / ');
        return <button type="button" key={node.id} className="story" onClick={() => onOpen(node)} style={tone(lane?.color)}>
          <Emblem lane={lane}/><span className="story-body">
            <span className="row"><span className="story-lane cut">{lane?.name}</span>
              <StatusBadge project={board.project} status={node.status}/>
            </span>
            <strong>{node.title}</strong>
            <span className="story-summary">
              {node.summary && <span className="story-note">{node.summary}</span>}
              {parents && <small title={parents} className="story-parents"><CornerDownRight size={13} aria-hidden/>承接自 {parents}</small>}
            </span>
            <span className="row"><ActorChips board={board} ids={node.actors}/>
              {node.durationMs !== null && <span className="duration"><Clock3 size={13} aria-hidden/>{elapsed(node.durationMs)}</span>}
            </span>
          </span>
        </button>;
      })}</div>
    </section>)}
    {sorted.length > count && <button type="button" className="subtle load-more"
      onClick={() => setCount(current => current + batchSize)}>加载更多记录（剩余 {sorted.length - count} 条）</button>}
  </section>;
}
