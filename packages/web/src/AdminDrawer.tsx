import { useRef, useState } from 'react';
import { Activity, CircleCheck, FileJson, FolderKanban, GitBranch, Inbox, KeyRound, Layers, LockKeyhole, Users, X } from 'lucide-react';
import type { Board, NowItem, Project, WallNode } from '@braidwall/shared';
import { Modal } from './ui.tsx';
import { AdminContext, message } from './admin/common.tsx';
import { Projects, Lanes, Nodes, Runs } from './admin/Records.tsx';
import { Actors, Grants, Password } from './admin/Access.tsx';
import { Requests, useRequests } from './admin/Requests.tsx';
import { Snapshots } from './admin/Snapshots.tsx';
import './admin/admin.css';

const sections = [
  ['项目', FolderKanban], ['泳道', Layers], ['节点', GitBranch], ['NOW', Activity],
  ['署名', Users], ['申请', Inbox], ['授权', KeyRound], ['快照', FileJson], ['密码', LockKeyhole],
] as const;
type Section = typeof sections[number][0];

export function AdminDrawer({ board, projects, refresh, onClose, edit }: {
  board: Board | null; projects: Project[]; refresh: (projectId?: string) => void;
  onClose: () => void; edit?: WallNode | NowItem;
}) {
  const [section, setSection] = useState<Section>(edit ? 'runId' in edit ? 'NOW' : '节点' : '项目');
  const [initial, setInitial] = useState(edit ? { project: board?.project.id, edit } : null);
  const inbox = useRequests(refresh);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const top = useRef<HTMLElement>(null);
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
  function panel() {
    switch (section) {
      case '项目': return <Projects projects={projects} current={board?.project.id}/>;
      case '署名': return <Actors projects={projects}/>;
      case '申请': return <Requests projects={projects} {...inbox}/>;
      case '授权': return <Grants projects={projects} current={board?.project.id}/>;
      case '密码': return <Password/>;
    }
    if (!board) return <p className="adm-empty">请先创建项目，或在看板中选择一个未归档的项目。</p>;
    const record = initial?.project === board.project.id ? initial.edit : undefined;
    switch (section) {
      case '泳道': return <Lanes board={board}/>;
      case '节点': return <Nodes board={board} initial={record && 'id' in record ? record : undefined}/>;
      case 'NOW': return <Runs board={board} initial={record && 'runId' in record ? record : undefined}/>;
      case '快照': return <Snapshots board={board}/>;
    }
  }
  const scoped = ['泳道', '节点', 'NOW', '快照'].includes(section);
  return <Modal title="管理看板" drawer onClose={onClose}>
    <AdminContext.Provider value={{ run, refresh, clearNotice }}>
      <div className="adm-root" aria-busy={busy}>
        <fieldset disabled={busy} className="adm-stack">
          <nav className="adm-nav" aria-label="管理功能" ref={top}>
            {sections.map(([name, Icon]) => <button type="button" key={name} aria-pressed={section === name}
              onClick={() => {
                if (section === name) return;
                clearNotice(); setInitial(null); setSection(name);
                if (name === '署名' || name === '申请' || name === '授权') refresh();
                top.current?.scrollIntoView({ block: 'nearest' });
              }}><Icon size={16} aria-hidden="true"/>{name}</button>)}
          </nav>
          {scoped && board && <div className="adm-scope"><FolderKanban size={16}/><strong>{board.project.name}</strong><code>{board.project.slug}</code></div>}
          <section key={scoped ? board?.project.id : section} aria-label={`${section}管理`}>{panel()}</section>
        </fieldset>
        {(busy || notice) && <div className={`adm-notice ${notice?.error ? 'adm-warning' : ''}`} role={notice?.error ? 'alert' : 'status'}>
          {notice && !notice.error && <CircleCheck size={16}/>}
          <span className="adm-grow">{busy ? '正在处理…' : notice?.text}</span>
          {!busy && <button type="button" aria-label="关闭提示" onClick={clearNotice}><X size={16}/></button>}
        </div>}
      </div>
    </AdminContext.Provider>
  </Modal>;
}
