import { useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { ChevronsRight, Focus, LocateFixed, Map as MapIcon, Minus, Plus } from 'lucide-react';
import {
  anchored, boxFor, filterTarget, opening, overview, projectedLod, zoomAt,
  type CameraApi, type Lod, type Point, type Scene, type Variant, type View,
} from './scene.ts';

type AxisAwareScene = Scene & { axis?: { x: number; width: number } };

type Props = {
  api?: RefObject<CameraApi | null>;
  readout?: RefObject<HTMLSpanElement | null>;
  scene: AxisAwareScene;
  initial?: View | null;
  selected: string;
  latest: string;
  variant: Variant;
  filter: string;
  origin?: Point;
  overlay?: ReactNode;
  children: (lod: Lod) => ReactNode;
};

type Command = 'out' | 'in' | 'reset' | 'fit' | 'follow';
type Driver = {
  api: CameraApi;
  update(scene: AxisAwareScene, selected: string, latest: string, initial: View | null, variant: Variant, filter: string): void;
  command(action: Command): void;
  dispose(): void;
};

export function InfiniteCamera({ api, readout, scene, initial = null, selected, latest, variant, filter, origin, overlay, children }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const driver = useRef<Driver | null>(null);
  const [lod, setLod] = useState<Lod>('card');
  const readoutRef = useRef(readout);
  readoutRef.current = readout;

  useLayoutEffect(() => {
    const camera = install(root.current!, setLod, label => {
      const target = readoutRef.current?.current;
      if (target && target.textContent !== label) target.textContent = label;
    });
    driver.current = camera;
    return camera.dispose;
  }, []);

  useLayoutEffect(() => {
    driver.current!.update(scene, selected, latest, initial, variant, filter);
  }, [scene, selected, latest, initial, variant, filter]);

  useImperativeHandle(api, () => driver.current!.api, []);

  useLayoutEffect(() => {
    if (!origin) return;
    const world = root.current!.querySelector<HTMLElement>('.cam-world')!;
    const rect = world.getBoundingClientRect();
    const { z } = driver.current!.api.capture();
    world.style.setProperty('--origin-x', `${(origin.x - rect.left) / z}px`);
    world.style.setProperty('--origin-y', `${(origin.y - rect.top) / z}px`);
  });

  const active = boxFor(scene, selected);
  const run = (action: Command) => driver.current!.command(action);

  const insetStyle = scene.inset ? {
    '--cam-inset-left': `${scene.inset.left}px`,
    '--cam-inset-top': `${scene.inset.top}px`,
  } as CSSProperties : undefined;

  return <div className="cam-root" ref={root} style={insetStyle}>
    <div className="cam-stage" tabIndex={0} role="region" aria-label="自由画布，拖动平移，滚轮缩放，Home 全览，End 跟随最新">
      <div className="cam-world" style={{ width: scene.width, height: scene.height }}>
        {children(lod)}
      </div>
      {overlay}
    </div>
    <div className="cam-controls" role="group" aria-label="画布视野">
      <button type="button" title="缩小 (−)" aria-label="缩小" onClick={() => run('out')}><Minus /></button>
      <button type="button" className="cam-ratio" title="恢复 1:1 (0)" aria-label="恢复原始大小" onClick={() => run('reset')} />
      <button type="button" title="放大 (+)" aria-label="放大" onClick={() => run('in')}><Plus /></button>
      <span aria-hidden="true" />
      <button type="button" title="全览画布 (Home)" aria-label="全览画布" onClick={() => run('fit')}><Focus /></button>
      <button type="button" className="cam-follow" aria-label="跟随最新或焦点" onClick={() => run('follow')}><LocateFixed /></button>
    </div>
    <div className="cam-map">
      <button type="button" className="cam-navigate" aria-label="小地图，点击定位或拖动视框，方向键平移，回车全览" title="点击定位 · 拖动视框"
        onClick={e => { if (!e.detail) run('fit'); }}>
        <svg aria-hidden="true" viewBox={`0 0 ${Math.max(1, scene.width)} ${Math.max(1, scene.height)}`} preserveAspectRatio="none">
          {scene.boxes.map(b => <rect key={b.id} x={b.x} y={b.y} width={b.w} height={b.h} className={b === active ? 'cam-picked' : undefined} />)}
          <rect className="cam-boundary" vectorEffect="non-scaling-stroke" />
        </svg>
      </button>
      <button type="button" className="cam-fold" aria-expanded="true" aria-label="收起小地图" title="收起小地图" onClick={e => {
        const button = e.currentTarget;
        const open = button.getAttribute('aria-expanded') !== 'true';
        button.setAttribute('aria-expanded', String(open));
        button.title = open ? '收起小地图' : '展开小地图';
        button.setAttribute('aria-label', button.title);
      }}><ChevronsRight /><MapIcon /></button>
    </div>
  </div>;
}

function install(root: HTMLElement, setLod: (lod: Lod) => void, onRatio: (label: string) => void): Driver {
  let variant: Variant = 'wall';
  const stage = root.querySelector<HTMLElement>('.cam-stage')!;
  const world = root.querySelector<HTMLElement>('.cam-world')!;
  const ratio = root.querySelector<HTMLButtonElement>('.cam-ratio')!;
  const follow = root.querySelector<HTMLButtonElement>('.cam-follow')!;
  const map = root.querySelector<HTMLElement>('.cam-map')!;
  const navigate = root.querySelector<HTMLButtonElement>('.cam-navigate')!;
  const boundary = root.querySelector<SVGRectElement>('.cam-boundary')!;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const events = new AbortController();
  const { signal } = events;
  const pointers = new Map<number, Point>();
  let scene: AxisAwareScene = { width: 1, height: 1, boxes: [] };
  let selected = '', followId = '';
  let filter = '';
  let minimumZoom = .12;
  let size = { w: Math.max(1, stage.clientWidth), h: Math.max(1, stage.clientHeight) };
  let view: View = { x: 0, y: 0, z: 1, follow: false };
  let initialized = false;
  let drawn = false;
  let lod: Lod | undefined;
  let framing: 'opening' | 'fit' | 'free' = 'opening';
  let animation = 0, wheelEnd = 0;
  let hand = false, dragging = false, moved = false, pinched = false;
  let vx = 0, vy = 0, lastMove = 0;
  let mapDrag: { id: number; rect: DOMRect; start: Point; origin: View; inside: boolean; moved: boolean } | undefined;

  function draw(next: View) {
    const zoomChanged = !drawn || view.z !== next.z;
    if (zoomChanged) {
      const label = `${Math.round(next.z * 100)}%`;
      if (ratio.textContent !== label) {
        ratio.textContent = label;
        ratio.setAttribute('aria-label', `当前缩放 ${label}，恢复原始大小`);
      }
      onRatio(label);
    }
    if (!drawn || view.follow !== next.follow) {
      follow.setAttribute('aria-pressed', String(next.follow));
      follow.title = next.follow ? '停止跟随 (End)' : '跟随最新或焦点 (End)';
    }
    drawn = true;
    view = next;
    const { x, y, z } = view;
    const insetL = scene.inset?.left ?? 0;
    const insetT = scene.inset?.top ?? 0;
    world.style.transform = `translate(${x}px, ${y}px) scale(${z})`;
    stage.style.setProperty('--cam-x', `${x}px`);
    stage.style.setProperty('--cam-y', `${y}px`);
    if (zoomChanged) stage.style.setProperty('--cam-z', String(z));
    stage.toggleAttribute('data-pin-x', x < insetL - 0.5);
    stage.toggleAttribute('data-pin-y', y < insetT - 0.5);
    const { width, height } = scene;
    map.hidden = !mapDrag && x >= insetL && y >= insetT && x + width * z <= size.w + .01 && y + height * z <= size.h + .01;
    if (map.hidden) return;
    const left = Math.max(0, Math.min((insetL - x) / z, width * .99));
    const top = Math.max(0, Math.min((insetT - y) / z, height * .98));
    boundary.setAttribute('x', String(left));
    boundary.setAttribute('y', String(top));
    boundary.setAttribute('width', String(Math.max(width * .01, Math.min(width, (size.w - x) / z) - left)));
    boundary.setAttribute('height', String(Math.max(height * .02, Math.min(height, (size.h - y) / z) - top)));
  }

  function settle() {
    if (animation || wheelEnd || pointers.size || mapDrag) return;
    const next = projectedLod(scene, variant, view.z, lod);
    world.toggleAttribute('data-mini', view.z < (world.hasAttribute('data-mini') ? .58 : .5));
    if (next !== lod) {
      lod = next;
      setLod(next);
    }
  }

  function stop() {
    cancelAnimationFrame(animation);
    clearTimeout(wheelEnd);
    animation = wheelEnd = 0;
  }

  function go(next: View, smooth = false) {
    stop();
    if (!smooth || reduced.matches) {
      draw(next);
      settle();
      return;
    }
    const start = performance.now(), from = view;
    function step(now: number) {
      const t = Math.min(1, Math.max(0, (now - start) / 220));
      const u = 1 - (1 - t) ** 3;
      if (t === 1) { go(next); return; }
      draw({
        x: from.x + (next.x - from.x) * u,
        y: from.y + (next.y - from.y) * u,
        z: from.z + (next.z - from.z) * u,
        follow: next.follow,
      });
      animation = requestAnimationFrame(step);
    }
    animation = requestAnimationFrame(step);
  }

  function locate(id: string, smooth = false, tracking = false) {
    const box = boxFor(scene, id);
    if (!box) return;
    framing = 'free';
    const insetL = scene.inset?.left ?? 0;
    const insetT = scene.inset?.top ?? 0;
    const availW = Math.max(1, size.w - insetL);
    const availH = Math.max(1, size.h - insetT);
    let z = Math.min(Math.max(1, view.z), availW * .92 / Math.max(1, box.w), availH * .8 / Math.max(1, box.h));
    let x = insetL + availW / 2 - (box.x + box.w / 2) * z;
    const available = size.w - (!tracking && size.w > 940 ? 396 : 0);
    let maxTop = Infinity;
    if (variant === 'tree' && !tracking && 'depth' in box && (box as { depth: number }).depth) {
      const slug = 'projectSlug' in box ? (box as { projectSlug?: string }).projectSlug : undefined;
      const rootBox = (scene.boxes as (typeof box & { depth?: number; projectSlug?: string })[])
        .findLast(b => b.depth === 0 && b.projectSlug === slug && b.x < box.x);
      if (rootBox) {
        const span = box.x + box.w - rootBox.x + 64;
        z = Math.max(.82, Math.min(1, available / span));
        x = Math.min((available - span * z) / 2 + (24 - rootBox.x) * z, available - (box.x + box.w + 16) * z);
        maxTop = 146;
      }
    } else if (variant === 'time' && scene.axis) {
      const start = opening(scene, size, variant);
      if (start.x + scene.width * start.z <= size.w && start.y + scene.height * start.z <= size.h) {
        framing = 'opening';
        go({ ...start, follow: tracking }, smooth);
        return;
      }
      z = Math.min(1, size.w / (scene.axis.width + 80));
      x = Math.min(0, size.w - (scene.axis.x + scene.axis.width + 40) * z);
      maxTop = 24;
    }
    const y = insetT + availH / 2 - (box.y + box.h / 2) * z;
    go({ x, y: Math.min(maxTop, y), z, follow: tracking }, smooth);
  }

  function zoomed(factor: number, anchor: Point) {
    return zoomAt(view, Math.min(3, Math.max(minimumZoom, view.z * factor)), anchor);
  }

  function command(action: Command) {
    stop();
    framing = action === 'fit' ? 'fit' : 'free';
    if (action === 'fit') go(overview(scene, size));
    else if (action === 'follow') {
      if (view.follow) go({ ...view, follow: false });
      else if (followId) locate(followId, true, true);
    } else {
      const insetL = scene.inset?.left ?? 0;
      const insetT = scene.inset?.top ?? 0;
      const anchor = { x: insetL + (size.w - insetL) / 2, y: insetT + (size.h - insetT) / 2 };
      if (action === 'reset') draw(zoomAt(view, 1, anchor));
      else draw(zoomed(action === 'in' ? 1.25 : .8, anchor));
      settle();
    }
  }

  function update(next: AxisAwareScene, selection: string, newest: string, initial: View | null, kind: Variant, scope: string) {
    const filtering = initialized && filter !== scope;
    filter = scope;
    const changed = initialized && kind !== variant;
    variant = kind;
    const before = initialized ? scene : null;
    const previousFollow = followId;
    scene = next;
    selected = selection;
    const preferred = variant === 'time' ? selected : newest;
    const alternate = variant === 'time' ? newest : selected;
    followId = (boxFor(scene, preferred) ?? boxFor(scene, alternate))?.id ?? '';
    follow.disabled = !followId;
    size = { w: Math.max(1, stage.clientWidth), h: Math.max(1, stage.clientHeight) };
    minimumZoom = Math.min(.12, overview(scene, size).z);
    if (!before) {
      initialized = true;
      framing = initial ? 'free' : 'opening';
      go(initial ?? opening(scene, size, variant));
    } else if (changed) {
      framing = 'opening';
      const start = opening(scene, size, variant);
      const box = boxFor(scene, selected);
      if (box && (box.y + box.h) * start.z + start.y > size.h - 60) {
        start.y = size.h / 2 - (box.y + box.h / 2) * start.z;
        framing = 'free';
      }
      go(start);
    } else if (view.follow && (followId !== previousFollow || scene !== before)) {
      if (followId) locate(followId, false, true);
      else go({ ...view, follow: false });
    } else if (scene !== before) {
      if (framing === 'fit') go(overview(scene, size));
      else if (framing === 'opening') go(opening(scene, size, variant));
      else if (selected && boxFor(before, selected)) go(anchored(view, before, scene, selected));
      else go(view);
    }
    if (filtering && before && !view.follow) {
      const target = filterTarget(scene, view, size, selected);
      if (target) locate(target);
    }
  }

  const resize = new ResizeObserver(() => {
    const old = size;
    size = { w: Math.max(1, stage.clientWidth), h: Math.max(1, stage.clientHeight) };
    if (!initialized || (old.w === size.w && old.h === size.h)) return;
    minimumZoom = Math.min(.12, overview(scene, size).z);
    if (view.follow && followId) locate(followId, false, true);
    else if (framing === 'opening') go(opening(scene, size, variant));
    else if (framing === 'fit') go(overview(scene, size));
    else go({ ...view, x: view.x + (size.w - old.w) / 2, y: view.y + (size.h - old.h) / 2 });
  });
  resize.observe(stage);

  stage.addEventListener('wheel', e => {
    e.preventDefault();
    if (pointers.size || mapDrag) return;
    stop();
    framing = 'free';
    const rect = stage.getBoundingClientRect();
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.h : 1;
    const exponent = -e.deltaY * unit * (e.ctrlKey ? .006 : .0018);
    draw(zoomed(Math.exp(Math.max(-.5, Math.min(.5, exponent))), { x: e.clientX - rect.left, y: e.clientY - rect.top }));
    wheelEnd = window.setTimeout(() => { wheelEnd = 0; settle(); }, 140);
  }, { passive: false, signal });

  stage.addEventListener('pointerdown', e => {
    if (mapDrag || pointers.size >= 2 || e.button > 1) return;
    stop();
    const target = e.target as Element;
    if (!pointers.size) {
      moved = dragging = hand || e.button === 1;
      pinched = false;
      vx = vy = 0;
      lastMove = e.timeStamp;
      if (dragging || !target.closest('button, a, [tabindex]:not(.cam-stage)')) {
        e.preventDefault();
        stage.focus({ preventScroll: true });
      }
    } else {
      moved = dragging = pinched = true;
    }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    target.setPointerCapture(e.pointerId);
    stage.toggleAttribute('data-drag', dragging);
  }, { signal });

  stage.addEventListener('pointermove', e => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    if (!dragging && dx * dx + dy * dy < 16) return;
    if (!dragging) stage.setAttribute('data-drag', '');
    moved = dragging = true;
    framing = 'free';
    let next = view;
    if (pointers.size === 2) {
      const [a, b] = pointers.values();
      const other = (a === prev ? b : a)!;
      const distance = Math.hypot(other.x - prev.x, other.y - prev.y);
      const span = Math.hypot(other.x - e.clientX, other.y - e.clientY);
      const rect = stage.getBoundingClientRect();
      next = zoomed(span / Math.max(1, distance), {
        x: (other.x + prev.x) / 2 - rect.left, y: (other.y + prev.y) / 2 - rect.top,
      });
    } else {
      const dt = Math.max(8, e.timeStamp - lastMove);
      vx = .55 * vx + .45 * dx / dt;
      vy = .55 * vy + .45 * dy / dt;
      lastMove = e.timeStamp;
    }
    prev.x = e.clientX;
    prev.y = e.clientY;
    draw({ ...next, x: next.x + dx / pointers.size, y: next.y + dy / pointers.size, follow: false });
  }, { signal });

  function release(e: PointerEvent) {
    if (!pointers.delete(e.pointerId) || pointers.size) return;
    dragging = false;
    stage.removeAttribute('data-drag');
    const speed = Math.hypot(vx, vy);
    if (!moved || pinched || reduced.matches || e.type !== 'pointerup' || e.timeStamp - lastMove > 70 || speed < .12) {
      settle();
      return;
    }
    const start = performance.now(), origin = view;
    const travel = Math.min(1, 2.4 / speed) * 155;
    function coast(now: number) {
      const decay = Math.exp(-Math.max(0, now - start) / 155);
      const dt = travel * (1 - decay);
      draw({ ...origin, x: origin.x + vx * dt, y: origin.y + vy * dt });
      animation = decay > .012 ? requestAnimationFrame(coast) : 0;
      if (!animation) settle();
    }
    animation = requestAnimationFrame(coast);
  }
  stage.addEventListener('pointerup', release, { signal });
  stage.addEventListener('pointercancel', release, { signal });
  stage.addEventListener('lostpointercapture', release, { signal });
  stage.addEventListener('click', e => {
    if (moved && e.detail) { e.preventDefault(); e.stopPropagation(); }
  }, { capture: true, signal });

  navigate.addEventListener('pointerdown', e => {
    if (e.button || pointers.size || mapDrag) return;
    stop();
    navigate.setPointerCapture(e.pointerId);
    const rect = navigate.getBoundingClientRect();
    const insetL = scene.inset?.left ?? 0;
    const insetT = scene.inset?.top ?? 0;
    const x = (e.clientX - rect.left) / rect.width * scene.width * view.z + view.x;
    const y = (e.clientY - rect.top) / rect.height * scene.height * view.z + view.y;
    mapDrag = {
      id: e.pointerId, rect, start: { x: e.clientX, y: e.clientY }, origin: view,
      inside: x >= insetL && x <= size.w && y >= insetT && y <= size.h, moved: false,
    };
  }, { signal });

  function onMap(e: PointerEvent) {
    if (!mapDrag || e.pointerId !== mapDrag.id) return;
    const { rect, origin, start, inside } = mapDrag;
    const dx = e.clientX - start.x, dy = e.clientY - start.y;
    if (Math.hypot(dx, dy) >= 3) mapDrag.moved = true;
    if (!mapDrag.moved && e.type === 'pointermove') return;
    const drag = inside && mapDrag.moved;
    const insetL = scene.inset?.left ?? 0;
    const insetT = scene.inset?.top ?? 0;
    framing = 'free';
    draw({
      x: (drag ? origin.x : insetL + (size.w - insetL) / 2) - (drag ? dx : e.clientX - rect.left) * scene.width * origin.z / rect.width,
      y: (drag ? origin.y : insetT + (size.h - insetT) / 2) - (drag ? dy : e.clientY - rect.top) * scene.height * origin.z / rect.height,
      z: origin.z, follow: false,
    });
  }
  navigate.addEventListener('pointermove', onMap, { signal });
  navigate.addEventListener('pointerup', onMap, { signal });
  navigate.addEventListener('lostpointercapture', () => {
    mapDrag = undefined;
    draw(view);
    settle();
  }, { signal });

  stage.addEventListener('focusin', e => {
    const target = (e.target as Element).closest('[data-box]');
    if (!target || pointers.size || !world.contains(target)) return;
    const area = stage.getBoundingClientRect(), box = target.getBoundingClientRect();
    const insetL = scene.inset?.left ?? 0, insetT = scene.inset?.top ?? 0;
    const shift = (min: number, max: number, length: number) => min < 14 ? 14 - min : Math.min(0, length - 14 - max);
    const x = shift(box.left - area.left - insetL, box.right - area.left - insetL, area.width - insetL);
    const reserve = box.left + x < area.left + insetL + 246 ? 60 : !map.hidden && box.right + x > area.right - 236 ? 122 : 0;
    const y = shift(box.top - area.top - insetT, box.bottom - area.top - insetT, area.height - insetT - reserve);
    if (x || y) {
      framing = 'free';
      go({ ...view, x: view.x + x, y: view.y + y, follow: false });
    }
  }, { signal });

  window.addEventListener('keydown', e => {
    const target = e.target;
    if (!(target instanceof Element) || root.closest('[inert]') || e.isComposing || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey ||
      target.closest('input,textarea,select,[contenteditable],[role="textbox"],[role="slider"]') ||
      document.querySelector('dialog[open], [role="dialog"]:not(.wa-burst-overlay, [hidden]), [role="menu"]:not([hidden])')) return;
    if (e.code === 'Space') {
      if (target.closest('button,a[href],[role="button"]')) return;
      e.preventDefault();
      hand = true;
      stage.setAttribute('data-hand', '');
      return;
    }
    if (pointers.size || mapDrag) return;
    const key = e.key;
    if (key === '+' || key === '=') command('in');
    else if (key === '-' || key === '_') command('out');
    else if (key === '0') command('reset');
    else if (key === 'Home') command('fit');
    else if (key === 'End') { if (!e.repeat) command('follow'); }
    else if (key.startsWith('Arrow') && (stage.contains(target) || target === navigate)) {
      framing = 'free';
      const step = e.shiftKey ? 220 : 72;
      const x = key === 'ArrowLeft' ? step : key === 'ArrowRight' ? -step : 0;
      const y = key === 'ArrowUp' ? step : key === 'ArrowDown' ? -step : 0;
      go({ ...view, x: view.x + x, y: view.y + y, follow: false });
    } else return;
    e.preventDefault();
  }, { signal });

  function dropHand() {
    hand = false;
    stage.removeAttribute('data-hand');
  }
  window.addEventListener('keyup', e => { if (e.code === 'Space') dropHand(); }, { signal });
  window.addEventListener('blur', () => {
    dropHand();
    pointers.clear();
    dragging = false;
    mapDrag = undefined;
    stage.removeAttribute('data-drag');
    settle();
  }, { signal });

  const api: CameraApi = {
    capture: () => ({ ...view }),
    locate,
    fit: () => command('fit'),
    latest: () => { if (followId) locate(followId, true, false); else command('fit'); },
    zoomBy: (delta: number) => {
      if (delta === 0) command('reset');
      else command(delta > 0 ? 'in' : 'out');
    },
  };
  return { api, update, command, dispose() { stop(); events.abort(); resize.disconnect(); } };
}
