import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FileCode2, Folder } from 'lucide-react';
import { isStale, type CodeMap, type CodeSymbol, type NowItem } from '@braidwall/shared';
import { useNow } from '../clock.tsx';
import { installCamera, type Camera } from '../canvas/camera.ts';
import { Zoom } from '../SwimlaneCanvas.tsx';
import { graphLayout, graphList } from './layout.ts';
import { evidenceNames, type GraphView } from './model.ts';

interface CanvasProps {
  map: CodeMap; view: GraphView | 'symbols'; selected?: string;
  activity: Map<string, Set<NowItem>>;
  inspect: (node: CodeSymbol) => void; expand: (node: CodeSymbol) => void;
}

// Only visible markers subscribe to the server clock, never the whole graph.
function WorkBadge({ runs }: { runs: Set<NowItem> }) {
  const now = useNow();
  let stale = true;
  for (const run of runs) {
    if (!isStale(run, now)) { stale = false; break; }
  }
  return <small className="map-now" data-stale={stale}>
    <span className="sr">关联当前工作：</span>NOW{stale && ' · 待确认'}
  </small>;
}

export function GraphList({ map, view, selected, activity, inspect, expand }: CanvasProps) {
  const { sections, related } = useMemo(() => graphList(map, view), [map, view]);
  const relation = view === 'calls' || view === 'impact', modules = view === 'modules';
  return <div className="map-flow">
    {sections.map(section => <section key={section.nodes[0].id}>
      <h3>{section.name}{section.nodes.length > 1 && <small>{section.nodes.length}</small>}</h3>
      {section.nodes.map(node => {
        const { id, name, path, line } = node;
        const runs = activity.get(modules ? path : id);
        const Icon = node.kind === 'module' ? Folder : FileCode2;
        const root = relation && id === map.root;
        return <div key={id} className="map-flow-row" data-root={root}>
          <button type="button" data-map-node="" data-map-root={root || undefined} aria-pressed={selected === id}
            onClick={() => relation ? inspect(node) : expand(node)}
            onKeyDown={event => { if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); expand(node); } }}>
            <span className="map-flow-body">
              <span className="map-flow-name">{modules && <Icon size={16} aria-hidden/>}<b>{name}</b>{runs && <WorkBadge runs={runs}/>}</span>
              {!modules && <span className="map-flow-source"><code>{path}:{line}</code>{evidenceNames[node.evidence]}</span>}
              {related.get(id)?.map(({ peer, incoming, edge }, index) => <span className="map-flow-edge" key={index}>
                <span aria-hidden>{incoming ? '←' : '→'}</span>
                <span className="sr">{incoming ? '来自' : '指向'}</span>
                <code title={peer.path}>{peer.name}</code>
                <small>{edge.kind} · {evidenceNames[edge.evidence]}</small>
              </span>)}
            </span>
            <ChevronRight size={15} aria-hidden/>
          </button>
          {relation && !root && <button type="button" className="map-flow-expand" aria-label={`以 ${name} 展开`}
            onClick={() => expand(node)}>展开</button>}
        </div>;
      })}
    </section>)}
    {relation && !map.edges.length && <p className="muted">未索引到相关关系</p>}
  </div>;
}

