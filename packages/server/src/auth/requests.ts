import { randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import { actorColor, version, type Actor } from '@braidwall/shared';
import { fail, transaction, type Env, type Services } from '../core.ts';
import { consistentRead, nextVersion } from '../domain/store.ts';
import { digest, matches, randomSecret } from './crypto.ts';
import { activeProjects, identityFields, issueActor, projectIds } from './enrollment.ts';
import { adminOnly, currentPrincipal } from './middleware.ts';
import { minuteBuckets, sourceIp, tooMany } from './rate-limit.ts';
import { permissions, profileChange } from './store.ts';

const submission = z.strictObject({ ...identityFields, supportsAllProjects: z.literal(true) });
const requestId = z.uuid();
const poll = z.strictObject({ requestId, pollSecret: z.string() });
const claim = z.strictObject({ requestId, claimSecret: z.string() });
const expected = z.strictObject({ expectedVersion: version });
const approval = expected.extend({
  code: z.string(), allProjects: z.boolean(), projects: projectIds, canCreateProjects: z.boolean(),
}).refine(p => p.allProjects === (p.projects.length === 0));
const windowCommand = z.discriminatedUnion('mode', [
  expected.extend({ mode: z.enum(['closed', 'open']) }),
  expected.extend({ mode: z.literal('timed'), minutes: z.union([z.literal(10), z.literal(30)]) }),
]);
const receiptTtl = 86_400_000;
const root = '/admin/requests';

export function cleanupRequests(db: DatabaseSync, now: number) {
  db.prepare('DELETE FROM enrollment_requests WHERE expires_at<=? OR claimed_at<=?').run(now, now - receiptTtl);
}

function effectiveWindow(db: DatabaseSync, now: number) {
  const row = db.prepare('SELECT mode,until_ms,version FROM request_window WHERE id=1').get()!;
  const expired = row.mode === 'timed' && now >= Number(row.until_ms);
  return { mode: expired ? 'closed' : row.mode, untilMs: expired ? null : row.until_ms, version: row.version };
}

function freshCode(db: DatabaseSync) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const used = db.prepare('SELECT 1 FROM enrollment_requests WHERE code=?');
  for (;;) {
    let code = 'BW-';
    for (const byte of randomBytes(6)) code += alphabet[byte & 31];
    if (!used.get(code)) return code;
  }
}

function proof(purpose: 'poll' | 'claim', id: string, secret: string) {
  return digest(`enrollment:${purpose}:${id}:${secret}`);
}

function authenticate(purpose: 'poll' | 'claim', id: string, secret: string, stored: unknown) {
  const candidate = Buffer.from(proof(purpose, id, secret), 'hex');
  const hash = typeof stored === 'string' ? Buffer.from(stored, 'hex') : Buffer.alloc(32);
  if (!matches(candidate, hash) || !stored) fail(401, 'Authentication failed');
}

function submit(c: Context<Env>, db: DatabaseSync, ip: string, input: z.infer<typeof submission>) {
  return transaction(db, () => {
    const serverTime = Date.now();
    if (effectiveWindow(db, serverTime).mode === 'closed') fail(403, 'Enrollment closed');
    cleanupRequests(db, serverTime);
    if (db.prepare(`SELECT 1 FROM enrollment_requests WHERE status IN ('pending','approved') LIMIT 1 OFFSET 19`).get()) {
      tooMany(c);
    }
    const expiresAt = serverTime + 600_000;
    const id = randomUUID();
    const code = freshCode(db);
    const pollSecret = randomSecret();
    const claimSecret = randomSecret();
    db.prepare(`INSERT INTO enrollment_requests(id,status,version,created_at,expires_at,slug,name,color,icon,
      source_ip,code,poll_digest,claim_digest) VALUES (?,'pending',1,?,?,?,?,?,?,?,?,?,?)`).run(
      id, serverTime, expiresAt, input.slug, input.name, input.color ?? actorColor(input.slug), input.icon ?? 'bot',
      ip, code, proof('poll', id, pollSecret), proof('claim', id, claimSecret));
    return { requestId: id, code, serverTime, expiresAt, pollSecret, claimSecret };
  });
}

