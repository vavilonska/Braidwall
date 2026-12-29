// The only stored data are presentation choices. A fresh browser starts on white xuan.
export const defaults = { dark: false, grain: 64, ink: 46 };
export type Appearance = typeof defaults;
export const appearanceKey = 'braidwall.appearance.v1';

function percent(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.max(0, Math.min(value, 100))) : fallback;
}

export function parseAppearance(raw: string | null): Appearance {
  try {
    const data = JSON.parse(raw || '{}');
    return {
      dark: data?.dark === true,
      grain: percent(data?.grain, defaults.grain),
      ink: percent(data?.ink, defaults.ink),
    };
  } catch {
    return defaults;
  }
}

export function readChoice(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writeChoice(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    // Storage may be disabled on a kiosk. Changes can still apply to this page.
    return false;
  }
}

export function applyAppearance({ dark, grain, ink }: Appearance) {
  const root = document.documentElement;
  root.dataset.mode = dark ? 'dark' : 'light';
  root.style.colorScheme = dark ? 'dark' : 'light';
  const background = dark ? '#0b1118' : '#f3f7f9';
  root.style.backgroundColor = background;
  root.style.setProperty('--grain', String(grain / 100));
  root.style.setProperty('--ink-density', String(ink / 100));
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', background);
}
