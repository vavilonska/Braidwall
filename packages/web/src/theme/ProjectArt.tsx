import { useState, useSyncExternalStore } from 'react';
import { ChevronDown, RotateCcw, Shuffle } from 'lucide-react';
import { Pop } from '../controls.tsx';
import { Porcelain } from './Porcelain.tsx';
import { patterns, projectPattern, variationFor, type Motif } from './pattern.ts';
import { readChoice, writeChoice } from './preferences.ts';

const key = (id: string) => 'braidwall.cover.v1.' + id;
const changed = 'braidwall:cover';
const memory = new Map<string, Motif | null>();

function selected(id: string): Motif | null {
  if (memory.has(id)) return memory.get(id) ?? null;
  const value = readChoice(key(id));
  return patterns.find(motif => motif === value) ?? null;
}

export function saveCover(id: string, value: string) {
  const motif = patterns.find(name => name === value) ?? null;
  if (writeChoice(key(id), motif)) memory.delete(id);
  else memory.set(id, motif);
  window.dispatchEvent(new Event(changed));
}

function subscribe(refresh: () => void) {
  function sync(e: StorageEvent) {
    if (e.key !== null && !e.key.startsWith(key(''))) return;
    if (e.key === null) memory.clear();
    else memory.delete(e.key.slice(key('').length));
    refresh();
  }
  window.addEventListener(changed, refresh);
  window.addEventListener('storage', sync);
  return () => {
    window.removeEventListener(changed, refresh);
    window.removeEventListener('storage', sync);
  };
}

export function ProjectArt({ id }: { id: string }) {
  const motif = useSyncExternalStore(subscribe, () => selected(id));
  return <Porcelain projectId={id} variation={variationFor(id, motif)}/>;
}

// A choice is committed only after the project form succeeds. For a new project
// the server allocates its ID, so choose a motif rather than a numeric offset.
export function CoverField({ id }: { id?: string }) {
  const [motif, choose] = useState<Motif | null>(() => id ? selected(id) : null);
  const sample = id ?? 'new';
  const current = motif ?? projectPattern(sample).motif;
  const next = patterns[(patterns.indexOf(current) + 1) % patterns.length];
  return <div className="pattern-preview">
    <input type="hidden" name="cover" value={motif ?? ''}/>
    <div className="art-frame"><Porcelain projectId={sample} variation={variationFor(sample, current)}/></div>
    <div className="pattern-options">
      <h4>项目题图<span aria-live="polite">{motif ?? (id ? current + ' · 自动' : '示例')}</span></h4>
      <p className="adm-info">{motif ? '手选题图只保存在此浏览器。' : id ? '按项目 ID 生成，改名不换图。' : '创建后按项目 ID 自动配图。'}</p>
      <div>
        <button type="button" className="subtle" onClick={() => choose(next)}><Shuffle size={14}/>换一款</button>
        <Pop label="选择项目题图" align="right" className="subtle pick-art"
          trigger={<>选图<ChevronDown size={14}/></>}>
          {close => <div className="art-gallery" role="group" aria-label="项目题图">
            {patterns.map(name => <button key={name} type="button" aria-pressed={name === current}
              onClick={() => { choose(name); close(); }}>
              <Porcelain projectId={sample} variation={variationFor(sample, name)}/><span>{name}</span>
            </button>)}
          </div>}
        </Pop>
        <button type="button" className="quiet" disabled={!motif} onClick={() => choose(null)}>
          <RotateCcw size={14}/>恢复自动
        </button>
      </div>
    </div>
  </div>;
}
