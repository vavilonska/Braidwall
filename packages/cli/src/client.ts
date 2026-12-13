import { z } from 'zod';
import { id, slug, type Identity } from '@braidwall/shared';
import { origin, readProfile } from './config-store.ts';
import { checkServer, type Repository } from './repository.ts';
import { secret } from './secret.ts';

export interface Options {
  url?: string; profile?: string; project?: string; admin?: boolean; displayName?: string; idempotencyKey?: string;
}
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export interface Client {
  serverUrl: string;
  projectId?: string;
  identity: Identity;
  request<T = unknown>(path: string, method?: Method, body?: object, key?: string): Promise<T>;
  logout?: () => Promise<unknown>;
}

export function message(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map(i => `${i.path.join('.') || 'Input'}: ${i.code}`).join('; ');
  }
  if (error instanceof SyntaxError) return 'Invalid JSON.';
  const text = error instanceof Error ? error.message : 'Operation failed.';
  return text.replace(/bw_(?:act|join|key|tv)_\S+/g, '[redacted]');
}

export async function http<T>(url: string, path: string, method: Method, headers: Record<string, string>, body?: object) {
  const response = await fetch(`${url}/api/v1${path}`, {
    method, headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
    body: body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const reason = await response.json().catch(() => null) as { error?: string; conflicts?: string[] } | null;
    const conflicts = reason?.conflicts?.length ? `: ${reason.conflicts.join('; ')}` : '';
    throw new Error(`HTTP ${response.status} ${reason?.error ?? response.statusText}${conflicts}`);
  }
  return { result: await response.json() as T, headers: response.headers };
}

const conflict = 'Conflicting credentials; select only one of --profile, environment credentials, or --admin --url.';

export function explicitUrl(repo: Repository, opts: Options) {
  const env = process.env;
  if (env.BRAIDWALL_URL !== undefined || env.BRAIDWALL_TOKEN !== undefined || env.BRAIDWALL_ACTOR !== undefined || opts.displayName) {
    throw new Error(conflict);
  }
  if (!opts.url) throw new Error('Specify --url with a trusted server origin.');
  const url = origin(opts.url);
  checkServer(repo, url);
  return url;
}

function credentials(repo: Repository, opts: Options) {
  if (opts.admin || opts.url !== undefined) throw new Error(conflict);
  const { BRAIDWALL_URL: url, BRAIDWALL_TOKEN: token, BRAIDWALL_ACTOR: actor } = process.env;
  if (opts.profile !== undefined) {
    if (url !== undefined || token !== undefined || actor !== undefined || opts.displayName !== undefined) throw new Error(conflict);
    const saved = readProfile(opts.profile);
    checkServer(repo, saved.serverUrl);
    return { ...saved, alias: undefined };
  }
  if (!url || !token) throw new Error('Explicit --profile or both BRAIDWALL_URL and BRAIDWALL_TOKEN required.');
  const serverUrl = origin(url);
  checkServer(repo, serverUrl);
  let alias: string | undefined;
  if (/^bw_key_[A-Za-z0-9_-]+$/.test(token)) {
    if (!actor) throw new Error('Write keys require BRAIDWALL_ACTOR.');
    alias = slug.parse(actor);
  } else if (!/^bw_act_[A-Za-z0-9_-]+$/.test(token) || actor !== undefined || opts.displayName !== undefined) {
    throw new Error('Invalid token or incompatible actor alias.');
  }
  return { serverUrl, token, alias, projects: undefined, actorId: undefined };
}

export function project(client: Client): string {
  if (!client.projectId) throw new Error('Specify --project ID or link this repository first.');
  return client.projectId;
}

export async function connect(repo: Repository, opts: Options, adminAllowed = false): Promise<Client> {
  const projectId = id.optional().parse(opts.project ?? repo.projectId);
  let serverUrl: string;
  const headers: Record<string, string> = {};
  let identity: Identity;
  if (opts.admin) {
    if (!adminAllowed || opts.profile !== undefined) throw new Error(conflict);
    serverUrl = explicitUrl(repo, opts);
    headers.Origin = serverUrl;
    const login = await http<Identity>(serverUrl, '/auth/login', 'POST', headers, {
      role: 'admin', password: await secret('BRAIDWALL_ADMIN_PASSWORD', 'Admin password'),
    });
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    if (!cookie || login.result.role !== 'admin' || !login.result.csrf) throw new Error('Invalid admin session.');
    headers.Cookie = cookie;
    headers['X-Braidwall-CSRF'] = login.result.csrf;
    identity = login.result;
  } else {
    const auth = credentials(repo, opts);
    serverUrl = auth.serverUrl;
    if (projectId && auth.projects && !auth.projects.includes(projectId)) throw new Error('Project outside profile scope.');
    headers.Authorization = `Bearer ${auth.token}`;
    if (auth.alias) headers['X-Braidwall-Actor'] = auth.alias;
    identity = (await http<Identity>(serverUrl, '/whoami', 'GET', headers)).result;
    if (identity.role !== (auth.alias ? 'write_key' : 'actor') || (auth.actorId && identity.actor?.id !== auth.actorId)) {
      throw new Error('Credential identity mismatch.');
    }
    if (projectId && !identity.projects?.includes(projectId)) throw new Error('Project outside credential scope.');
  }
  const client: Client = {
    serverUrl, projectId, identity,
    async request<T>(path: string, method: Method = 'GET', body?: object, key?: string) {
      const data = opts.displayName && body ? { ...body, displayName: opts.displayName } : body;
      const auth = key ? { ...headers, 'Idempotency-Key': key } : headers;
      return (await http<T>(serverUrl, path, method, auth, data)).result;
    },
  };
  if (opts.admin) client.logout = () => client.request('/auth/logout', 'POST', {});
  return client;
}
