import { useState, type FormEvent } from 'react';
import { Check } from 'lucide-react';
import { statuses, statusLabels, type Board, type Lane, type NowItem, type Project, type WallNode } from '@braidwall/shared';
import { Emblem, StatusBadge } from '../ui.tsx';
import { tone } from '../controls.tsx';
import { CoverField, ProjectArt, saveCover } from '../theme/ProjectArt.tsx';
import { api } from '../api.ts';
import { Collection, Confirm, text, useAdmin } from './common.tsx';
import { content, ContentFields, Icons, Note, Palette, Slug, StatusField } from './Fields.tsx';
import { CodeRefs } from './CodeRefs.tsx';
import { codeFields } from './codeLinks.ts';

function IdentityFields({ record }: { record?: Project }) {
  return <>
    <div className="adm-grid">
      <label>名称<input name="name" required maxLength={80} defaultValue={record?.name}/></label>
      <Slug value={record?.slug}/>
    </div>
    <Note name="description" label="描述" value={record?.description}/>
  </>;
}

export function Projects({ projects, current, initial, startNew }: {
  projects: Project[]; current?: string; initial?: Project; startNew?: boolean;
}) {
  const { run, refresh } = useAdmin();
  return <Collection rows={projects} noun="项目" initial={initial} startNew={startNew} id={p => p.id} name={p => p.name} version={p => p.version}
    search={p => `${p.name} ${p.slug} ${p.id}`} create="新建项目"
    info={p => <>{p.slug} · {p.archived ? '已归档' : p.id === current ? '当前项目' : '可用'} · v{p.version}</>}
    editor={(p, back) => {
      const path = p ? `/projects/${p.id}` : '/projects';
      function save(e: FormEvent<HTMLFormElement>) {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        const labels: Project['statusLabels'] = {};
        for (const status of statuses) {
          const value = text(data, status).trim();
          if (value) labels[status] = value;
        }
        const slug = text(data, 'slug'), name = text(data, 'name'), description = text(data, 'description');
        // Changing local artwork alone must not advance the shared project version.
        const unchanged = p && p.slug === slug && p.name === name && p.description === description &&
          statuses.every(key => p.statusLabels[key] === labels[key]);
        run(async () => {
          const result = unchanged ? p : await api<Project>(path, p ? 'PATCH' : 'POST', {
            expectedVersion: p?.version, slug, name, description, statusLabels: labels,
            ...(!p && data.has('archived') && { archived: true }),
          });
          saveCover(result.id, text(data, 'cover'));
          back();
          if (!unchanged) refresh(p || result.archived ? undefined : result.id);
        }, unchanged ? '已应用本机题图设置' : p ? '项目已保存' : '项目已创建');
      }
      return <form className="adm-stack" onSubmit={save}>
        <IdentityFields record={p}/>
        <CoverField id={p?.id}/>
        <fieldset className="adm-stack">
          <legend>状态文案 · 留空使用默认文案</legend>
          <div className="adm-grid status-labels">
            {statuses.map(key => <label key={key}>{statusLabels[key]}
              <input name={key} maxLength={24} defaultValue={p?.statusLabels[key]} placeholder={statusLabels[key]}/>
            </label>)}
          </div>
        </fieldset>
        {p ? <p className="adm-info">项目 ID：<code>{p.id}</code></p>
          : <label className="adm-check"><input type="checkbox" name="archived"/>创建为已归档项目，恢复前不在看板显示</label>}
        <div className="adm-actions">
          {p && <Confirm label={p.archived ? '恢复项目' : '归档项目'} title={p.name} danger={!p.archived}
            onConfirm={() => run(async () => {
              await api(path, 'PATCH', { expectedVersion: p.version, archived: !p.archived });
              back(); refresh(p.archived ? p.id : undefined);
            }, p.archived ? '项目已恢复' : '项目已归档')}>
            {p.archived ? '恢复后，项目会重新对获授权的用户可见。' : '项目将从看板隐藏并停止写入。数据保留，可在这里恢复。'}本次不保存表单中的其他修改。
          </Confirm>}
          <button type="button" className="subtle cancel" onClick={back}>取消</button>
          <button type="submit" className="primary"><Check size={16} aria-hidden/>{p ? '保存项目' : '创建项目'}</button>
        </div>
      </form>;
    }}/>;
}

function Author({ board, entry }: { board: Board; entry: Lane | WallNode | NowItem }) {
  const actor = board.actors.find(a => a.id === entry.submittedBy);
  return <p className="adm-info">
    {'runId' in entry ? '运行' : 'title' in entry ? '节点' : '泳道'} ID：<code>{'runId' in entry ? entry.runId : entry.id}</code><br/>
    提交者：{actor?.name ?? entry.submittedBy} · v{entry.version}。{'actors' in entry && '调整贡献署名不改变原提交者。'}
  </p>;
}

