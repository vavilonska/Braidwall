import { useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import {
  Archive, Bot, BookOpen, CircleCheck, CircleDashed, CirclePause, CircleX, Clock3, Code2, FastForward,
  GitBranch, Layers, Rocket, Settings2, Terminal, UserRound, X, type LucideIcon,
} from 'lucide-react';
import { statusLabels, type Actor, type Board, type Lane, type Project, type Status } from '@braidwall/shared';
import { classes, tone } from './controls.tsx';
import { ModeSwitch, PaperSettings } from './theme/Appearance.tsx';

export const pad = (n: number) => String(n).padStart(2, '0');
export const timeOf = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
export function elapsed(ms: number, live = false) {
  const s = Math.floor(Math.max(ms, 0) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  if (live) return [h, m, s % 60].map(pad).join(':');
  if (h >= 24) return Math.floor(h / 24) + 'd ' + h % 24 + 'h';
  if (s < 60) return s + 's';
  return (h ? h + 'h ' : '') + (m || !h ? m + 'm' : '');
}
export function dayName(date: string) {
  return '周' + '日一二三四五六'[new Date(date + 'T12:00:00').getDay()];
}
export const laneIcons: Record<Lane['icon'], [LucideIcon, string]> = {
  layers: [Layers, '图层'], book: [BookOpen, '图册'], rocket: [Rocket, '发行'],
  'git-branch': [GitBranch, '分支'], code: [Code2, '代码'], terminal: [Terminal, '终端'],
  bot: [Bot, '助手'], user: [UserRound, '成员'], clock: [Clock3, '时间'],
};
export const stateIcons: Record<Status, LucideIcon> = {
  active: CircleDashed, running: FastForward, done: CircleCheck, sealed: Archive,
  rejected: CircleX, paused: CirclePause,
};

export function label(project: Project, status: Status) {
  return project.statusLabels[status] ?? statusLabels[status];
}

export function StatusBadge({ project, status, plain = false }: { project: Project; status: Status; plain?: boolean }) {
  const Icon = stateIcons[status];
  const text = label(project, status);
  return <span className={classes('state', status, plain && 'plain')} title={text}>
    <Icon aria-hidden size={13}/><span className="cut">{text}</span>
  </span>;
}

export function Emblem({ lane, small = false }: { lane?: Pick<Lane, 'color' | 'icon'>; small?: boolean }) {
  const Icon = laneIcons[lane?.icon ?? 'layers'][0];
  return <span className={classes('emblem', small && 'small')} style={tone(lane?.color)}><Icon size={small ? 15 : 20} aria-hidden/></span>;
}

export function LaneIcon({ lane, size = 14 }: { lane: Lane; size?: number }) {
  const Icon = laneIcons[lane.icon][0];
  return <Icon size={size} aria-hidden color="var(--lane)" style={tone(lane.color)}/>;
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

export function ActorChips({ board, ids, all = false }: { board: Board; ids: string[]; all?: boolean }) {
  const { actors } = indexBoard(board);
  return <span className={classes('credits', all && 'all')}>
    {(all ? ids : ids.slice(0, 2)).map((id, i) => {
      const actor = actors.get(id);
      const Icon = laneIcons[actor?.icon ?? 'user'][0];
      const name = actor ? (actor.origin === 'key' ? '写钥 · ' : '') + actor.name : id;
      return <span className="credit" key={id} style={tone(actor?.color)} title={actor ? name + ' · ' + actor.slug + ' · ' + actor.id : id}>
        <i><Icon size={12} strokeWidth={2.1} aria-hidden/></i>
        <span className={all || !i ? 'cut' : 'sr'}>{name}</span>
      </span>;
    })}
    {!all && ids.length > 2 && <small>+{ids.length - 2}</small>}
    {!ids.length && '未署名'}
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
  function dismiss() {
    const dialog = ref.current;
    if (!dialog?.open || dialog.inert) return;
    if (!drawer || matchMedia('(prefers-reduced-motion: reduce)').matches) return dialog.close();
    dialog.inert = true;
    const exit = dialog.animate([{opacity: 0, transform: 'translateX(22px)'}], {
      duration: 170, easing: 'cubic-bezier(.36,0,.68,.32)', fill: 'forwards',
    });
    const finish = () => { if (dialog.open) dialog.close(); };
    void exit.finished.then(finish, finish);
  }
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.setAttribute('closedby', 'any');
    dialog.showModal();
    dialog.querySelector('h2')?.focus({ preventScroll: true });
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
      if (pressed === e.pointerId && outside(e)) dismiss();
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
          ? opener : document.querySelector<HTMLElement>('.project-picker, .manage');
        target?.focus({ preventScroll: true });
      }
    };
  }, []);

  return <dialog ref={ref} className={classes('bw-dialog', drawer ? 'drawer' : 'detail')} aria-labelledby={heading}
    onCancel={e => { e.preventDefault(); dismiss(); }}
    onClose={event => { if (!event.currentTarget.open) onClose(); }}>
    <header className="sheet-header">
      <h2 tabIndex={-1} id={heading}>{drawer && <Settings2 size={19} aria-hidden/>}{title}</h2>
      {drawer && <PaperSettings/>}
      <ModeSwitch/>
      <button type="button" className="tool close-dialog" aria-label={drawer ? '关闭管理' : '关闭详情'} onClick={dismiss}>
        <X aria-hidden="true" size={18} />
      </button>
    </header>
    <div className="bw-dialog-body">{children}</div>
  </dialog>;
}
