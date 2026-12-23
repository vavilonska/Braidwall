import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, CircleCheck, FolderKanban, X } from 'lucide-react';
import type { Board, Lane, NowItem, Project, WallNode } from '@braidwall/shared';
import { Choice, classes, Pop } from './controls.tsx';
import { Modal } from './ui.tsx';
import { AdminContext, message } from './admin/common.tsx';
import { Projects, Lanes, Nodes, Runs } from './admin/Records.tsx';
import { Actors, Grants, Password } from './admin/Access.tsx';
import { Requests, useRequests } from './admin/Requests.tsx';
import { Snapshots } from './admin/Snapshots.tsx';
import { SiteAccess } from './admin/SiteAccess.tsx';
import { IndexSettings } from './admin/IndexSettings.tsx';
import { RepositoryManager, useRepositoryChanges } from './code/Binding.tsx';

const groups = [
  ['看板内容', ['项目', '泳道', '节点', 'NOW']],
  ['成员与权限', ['署名', '申请', '授权']],
  ['代码地图', ['仓库', '索引设置']],
  ['系统', ['站点访问', '快照', '密码']],
] as const;
type Section = typeof groups[number][1][number];
export type EditorTarget =
  | { section: '项目'; item?: Project; create?: boolean }
  | { section: '泳道'; item?: Lane; create?: boolean }
  | { section: '节点'; item?: WallNode; create?: boolean }
  | { section: 'NOW'; item?: NowItem };
export type Manage = (target: EditorTarget) => void;

export function AdminDrawer({ board, projects, refresh, onBindingChanged, onClose, start }: {
  board: Board | null; projects: Project[]; refresh: (projectId?: string) => void;
  onBindingChanged: () => void; onClose: () => void; start: EditorTarget;
}) {
  const [section, setSection] = useState<Section>(start.section);
  const [initial, setInitial] = useState<{ project?: string; target: EditorTarget } | null>(
    { project: board?.project.id, target: start },
  );
  const inbox = useRequests(refresh);
  useRepositoryChanges(board?.project.id, onBindingChanged);
  const pending = inbox.inbox?.requests.filter(request => request.status === 'pending').length ?? 0;
  const count = pending > 0 ? <b aria-label={pending + ' 条待审'}>{pending}</b> : null;
  const pane = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (pane.current) pane.current.scrollTop = 0; }, [section]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const clearNotice = () => setNotice(undefined);
  async function run(job: () => Promise<void>, success?: string) {
    if (busy) return;
    setBusy(true);
    clearNotice();
    try {
      await job();
      if (success) setNotice({ text: success, error: false });
    } catch (error) {
      setNotice({ text: message(error), error: true });
    } finally {
      setBusy(false);
    }
  }
  function pick(name: Section) {
    if (section === name) return;
    clearNotice();
    setInitial(null);
    setSection(name);
    if (name === '署名' || name === '申请' || name === '授权') refresh();
  }
  function panel() {
    const target = initial?.target;
    switch (section) {
      case '项目': return <Projects projects={projects} current={board?.project.id}
        initial={target?.section === '项目' ? target.item : undefined}
        startNew={target?.section === '项目' && target.create}/>;
      case '署名': return <Actors projects={projects}/>;
      case '申请': return <Requests projects={projects} {...inbox}/>;
      case '授权': return <Grants projects={projects} current={board?.project.id}/>;
      case '站点访问': return <SiteAccess/>;
      case '索引设置': return <IndexSettings projects={projects.filter(project => !project.archived)} current={board?.project.id}/>;
      case '密码': return <Password/>;
    }
    if (!board) return <p className="adm-empty">请先创建项目，或在看板中选择一个未归档的项目。</p>;
    const record = initial?.project === board.project.id ? target : undefined;
    switch (section) {
      case '泳道': return <Lanes board={board} initial={record?.section === '泳道' ? record.item : undefined}
        startNew={record?.section === '泳道' && record.create}/>;
      case '节点': return <Nodes board={board} initial={record?.section === '节点' ? record.item : undefined}
        startNew={record?.section === '节点' && record.create}/>;
      case 'NOW': return <Runs board={board} initial={record?.section === 'NOW' ? record.item : undefined}/>;
      case '仓库': return <RepositoryManager project={board.project}/>;
      case '快照': return <Snapshots board={board}/>;
    }
  }
  const scoped = ['泳道', '节点', 'NOW', '仓库', '快照'].includes(section);
  const extra = !groups[0][1].some(name => name === section);
  return <Modal title="管理看板" drawer onClose={onClose}>
    <AdminContext.Provider value={{ run, refresh, clearNotice }}>
      <div className="adm-root drawer-content" aria-busy={busy}>
        <fieldset disabled={busy} className="adm-layout">
          <nav className="adm-nav" aria-label="管理功能">
            {groups.map(([title, items]) => <section key={title}>
              <h3>{title}</h3>
              {items.map(name => <button type="button" key={name} aria-pressed={section === name}
                onClick={() => pick(name)}>{name}{name === '申请' && count}</button>)}
            </section>)}
            <Pop label="更多管理功能" className={classes('more-admin', extra && 'selected')} align="right"
              trigger={<>{extra ? section : '更多'}<ChevronDown size={14} aria-hidden/></>}>
              {dismiss => groups.slice(1).map(([title, items]) => <div key={title}>
                <div className="menu-title">{title}</div>
                {items.map(name => <Choice key={name} active={section === name} onClick={() => { dismiss(); pick(name); }}>
                  {name}{name === '申请' && count}
                </Choice>)}
              </div>)}
            </Pop>
          </nav>
          <section className="adm-pane" ref={pane} key={section + (scoped ? board?.project.id : '')}
            aria-label={section + '管理'}>
            {scoped && board && <div className="adm-scope"><FolderKanban size={14} aria-hidden/>
              <strong className="cut" title={board.project.name}>{board.project.name}</strong><code className="cut">{board.project.slug}</code>
            </div>}
            {panel()}
          </section>
        </fieldset>
        {(busy || notice) && <div className={classes('adm-notice', notice?.error && 'adm-warning')} role={notice?.error ? 'alert' : 'status'}>
          {notice && !notice.error && <CircleCheck size={16} aria-hidden/>}
          <span className="adm-grow">{busy ? '正在处理…' : notice?.text}</span>
          {!busy && <button type="button" aria-label="关闭提示" onClick={clearNotice}><X size={16} aria-hidden/></button>}
        </div>}
      </div>
    </AdminContext.Provider>
  </Modal>;
}
