import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { codeRefs, id, idemKey, slug, type Project } from '@braidwall/shared';
import { materializeAlias } from './auth.ts';
import { currentPrincipal } from './auth/middleware.ts';
import { resolveRepository } from './code.ts';
import { codeActor, type LinkUpdate } from './domain/code.ts';
import { fail, transaction, type Env, type Principal, type Services } from './core.ts';
import {
  advanceRun, createProject, deleteLane, deleteNode, patchProject, writeLane, writeNode, writeRun, type Write,
} from './domain/mutations.ts';
import {
  accessible, board, boardSummary, checkCapacity, conflict, consistentRead, nextVersion, projects, snapshot,
} from './domain/store.ts';
import { importSnapshot, preview } from './domain/snapshots.ts';
export { seedProject } from './domain/snapshots.ts';

const runId = z.uuid();

type Access = 'read' | 'write' | 'create' | 'export' | 'admin';
function authorize(p: Principal, access: Access) {
  if (p.role === 'admin') return;
  if (access === 'create' && p.role === 'actor' && p.actor?.origin === 'actor' && !p.actor.revoked && p.canCreateProjects) return;
  if (access === 'read' && ['actor', 'write_key', 'open', 'viewer', 'tv_session'].includes(p.role)) return;
  if (access === 'export' && p.role === 'actor') return;
  if (access === 'write' && (p.role === 'actor' || p.role === 'write_key') && p.actor && !p.actor.revoked) return;
  fail(403, 'Forbidden');
}

