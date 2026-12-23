import type { Context, Hono } from 'hono';
import {
  bindingDenied, canBindCode, codeBind, codeBindingResult, codeExplore, codeIndexSettings, codeMigrate, codePermission, codeRebind,
  codeSettingsUpdate, codeSync, id, isCodeFile, mapInput, maxCodeFileBytes, maxJsonBytes, sshAction, sshResult, sshState,
  workspaceId, type CodeSync, type IndexReason, type SshAction,
} from '@braidwall/shared';
import { currentPrincipal } from './auth/middleware.ts';
import { minuteBuckets, sourceIp } from './auth/rate-limit.ts';
import { jsonBody, signedBody } from './body.ts';
import { fail, RequestError, type Env, type Services } from './core.ts';
import { codeActor, codeLinks } from './domain/code.ts';
import { accessible, consistentRead } from './domain/store.ts';

const root = '/projects/:pid/code';
type Management = 'bind' | 'binding' | 'rebind' | 'migrate' | 'settings' | 'ssh';
type Operation = 'status' | 'map' | 'explore' | 'sync' | 'hook' | Management;
const sitePaths: Partial<Record<Operation, string>> = { settings: '/settings', ssh: '/ssh' };
const failures: Record<number, string> = {
  400: 'Invalid code request', 401: 'Authentication failed', 403: 'Code access denied', 404: 'Code resource not found',
  409: 'Code state changed; refresh status', 413: 'Code size limit exceeded', 422: 'Code request rejected', 429: 'Too many requests',
};

const diagnostics: Record<IndexReason, string> = {
  repository_unbound: 'Project is not bound to a repository. Confirm the approved source before binding.',
  git_origin_denied: 'Git origin not approved. Ask an administrator to check the scheme, host and port in Index Settings.',
  ssh_host_untrusted: 'SSH host not trusted. Ask an administrator to independently verify the host fingerprint in SSH Credentials.',
  ssh_mapping_missing: 'No matching SSH deploy key. Ask an administrator to check the approved organization or map this project and exact remote in SSH Credentials.',
  git_remote_unreadable: 'Cannot read the Git repository. Check the clone address, server connectivity and read permissions.',
  git_branch_missing: 'The requested branch was not found. Check the branch name and case.',
  git_default_missing: 'Cannot identify the default branch. Specify an existing branch or fix the remote HEAD.',
  git_empty: 'The repository has no branches. Publish an initial commit before binding.',
  git_history_mismatch: 'The destination branch does not contain the indexed revision. The address was not changed.',
  git_migration_unavailable: 'Only a managed Git repository with a published index can change its address.',
};

async function diagnostic(response: Response, operation: Operation) {
  const binding = operation === 'bind' || operation === 'rebind' || operation === 'migrate';
  if (!(binding && response.status === 422 || operation === 'status' && response.status === 404)) return;
  const body = await jsonBody(response, 1024).catch(error => {
    if (!(error instanceof RequestError)) throw error;
    return undefined;
  });
  const reason = body?.reason;
  if (typeof reason !== 'string' || !Object.hasOwn(diagnostics, reason)) return;
  if ((reason === 'repository_unbound') !== (operation === 'status')) return;
  if ((reason === 'git_history_mismatch' || reason === 'git_migration_unavailable') && operation !== 'migrate') return;
  return new RequestError(response.status, diagnostics[reason as IndexReason], undefined, reason);
}

// Neither the caller's credentials nor any server-provided redirect, headers,
// diagnostic text, or non-JSON response may cross this boundary.
async function post(services: Services, pid: string, operation: Operation, body: string | Buffer<ArrayBuffer>,
  headers: Record<string, string> = {}, timeout = 30_000) {
  const { indexerUrl, indexerKey } = services.config;
  if (!indexerUrl || !indexerKey) {
    throw new RequestError(404, 'Code indexer is not configured. Ask an administrator to enable the code service.', undefined, 'indexer_disabled');
  }
  let response: Response;
  try {
    const path = sitePaths[operation] ?? `/projects/${encodeURIComponent(pid)}/${operation}`;
    response = await fetch(indexerUrl + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout), body,
      headers: { ...headers, 'Content-Type': 'application/json', Authorization: `Bearer ${indexerKey}` },
    });
  } catch {
    fail(503, 'Indexer unavailable');
  }
  if (!response.ok) {
    const error = await diagnostic(response, operation);
    if (!response.bodyUsed) void response.body?.cancel();
    if (error) throw error;
    const message = failures[response.status];
    if (message && (response.status !== 401 || operation === 'hook')) fail(response.status, message);
    fail(503, 'Indexer unavailable');
  }
  try {
    const data = await jsonBody(response);
    if (operation !== 'status' && Object.hasOwn(data, 'error')) fail(503, 'Invalid indexer response');
    return data;
  } catch {
    if (!response.bodyUsed) void response.body?.cancel();
    fail(503, 'Invalid indexer response');
  }
}

