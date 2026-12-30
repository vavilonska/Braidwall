import { useEffect, useRef, useState } from 'react';
import type { Project, SshAction, SshDefault, SshMapping, SshResult, SshState } from '@braidwall/shared';
import { api, ApiError, readAdmin } from '../api.ts';
import { failureText, useAdminRead } from '../code/data.ts';
import { Modal } from '../ui.tsx';
import { useAdmin } from './common.tsx';
import { GenerateKey, KeyDetails, SshKeys } from './SshKeys.tsx';
import { HostCheck, SshHosts } from './SshHosts.tsx';
import { DefaultEditor, SshDefaults } from './SshDefaults.tsx';
import { SshMappings } from './SshMappings.tsx';
import './ssh.css';

const path = '/admin/code/ssh';
type Failure = Extract<SshResult, { kind: 'failure' }>;
const failures: Record<Failure['reason'], string> = {
  notApproved: '此 SSH 站点未获批准，请先在「同步策略」中添加。',
  notTrusted: '尚未信任此主机，请先核对指纹。',
  hostUnavailable: '未能取得主机指纹，请检查站点、端口和索引器网络。',
  fingerprintChanged: '主机指纹已变更。请暂停连接，向 Git 服务管理员独立核实。',
  connection: '无法读取仓库，请检查主机指纹、仓库地址、网络和公钥的读取权限。',
  inUse: '仍有关联的仓库、单仓库映射或站点默认密钥。若仓库依赖默认密钥，请先为它保存单仓库映射。',
  external: '此仓库由静态配置管理，不能在此覆盖。',
  duplicate: '已有同名密钥或相同记录，请核对后再试。',
  limit: '已达到索引服务的数量限制。',
};
const successes: Partial<Record<SshAction['action'], string>> = {
  deleteKey: '已删除密钥', cancelRotation: '已取消轮换，原密钥继续使用', activateRotation: '已启用新密钥',
  trust: '已信任主机指纹', forget: '已移除主机信任', map: '已保存凭据映射，未更改项目绑定', unmap: '已移除凭据映射',
  setDefault: '已保存站点默认密钥', removeDefault: '已移除站点默认密钥',
};

export interface SshControls {
  state: SshState;
  send: (input: SshAction, done?: (result: Exclude<SshResult, Failure>) => void) => void;
}
interface Props {
  projects: Project[];
  draft: SshMapping;
  setDraft: (draft: SshMapping) => void;
  onPolicy: () => void;
}
type Dialog = { kind: 'generate' } | { kind: 'key'; keyId: string; manual?: boolean }
  | { kind: 'host'; origin: string } | { kind: 'default'; rule?: SshDefault };

export function SshCredentials(props: Props) {
  const { value, error, pending, invalidate } = useAdminRead<SshState>(path);
  if (value) return <Panel {...props} initial={value} reload={invalidate}/>;
  if (pending) return <p role="status">正在读取 SSH 凭据…</p>;
  return <div className="adm-stack">
    <p role="alert">{error === 404 ? '尚未启用索引服务。请先部署并连接索引器。' : failureText(error ?? 0)}</p>
    <button type="button" onClick={invalidate}>重新读取</button>
  </div>;
}

function Panel({ initial, reload, projects, draft, setDraft, onPolicy }: Props & { initial: SshState; reload: () => void }) {
  const { run, clearNotice } = useAdmin();
  const [state, setState] = useState(initial);
  const [dialog, setDialog] = useState<Dialog>();
  const [problem, setProblem] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  function open(next: Dialog) {
    clearNotice();
    setProblem('');
    setDialog(next);
  }
  const send: SshControls['send'] = (input, done) => {
    setProblem('');
    run(async () => {
      const controller = active.current = new AbortController();
      const reading = input.action === 'discover' || input.action === 'test';
      let result: SshResult;
      try {
        result = reading ? await readAdmin<SshResult>(path, controller.signal, input)
          : await api<SshResult>(path, 'POST', input, controller.signal);
      } catch (error) {
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 409) {
          // Drop all verification results, but keep the exact draft across the new read.
          reload();
          throw new Error('设置已变更或仍有关联记录。正在重新读取，请核对后再操作。');
        }
        const text = status !== 400 ? failureText(status) : input.action === 'setDefault'
          ? '请检查 SSH 站点、默认密钥和适用范围。' : '请检查 SSH 站点、密钥和仓库地址。';
        if (!reading && (status === 0 || status >= 500)) {
          reload();
          throw new Error(text + '操作结果未确认，请核对刷新后的状态。');
        }
        setProblem(text);
        throw new Error(text);
      } finally {
        active.current = null;
      }
      if (result.kind === 'failure') {
        if (result.reason === 'notApproved' || result.reason === 'notTrusted') reload();
        const text = failures[result.reason] + (input.action === 'activateRotation' ? '未切换密钥，原密钥仍可用。' : '');
        setProblem(text);
        throw new Error(text);
      }
      if (result.kind === 'state') {
        setState(result);
        setDialog(undefined);
        if (input.action === 'generate') {
          const key = result.keys.find(item => !state.keys.some(old => old.id === item.id));
          if (key) {
            setDraft({ ...draft, keyId: key.id });
            open({ kind: 'key', keyId: key.id });
          }
        }
        if (input.action === 'prepareRotation') open({ kind: 'key', keyId: input.keyId });
      }
      done?.(result);
    }, successes[input.action]);
  };
  const viewKey = (keyId: string, manual = false) => open({ kind: 'key', keyId, manual });
  const check = (origin: string) => open({ kind: 'host', origin });
  const selected = dialog?.kind === 'key' && state.keys.find(item => item.id === dialog.keyId);
  return <div className="adm-ssh">
    <SshKeys state={state} send={send} view={viewKey} generate={() => open({ kind: 'generate' })}/>
    <SshHosts state={state} check={check} onPolicy={onPolicy}/>
    <SshDefaults state={state} send={send} edit={rule => open({ kind: 'default', rule })}/>
    <SshMappings state={state} send={send} projects={projects} draft={draft} setDraft={setDraft} check={check} onPolicy={onPolicy}/>
    <div className="adm-actions"><button type="button" onClick={() => { clearNotice(); reload(); }}>重新读取 SSH 凭据</button></div>
    {dialog && <Modal title={dialog.kind === 'generate' ? '生成 SSH 密钥' : dialog.kind === 'default'
      ? (dialog.rule ? '编辑站点默认密钥' : '新增站点默认密钥') : selected ? selected.name : '核对主机指纹'}
      onClose={() => setDialog(undefined)}>
      <div className="adm-root adm-stack ssh-dialog">
        {dialog.kind === 'generate' && <GenerateKey state={state} send={send}/>}
        {dialog.kind === 'key' && selected && <KeyDetails state={state} send={send} item={selected} manual={dialog.manual}/>}
        {dialog.kind === 'host' && <HostCheck state={state} send={send} initial={dialog.origin}/>}
        {dialog.kind === 'default' && <DefaultEditor state={state} send={send} rule={dialog.rule}/>}
        {problem && <p className="adm-warning" role="alert">{problem}</p>}
      </div>
    </Modal>}
  </div>;
}