// Hash the request as received, before defaults like today's date, fresh IDs or
// inferred contributors. Object key order is immaterial; array order is not.
function canonical(value: unknown, depth = 0): string {
  if (depth > 32) fail(400, 'Request too deeply nested');
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(item => canonical(item, depth + 1)).join(',')}]`;
  const fields = value as Record<string, unknown>;
  return `{${Object.keys(fields).sort().map(key => `${JSON.stringify(key)}:${canonical(fields[key], depth + 1)}`).join(',')}}`;
}

type Mutator = (w: Write) => object;
async function mutate(c: Context<Env>, services: Services, operation: string, perform?: Mutator) {
  const { db, hub } = services;
  const body = c.get('body');
  const metadata = operation === 'project.patch' || operation === 'project.archive';
  const importing = operation === 'snapshot.import';
  const creating = operation === 'project.create';
  const access = creating ? 'create' : metadata || importing ? 'admin' : 'write';
  authorize(c.get('principal'), access);
  const pid = perform ? id.parse(c.req.param('pid')) : '';
  let code: LinkUpdate | undefined;
  if (Object.hasOwn(body, 'codeRefs') && ['now.start', 'now.patch', 'now.finish', 'node.create', 'node.patch'].includes(operation)) {
    const refs = codeRefs.parse(body.codeRefs);
    const { repositoryId } = await resolveRepository(c, services, pid);
    if (body.codeRepositoryId !== undefined && id.parse(body.codeRepositoryId) !== repositoryId) {
      fail(409, 'Code repository changed');
    }
    code = { repositoryId, refs };
  }
  const header = c.req.header('Idempotency-Key');
  let fingerprint: string | undefined;
  if (header !== undefined) {
    idemKey.parse(header);
    const { displayName } = c.get('principal');
    fingerprint = createHash('sha256').update(canonical({
      params: c.req.param(), body, displayName: displayName ?? null, ...(code && { repositoryId: code.repositoryId }),
    })).digest('hex');
  }
  // Only the opaque fingerprint covers refs. Public payload schemas, receipts,
  // errors, streams and snapshots never receive the private field.
  if (code) {
    delete body.codeRefs;
    delete body.codeRepositoryId;
  }
  const result = transaction(db, () => {
    const principal = currentPrincipal(c, services);
    authorize(principal, access);
    const admin = principal.role === 'admin';
    const actorId = admin ? 'admin' : principal.actor!.id;
    if (creating && !admin && header === undefined) fail(400, 'Idempotency-Key required');
    const project = perform ? accessible(services, principal, pid, metadata) : undefined;
    if (code) codeActor(principal);
    if (header !== undefined) {
      const replay = db.prepare(`SELECT request_hash,response FROM board_requests
        WHERE principal_key=? AND project_id=? AND operation=? AND idem_key=?`).get(principal.key, pid, operation, header);
      if (replay) {
        if (replay.request_hash !== fingerprint) conflict('Idempotency-Key already used for a different request');
        // Creation receipts live in the site bucket, not the target's bucket.
        if (creating && !admin) accessible(services, principal, JSON.parse(String(replay.response)).id);
        return { json: String(replay.response), event: null };
      }
    }
    const time = Date.now();
    let output: object;
    let event: { id: string; boardVersion: number };
    if (perform && project) {
      materializeAlias(db, principal);
      const boardVersion = nextVersion(project.boardVersion);
      output = perform({ db, project, actorId, admin, time, body, code });
      if (!metadata && !importing) {
        db.prepare('UPDATE projects SET board_version=?,updated_at=? WHERE id=?').run(boardVersion, time, pid);
      }
      if (!metadata) checkCapacity(db, pid);
      event = { id: pid, boardVersion };
    } else {
      if (!admin) {
        services.limit(c, 'project.create', actorId);
        if (principal.projects && principal.projects.length >= 512) conflict('Project scope is full');
      }
      const created = createProject(db, body, time, admin);
      if (!admin && !principal.allProjects) {
        db.prepare('INSERT INTO actor_projects(actor_id,project_id) VALUES (?,?)').run(actorId, created.id);
        db.prepare('UPDATE actors SET profile_version=profile_version+1 WHERE id=?').run(actorId);
      }
      output = created;
      event = created;
    }
    const json = JSON.stringify(output);
    if (header !== undefined) {
      db.prepare(`INSERT INTO board_requests(principal_key,project_id,operation,idem_key,request_hash,response)
        VALUES(?,?,?,?,?,?)`).run(principal.key, pid, operation, header, fingerprint!, json);
    }
    return { json, event };
  });
  if (result.event) hub.publish(result.event.id, result.event.boardVersion);
  return c.body(result.json, 200, { 'Content-Type': 'application/json; charset=UTF-8' });
}

export function registerBoard(app: Hono<Env>, services: Services): void {
  const { db } = services;
  const root = '/projects/:pid';
  const read = (c: Context<Env>, access: Access, projectView: (p: Project) => object) => {
    const pid = id.parse(c.req.param('pid'));
    const value = consistentRead(db, () => {
      const principal = currentPrincipal(c, services);
      authorize(principal, access);
      return projectView(accessible(services, principal, pid));
    });
    return c.json(value);
  };

  app.get('/projects', c => c.json(consistentRead(db, () => {
    const p = currentPrincipal(c, services);
    authorize(p, 'read');
    return projects(db, p.role === 'admin', p.projects);
  })));
  app.post('/projects', c => mutate(c, services, 'project.create'));
  app.patch(root, c => mutate(c, services, 'project.patch', patchProject));
  app.delete(root, c => mutate(c, services, 'project.archive', w => patchProject(w, true)));
  app.get(`${root}/board`, c => read(c, 'read', p => c.req.query('summary') === '1'
    ? boardSummary(db, p, slug.optional().parse(c.req.query('slug')), id.optional().parse(c.req.query('target')))
    : board(db, p)));

  app.post(`${root}/lanes`, c => mutate(c, services, 'lane.create', writeLane));
  app.patch(`${root}/lanes/:id`, c => mutate(c, services, 'lane.patch', w => writeLane(w, id.parse(c.req.param('id')))));
  app.delete(`${root}/lanes/:id`, c => mutate(c, services, 'lane.delete', w => deleteLane(w, id.parse(c.req.param('id')))));
  app.post(`${root}/nodes`, c => mutate(c, services, 'node.create', writeNode));
  app.patch(`${root}/nodes/:id`, c => mutate(c, services, 'node.patch', w => writeNode(w, id.parse(c.req.param('id')))));
  app.delete(`${root}/nodes/:id`, c => mutate(c, services, 'node.delete', w => deleteNode(w, id.parse(c.req.param('id')))));

  app.post(`${root}/now/start`, c => mutate(c, services, 'now.start', writeRun));
  app.patch(`${root}/now/:runId`, c => mutate(c, services, 'now.patch', w => writeRun(w, runId.parse(c.req.param('runId')))));
  for (const action of ['heartbeat', 'finish', 'dismiss'] as const) {
    app.post(`${root}/now/:runId/${action}`, c => mutate(c, services, `now.${action}`,
      w => advanceRun(w, runId.parse(c.req.param('runId')), action)));
  }

  app.get(`${root}/snapshot`, c => read(c, 'export', p => snapshot(db, p)));
  app.post(`${root}/snapshot/preview`, c => read(c, 'admin', p => preview(db, p, c.get('body'))));
  app.post(`${root}/snapshot/import`, c => mutate(c, services, 'snapshot.import', importSnapshot));
}
