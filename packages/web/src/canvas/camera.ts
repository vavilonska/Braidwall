type View = { x: number; y: number; z: number };

export interface Camera {
  layout(reset?: boolean): void;
  fit(): void;
  latest(): void;
  zoomBy(delta: number): void;
  dispose(): void;
}

// The viewport, not a React render, owns the camera and the lifetime of a gesture.
export function installCamera(viewport: HTMLElement, stage: HTMLElement, readout: HTMLElement, live: HTMLElement,
  scene: 'timeline' | 'graph' = 'timeline') {
  const graph = scene === 'graph';
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const events = new AbortController();
  const { signal } = events;
  const pointers = new Map<number, PointerEvent>();
  let headers: NodeListOf<HTMLElement>;
  let ruler: HTMLElement | null;
  let width = 0, height = 0, stageWidth = 0, stageHeight = 0;
  let laneWidth = 0, rulerHeight = 0;
  let view: View = { x: 0, y: 0, z: 1 };
  let frame = 0, wheelTimer = 0, announceTimer = 0;
  let followLatest = true, pendingLayout = false;

  function bounded(x: number, y: number, z: number): View {
    const dx = width - stageWidth * z;
    const dy = height - stageHeight * z;
    if (graph) {
      const bound = (value: number, space: number) =>
        Math.min(Math.max(0, space) + 48, Math.max(Math.min(0, space) - 48, value));
      return { x:bound(x, dx), y:bound(y, dy), z };
    }
    return {
      x: dx >= 0 ? Math.min(dx / 2, Math.max(0, x)) : Math.min(16, Math.max(dx - 16, x)),
      y: dy >= 0 ? Math.min(dy / 4, Math.max(0, y)) : Math.min(12, Math.max(dy - 12, y)),
      z,
    };
  }

  function paint(next: View) {
    const { x, y, z } = view = next;
    stage.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${z})`;
    const step = Math.max(12, 24 * z);
    viewport.style.backgroundSize = `${step}px ${step}px`;
    viewport.style.backgroundPosition = `${x}px ${y}px`;
    if (ruler) {
      const pin = `translateX(${Math.max(0, -x / z)}px)`;
      headers.forEach(el => { el.style.transform = pin; });
      ruler.style.transform = `translateY(${Math.max(0, -y / z)}px)`;
    }
    const value = z < 0.005 ? '<1%' : `${Math.round(z * 100)}%`;
    if (readout.textContent !== value) readout.textContent = value;
  }

  function announce(message: string) {
    clearTimeout(announceTimer);
    live.textContent = message;
    announceTimer = window.setTimeout(() => { live.textContent = ''; }, 1800);
  }

  function latestView() {
    const fit = fitZoom();
    if (graph) {
      // Explicitly locating the centre trades the overview for reading size.
      const root = stage.querySelector<HTMLElement>('[data-map-root]');
      const z = Math.max(.85, fit);
      const dx = width - stageWidth * z, dy = height - stageHeight * z;
      const x = dx >= 0 ? dx / 2 : root ? width / 2 - (root.offsetLeft + root.offsetWidth / 2) * z : 0;
      const y = dy >= 0 ? dy / 2 : root ? height / 2 - (root.offsetTop + root.offsetHeight / 2) * z : 0;
      return bounded(x, y, z);
    }
    const latest = stage.querySelectorAll<HTMLElement>('[data-latest]');
    const column = ruler!.querySelector<HTMLElement>('time')?.offsetWidth ?? 0;
    if (viewport.closest('.cw-tv') && fit >= 0.78) {
      return bounded((width - stageWidth * fit) / 2, 0, fit);
    }
    // If we're just a few pixels too wide, don't place a partial date
    // underneath the pinned lane name. Long timelines still follow the end.
    const widthFit = (width - 16) / stageWidth;
    const z = Math.min(1, (width - 12) / Math.max(1, laneWidth + column), widthFit >= 0.9 ? widthFit : 1);
    // A sparse board may have many empty rows above the first recent card.
    // Reveal the newest group together, keeping its first card below the ruler.
    const first = latest[0], last = latest[latest.length - 1];
    const offset = (el: HTMLElement) => el.offsetTop + (el.offsetParent as HTMLElement).offsetTop;
    const top = first ? offset(first) : 0;
    const bottom = last ? offset(last) + last.offsetHeight + rulerHeight : 0;
    const y = Math.min(0, Math.max(8 - top * z, height - bottom * z - 10));
    return bounded(width - stageWidth * z - 8, y, z);
  }

  function layout(reset = false) {
    headers = stage.querySelectorAll<HTMLElement>('.canvas-sticky-x');
    ruler = stage.querySelector<HTMLElement>('.canvas-sticky-y');
    // An SSE replacement may even shrink the stage or remove the captured card.
    // Keep the original bounds through the gesture, including wheel bursts and coast.
    pendingLayout = pointers.size > 0 || !!wheelTimer || !!frame;
    if (pendingLayout) {
      paint(view);
      return;
    }
    width = viewport.clientWidth;
    height = viewport.clientHeight - parseFloat(getComputedStyle(viewport).getPropertyValue('--cw-reserve'));
    if (reset || !stageWidth) followLatest = true;
    stageWidth = stage.offsetWidth;
    stageHeight = stage.offsetHeight;
    if (width <= 20 || height <= 20 || !stageWidth || !stageHeight) return;
    laneWidth = headers[0]?.offsetWidth ?? 0;
    rulerHeight = ruler?.offsetHeight ?? 0;
    paint(followLatest ? (graph ? fitView() : latestView()) : bounded(view.x, view.y, view.z));
  }

  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
    clearTimeout(wheelTimer);
    wheelTimer = 0;
  }

  function move(target: View, duration: number, message?: string) {
    stop();
    const start = view;
    const started = performance.now();
    function step(now: number) {
      const t = reduced.matches || !duration ? 1 : Math.min(1, Math.max(0, (now - started) / duration));
      if (t === 1) {
        frame = 0;
        paint(target);
        if (pendingLayout) layout();
        if (message) announce(`${message}，缩放 ${readout.textContent}`);
        return;
      }
      const ease = 1 - (1 - t) ** 3;
      paint({
        x: start.x + (target.x - start.x) * ease,
        y: start.y + (target.y - start.y) * ease,
        z: start.z + (target.z - start.z) * ease,
      });
      frame = requestAnimationFrame(step);
    }
    step(started);
  }

  function fitZoom() {
    return Math.min(1, (width - 20) / stageWidth, (height - 12) / stageHeight);
  }

  function fitView() {
    const z = fitZoom();
    return bounded((width - stageWidth * z) / 2, graph ? (height - stageHeight * z) / 2 : 0, z);
  }

  function fit() {
    if (pointers.size) return;
    followLatest = graph;
    move(fitView(), 360, graph ? '全览代码地图' : '全览所有路线');
  }

  function latest() {
    if (pointers.size) return;
    followLatest = !graph;
    move(latestView(), 330, graph ? '已定位图谱中心' : '已定位最新日期');
  }

  // Map the old anchor to the new one. For a pinch both the midpoint and distance move.
  function around(zoom: number, x: number, y: number, dx = 0, dy = 0) {
    const z = Math.min(1.4, Math.max(Math.min(0.55, fitZoom()), zoom));
    return bounded(x + dx - (x - view.x) * z / view.z, y + dy - (y - view.y) * z / view.z, z);
  }

  function zoomBy(delta: number) {
    if (pointers.size) return;
    followLatest = false;
    move(around(delta ? view.z + delta : 1, width / 2, height / 2), 220, '画布');
  }

  let vx = 0, vy = 0, lastTime = 0;
  let dragged = false, pinched = false;
  function coast(now: number) {
    const dt = Math.min(40, Math.max(1, now - lastTime));
    lastTime = now;
    const decay = Math.exp(-dt / 170);
    vx *= decay;
    vy *= decay;
    if (reduced.matches || Math.hypot(vx, vy) < 0.025) {
      frame = 0;
      if (pendingLayout) layout();
      return;
    }
    const next = bounded(view.x + vx * dt, view.y + vy * dt, view.z);
    if (next.x === view.x) vx = 0;
    if (next.y === view.y) vy = 0;
    paint(next);
    frame = requestAnimationFrame(coast);
  }

  viewport.addEventListener('pointerdown', event => {
    if (event.button !== 0 || pointers.size >= 2 || !stageWidth) return;
    stop();
    pointers.set(event.pointerId, event);
    vx = vy = 0;
    lastTime = performance.now();
    if (pointers.size === 1) {
      dragged = pinched = false;
      // Preserve native button activation on a tap. Transfer capture to the stable
      // viewport as soon as this becomes a drag, before any board swaps.
      const card = (event.target as Element).closest('button');
      (card ?? viewport).setPointerCapture(event.pointerId);
    } else {
      dragged = pinched = true;
      followLatest = false;
      viewport.classList.add('is-dragging');
      for (const id of pointers.keys()) viewport.setPointerCapture(id);
    }
  }, { signal });

  viewport.addEventListener('pointermove', event => {
    const prev = pointers.get(event.pointerId);
    if (!prev) return;
    const dx = event.clientX - prev.clientX, dy = event.clientY - prev.clientY;
    if (!dragged) {
      if (Math.hypot(dx, dy) <= 5) return;
      dragged = true;
      followLatest = false;
      viewport.setPointerCapture(event.pointerId);
      viewport.classList.add('is-dragging');
    }
    pointers.set(event.pointerId, event);
    if (pointers.size === 2) {
      const [a, b] = pointers.values();
      const other = a === event ? b : a;
      const before = Math.max(10, Math.hypot(prev.clientX - other.clientX, prev.clientY - other.clientY));
      const after = Math.max(10, Math.hypot(event.clientX - other.clientX, event.clientY - other.clientY));
      const rect = viewport.getBoundingClientRect();
      const x = (prev.clientX + other.clientX) / 2 - rect.left;
      const y = (prev.clientY + other.clientY) / 2 - rect.top;
      paint(around(view.z * after / before, x, y, dx / 2, dy / 2));
      return;
    }
    const now = performance.now();
    const dt = Math.max(8, now - lastTime);
    lastTime = now;
    vx = 0.6 * vx + 0.4 * dx / dt;
    vy = 0.6 * vy + 0.4 * dy / dt;
    paint(bounded(view.x + dx, view.y + dy, view.z));
  }, { signal });

  function end(event: PointerEvent) {
    if (!pointers.delete(event.pointerId)) return;
    const now = performance.now();
    if (pointers.size) {
      lastTime = now;
      return;
    }
    viewport.classList.remove('is-dragging');
    if (pinched) announce(`画布缩放 ${readout.textContent}`);
    if (event.type === 'pointerup' && dragged && now - lastTime < 85 && !reduced.matches && Math.hypot(vx, vy) > 0.05) {
      lastTime = now;
      frame = requestAnimationFrame(coast);
    } else if (pendingLayout) layout();
  }
  viewport.addEventListener('pointerup', end, { signal });
  viewport.addEventListener('pointercancel', end, { signal });
  document.addEventListener('lostpointercapture', event => {
    if (!viewport.hasPointerCapture(event.pointerId)) end(event);
  }, { signal, capture: true });
  viewport.addEventListener('click', event => {
    if (dragged && event.detail) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, { signal, capture: true });

  viewport.addEventListener('wheel', event => {
    if (pointers.size || !stageWidth) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1;
    const dx = event.deltaX * unit, dy = event.deltaY * unit;
    const zooming = event.ctrlKey || event.metaKey;
    let next: View;
    if (zooming) {
      const rect = viewport.getBoundingClientRect();
      next = around(view.z * Math.exp(-dy * 0.0022), event.clientX - rect.left, event.clientY - rect.top);
    } else {
      const across = event.shiftKey || (stageHeight * view.z <= height && Math.abs(dy) > Math.abs(dx));
      next = bounded(view.x - (across ? dy || dx : dx), view.y - (across ? 0 : dy), view.z);
      // Don't trap vertical page scroll when the canvas can no longer move.
      if (next.x === view.x && next.y === view.y) return;
    }
    event.preventDefault();
    stop();
    followLatest = false;
    paint(next);
    wheelTimer = window.setTimeout(() => {
      wheelTimer = 0;
      if (pendingLayout) layout();
      if (zooming) announce(`画布缩放 ${readout.textContent}`);
    }, 160);
  }, { signal, passive: false });

  viewport.addEventListener('keydown', event => {
    if (event.target !== viewport || event.ctrlKey || event.metaKey || event.altKey || pointers.size || !stageWidth) return;
    const { key } = event;
    if (key === '+' || key === '=') zoomBy(0.12);
    else if (key === '-') zoomBy(-0.12);
    else if (key === '0') zoomBy(0);
    else if (key === 'End') latest();
    else if (key === 'Home') fit();
    else {
      const dx = key === 'ArrowLeft' ? 64 : key === 'ArrowRight' ? -64 : 0;
      const dy = key === 'ArrowUp' ? 64 : key === 'ArrowDown' ? -64 : 0;
      if (!dx && !dy) return;
      followLatest = false;
      move(bounded(view.x + dx, view.y + dy, view.z), 150);
    }
    event.preventDefault();
  }, { signal });

  viewport.addEventListener('focusin', event => {
    const el = event.target as HTMLElement;
    if (pointers.size || !el.matches('button:focus-visible')) return;
    // A jump focuses a card as the graph loads. Its fitted overview already
    // reveals every card; later keyboard navigation should respect manual zoom.
    if (graph && followLatest) return;
    // overflow:clip prevents the browser scrolling the transformed stage behind
    // our back. Instead reveal a keyboard-focused card clear of both pinned axes.
    const z = graph ? view.z : Math.min(Math.max(view.z, 0.85), (width - 20) / (laneWidth + el.offsetWidth), (height - 20) / (rulerHeight + el.offsetHeight));
    const left = el.offsetLeft * z;
    const top = (el.offsetTop + (graph ? 0 : (el.offsetParent as HTMLElement).offsetTop + rulerHeight)) * z;
    const x = Math.max(laneWidth * z + 8 - left, Math.min(view.x, width - 8 - left - el.offsetWidth * z));
    const y = Math.max(rulerHeight * z + 8 - top, Math.min(view.y, height - 8 - top - el.offsetHeight * z));
    followLatest = false;
    move(bounded(x, y, z), 0);
  }, { signal });

  const observer = new ResizeObserver(() => layout());
  observer.observe(viewport);
  observer.observe(stage);
  return {
    layout, fit, latest, zoomBy,
    dispose() {
      stop();
      clearTimeout(announceTimer);
      events.abort();
      observer.disconnect();
    },
  };
}