function active(services: Services, pid: string) {
  if (!services.db.prepare('SELECT 1 FROM projects WHERE id=? AND archived=0').get(pid)) fail(404, 'Project not found');
}

// Register only the machine endpoint before browser auth. Bound every upload
// (including malformed requests) by source before reading its body.
export function registerCodeIngress(app: Hono<Env>, services: Services) {
  const { config } = services;
  const sources = minuteBuckets();
  const hooks = minuteBuckets();
  app.all('/code-hooks/:pid', async c => {
    if (!config.indexerUrl) fail(404, 'Code resource not found');
    hooks(c, `ip:${sourceIp(c, config.trustProxy)}`, 30);
    if (c.req.method !== 'POST') fail(405, 'POST required');
    const pid = id.parse(c.req.param('pid'));
    if (c.req.url.includes('?') || ['Origin', 'Cookie', 'Authorization', 'X-Braidwall-CSRF', 'X-Braidwall-Actor', 'Content-Encoding']
      .some(name => c.req.raw.headers.has(name))) fail(400, 'Machine request required');
    const signature = c.req.header('x-gitea-signature');
    const delivery = c.req.header('x-gitea-delivery');
    const event = c.req.header('x-gitea-event');
    if (event !== 'push' || !signature || !delivery || signature.length > 256 || delivery.length > 256) fail(400, 'Signed Gitea push required');
    active(services, pid);
    hooks(c, `project:${pid}`, 60);
    const bytes = await signedBody(c.req.raw, 1024 * 1024);
    active(services, pid);
    const { queued } = await post(services, pid, 'hook', bytes, {
      'x-gitea-signature': signature, 'x-gitea-event': event, 'x-gitea-delivery': delivery,
    });
    if (typeof queued !== 'boolean') fail(503, 'Invalid indexer response');
    return c.json({ queued });
  });
  for (const path of [`${root}/:operation`, '/admin/code/settings', '/admin/code/ssh']) {
    app.use(path, async (c, next) => {
      sources(c, sourceIp(c, config.trustProxy), 600);
      c.set('bodyLimit', c.req.param('operation') === 'sync' ? maxJsonBytes - 1 : 64 * 1024);
      await next();
    });
  }
}

function subject(c: Context<Env>, services: Services, pid: string) {
  const p = currentPrincipal(c, services);
  const actorId = codeActor(p);
  accessible(services, p, pid);
  return actorId;
}

// The project determines access; the live repository identifies the index and its links.
export async function resolveRepository(c: Context<Env>, services: Services, pid: string, workspace?: string) {
  const { db } = services;
  const actorId = consistentRead(db, () => subject(c, services, pid));
  services.limit(c, 'code', actorId);
  const report = await post(services, pid, 'status', JSON.stringify({ actorId, source: true, input: { workspace } }))
    .catch(error => {
      consistentRead(db, () => subject(c, services, pid));
      throw error;
    });
  const repositoryId = id.safeParse(report.repositoryId);
  if (!repositoryId.success) fail(503, 'Invalid indexer response');
  const expected = c.req.query('repositoryId');
  if (expected !== undefined && id.parse(expected) !== repositoryId.data) fail(409, 'Code repository changed');
  return { actorId, repositoryId: repositoryId.data, report };
}

function publicStatus(report: Record<string, unknown>) {
  const { repositoryId, repository, provider, branch, webUrl, head, revision, indexedAt, workspace, workspaceRevision, state,
    files, symbols, edges, scip, versions, stats } = report;
  return { repositoryId, repository, provider, branch, webUrl, head, revision, indexedAt, workspace, workspaceRevision, state,
    files, symbols, edges, scip, versions, stats, permissions: codePermission.options, error: report.error ? 'Indexing failed' : undefined };
}

function checkSync(input: CodeSync, repositoryId: string) {
  if (input.action === 'plan' && input.repositoryId !== repositoryId) fail(409, 'Code repository changed');
  if (input.action === 'plan' && input.deleted?.some(path => !isCodeFile(path))) fail(400, 'Ineligible deletion');
  if (input.action !== 'plan' && input.action !== 'upload') return;
  for (const file of input.files) {
    if (!isCodeFile(file.path)) fail(400, 'Ineligible code file');
    if ('content' in file && Buffer.byteLength(file.content) > maxCodeFileBytes) fail(413, 'Code file too large');
  }
}

