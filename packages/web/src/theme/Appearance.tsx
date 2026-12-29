import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import { flushSync } from 'react-dom';
import { Moon, Palette, Sun, X } from 'lucide-react';
import { Pop, Tool } from '../controls.tsx';
import {
  appearanceKey, applyAppearance, defaults, parseAppearance, readChoice, writeChoice, type Appearance,
} from './preferences.ts';

const Preferences = createContext<{
  values: Appearance;
  change: (next: Appearance) => void;
  toggle: () => void;
}>(null!);

export function Brand() {
  return <span className="brand">
    <svg width="34" height="34" viewBox="0 0 36 36" fill="none" aria-hidden>
      <defs>
        <linearGradient id="thread" x1="0" x2="1" y1="0" y2="1">
          <stop stopColor="var(--brand-1)"/><stop offset="1" stopColor="var(--brand-2)"/>
        </linearGradient>
      </defs>
      <g strokeWidth="4.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 10 16 3.5Q18 2.4 20 3.5L32 10 20 16.5Q18 17.6 16 16.5Z" stroke="url(#thread)"/>
        <path d="M4 18 16 24.5Q18 25.6 20 24.5L32 18" stroke="var(--brand-1)"/>
        <path d="M4 26 16 32.5Q18 33.6 20 32.5L32 26" stroke="var(--brand-2)"/>
      </g>
    </svg>
    <span>Braidwall</span>
  </span>;
}

function Pigments() {
  return <svg className="paint-filters" aria-hidden="true" width="0" height="0">
    <defs>
      <filter id="gold-ink" colorInterpolationFilters="sRGB">
        <feColorMatrix type="saturate" values="0"/>
        <feComponentTransfer>
          <feFuncR type="table" tableValues="0.796 0.753 0.361 0.216 0.120 0.039"/>
          <feFuncG type="table" tableValues="0.725 0.697 0.439 0.270 0.157 0.063"/>
          <feFuncB type="table" tableValues="0.580 0.573 0.510 0.321 0.195 0.090"/>
        </feComponentTransfer>
      </filter>
    </defs>
  </svg>;
}

export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [values, set] = useState(() => parseAppearance(readChoice(appearanceKey)));
  const localChange = useRef(false);
  useLayoutEffect(() => {
    applyAppearance(values);
    if (localChange.current) {
      localChange.current = false;
      writeChoice(appearanceKey, JSON.stringify(values));
    }
  }, [values]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === appearanceKey || event.key === null) set(parseAppearance(event.newValue));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  function change(next: SetStateAction<Appearance>) {
    localChange.current = true;
    set(next);
  }
  function toggle() {
    // View transitions may run their callbacks after the next click.
    const flip = () => change(previous => ({ ...previous, dark: !previous.dark }));
    if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return flip();
    const transition = document.startViewTransition(() => flushSync(flip));
    // A second click or a hidden tab can skip the animation.
    transition.ready.catch(() => {});
  }
  return <Preferences.Provider value={{values, change, toggle}}>
    <Pigments/>{children}
  </Preferences.Provider>;
}

export function ModeSwitch() {
  const { values, toggle } = useContext(Preferences);
  return <button type="button" className="mode-switch" role="switch" aria-checked={values.dark}
    aria-label="黑金夜间模式" title={values.dark ? '切换至青花日间模式' : '切换至黑金夜间模式'} onClick={toggle}>
    <Moon aria-hidden size={18}/><Sun aria-hidden size={19}/>
  </button>;
}

function TonePanel({dismiss}: {dismiss: () => void}) {
  const { values, change } = useContext(Preferences);
  return <div className="tone-form">
    <div className="row"><strong>纸墨调节</strong><Tool icon={X} label="收起调节" size={16} onClick={dismiss}/></div>
    {([['grain','纸纹深浅'], ['ink','山水浓淡']] as const).map(([key, label]) =>
      <label key={key} className={'tone-'+key}>
        <span className="row">{label}<output>{values[key]}%</output></span>
        <input type="range" min="0" max="100" aria-label={label} value={values[key]}
          onChange={e => change({...values, [key]:Number(e.target.value)})}/>
      </label>
    )}
    <div className="row"><button type="button" className="quiet" onClick={() => change({...defaults, dark:values.dark})}>恢复默认</button>
      <button type="button" className="primary" onClick={dismiss}>完成</button>
    </div>
  </div>;
}

export function PaperSettings() {
  return <Pop className="tool paper-settings" label="纸墨调节" title="纸墨调节" align="right"
    trigger={<Palette aria-hidden size={18}/>}>
    {close => <TonePanel dismiss={close}/>}
  </Pop>;
}

export function GateFrame({ children }: { children: ReactNode }) {
  return <main className="bw-gate"><section className="bw-card">
    <div className="gate-brand"><Brand/><ModeSwitch/></div>
    <h1>项目态势墙</h1>
    {children}
  </section></main>;
}
