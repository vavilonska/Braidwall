// The stable project ID, rather than its editable name, determines the default motif.
function hash(value: string) {
  let n = 2166136261;
  for (let i = 0; i < value.length; i++) n = Math.imul(n ^ value.charCodeAt(i), 16777619);
  return n >>> 0;
}

export const patterns = ['竹石', '梅雀', '荷塘', '花蝶', '归帆', '楼阁', '云鹤', '游鲤'] as const;

export function projectPattern(projectId: string, variation = 0) {
  const motif = patterns[(hash(projectId) + variation) % patterns.length];
  const detail = hash('brush/' + projectId + '/' + variation);
  const scene = hash(projectId + '/composition/' + variation);
  return {
    motif,
    mirror: !!(scene & 0x400000),
    offset: (scene >>> 6) % 37 - 18,
    lift: (scene >>> 13) % 25 - 12,
    angle: (scene >>> 21) % 19 - 9,
    scale: .84 + (detail >>> 8) % 25 / 100,
    accent: (detail >>> 17) % 3,
    wash: .44 + (detail >>> 22) % 30 / 100,
    grain: detail % 255 + 1,
  };
}
export type Pattern = ReturnType<typeof projectPattern>;
export type Motif = Pattern['motif'];

export function variationFor(projectId: string, motif?: Motif | null) {
  if (!motif) return 0;
  const start = hash(projectId) % patterns.length;
  return (patterns.indexOf(motif) - start + patterns.length) % patterns.length;
}
