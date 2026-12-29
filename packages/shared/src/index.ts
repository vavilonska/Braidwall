import type { NowItem, Snapshot } from './schema.ts';
export * from './schema.ts';
export * from './activity.ts';
export * from './code.ts';
export * from './code-source.ts';
export * from './ssh.ts';

export const maxJsonBytes = 8 * 1024 * 1024;

// One compact record per line keeps Git diffs useful without expanding every
// parent ID, credit and attachment into a separate indented line.
export function snapshotText(snapshot: Snapshot): string {
  const lines = ['{', `  "schema": ${JSON.stringify(snapshot.schema)},`, `  "project": ${JSON.stringify(snapshot.project)}`];
  for (const field of ['actors', 'lanes', 'nodes', 'now'] as const) {
    const records = snapshot[field];
    lines[lines.length - 1] += ',';
    lines.push(`  "${field}": [`);
    for (let i = 0; i < records.length; i++) {
      lines.push(`    ${JSON.stringify(records[i])}${i + 1 < records.length ? ',' : ''}`);
    }
    lines.push('  ]');
  }
  lines.push('}', '');
  return lines.join('\n');
}

// Light enough to read on a dark wall, stable across clients and restarts.
const palette = ['#38bdf8', '#fbbf24', '#2dd4bf', '#a78bfa', '#fb923c', '#a3e635', '#f472b6', '#818cf8', '#34d399', '#fb7185'];
export function actorColor(seed: string): string {
  let hash = 2166136261;
  for (const ch of seed) hash = Math.imul(hash ^ ch.codePointAt(0)!, 16777619);
  return palette[(hash >>> 0) % palette.length];
}

export function isStale(run: NowItem, now: number): boolean {
  return now >= run.lastHeartbeatAt + run.staleAfterSec * 1000;
}

export function duration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(sec / 60);
  const hour = Math.floor(min / 60);
  if (hour >= 24) return `${Math.floor(hour / 24)}天${hour % 24}小时`;
  if (hour) return `${hour}小时${min % 60}分`;
  return min ? `${min}分${sec % 60}秒` : `${sec}秒`;
}

export function localDate(time: number): string {
  const d = new Date(time);
  return [d.getFullYear().toString().padStart(4, '0'), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

export function artifactUrl(value: string): string | null {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
  return url.href;
}
