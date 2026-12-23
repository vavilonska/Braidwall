import { z } from 'zod';
import { actorSchema, id, slug, type Identity, type Project } from '@braidwall/shared';
import { origin, projectIds, readProfile } from './config-store.ts';
import { checkServer, type Repository } from './repository.ts';
import { secret } from './secret.ts';

export interface Options {
  url?: string; profile?: string; project?: string; admin?: boolean; displayName?: string; idempotencyKey?: string;
}
export interface Access {
  target: 'site' | 'read' | 'write';
  admin?: 'allowed' | 'required';
}
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
export interface Client {
  serverUrl: string;
  projectId?: string;
  identity: Identity;
  readonly publishedKit?: string;
  request<T = unknown>(path: string, method?: Method, body?: object, key?: string): Promise<T>;
  logout?: () => Promise<unknown>;
}

// Bare Base64URL also describes valid profile names, slugs and public IDs.
// The request process additionally checks its actual secrets before publication.
export function containsCredential(text: string) {
  return /bw_(?:act|join|key|tv|poll|claim)_|bw_session=|--(?:poll|claim)[_-]?secret\b|(?:poll|claim)[_-]?secret["']?\s*[:=]/i.test(text);
}

export function message(error: unknown): string {
  if (error instanceof SyntaxError) return 'Invalid JSON.';
  const text = error instanceof z.ZodError
    ? error.issues.map(i => `${i.path.join('.') || 'Input'}: ${i.code}`).join('; ')
    : error instanceof Error ? error.message : 'Operation failed.';
  return containsCredential(text) || /(?<![a-z0-9_-])[a-z0-9_-]{43}(?![a-z0-9_-])/i.test(text)
    ? 'Operation failed; sensitive diagnostic suppressed.' : text;
}

// Untrusted free text can also contain a credential, even in an otherwise public response.
export function publicJson(value: unknown) {
  const json = JSON.stringify(value);
  if (containsCredential(json)) {
    throw new Error('Response contains a credential; refusing to print it.');
  }
  return json;
}

export class HttpError extends Error {
  readonly status: number;
  readonly reason?: string;

  constructor(status: number, message: string, reason?: string) {
    super(`HTTP ${status} ${message}`);
    this.status = status;
    this.reason = reason;
  }
}

export async function http<T>(url: string, path: string, method: Method, headers: Record<string, string>, body?: object) {
  const response = await fetch(`${url}/api/v1${path}`, {
    method, headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
    body: body && JSON.stringify(body), redirect: 'error',
    signal: AbortSignal.timeout(path.endsWith('/code/sync') && body && 'action' in body && body.action === 'finish' ? 155_000 : 20_000),
  });
  if (!response.ok) {
    const reason = await response.json().catch(() => null) as { error?: string; conflicts?: string[]; reason?: string } | null;
    const conflicts = reason?.conflicts?.length ? `: ${reason.conflicts.join('; ')}` : '';
    throw new HttpError(response.status, `${reason?.error ?? response.statusText}${conflicts}`, reason?.reason);
  }
  return { result: await response.json() as T, headers: response.headers };
}

const conflict = 'Conflicting credentials; select only one of --profile, environment credentials, or --admin --url.';

export function explicitUrl(repo: Repository, opts: Options) {
  const env = process.env;
  if (env.BRAIDWALL_URL !== undefined || env.BRAIDWALL_TOKEN !== undefined || env.BRAIDWALL_ACTOR !== undefined ||
      (opts.admin ? env.BRAIDWALL_JOIN_TOKEN : env.BRAIDWALL_ADMIN_PASSWORD) !== undefined || opts.displayName !== undefined) {
    throw new Error(conflict);
  }
  if (!opts.url) throw new Error('Specify --url with a trusted server origin.');
  const url = origin(opts.url);
  checkServer(repo, url);
  return url;
}

function credentials(repo: Repository, opts: Options) {
  if (opts.admin || opts.url !== undefined || process.env.BRAIDWALL_JOIN_TOKEN !== undefined ||
      process.env.BRAIDWALL_ADMIN_PASSWORD !== undefined) throw new Error(conflict);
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

// Legacy responses may omit both flags, never the explicit finite list.
export const publicAccess = z.object({
  actor: actorSchema, projects: projectIds.nullable(),
  allProjects: z.boolean().default(false), canCreateProjects: z.boolean().default(false),
}).refine(p => !p.actor.revoked && p.allProjects === (p.projects === null) &&
  (p.actor.origin === 'actor' || (p.actor.origin === 'key' && !p.allProjects && !p.canCreateProjects)));

export function verifyIdentity(result: Identity, role: Identity['role'], actorId?: string, projectId?: string) {
  const access = publicAccess.parse(result);
  if (result.role !== role || role !== (access.actor.origin === 'actor' ? 'actor' : 'write_key') ||
      (actorId !== undefined && access.actor.id !== actorId)) throw new Error('Credential identity mismatch.');
  if (projectId && !access.allProjects && !access.projects?.includes(projectId)) throw new Error('Project outside credential scope.');
  return { role, ...access };
}

export async function activeProject(client: Client) {
  const projectId = project(client);
  const projects = await client.request<Project[]>('/projects');
  if (!projects.some(p => p.id === projectId && p.archived === false)) throw new Error('No authorized active project with this ID.');
  return projectId;
}

export async function connect(repo: Repository, opts: Options, access: Access): Promise<Client> {
  if (access.admin === 'required' && !opts.admin) throw new Error('Project administration requires --admin --url.');
  const projectId = access.target === 'site' ? undefined : id.optional().parse(opts.project ?? repo.projectId);
  if (projectId && repo.projectId && projectId !== repo.projectId) {
    throw new Error('--project conflicts with .braidwall.json; review the repository link first.');
  }
  let serverUrl: string;
  const headers: Record<string, string> = {};
  let identity: Identity;
  let publishedKit: string | undefined;
  function rememberKit(response: Headers) {
    const value = response.get('X-Braidwall-Agent-Kit');
    publishedKit = value && /^[a-f0-9]{64}$/.test(value) ? value : undefined;
  }
  if (opts.admin) {
    if (!access.admin || opts.profile !== undefined) throw new Error(conflict);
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
    headers.Authorization = `Bearer ${auth.token}`;
    if (auth.alias) headers['X-Braidwall-Actor'] = auth.alias;
    const { result, headers: response } = await http<Identity>(serverUrl, '/whoami', 'GET', headers);
    rememberKit(response);
    identity = verifyIdentity(result, auth.alias ? 'write_key' : 'actor', auth.actorId, projectId);
    if (auth.alias && !identity.actor!.id.endsWith(`:${auth.alias}`)) throw new Error('Credential alias mismatch.');
    // The enrollment hint can require confirmation, but never grants or denies access.
    if (access.target === 'write' && projectId && !opts.project &&
        (identity.allProjects || (auth.projects !== undefined && !auth.projects?.includes(projectId)))) {
      throw new Error('Confirm this write target with --project ID.');
    }
  }
  const client: Client = {
    serverUrl, projectId, identity,
    get publishedKit() { return publishedKit; },
    async request<T>(path: string, method: Method = 'GET', body?: object, key?: string) {
      const data = opts.displayName && body ? { ...body, displayName: opts.displayName } : body;
      const auth = key ? { ...headers, 'Idempotency-Key': key } : headers;
      const response = await http<T>(serverUrl, path, method, auth, data);
      if (path === '/whoami') rememberKit(response.headers);
      return response.result;
    },
  };
  if (opts.admin) client.logout = () => client.request('/auth/logout', 'POST', {});
  return client;
}
