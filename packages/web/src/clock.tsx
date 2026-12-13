import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { localDate } from '@braidwall/shared';

const Clock = createContext(0);
const Today = createContext('');
export const useNow = () => useContext(Clock);
export const useToday = () => useContext(Today);

// Only the clock and running tasks need per-second renders. The canvas and
// date-window filters subscribe separately to the local calendar boundary.
export function ServerClock({ offset, children }: { offset: number; children: ReactNode }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const update = () => tick(n => n + 1);
    const timer = window.setInterval(update, 1000);
    document.addEventListener('visibilitychange', update);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);
  const now = Date.now() + offset;
  return <Clock.Provider value={now}><Today.Provider value={localDate(now)}>{children}</Today.Provider></Clock.Provider>;
}

export function timestamp(time: number) {
  return `${localDate(time)} ${new Date(time).toTimeString().slice(0, 8)}`;
}
