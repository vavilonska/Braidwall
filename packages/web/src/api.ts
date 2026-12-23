import type { Identity } from '@braidwall/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly conflicts: string[];
  readonly reason?: string;

  constructor(status: number, message: string, conflicts: string[] = [], reason?: string) {
    super(message);
    this.status = status;
    this.conflicts = conflicts;
    this.reason = reason;
  }
}

// A response from a previous login must never revoke a newer session.
let session: { identity: Identity; invalidate: () => void } | null = null;

export function bindSession(identity: Identity, invalidate: () => void) {
  const binding = { identity, invalidate };
  session = binding;
  return () => { if (session === binding) session = null; };
}

export async function api<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const current = session;
  const headers = new Headers({ Accept: 'application/json' });
  if (method !== 'GET') {
    headers.set('Content-Type', 'application/json');
    if (current?.identity.csrf) headers.set('X-Braidwall-CSRF', current.identity.csrf);
  }
  const finishing = method === 'POST' && path.endsWith('/code/sync') && body !== null && typeof body === 'object'
    && 'action' in body && body.action === 'finish';
  const timeout = AbortSignal.timeout(finishing ? 155_000 : 30_000);
  const response = await fetch(`/api/v1${path}`, {
    method, headers, body: JSON.stringify(body), cache: 'no-store',
    mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  signal?.throwIfAborted();
  if (!response.ok) {
    if (current && session === current && (response.status === 401 || response.status === 403)) {
      current.invalidate();
    }
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() as { error?: string; conflicts?: string[]; reason?: string } : null;
    throw new ApiError(response.status, data?.error || `请求失败 (${response.status})`, data?.conflicts, data?.reason);
  }
  return await response.json() as T;
}

// An HttpOnly cookie can change in another tab, even from admin to admin.
// Recheck before exposing a delayed read, including structured map queries.
export async function readAdmin<T>(path: string, signal: AbortSignal, query?: object) {
  const current = session;
  if (current?.identity.role !== 'admin') throw new ApiError(403, '需要管理员会话。');
  const value = await api<T>(path, query ? 'POST' : 'GET', query, signal);
  const user = await api<Identity | null>('/whoami?optional=1', 'GET', undefined, signal);
  signal.throwIfAborted();
  if (session !== current || user?.role !== 'admin' || user.csrf !== current.identity.csrf) {
    if (session === current) current.invalidate();
    throw new ApiError(403, '管理员会话已变更。');
  }
  return value;
}
