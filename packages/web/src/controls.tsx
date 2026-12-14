import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from 'react';
import { Check, Eye, EyeOff, type LucideIcon } from 'lucide-react';

export const tone = (color?: string) => ({ '--raw': color || 'var(--accent)' } as CSSProperties);
export const classes = (...names: (string | undefined | false)[]) => names.filter(Boolean).join(' ');

export function Tool({ icon: Icon, label, size = 17, className, ...props }: {
  icon: LucideIcon; label: string; size?: number;
} & ComponentProps<'button'>) {
  return <button type="button" className={classes('tool', className)} aria-label={label} title={label} {...props}>
    <Icon size={size} aria-hidden/>
  </button>;
}

export function PasswordField({ label, ...props }: { label: string } & ComponentProps<'input'>) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const [visible, show] = useState(false);
  useLayoutEffect(() => {
    const form = field.current?.form;
    const hide = () => show(false);
    form?.addEventListener('reset', hide);
    return () => form?.removeEventListener('reset', hide);
  }, []);
  return <div className="password-field">
    <label htmlFor={id}>{label}</label>
    <div>
      <input {...props} ref={field} id={id} type={visible ? 'text' : 'password'} spellCheck={false} autoCapitalize="none"/>
      <Tool icon={visible ? EyeOff : Eye} label={(visible ? '隐藏' : '显示') + label}
        disabled={props.disabled} aria-controls={id} onClick={() => show(value => !value)}/>
    </div>
  </div>;
}

// Native popovers stay above a modal drawer and out of scroll containers.
export function Pop({ trigger, label, children, className, wide, align = 'left', title, pressed }: {
  trigger: ReactNode; label: string; className?: string; wide?: boolean; align?: 'left' | 'right'; pressed?: boolean;
  title?: string; children: (close: () => void) => ReactNode;
}) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const native = 'showPopover' in HTMLElement.prototype;
  useLayoutEffect(() => {
    if (!native) return;
    const el = panel.current!;
    // Build long project / actor lists and the art gallery only when requested.
    const toggle = (e: ToggleEvent) => setOpen(e.newState === 'open');
    el.addEventListener('beforetoggle', toggle);
    return () => el.removeEventListener('beforetoggle', toggle);
  }, [native]);
  useLayoutEffect(() => {
    if (!open) return;
    const button = anchor.current!, el = panel.current!;
    function place() {
      if (native ? !el.matches(':popover-open') : el.hidden) return;
      const box = button.getBoundingClientRect();
      el.style.minWidth = Math.min(innerWidth - 24, box.width) + 'px';
      // Filtering changes the height of NOW and moves the trigger. Keep wide
      // panels centred on phones so a scroll cannot move the action under a tap.
      if (wide && innerWidth <= 767) {
        el.style.maxHeight = Math.max(96, innerHeight - 32) + 'px';
        el.style.left = Math.round((innerWidth - el.offsetWidth) / 2) + 'px';
        el.style.top = Math.max(8, Math.round((innerHeight - el.offsetHeight) / 2)) + 'px';
        return;
      }
      const above = box.top - 16, below = innerHeight - box.bottom - 16;
      const up = below < Math.min(el.scrollHeight + 2, 340) && above > below;
      el.style.maxHeight = Math.min(460, Math.max(96, up ? above : below)) + 'px';
      const x = align === 'right' ? box.right - el.offsetWidth : box.left;
      el.style.left = Math.max(10, Math.min(innerWidth - el.offsetWidth - 10, x)) + 'px';
      el.style.top = Math.max(8, up ? box.top - 6 - el.offsetHeight : box.bottom + 6) + 'px';
    }
    const observer = new ResizeObserver(place);
    observer.observe(el);
    observer.observe(button);
    function lightDismiss(e: PointerEvent | KeyboardEvent) {
      if (el.hidden) return;
      if (e instanceof KeyboardEvent) {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        button.focus({ preventScroll:true });
      } else if (el.contains(e.target as Node) || button.contains(e.target as Node)) return;
      setOpen(false);
    }
    if (!native) {
      document.addEventListener('pointerdown', lightDismiss);
      document.addEventListener('keydown', lightDismiss);
    }
    place();
    window.addEventListener('resize', place);
    document.addEventListener('scroll', place, true);
    return () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', lightDismiss);
      document.removeEventListener('keydown', lightDismiss);
      window.removeEventListener('resize', place);
      document.removeEventListener('scroll', place, true);
    };
  }, [align, wide, native, open]);
  const close = () => {
    if (native) panel.current?.hidePopover();
    else setOpen(false);
    anchor.current?.focus({ preventScroll: true });
  };
  return <>
    <button ref={anchor} type="button" className={classes('pop-trigger', className)} title={title}
      aria-label={label} aria-expanded={open} aria-pressed={pressed} aria-controls={id}
      popoverTarget={native ? id : undefined} onClick={native ? undefined : () => setOpen(!open)}>{trigger}</button>
    <div ref={panel} popover={native ? 'auto' : undefined} hidden={!native && !open} className={classes('pop', wide && 'wide')} id={id}
      onKeyDown={e => {
        if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
        if (!items.length) return;
        e.preventDefault();
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(at + (e.key === 'ArrowDown' ? 1 : at < 0 ? 0 : -1) + items.length) % items.length].focus();
      }}>{open && children(close)}</div>
  </>;
}

export function Choice({ active, children, onClick }: { active: boolean; children: ReactNode; onClick: () => void }) {
  return <button type="button" className="choice" aria-pressed={active} onClick={onClick}>
    {children}{active && <Check size={15} className="tick" aria-hidden/>}
  </button>;
}
