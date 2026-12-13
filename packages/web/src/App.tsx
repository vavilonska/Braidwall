import './styles.css';
import { useCallback, useEffect, useLayoutEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Layers, Monitor } from 'lucide-react';
import type { Identity } from '@braidwall/shared';
import { api, ApiError, bindSession } from './api.ts';
import { Dashboard } from './Dashboard.tsx';

const root = createRoot(document.getElementById('root')!);
let page = 0;
export function mount(tv: boolean, ticket: string) {
  root.render(<App key={++page} tv={tv} initialTicket={ticket} />);
}

type Credentials = { viewer: boolean; admin: boolean };
type Access =
  | { screen: 'checking' | 'error' }
  | { screen: 'gate'; identity: Identity | null; notice?: string }
  | { screen: 'board'; identity: Identity };

function App({ tv, initialTicket }: { tv: boolean; initialTicket: string }) {
  const [access, setAccess] = useState<Access>({ screen: 'checking' });
  const [ticket, setTicket] = useState(initialTicket);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState('');
  const identity = 'identity' in access ? access.identity : null;
  const invalidate = useCallback(() => {
    setAccess({ screen: 'gate', identity: null, notice: '访问授权已失效，请重新认证。' });
  }, []);

  useLayoutEffect(() => {
    if (identity && (access.screen === 'board' || identity.role !== 'open')) {
      return bindSession(identity, invalidate);
    }
  }, [identity, access.screen, invalidate]);

  useEffect(() => {
    if (access.screen !== 'checking') return;
    let disposed = false;
    api<Identity | null>('/whoami?optional=1').then(user => {
      if (disposed) return;
      if (user && (!tv || (!ticket && user.role === 'tv_session'))) setAccess({ screen: 'board', identity: user });
      else setAccess({ screen: 'gate', identity: user });
    }, reason => {
      if (disposed) return;
      if (reason instanceof ApiError && (reason.status === 401 || reason.status === 403)) invalidate();
      else setAccess({ screen: 'error' });
    });
    return () => { disposed = true; };
  }, [access.screen, ticket, tv, invalidate]);

  async function logout() {
    setSigningOut(true);
    setError('');
    try {
      await api('/auth/logout', 'POST', {});
      setAccess({ screen: 'gate', identity: null, notice: '已退出登录。' });
    } catch (reason) {
      if (!(reason instanceof ApiError && [401, 403].includes(reason.status))) {
        setError('退出失败，请检查连接后重试。');
      }
    } finally {
      setSigningOut(false);
    }
  }

  if (access.screen === 'checking') return <GateFrame><p role="status">正在确认访问权限…</p></GateFrame>;
  if (access.screen === 'error') return <GateFrame>
    <p role="alert">无法连接服务，请检查网络。</p>
    <button onClick={() => setAccess({ screen: 'checking' })}>重新连接</button>
  </GateFrame>;
  if (access.screen === 'board') return <Dashboard identity={access.identity} invalidate={invalidate}
    onLogin={() => setAccess({ screen: 'gate', identity: access.identity })}
    onLogout={logout} signingOut={signingOut} error={error} />;

  function accept(user: Identity) {
    setTicket('');
    setError('');
    setAccess({ screen: 'board', identity: user });
  }
  return <GateFrame>
    {'notice' in access && access.notice && <p role="status">{access.notice}</p>}
    {error && <p role="alert">{error}</p>}
    {tv ? <>
      <h2><Monitor size={19} aria-hidden="true" /> 电视墙配对</h2>
      {!ticket ? <>
        <p>请在此设备上打开管理员新签发的配对链接。</p>
        <a href="/">返回项目态势墙</a>
      </> : identity && identity.role !== 'open' ? <>
        <p>此浏览器已有登录会话。请先退出，再将设备配对为只读电视墙。</p>
        <button disabled={signingOut} onClick={logout}>退出当前会话</button>
      </> : <PairDevice ticket={ticket} accept={accept} />}
    </> : <>
      <Login accept={accept} />
      {identity?.role === 'open' && <button onClick={() => accept(identity)}>返回公开看板</button>}
    </>}
  </GateFrame>;
}

function GateFrame({ children }: { children: ReactNode }) {
  return <main className="bw-gate"><section className="bw-card">
    <h1><Layers size={22} aria-hidden="true" /> Braidwall · 项目态势墙</h1>
    {children}
  </section></main>;
}

function useSignIn(accept: (identity: Identity) => void) {
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  async function submit(path: string, body: object) {
    setPending(true);
    setMessage('');
    try {
      accept(await api<Identity>(path, 'POST', body));
    } catch (reason) {
      setMessage(reason instanceof ApiError ? reason.message : '无法连接服务，请稍后重试。');
    } finally {
      setPending(false);
    }
  }
  return { pending, message, submit };
}

function PairDevice({ ticket, accept }: { ticket: string; accept: (user: Identity) => void }) {
  const { pending, message, submit } = useSignIn(accept);
  return <>
    <p>确认后，此浏览器将持续显示已授权项目的只读看板，直到授权到期或被吊销。请仅在可信设备上配对。</p>
    {message && <p role="alert">{message} 如票据失效，请索取新链接。</p>}
    <button className="primary" disabled={pending} onClick={() => submit('/auth/tv/redeem', { ticket })}>
      {pending ? '配对中…' : '配对此设备'}
    </button>
  </>;
}

function Login({ accept }: { accept: (user: Identity) => void }) {
  const { pending, message, submit } = useSignIn(accept);
  const [options, setOptions] = useState<Credentials | null>(null);
  const [role, setRole] = useState<keyof Credentials>('viewer');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) return;
    let disposed = false;
    // A revoked stream can precede the first HTTP response that expires the
    // invalid cookie. Only reload public login options, never a board.
    api<Credentials>('/auth/options').catch(reason => {
      if (!disposed && reason instanceof ApiError && reason.status === 401) {
        return api<Credentials>('/auth/options');
      }
      throw reason;
    }).then(value => {
      if (!disposed) {
        setRole(value.viewer ? 'viewer' : 'admin');
        setOptions(value);
      }
    }, () => { if (!disposed) setFailed(true); });
    return () => { disposed = true; };
  }, [failed]);

  function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !options?.[role]) return;
    const form = event.currentTarget;
    const password = new FormData(form).get('password');
    form.reset();
    void submit('/auth/login', { role, password });
  }

  if (failed) return <><p role="alert">无法获取登录方式。</p><button onClick={() => setFailed(false)}>重试</button></>;
  if (!options) return <p role="status">读取登录方式…</p>;
  if (!options.viewer && !options.admin) return <p>尚未配置登录口令，请联系管理员。</p>;
  return <form onSubmit={login}>
    <div role="group" aria-label="登录身份" className="bw-switch">
      {(['viewer', 'admin'] as const).map(key => <button type="button" key={key} aria-pressed={role === key}
        disabled={pending || !options[key]} onClick={() => setRole(key)}>{key === 'viewer' ? '只读查看' : '管理员'}</button>)}
    </div>
    <input type="hidden" autoComplete="username" name="username" value={role} />
    <label>{role === 'admin' ? '管理员' : '查看'}口令
      <input key={role} name="password" type="password" autoComplete="current-password" required disabled={pending} />
    </label>
    {message && <p role="alert">{message}</p>}
    <button className="primary" disabled={pending}>{pending ? '登录中…' : '登录'}</button>
  </form>;
}