function publicSshResult(data: Record<string, unknown>, action?: SshAction) {
  const result = (action ? sshResult : sshState).safeParse(data);
  if (!result.success) fail(503, 'Invalid indexer response');
  const value = result.data;
  if (!action || value.kind === 'failure') return value;
  const matches = action.action === 'discover' ? value.kind === 'fingerprints' && value.origin === action.origin
    : action.action === 'test' ? value.kind === 'branches' : value.kind === 'state';
  if (!matches) fail(503, 'Invalid indexer response');
  return value;
}

// Binding cannot require an existing repository. Only the initial bind is
// delegated to fully authorized actors; changing a source is an admin action.
async function manage(c: Context<Env>, services: Services, operation: Management) {
  const pid = sitePaths[operation] ? '' : id.parse(c.req.param('pid'));
  const authorize = () => consistentRead(services.db, () => {
    const p = currentPrincipal(c, services);
    if (operation === 'bind') {
      if (!canBindCode(p)) fail(403, bindingDenied(p));
    } else if (p.role !== 'admin') fail(403, 'Repository management requires an administrator.');
    if (pid) accessible(services, p, pid);
    return codeActor(p);
  });
  const actorId = authorize();
  services.limit(c, 'code', actorId);
  const body = c.get('body');
  if (operation === 'ssh' && (c.req.url.includes('?') || (c.req.method !== 'POST' && 'expectedVersion' in body))) {
    fail(400, 'Unexpected SSH parameters');
  }
  const action = operation === 'ssh' && c.req.method === 'POST' ? sshAction.parse(body) : undefined;
  // Removing a stale mapping must still work after the project is archived or removed.
  const target = action?.action === 'test' || action?.action === 'map' ? action.projectId : undefined;
  if (target) active(services, target);
  const input = operation === 'bind' ? codeBind.parse(body)
    : operation === 'rebind' ? codeRebind.parse(body)
    : operation === 'migrate' ? codeMigrate.parse(body)
    : operation === 'settings' && c.req.method === 'PATCH' ? codeSettingsUpdate.parse(body) : action ?? {};
  const data = await post(services, pid, operation, JSON.stringify({ actorId, source: true, input })).finally(authorize);
  if (target) active(services, target);
  if (operation === 'ssh') return c.json(publicSshResult(data, action));
  const result = (operation === 'settings' ? codeIndexSettings : codeBindingResult).safeParse(data);
  if (!result.success) fail(503, 'Invalid indexer response');
  return c.json(result.data);
}

export function registerCode(app: Hono<Env>, services: Services) {
  const { db } = services;
  app.post(`${root}/bind`, c => manage(c, services, 'bind'));
  app.get(`${root}/binding`, c => manage(c, services, 'binding'));
  app.patch(`${root}/binding`, c => manage(c, services, 'rebind'));
  app.post(`${root}/migrate`, c => manage(c, services, 'migrate'));
  app.on(['GET', 'PATCH'], '/admin/code/settings', c => manage(c, services, 'settings'));
  app.on(['GET', 'POST'], '/admin/code/ssh', c => manage(c, services, 'ssh'));
  for (const operation of ['status', 'links'] as const) {
    app.get(`${root}/${operation}`, async c => {
      const pid = id.parse(c.req.param('pid'));
      const workspace = operation === 'status' ? workspaceId.optional().parse(c.req.query('workspace')) : undefined;
      const { repositoryId, report } = await resolveRepository(c, services, pid, workspace);
      return c.json(consistentRead(db, () => {
        subject(c, services, pid);
        return operation === 'links' ? codeLinks(db, pid, repositoryId) : publicStatus(report);
      }));
    });
  }
  for (const operation of ['map', 'explore', 'sync'] as const) {
    app.post(`${root}/${operation}`, async c => {
      const pid = id.parse(c.req.param('pid'));
      const { actorId, repositoryId } = await resolveRepository(c, services, pid);
      consistentRead(db, () => subject(c, services, pid));
      const body = c.get('body');
      const input = operation === 'sync' ? codeSync.parse(body) : operation === 'map' ? mapInput.parse(body) : codeExplore.parse(body);
      if ('action' in input) checkSync(input, repositoryId);
      const output = await post(services, pid, operation, JSON.stringify({ actorId, repositoryId, source: true, input }), {},
        'action' in input && input.action === 'finish' ? 150_000 : 30_000);
      // Scope, credentials or project state can change during either indexer request.
      consistentRead(db, () => subject(c, services, pid));
      return c.json(output);
    });
  }
}