function available(db: DatabaseSync, slug: string, projects: string[]) {
  return !db.prepare('SELECT 1 FROM actors WHERE slug=?').get(slug) && activeProjects(db, projects);
}

const eraseDraft = `created_at=NULL,slug=NULL,name=NULL,color=NULL,icon=NULL,source_ip=NULL,code=NULL,
  claim_digest=NULL,all_projects=NULL,projects=NULL,can_create_projects=NULL`;

function reject(db: DatabaseSync, id: string, status: string, expectedVersion: number, now: number) {
  const changed = db.prepare(`UPDATE enrollment_requests SET status='rejected',version=version+1,${eraseDraft}
    WHERE id=? AND status=? AND version=? AND expires_at>?`).run(id, status, expectedVersion, now);
  if (!changed.changes) fail(409, 'Request changed');
}

function redeem(services: Services, { requestId: id, claimSecret }: z.infer<typeof claim>) {
  const { db } = services;
  const result = profileChange(services, observe => {
    const now = Date.now();
    const row = db.prepare('SELECT * FROM enrollment_requests WHERE id=?').get(id);
    authenticate('claim', id, claimSecret, row?.claim_digest);
    if (!row || row.status !== 'approved' || Number(row.expires_at) <= now) fail(401, 'Authentication failed');
    const projects: string[] = JSON.parse(String(row.projects));
    const slug = String(row.slug);
    if (!available(db, slug, projects)) {
      // Commit this terminal decision before returning the same failure as a bad credential.
      reject(db, id, 'approved', Number(row.version), now);
      return null;
    }
    const issued = issueActor(db, observe, {
      slug, name: String(row.name), color: String(row.color), icon: row.icon as Actor['icon'],
    }, { projects, ...permissions(row) });
    const changed = db.prepare(`UPDATE enrollment_requests SET status='claimed',version=version+1,${eraseDraft},
      expires_at=NULL,poll_digest=NULL,claimed_actor_id=?,claimed_at=?
      WHERE id=? AND status='approved' AND version=? AND expires_at>?`).run(issued.actor.id, now, id, row.version, now);
    if (!changed.changes) fail(401, 'Authentication failed');
    return issued;
  });
  if (!result) fail(401, 'Authentication failed');
  return result;
}

// Register before generic JSON parsing and browser authentication. Never let a
// malformed body, mixed credential or unknown request bypass the source limit.
export function registerMachineRequests(app: Hono<Env>, services: Services,
  jsonBody: (request: Request, limit: number) => Promise<Record<string, unknown>>) {
  const { db, config } = services;
  const forbidden = ['Origin', 'Cookie', 'Authorization', 'X-Braidwall-CSRF', 'X-Braidwall-Actor', 'CSRF', 'X-CSRF-Token'];
  for (const [path, ipLimit, idLimit] of [['', 3, 0], ['/status', 300, 18], ['/claim', 30, 5]] as const) {
    const byIp = minuteBuckets();
    const byId = minuteBuckets();
    app.all('/auth/requests' + path, async c => {
      const ip = sourceIp(c, config.trustProxy);
      byIp(c, ip, ipLimit);
      if (c.req.method !== 'POST') fail(405, 'POST required');
      if (c.req.url.includes('?') || forbidden.some(header => c.req.raw.headers.has(header))) fail(400, 'Machine request required');
      const body = await jsonBody(c.req.raw, 4096);
      if (!path) return c.json(submit(c, db, ip, submission.parse(body)), 201);
      const id = requestId.parse(body.requestId);
      byId(c, id.toLowerCase(), idLimit);
      if (path === '/claim') return c.json(redeem(services, claim.parse(body)));
      const { pollSecret } = poll.parse(body);
      const row = db.prepare('SELECT status,expires_at,poll_digest FROM enrollment_requests WHERE id=?').get(id);
      authenticate('poll', id, pollSecret, row?.poll_digest);
      return c.json({ status: Number(row!.expires_at) <= Date.now() ? 'expired' : row!.status });
    });
  }
}

