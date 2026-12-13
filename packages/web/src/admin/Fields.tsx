import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import { localDate, statuses, statusLabels, type Board, type NowItem, type Project, type Status, type WallNode } from '@braidwall/shared';
import { text } from './common.tsx';

export function Slug({ value, fixed }: { value?: string; fixed?: boolean }) {
  return <label>标识（slug）
    <input name="slug" required readOnly={fixed} maxLength={64} pattern={String.raw`[a-z0-9][a-z0-9_\-]*`}
      title="以小写字母或数字开头，可用小写字母、数字、短横线与下划线" autoCapitalize="none" spellCheck={false}
      placeholder="例如 release-1" defaultValue={value}/>
  </label>;
}

export function StatusField({ project, value }: { project: Project; value?: Status }) {
  return <label>状态<select name="status" defaultValue={value ?? 'active'}>
    {statuses.map(key => <option key={key} value={key}>{project.statusLabels[key] ?? statusLabels[key]} · {key}</option>)}
  </select></label>;
}

export function Note({ name, label, value }: { name: string; label: string; value?: string }) {
  return <label>{label}<textarea rows={2} name={name} maxLength={4096} defaultValue={value}/></label>;
}

// Keep selected IDs in their original order, even if a referenced row disappears while editing.
function References<T extends { id: string }>({ label, name, items, initial, limit, describe }: {
  label: string; name: string; items: T[]; initial: string[]; limit: number; describe: (item: T) => string;
}) {
  const [chosen, setChosen] = useState(initial);
  const [query, setQuery] = useState('');
  const needle = query.toLowerCase().trim();
  const selected = new Set(chosen);
  const results: T[] = [];
  const names = new Map<string, string>();
  for (const item of items) {
    const { id } = item;
    if (selected.has(id)) names.set(id, describe(item));
    else if (results.length < 40 && (!needle || describe(item).toLowerCase().includes(needle))) results.push(item);
  }
  return <fieldset className="adm-refs">
    <legend>{label} · {chosen.length} / {limit}</legend>
    <div className="adm-chips">
      {chosen.map(id => <button type="button" key={id} onClick={() => setChosen(chosen.filter(v => v !== id))}>
        <input type="hidden" name={name} value={id}/>{names.get(id) ?? id}<X size={14} aria-label="移除"/>
      </button>)}
    </div>
    {chosen.length < limit && <details>
      <summary>选择{label}</summary>
      <input type="search" value={query} aria-label={`搜索${label}`} placeholder="按名称或标识搜索，最多显示 40 条"
        onChange={e => setQuery(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') e.preventDefault(); }}/>
      <div className="adm-options">
        {results.map(item => {
          const { id } = item;
          return <button type="button" key={id} onClick={() => setChosen([...chosen, id])}><Plus size={14}/>{describe(item)}</button>;
        })}
        {!results.length && <span>没有可选记录</span>}
      </div>
    </details>}
  </fieldset>;
}

function Artifacts({ initial }: { initial: string[] }) {
  const [rows, setRows] = useState(() => initial.map((value, key) => ({ value, key })));
  return <fieldset className="adm-stack">
    <legend>产物 · 链接或路径</legend>
    {rows.map(({ key, value }, i) => <div key={key} className="adm-toolbar">
      <textarea rows={1} name="artifacts" aria-label={`产物 ${i + 1}`} maxLength={2048} required defaultValue={value}/>
      <button type="button" aria-label={`移除产物 ${i + 1}`} onClick={() => setRows(rows.filter(row => row.key !== key))}><X size={16}/></button>
    </div>)}
    {rows.length < 32 && <button type="button" onClick={() => setRows([...rows, { key: (rows.at(-1)?.key ?? -1) + 1, value: '' }])}><Plus size={16}/>添加产物</button>}
  </fieldset>;
}

export function ContentFields({ board, node, item, mode }: {
  board: Board; node?: WallNode; item?: NowItem; mode: 'now' | 'node' | 'promote';
}) {
  const record = node ?? item;
  const now = mode === 'now';
  const [lanes] = useState(board.lanes);
  return <>
    <label>标题<input name="title" required maxLength={180} defaultValue={record?.title}/></label>
    <div className="adm-grid">
      <Slug value={record?.slug} fixed={mode === 'promote' && !!node}/>
      <label>泳道<select name="laneId" required={!now} defaultValue={record?.laneId ?? ''}>
        <option value="">{now ? '不限泳道' : '请选择泳道'}</option>
        {lanes.map(lane => <option key={lane.id} value={lane.id}>{lane.name} · {lane.slug}</option>)}
      </select></label>
    </div>
    <Note label="摘要" name="summary" value={record?.summary}/>
    <References label="贡献署名" name="actors" limit={24} initial={record?.actors ?? ['admin']}
      items={board.actors.filter(actor => !actor.revoked || record?.actors.includes(actor.id))}
      describe={actor => `${actor.name} · ${actor.slug}${actor.revoked ? '（已吊销）' : ''}`}/>
    {now ? <label>无心跳多久后提示滞留（秒）
      <input type="number" name="staleAfterSec" min={1} max={31536000} required defaultValue={item?.staleAfterSec ?? 1800}/>
    </label> : <>
      <div className="adm-grid">
        <StatusField project={board.project} value={node?.status ?? (mode === 'promote' ? 'done' : 'active')}/>
        <label>日期<input type="date" name="date" required defaultValue={node?.date ?? localDate(Date.now())}/></label>
      </div>
      {mode === 'node' && <label>耗时（毫秒，可留空）<input type="number" name="durationMs" min={0} max={8640000000000000} defaultValue={node?.durationMs ?? ''}/></label>}
      <Note label="动因" name="why" value={node?.why}/>
      <Note label="结论" name="conclusion" value={node?.conclusion}/>
      <Note label="下一步" name="nextStep" value={node?.nextStep}/>
      <References label="上游节点" name="parents" limit={64} initial={node?.parents ?? []}
        items={board.nodes.filter(n => n.id !== node?.id)} describe={n => `${n.title} · ${n.slug}`}/>
      <Artifacts initial={node?.artifacts ?? []}/>
    </>}
  </>;
}

export function content(data: FormData, mode: 'now' | 'node' | 'promote') {
  const common = {
    title: text(data, 'title'), slug: text(data, 'slug'), summary: text(data, 'summary'),
    laneId: text(data, 'laneId') || null, actors: data.getAll('actors'),
  };
  if (mode === 'now') return { ...common, staleAfterSec: Number(data.get('staleAfterSec')) };
  const duration = text(data, 'durationMs');
  return {
    ...common, date: text(data, 'date'), status: text(data, 'status'), parents: data.getAll('parents'),
    why: text(data, 'why'), conclusion: text(data, 'conclusion'), nextStep: text(data, 'nextStep'),
    artifacts: data.getAll('artifacts'), ...(mode === 'node' && { durationMs: duration ? Number(duration) : null }),
  };
}
