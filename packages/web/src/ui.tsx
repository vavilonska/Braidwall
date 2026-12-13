import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import { Bot, BookOpen, Clock, Code, GitBranch, Layers, Rocket, Terminal, User, X } from 'lucide-react';
import { statusLabels, type Actor, type Board, type Lane, type Project, type Status } from '@braidwall/shared';

const icons = {
  bot: Bot, user: User, terminal: Terminal, clock: Clock, layers: Layers,
  code: Code, book: BookOpen, rocket: Rocket, 'git-branch': GitBranch,
};

export const statusColors: Record<Status, string> = {
  active: 'var(--success)', running: 'var(--running)', done: 'var(--accent)',
  sealed: 'var(--warning)', rejected: 'var(--danger)', paused: 'var(--paused)',
};

export function label(project: Project, status: Status) {
  return project.statusLabels[status] ?? statusLabels[status];
}

export function StatusBadge({ project, status }: { project: Project; status: Status }) {
  const text = label(project, status);
  return <span className="bw-status" title={text} style={{ color: statusColors[status] }}>{text}</span>;
}

export function LaneIcon({ lane, size = 14 }: { lane: Lane; size?: number }) {
  const Icon = icons[lane.icon];
  return <Icon aria-hidden="true" size={size} color={lane.color} />;
}

// Shared by the filters, overview and every visible card in a board snapshot.
const indexes = new WeakMap<Board, { actors: Map<string, Actor>; lanes: Map<string, Lane> }>();
export function indexBoard(board: Board) {
  let index = indexes.get(board);
  if (!index) {
    index = {
      actors: new Map(board.actors.map(actor => [actor.id, actor])),
      lanes: new Map(board.lanes.map(lane => [lane.id, lane])),
    };
    indexes.set(board, index);
  }
  return index;
}

export function ActorChips({ board, ids, limit = ids.length }: { board: Board; ids: string[]; limit?: number }) {
  const { actors } = indexBoard(board);
  const visible = ids.length > limit ? ids.slice(0, limit) : ids;
  return <span className="bw-actors">
    {visible.map(id => {
      const actor = actors.get(id);
      if (!actor) return <span key={id} className="bw-actor">{id}</span>;
      const Icon = icons[actor.icon];
      const name = actor.origin === 'key' ? `写钥 · ${actor.name}` : actor.name;
      return <span key={id} className="bw-actor" style={{ color: actor.color }} title={`${name} · ${actor.slug} · ${actor.id}`}>
        <Icon aria-hidden="true" size={13} /><span>{name}</span>
      </span>;
    })}
    {ids.length > limit && <span className="bw-actor" aria-label={`另有 ${ids.length - limit} 位负责方`}>+{ids.length - limit}</span>}
  </span>;
}

interface ModalProps {
  title: string;
  onClose: () => void;
  children: ReactNode;
  drawer?: boolean;
}

export function Modal({ title, onClose, children, drawer }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.setAttribute('closedby', 'any');
    dialog.showModal();
    const fallback = !('closedBy' in HTMLDialogElement.prototype);
    let pressed: number | null = null;
    function outside(e: PointerEvent) {
      const rect = dialog.getBoundingClientRect();
      return e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom;
    }
    function down(e: PointerEvent) {
      pressed = e.button === 0 && outside(e) ? e.pointerId : null;
    }
    function up(e: PointerEvent) {
      if (pressed === e.pointerId && outside(e)) dialog.close();
      pressed = null;
    }
    if (fallback) {
      dialog.addEventListener('pointerdown', down);
      dialog.addEventListener('pointerup', up);
    }
    return () => {
      dialog.removeEventListener('pointerdown', down);
      dialog.removeEventListener('pointerup', up);
      dialog.close();
      if (document.activeElement === document.body) {
        const target = opener instanceof HTMLElement && opener.isConnected && opener !== document.body
          ? opener : document.querySelector<HTMLElement>('[aria-current="page"]');
        target?.focus({ preventScroll: true });
      }
    };
  }, []);

  return <dialog ref={ref} className={`bw-dialog${drawer ? ' bw-drawer' : ''}`} aria-labelledby={heading}
    onClose={event => { if (!event.currentTarget.open) onClose(); }}>
    <header className="bw-dialog-head">
      <h2 id={heading}>{title}</h2>
      <button type="button" aria-label={drawer ? '关闭管理' : '关闭详情'} onClick={() => ref.current?.close()}>
        <X aria-hidden="true" size={18} />
      </button>
    </header>
    <div className="bw-dialog-body">{children}</div>
  </dialog>;
}