export function GraphCanvas({ map, view, selected, activity, inspect, expand }: CanvasProps) {
  const viewport = useRef<HTMLDivElement>(null), stage = useRef<HTMLDivElement>(null);
  const readout = useRef<HTMLSpanElement>(null), live = useRef<HTMLSpanElement>(null);
  const camera = useRef<Camera | null>(null);
  const marker = useId();
  const [size, resize] = useState({ width:0, height:0 });
  const measured = useRef(false);
  const [hovered, highlight] = useState<string>();
  const relation = view === 'calls' || view === 'impact';
  const layout = useMemo(() => graphLayout(map, view, size.width, size.height), [map, view, size]);
  useLayoutEffect(() => {
    const box = viewport.current!;
    const control = installCamera(box, stage.current!, readout.current!, live.current!, 'graph');
    camera.current = control;
    const observer = new ResizeObserver(([{ contentRect }]) => {
      if (contentRect.width && contentRect.height) resize({ width:contentRect.width, height:contentRect.height });
    });
    observer.observe(box);
    return () => { observer.disconnect(); control.dispose(); camera.current = null; };
  }, []);
  useLayoutEffect(() => {
    // A keyboard jump can focus a card before the first ResizeObserver delivery.
    // Recenter once at the measured size, then respect manual panning and zoom.
    camera.current?.layout(!measured.current);
    if (size.width) measured.current = true;
  }, [layout, size.width]);
  return <div className="map-canvas">
    <div className="viewport map-viewport" role="region" tabIndex={0} ref={viewport}
      aria-label="代码图谱。方向键平移，加减键缩放，Home 适配，End 定位中心。Tab 选择，回车查看，Shift 加回车展开。">
      <div className="map-stage" ref={stage} style={{ width:layout.width, height:layout.height }}>
        {layout.headings.map(({ x, text }) => <span key={x} className="map-label" style={{ left:x, width:layout.cardWidth }}>{text}</span>)}
        <svg className="map-lines" width={layout.width} height={layout.height} aria-hidden>
          <defs><marker id={marker} orient="auto" refX="9" refY="5" markerWidth="11" markerHeight="10" markerUnits="userSpaceOnUse">
            <path d="M1 1L9 5L1 9" stroke="context-stroke" strokeWidth="1.6" fill="none"/>
          </marker></defs>
          {layout.paths.map(({ edge, d }, i) => {
            const from = layout.boxes.get(edge.source)!.node.name, to = layout.boxes.get(edge.target)!.node.name;
            const lit = hovered && (edge.source === hovered || edge.target === hovered);
            return <path key={i} d={d} className="map-line" data-evidence={edge.evidence} data-lit={lit}
              markerEnd={`url(#${marker})`}>
              <title>{from} → {to} · {edge.kind} · {evidenceNames[edge.evidence]}</title>
            </path>;
          })}
        </svg>
        {[...layout.boxes.values()].map(({ node, x, y, width, height }) => {
          const { id, name, path, line } = node;
          const module = view === 'modules', folder = module && node.kind === 'module';
          const Icon = folder ? Folder : FileCode2;
          const location = module ? path : `${path}:${line}`;
          const runs = activity.get(module ? path : id);
          return <button className="map-node" key={id} type="button" data-map-node="" data-map-root={map.root === id || undefined}
            style={{ left:x, top:y, width, height }} aria-pressed={selected === id} title={`${name} · ${location}`}
            onMouseEnter={() => highlight(id)} onMouseLeave={() => highlight(undefined)}
            onFocus={() => highlight(id)} onBlur={() => highlight(undefined)}
            onClick={() => relation ? inspect(node) : expand(node)} onDoubleClick={() => { if (relation) expand(node); }}
            onKeyDown={event => { if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); expand(node); } }}>
            <span>{module && <Icon size={17} aria-hidden/>}<b className="cut">{name}</b></span>
            <code className="cut">{module ? folder ? '目录' : '文件' : location.slice(path.lastIndexOf('/') + 1)}</code>
            {runs && <WorkBadge runs={runs}/>}
          </button>;
        })}
      </div>
    </div>
    <div className="map-canvas-bar">
      <Zoom camera={camera} readout={readout} graph/>
      <span>{view === 'symbols' ? '点击符号展开' : !layout.paths.length ? relation ? '未索引到相关关系' : '点击目录或文件下钻'
        : view === 'impact' ? '箭头指向被依赖项' : view === 'modules' ? '箭头指向依赖项' : '沿箭头查看调用方向'}</span>
    </div>
    <span ref={live} className="sr" role="status"/>
  </div>;
}
