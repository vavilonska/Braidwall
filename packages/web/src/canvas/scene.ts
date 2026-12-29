export type Lod = 'mark' | 'card' | 'detail';
export type View = { x: number; y: number; z: number; follow: boolean };
export type Rect = { x: number; y: number; w: number; h: number };
export type Box = Rect & { id: string; members: string[] };
export type Scene<B extends Box = Box> = {
  width: number;
  height: number;
  boxes: B[];
  inset?: { left: number; top: number };
};
export type Variant = 'wall' | 'spread' | 'tree' | 'time';
export type Size = { w: number; h: number };
export type Point = { x: number; y: number };
export type CameraApi = {
  capture(): View;
  locate(id: string, smooth?: boolean): void;
  fit(): void;
  zoomBy(delta: number): void;
  latest(): void;
};

export function boxFor(scene: Scene, id: string): Box | undefined {
  return id ? scene.boxes.find(b => b.id === id || b.members.includes(id)) : undefined;
}

export function filterTarget(scene: Scene, view: View, size: Size, selected: string): string | undefined {
  if (boxFor(scene, selected)) return;
  let first: string | undefined;
  const insetL = scene.inset?.left ?? 0;
  const insetT = scene.inset?.top ?? 0;
  for (const box of scene.boxes) {
    if ('context' in box && box.context) continue;
    first ??= box.id;
    const x = view.x + (box.x + box.w / 2) * view.z;
    const y = view.y + (box.y + box.h / 2) * view.z;
    if (x >= insetL && x <= size.w && y >= insetT && y <= size.h) return;
  }
  return first;
}

export const dockSpace = 60;

export function overview(scene: Scene, { w, h }: Size): View {
  const insetL = scene.inset?.left ?? 0;
  const insetT = scene.inset?.top ?? 0;
  const availW = Math.max(1, w - insetL);
  const availH = Math.max(1, h - insetT);
  const safeW = Math.max(1, scene.width);
  const safeH = Math.max(1, scene.height);
  const z = Math.min(1, Math.max(1, availW - 28) / safeW, Math.max(1, availH - dockSpace) / safeH);
  return {
    x: insetL + (availW - safeW * z) / 2,
    y: insetT + (availH - 48 - safeH * z) / 2,
    z,
    follow: false,
  };
}

export function opening(scene: Scene, { w, h }: Size, variant: Variant): View {
  const insetL = scene.inset?.left ?? 0;
  const insetT = scene.inset?.top ?? 0;
  const availW = Math.max(1, w - insetL);
  const availH = Math.max(1, h - insetT);
  const wall = variant === 'wall';
  if (variant === 'tree' || variant === 'time') {
    const z = scene.width <= availW
      ? 1
      : Math.min(1, Math.max(.78, (availW - 24) / Math.max(1, scene.width)));
    const x = Math.round(Math.max(0, (availW - scene.width * z) / 2));
    return { x, y: 0, z, follow: false };
  }
  const span = Math.max(1, scene.width);
  const safeH = Math.max(1, scene.height);
  const z = Math.min(1, Math.max(.78, Math.min((availW - 28) / span, wall ? (availH - 40) / safeH : 1)));
  const spareX = availW - scene.width * z;
  const spareY = availH - scene.height * z;
  let x = wall && insetL ? insetL : insetL + Math.max(0, spareX / 2);
  if (wall && spareX < 0) {
    // Anchor on the latest columns when the timeline extends past one viewport.
    x = Math.min(insetL, Math.max(insetL + spareX - 12, w - scene.width * z - 12));
  }
  const y = wall && insetT ? insetT : insetT + Math.max(0, (spareY - 42) / 2);
  return { x: Math.round(x), y: Math.round(y), z, follow: false };
}

export function zoomAt(view: View, z: number, anchor: Point): View {
  const ratio = z / view.z;
  return { x: anchor.x + (view.x - anchor.x) * ratio, y: anchor.y + (view.y - anchor.y) * ratio, z, follow: false };
}

export function anchored(view: View, before: Scene, after: Scene, id: string): View {
  const from = boxFor(before, id);
  if (!from) return view;
  const to = boxFor(after, id) ?? after.boxes.find(b => b.members.some(m => from.members.includes(m)));
  if (!to) return view;
  return {
    ...view,
    x: view.x + (from.x - to.x + (from.w - to.w) / 2) * view.z,
    y: view.y + (from.y - to.y + (from.h - to.h) / 2) * view.z,
  };
}

export function projectedLod(scene: Scene, variant: Variant, zoom: number, previous?: Lod): Lod {
  const box = scene.boxes.find(b => !('compact' in b && b.compact));
  if (!box) return 'card';
  const readable = variant === 'tree' || variant === 'time' ? zoom : zoom * Math.min(box.w / 176, box.h / 86);
  if (readable < (previous === 'mark' ? .82 : .73)) return 'mark';
  if (readable > (previous === 'detail' ? 1.24 : 1.36)) return 'detail';
  return 'card';
}