function LaneEditor({ board, lane, back }: { board: Board; lane?: Lane; back: () => void }) {
  const { run, refresh } = useAdmin();
  const [name, setName] = useState(lane?.name ?? '');
  const [icon, setIcon] = useState<Lane['icon']>(lane?.icon ?? 'layers');
  const [color, setColor] = useState(lane?.color ?? '#28589c');
  const [status, setStatus] = useState(lane?.status ?? 'active');
  const nodes = board.nodes.filter(node => node.laneId === lane?.id).length;
  const runs = board.now.filter(item => item.laneId === lane?.id).length;
  const path = `/projects/${board.project.id}/lanes`;
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    run(async () => {
      await api(lane ? `${path}/${lane.id}` : path, lane ? 'PATCH' : 'POST', {
        expectedVersion: lane?.version, name, slug: text(data, 'slug'), description: text(data, 'description'),
        color: text(data, 'color'), icon: text(data, 'icon'), status: text(data, 'status'),
      });
      back(); refresh();
    }, '泳道已保存');
  }
  return <form className="adm-stack lane-form" onSubmit={save}>
    <div className="lane-sample" style={tone(color)} aria-label="泳道预览">
      <Emblem lane={{ icon, color }}/>
      <div><strong className="cut">{name || '未命名泳道'}</strong>
        <small>{nodes} 个节点 · {runs} 项运行中</small></div>
      <StatusBadge project={board.project} status={status}/>
      <ProjectArt id={board.project.id}/>
    </div>
    <div className="adm-grid">
      <label>泳道名称
        <span className="name-box"><input name="name" aria-label="泳道名称" required maxLength={80}
          value={name} onChange={e => setName(e.target.value)}/><small>{name.length}/80</small></span>
      </label>
      <Slug value={lane?.slug}/>
    </div>
    <Note name="description" label="描述" value={lane?.description}/>
    <StatusField project={board.project} value={lane?.status} onChange={setStatus}/>
    <div className="appearance">
      <Icons value={icon} set={setIcon}/>
      <Palette initial={color} onChange={setColor}/>
    </div>
    {lane && <Author board={board} entry={lane}/>}
    <div className="adm-actions">
      {lane && <Confirm title={lane.name} label="删除泳道" blocked={!!(nodes || runs)} onConfirm={() => run(async () => {
        await api(`${path}/${lane.id}`, 'DELETE', { expectedVersion: lane.version });
        back(); refresh();
      }, '泳道已删除')}>
        {nodes || runs ? `这条泳道还有 ${nodes} 个节点、${runs} 项运行任务。请先将它们移到其他泳道。`
          : `将永久删除泳道「${lane.name}」。此操作无法撤销。`}
      </Confirm>}
      <button type="button" className="subtle cancel" onClick={back}>取消</button>
      <button type="submit" className="primary"><Check size={16} aria-hidden/>{lane ? '保存泳道' : '创建泳道'}</button>
    </div>
  </form>;
}

export function Lanes({ board, initial, startNew }: { board: Board; initial?: Lane; startNew?: boolean }) {
  return <Collection rows={board.lanes} id={l => l.id} name={l => l.name} color={l => l.color} create="新建泳道"
    noun="泳道" initial={initial} startNew={startNew}
    search={l => `${l.name} ${l.slug} ${l.id}`} version={l => l.version}
    info={l => <>{l.slug} · <StatusBadge project={board.project} status={l.status}/></>}
    editor={(lane, back) => <LaneEditor lane={lane} board={board} back={back}/>}/>;
}

export function Nodes({ board, initial, startNew }: { board: Board; initial?: WallNode; startNew?: boolean }) {
  const { run, refresh } = useAdmin();
  const path = `/projects/${board.project.id}/nodes`;
  return <Collection rows={board.nodes} noun="节点" startNew={startNew} id={n => n.id} name={n => n.title} initial={initial} create="补录节点"
    search={n => `${n.title} ${n.slug} ${n.date} ${n.id}`} version={n => n.version}
    info={n => <>{n.slug} · {n.date} · <StatusBadge project={board.project} status={n.status}/></>}
    editor={(node, back) => {
      if (!board.lanes.length) return <p className="adm-empty">请先新建泳道，再补录节点。</p>;
      const children = node ? board.nodes.filter(n => n.parents.includes(node.id)) : [];
      return <form className="adm-stack" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        run(async () => {
          await api(node ? `${path}/${node.id}` : path, node ? 'PATCH' : 'POST', {
            expectedVersion: node?.version, ...content(data, 'node'), ...codeFields(data),
          });
          back(); refresh();
        }, '节点已保存');
      }}>
        {node && <Author board={board} entry={node}/>}
        <ContentFields board={board} node={node} mode="node"/>
        <CodeRefs projectId={board.project.id} nodeId={node?.id}/>
        <div className="adm-actions">
          {node && <Confirm title={node.title} label={children.length ? '解绑并删除节点' : '删除节点'} onConfirm={() => run(async () => {
            await api(`${path}/${node.id}`, 'DELETE', { expectedVersion: node.version, unlinkChildren: !!children.length });
            back(); refresh();
          }, '节点已删除')}>
            {children.length > 0 && <p>将解除全部下游引用，保留下游节点。当前共 {children.length} 个：{children.map(n => n.title).join('、')}。</p>}
            删除后无法恢复。
          </Confirm>}
          <button type="button" className="subtle cancel" onClick={back}>取消</button>
          <button type="submit" className="primary"><Check size={16} aria-hidden/>保存节点</button>
        </div>
      </form>;
    }}/>;
}

