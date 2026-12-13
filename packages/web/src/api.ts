import type { Identity } from '@braidwall/shared';

export class ApiError extends Error {
  readonly status: number;
  readonly conflicts: string[];

  constructor(status: number, message: string, conflicts: string[] = []) {
    super(message);
    this.status = status;
    this.conflicts = conflicts;
  }
}

// A response from a previous login must never revoke a newer session.
let session: { identity: Identity; invalidate: () => void } | null = null;

export function bindSession(identity: Identity, invalidate: () => void) {
  const binding = { identity, invalidate };
  session = binding;
  return () => { if (session === binding) session = null; };
}

export async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const current = session;
  const headers = new Headers({ Accept: 'application/json' });
  if (method !== 'GET') {
    headers.set('Content-Type', 'application/json');
    if (current?.identity.csrf) headers.set('X-Braidwall-CSRF', current.identity.csrf);
  }
  const response = await fetch(`/api/v1${path}`, {
    method, headers, body: JSON.stringify(body), cache: 'no-store',
    mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    if (current && session === current && (response.status === 401 || response.status === 403)) {
      current.invalidate();
    }
    const data = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() as { error?: string; conflicts?: string[] } : null;
    throw new ApiError(response.status, data?.error || `请求失败 (${response.status})`, data?.conflicts);
  }
  return await response.json() as T;
}
