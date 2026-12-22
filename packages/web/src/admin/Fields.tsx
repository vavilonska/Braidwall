import { useState } from 'react';
import { Check, Pipette, Plus, X } from 'lucide-react';
import { localDate, statuses, type Board, type Lane, type NowItem, type Project, type Status, type WallNode } from '@braidwall/shared';
import { Tool } from '../controls.tsx';
import { laneIcons, StatusBadge } from '../ui.tsx';
import { text } from './common.tsx';

export function Slug({ value, fixed }: { value?: string; fixed?: boolean }) {
  return <label>标识（slug）
    <input name="slug" required readOnly={fixed} maxLength={64} pattern={String.raw`[a-z0-9][a-z0-9_\-]*`}
      title="以小写字母或数字开头，可用小写字母、数字、短横线与下划线" autoCapitalize="none" spellCheck={false}
      placeholder="例如 release-1" defaultValue={value}/>
  </label>;
}

export function StatusField({ project, value, onChange }: {
  project: Project; value?: Status; onChange?: (next: Status) => void;
}) {
  const [selected, set] = useState<Status>(value ?? 'active');
  return <fieldset className="field"><legend>状态</legend>
    <input type="hidden" name="status" value={selected}/>
    <div className="status-options">{statuses.map(status =>
      <button type="button" key={status} aria-pressed={status === selected} className={'opt-' + status}
        onClick={() => { set(status); onChange?.(status); }}>
        <StatusBadge project={project} status={status} plain/>
        {status === selected && <Check size={14} aria-hidden/>}
      </button>
    )}</div>
  </fieldset>;
}

export function Icons({ value, set, label = '泳道图标' }: {
  value: Lane['icon']; set: (icon: Lane['icon']) => void; label?: string;
}) {
  const keys = Object.keys(laneIcons) as Lane['icon'][];
  const selected = keys.indexOf(value);
  // Small phones use a centred five-plus-four layout. Move the same surface
  // between both rows, including when the selection changes by keyboard.
  const position = {
    '--position':selected, '--compact-col':selected < 5 ? selected : selected - 4.5,
    '--compact-row':selected < 5 ? 0 : 1,
  } as React.CSSProperties;
  return <fieldset className="field"><legend>{label}
    <span className="icon-label" aria-live="polite">{laneIcons[value][1]}</span>
  </legend>
    <input type="hidden" name="icon" value={value}/>
    <div className="icons" style={position}>{keys.map((key, i) => {
      const [Icon, name] = laneIcons[key];
      return <Tool key={key} icon={Icon} label={name} size={18} aria-pressed={value === key}
        onClick={() => set(key)} onKeyDown={e => {
          if (e.altKey || e.ctrlKey || e.metaKey) return;
          const direction = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? keys.length - 1 :
            direction ? (i + direction + keys.length) % keys.length : -1;
          if (next < 0) return;
          e.preventDefault();
          e.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
          set(keys[next]);
        }}/>;
    })}</div>
  </fieldset>;
}

const glazes = ['#173e80','#28589c','#4687bd','#86b5cd','#39898a','#62826d','#8776a4','#ad5546','#c9964c'];
export function Palette({ initial, onChange, name = '泳道颜色' }: {
  initial: string; onChange?: (v: string) => void; name?: string;
}) {
  const [value, setValue] = useState(initial);
  const set = (color: string) => { setValue(color); onChange?.(color); };
  const [draft, setDraft] = useState<string | null>(null);
  function update(color: string) {
    setDraft(null);
    set(color);
  }
  return <fieldset className="field"><legend>{name}</legend>
    <div className="colors">
      <div className="swatches">
        {glazes.map(color => <button key={color} type="button" style={{ background: color, color }}
          aria-pressed={value.toLowerCase() === color} onClick={() => update(color)}
          aria-label={'使用颜色 ' + color} title={color.toUpperCase()}>
          {value.toLowerCase() === color && <Check size={15} strokeWidth={3}/>}
        </button>)}
      </div>
      <div className="custom-color" style={{'--color': value} as React.CSSProperties}>
        <label title="自定义颜色"><Pipette size={15}/><input name="color" aria-label={name} type="color" value={value.toLowerCase()} onChange={e => update(e.target.value)}/></label>
        <input aria-label="十六进制色值" maxLength={7} spellCheck={false} required pattern="#[a-fA-F0-9]{6}"
          value={draft ?? value.toUpperCase()} onFocus={e => e.target.select()}
          onChange={e => {
            const v = e.target.value;
            setDraft(v);
            if (/^#[0-9a-f]{6}$/i.test(v)) set(v);
          }}
          onBlur={() => { if (draft && /^#[0-9a-f]{6}$/i.test(draft)) setDraft(null); }}/>
      </div>
    </div>
  </fieldset>;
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
      <StatusField project={board.project} value={node?.status ?? (mode === 'promote' ? 'done' : 'active')}/>
      <div className="adm-grid">
        <label>日期<input type="date" name="date" required defaultValue={node?.date ?? localDate(Date.now())}/></label>
        {mode === 'node' && <label>耗时（毫秒，可留空）<input type="number" name="durationMs" min={0} max={8640000000000000} defaultValue={node?.durationMs ?? ''}/></label>}
      </div>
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