function queue(db: DatabaseSync) {
  const serverTime = Date.now();
  const window = effectiveWindow(db, serverTime);
  const requests = db.prepare(`SELECT id,status,version,slug,name,color,icon,code,source_ip,created_at,expires_at,
    all_projects,projects,can_create_projects FROM enrollment_requests
    WHERE status IN ('pending','approved') AND expires_at>? ORDER BY created_at,rowid`).all(serverTime).map(row => ({
    requestId: row.id, code: row.code, status: row.status, version: row.version,
    slug: row.slug, name: row.name, color: row.color, icon: row.icon, sourceIp: row.source_ip,
    createdAt: row.created_at, expiresAt: row.expires_at,
    ...(row.status === 'approved' && { ...permissions(row), projects: JSON.parse(String(row.projects)) }),
  }));
  return { serverTime, window, requests };
}

export function registerRequestAdmin(app: Hono<Env>, services: Services) {
  const { db } = services;
  app.get(root, adminOnly, c => c.json(consistentRead(db, () => {
    currentPrincipal(c, services);
    return queue(db);
  })));
  app.get(`${root}/:id`, adminOnly, c => c.json(consistentRead(db, () => {
    currentPrincipal(c, services);
    const id = requestId.parse(c.req.param('id'));
    const row = db.prepare(`SELECT id AS requestId,status,claimed_actor_id AS claimedActorId,claimed_at AS claimedAt,version
      FROM enrollment_requests WHERE id=? AND status='claimed' AND claimed_at>?`).get(id, Date.now() - receiptTtl);
    if (!row) fail(404, 'Receipt not found');
    return row;
  })));
  app.patch('/admin/request-window', adminOnly, c => {
    const input = windowCommand.parse(c.get('body'));
    return c.json(transaction(db, () => {
      currentPrincipal(c, services);
      const now = Date.now();
      const until = input.mode === 'timed' ? now + input.minutes * 60_000 : null;
      const changed = db.prepare('UPDATE request_window SET mode=?,until_ms=?,version=? WHERE id=1 AND version=?')
        .run(input.mode, until, nextVersion(input.expectedVersion), input.expectedVersion);
      if (!changed.changes) fail(409, 'Request window changed');
      return effectiveWindow(db, now);
    }));
  });
  for (const action of ['approve', 'reject', 'revoke'] as const) {
    app.post(`${root}/:id/${action}`, adminOnly, c => {
      const id = requestId.parse(c.req.param('id'));
      const grant = action === 'approve' ? approval.parse(c.get('body')) : null;
      const { expectedVersion } = grant ?? expected.parse(c.get('body'));
      return c.json(transaction(db, () => {
        currentPrincipal(c, services);
        const now = Date.now();
        const row = db.prepare(`SELECT status,version,expires_at,code,slug FROM enrollment_requests
          WHERE id=? AND (claimed_at IS NULL OR claimed_at>?)`).get(id, now - receiptTtl);
        if (!row) fail(404, 'Request not found');
        const from = action === 'revoke' ? 'approved' : 'pending';
        if (row.status !== from || row.version !== expectedVersion || Number(row.expires_at) <= now) fail(409, 'Request changed');
        if (grant) {
          if (grant.code !== row.code || !available(db, String(row.slug), grant.projects)) fail(409, 'Request conflict');
          const changed = db.prepare(`UPDATE enrollment_requests SET status='approved',version=version+1,
            all_projects=?,projects=?,can_create_projects=? WHERE id=? AND status='pending' AND version=? AND expires_at>?`)
            .run(Number(grant.allProjects), JSON.stringify(grant.projects), Number(grant.canCreateProjects), id, expectedVersion, now);
          if (!changed.changes) fail(409, 'Request changed');
        } else {
          reject(db, id, from, expectedVersion, now);
        }
        return { requestId: id, status: grant ? 'approved' : 'rejected', version: expectedVersion + 1 };
      }));
    });
  }
}
