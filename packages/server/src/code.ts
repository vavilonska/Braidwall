import type { Context, Hono } from 'hono';
import {
  canBindCode, codeBind, codeBindingResult, codeExplore, codeIndexSettings, codePermission, codeRebind,
  codeSettingsUpdate, codeSync, id, isCodeFile, mapInput, maxCodeFileBytes, maxJsonBytes, workspaceId, type CodeSync,
} from '@braidwall/shared';
import { currentPrincipal } from './auth/middleware.ts';
import { minuteBuckets, sourceIp } from './auth/rate-limit.ts';
import { jsonBody, signedBody } from './body.ts';
import { fail, type Env, type Services } from './core.ts';
import { codeActor, codeLinks } from './domain/code.ts';
import { accessible, consistentRead } from './domain/store.ts';

const root = '/projects/:pid/code';
type Management = 'bind' | 'binding' | 'rebind' | 'settings';
type Operation = 'status' | 'map' | 'explore' | 'sync' | 'hook' | Management;
const failures: Record<number, string> = {
  400: 'Invalid code request', 401: 'Authentication failed', 403: 'Code access denied', 404: 'Code resource not found',
  409: 'Code state changed; refresh status', 413: 'Code size limit exceeded', 422: 'Code request rejected', 429: 'Too many requests',
};

// Neither the caller's credentials nor any server-provided redirect, headers,
// diagnostic text, or non-JSON response may cross this boundary.
async function post(services: Services, pid: string, operation: Operation, body: string | Buffer<ArrayBuffer>,
  headers: Record<string, string> = {}, timeout = 30_000) {
  const { indexerUrl, indexerKey } = services.config;
  if (!indexerUrl || !indexerKey) fail(404, 'Code resource not found');
  let response: Response;
  try {
    const path = operation === 'settings' ? '/settings' : `/projects/${encodeURIComponent(pid)}/${operation}`;
    response = await fetch(indexerUrl + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout), body,
      headers: { ...headers, 'Content-Type': 'application/json', Authorization: `Bearer ${indexerKey}` },
    });
  } catch {
    fail(503, 'Indexer unavailable');
  }
  if (!response.ok) {
    void response.body?.cancel();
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
  for (const path of [`${root}/:operation`, '/admin/code/settings']) {
    app.use(path, async (c, next) => {
      if (!config.indexerUrl) fail(404, 'Code resource not found');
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
  const { db, config } = services;
  if (!config.indexerUrl) fail(404, 'Code resource not found');
  const actorId = consistentRead(db, () => subject(c, services, pid));
  services.limit(c, 'code', actorId);
  const report = await post(services, pid, 'status', JSON.stringify({ actorId, source: true, input: { workspace } }));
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

// Binding cannot require an existing repository. Only the initial bind is
// delegated to fully authorized actors; changing a source is an admin action.
async function manage(c: Context<Env>, services: Services, operation: Management) {
  const pid = operation === 'settings' ? '' : id.parse(c.req.param('pid'));
  const authorize = () => consistentRead(services.db, () => {
    const p = currentPrincipal(c, services);
    if (operation === 'bind' ? !canBindCode(p) : p.role !== 'admin') fail(403, 'Repository management denied');
    if (pid) accessible(services, p, pid);
    return codeActor(p);
  });
  const actorId = authorize();
  services.limit(c, 'code', actorId);
  const body = c.get('body');
  const input = operation === 'bind' ? codeBind.parse(body)
    : operation === 'rebind' ? codeRebind.parse(body)
    : operation === 'settings' && c.req.method === 'PATCH' ? codeSettingsUpdate.parse(body) : {};
  const data = await post(services, pid, operation, JSON.stringify({ actorId, source: true, input }));
  authorize();
  const result = (operation === 'settings' ? codeIndexSettings : codeBindingResult).safeParse(data);
  if (!result.success) fail(503, 'Invalid indexer response');
  return c.json(result.data);
}

export function registerCode(app: Hono<Env>, services: Services) {
  const { db } = services;
  app.post(`${root}/bind`, c => manage(c, services, 'bind'));
  app.get(`${root}/binding`, c => manage(c, services, 'binding'));
  app.patch(`${root}/binding`, c => manage(c, services, 'rebind'));
  app.on(['GET', 'PATCH'], '/admin/code/settings', c => manage(c, services, 'settings'));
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