type RunEditorProps = { board: Board; item?: NowItem; back: () => void };
function RunEditor({ board, item, back }: RunEditorProps) {
  const { run, refresh } = useAdmin();
  const [promote, setPromote] = useState(false);
  const [target, setTarget] = useState<WallNode>();
  const base = `/projects/${board.project.id}/now`;
  const path = item ? `${base}/${item.runId}` : `${base}/start`;
  function change(action: 'save' | 'heartbeat' | 'finish' | 'dismiss', fields = {}) {
    const messages = { save: 'NOW 已保存', heartbeat: '已发送心跳', finish: 'NOW 已结束', dismiss: 'NOW 已移除' };
    run(async () => {
      await api(action === 'save' ? path : `${path}/${action}`, item && action === 'save' ? 'PATCH' : 'POST', {
        expectedVersion: item?.version, ...fields,
      });
      back(); refresh();
    }, messages[action]);
  }
  return <div className="adm-stack">
    {item && <>
      <Author board={board} entry={item}/>
      <p className="adm-info">开始：{new Date(item.startedAt).toLocaleString()}<br/>最近心跳：{new Date(item.lastHeartbeatAt).toLocaleString()}</p>
      <div className="adm-toolbar adm-kind" role="group" aria-label="运行操作">
        <button type="button" aria-pressed={!promote} onClick={() => setPromote(false)}>编辑 NOW</button>
        <button type="button" aria-pressed={promote} onClick={() => setPromote(true)}>结束并沉淀为节点</button>
      </div>
    </>}
    {promote ? <form className="adm-stack" onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      change('finish', { promote: { ...content(data, 'promote'), expectedVersion: target?.version }, ...codeFields(data) });
    }}>
      <label>目标节点<select value={target?.id ?? ''} onChange={e => setTarget(board.nodes.find(n => n.id === e.target.value))}>
        <option value="">创建新节点</option>
        {board.nodes.map(n => <option value={n.id} key={n.id}>更新：{n.title} · {n.slug}</option>)}
      </select></label>
      <p className="adm-info">{target ? `基于节点 v${target.version} 编辑。` : '使用 NOW 中已保存的内容。'}将按本次运行的实际耗时写入节点。若保存失败，运行不会结束。</p>
      {board.lanes.length ? <>
        <ContentFields key={target?.id ?? 'new'} board={board} node={target} item={item} mode="promote"/>
        <CodeRefs projectId={board.project.id} runId={item?.runId} nodeId={target?.id} promote/>
        <button className="primary" type="submit">{target ? '结束并更新节点' : '结束并创建节点'}</button>
      </> : <p role="alert">请先新建泳道，再沉淀为节点。</p>}
    </form> : <>
      <form className="adm-stack" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        change('save', { ...content(data, 'now'), ...codeFields(data) });
      }}>
        <ContentFields board={board} item={item} mode="now"/>
        <CodeRefs projectId={board.project.id} runId={item?.runId}/>
        <div className="adm-actions">
          {item && <button type="button" onClick={e => {
            const summary = e.currentTarget.form!.elements.namedItem('summary') as HTMLTextAreaElement;
            change('heartbeat', { summary: summary.value });
          }}>仅保存摘要并发送心跳</button>}
          <button className="primary" type="submit">{item ? '保存 NOW' : '开始运行'}</button>
        </div>
      </form>
      {item && <fieldset className="adm-stack">
        <legend>运行操作 · 不保存上方修改</legend>
        <div className="adm-actions">
          <button type="button" onClick={() => change('heartbeat')}>发送心跳</button>
          <Confirm title={item.title} label="结束运行" onConfirm={() => change('finish')}>结束本次运行并记录耗时，不创建节点。</Confirm>
          <Confirm title={item.title} label="移除 NOW" onConfirm={() => change('dismiss')}>移除本次运行，之后不能再对它发送心跳或结束操作。</Confirm>
        </div>
      </fieldset>}
    </>}
  </div>;
}

export function Runs({ board, initial }: { board: Board; initial?: NowItem }) {
  return <Collection rows={board.now} noun="NOW" id={r => r.runId} name={r => r.title} initial={initial} create="新建 NOW"
    search={r => `${r.title} ${r.slug} ${r.runId}`} version={r => r.version}
    info={r => <>{r.slug} · 最近心跳 {new Date(r.lastHeartbeatAt).toLocaleString()}</>}
    editor={(item, back) => <RunEditor board={board} item={item} back={back}/>}/>;
}
