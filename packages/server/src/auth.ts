import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { actorColor, actorSchema, color, icon, id, slug, type Actor } from '@braidwall/shared';
import { fail, transaction, type Env, type Services } from './core.ts';
import { digest, randomSecret } from './auth/crypto.ts';
import { adminOnly, middleware } from './auth/middleware.ts';
import { rateLimiter } from './auth/rate-limit.ts';
import { changePassword, consume, login, logout, pair, publicIdentity } from './auth/sessions.ts';
import { actorRecord, grantRecord, initialize, insertActor, profileChange } from './auth/store.ts';
import { registerStream } from './sse.ts';

export { materializeAlias } from './auth/store.ts';
export { createHub } from './sse.ts';

const role = z.enum(['admin', 'viewer']);
const secret = z.string().min(1).max(1024);
const name = actorSchema.shape.name;
const enroll = z.strictObject({ token: secret, slug, name, color: color.optional(), icon: icon.optional() });
const profile = z.strictObject({
  name: name.optional(), color: color.optional(), revoked: z.literal(true).optional(),
  expectedName: name.optional(), expectedColor: color.optional(),
}).refine(p => p.name !== undefined || p.color !== undefined || p.revoked);
const day = 86_400;
const grant = z.strictObject({
  kind: z.enum(['join', 'tv', 'write_key']),
  projects: z.array(id).min(1).max(512).refine(items => new Set(items).size === items.length),
  ttlSec: z.int().min(1).max(365 * day).optional(),
  maxUses: z.int().min(1).max(1_000_000).nullable().optional(),
});

function registerGrants(app: Hono<Env>, services: Services) {
  const { db, hub, config } = services;
  app.get('/tokens', adminOnly, c => {
    const rows = db.prepare('SELECT id,kind,projects,expires_at,max_uses,uses_count,revoked FROM tokens ORDER BY rowid DESC').all();
    return c.json(rows.map(grantRecord));
  });
  app.post('/tokens', adminOnly, c => {
    const { kind, projects, ttlSec, maxUses } = grant.parse(c.get('body'));
    if (kind === 'tv' && ((ttlSec ?? 0) > day || (maxUses !== undefined && maxUses !== 1))) fail(400, 'Invalid ticket limits');
    if (kind === 'write_key' && maxUses != null) fail(400, 'Invalid key limits');
    const ttl = ttlSec ?? (kind === 'tv' ? 600 : kind === 'join' ? day : 365 * day);
    const uses = kind === 'write_key' ? null : maxUses === undefined ? 1 : maxUses;
    const token = `bw_${kind === 'write_key' ? 'key' : kind}_${randomSecret()}`;
    const result = transaction(db, () => {
      const exists = db.prepare('SELECT 1 FROM projects WHERE id=? AND archived=0');
      if (projects.some(project => !exists.get(project))) fail(400, 'Unknown or archived project');
      const row = db.prepare(`INSERT INTO tokens(id,kind,digest,projects,expires_at,max_uses)
        VALUES (?,?,?,?,?,?) RETURNING id,kind,projects,expires_at,max_uses,uses_count,revoked`)
        .get(randomUUID(), kind, digest(token), JSON.stringify(projects), Date.now() + ttl * 1000, uses)!;
      return grantRecord(row);
    });
    return c.json({ ...result, token, publicUrl: config.publicUrl, url: kind === 'tv' ? `${config.publicUrl}/tv#${token}` : undefined });
  });
  app.delete('/tokens/:id', adminOnly, c => {
    const grantId = id.parse(c.req.param('id'));
    z.strictObject({}).parse(c.get('body'));
    const sessions = profileChange(services, changed => {
      const row = db.prepare('UPDATE tokens SET revoked=1 WHERE id=? RETURNING kind').get(grantId);
      if (!row) fail(404, 'Grant not found');
      if (row.kind === 'write_key') {
        const aliases = db.prepare("UPDATE actors SET revoked=1 WHERE origin='key' AND revoked=0 AND id GLOB ? RETURNING id");
        for (const alias of aliases.iterate(`key:${grantId}:*`)) changed(String(alias.id));
      }
      return db.prepare('DELETE FROM sessions WHERE grant_id=? RETURNING id').all(grantId).map(s => String(s.id));
    });
    hub.revoke(sessions);
    return c.json({ ok: true });
  });
}

function registerProfiles(app: Hono<Env>, services: Services) {
  const { db } = services;
  app.get('/actors', adminOnly, c => c.json(db.prepare('SELECT * FROM actors ORDER BY slug').all().map(actorRecord)));
  app.patch('/actors/:id', adminOnly, c => {
    const actorId = id.parse(c.req.param('id'));
    const patch = profile.parse(c.get('body'));
    const actor = profileChange(services, changed => {
      const row = db.prepare('SELECT * FROM actors WHERE id=?').get(actorId);
      if (!row) fail(404, 'Actor not found');
      if (row.origin !== 'actor' && row.origin !== 'key') fail(403, 'Immutable profile');
      if ((patch.expectedName !== undefined && patch.expectedName !== row.name) ||
          (patch.expectedColor !== undefined && patch.expectedColor !== row.color)) fail(409, 'Profile changed');
      const current = actorRecord(row);
      const name = patch.name ?? current.name;
      const color = patch.color ?? current.color;
      const revoked = patch.revoked ?? current.revoked;
      if (name === current.name && color === current.color && revoked === current.revoked) return current;
      db.prepare('UPDATE actors SET name=?,color=?,revoked=? WHERE id=?').run(name, color, Number(revoked), actorId);
      changed(actorId);
      return { ...current, name, color, revoked };
    });
    return c.json(actor);
  });
}

export function registerAuth(app: Hono<Env>, services: Services) {
  const { db, config } = services;
  initialize(services);
  const limit = rateLimiter(config.trustProxy);
  const auth = middleware(services, limit);
  app.use('*', auth.origin);
  app.get('/auth/options', c => {
    auth.identity(c);
    const enabled = db.prepare('SELECT 1 FROM passwords WHERE role=?');
    return c.json({ admin: Boolean(enabled.get('admin')), viewer: Boolean(enabled.get('viewer')) });
  });
  app.get('/whoami', c => {
    const p = auth.identity(c);
    if (p) return c.json(publicIdentity(p));
    if (c.req.query('optional') === '1') return c.json(null);
    fail(401, 'Authentication failed');
  });
  app.post('/auth/login', auth.guest(true), async c => {
    const input = z.strictObject({ role, password: secret }).parse(c.get('body'));
    limit(c, 'login', `${input.role}:${input.password}`);
    return c.json(await login(c, services, input.role, input.password));
  });
  app.post('/auth/tv/redeem', auth.guest(true), c => {
    const { ticket } = z.strictObject({ ticket: secret }).parse(c.get('body'));
    limit(c, 'tv', ticket);
    return c.json(pair(c, services, ticket));
  });
  app.post('/auth/enroll', auth.guest(false), c => {
    const input = enroll.parse(c.get('body'));
    limit(c, 'join', input.token);
    const result = profileChange(services, changed => {
      const { projects } = consume(db, 'join', input.token);
      const actor: Actor = {
        id: randomUUID(), slug: input.slug, name: input.name, color: input.color ?? actorColor(input.slug),
        icon: input.icon ?? 'bot', origin: 'actor', revoked: false,
      };
      // The unique index rejects collisions; the same transaction rolls back the use.
      insertActor(db, actor);
      const token = `bw_act_${randomSecret()}`;
      db.prepare('INSERT INTO actor_secrets(actor_id,digest) VALUES (?,?)').run(actor.id, digest(token));
      const allow = db.prepare('INSERT INTO actor_projects(actor_id,project_id) VALUES (?,?)');
      for (const project of projects) allow.run(actor.id, project);
      changed(actor.id);
      return { actor, token, projects };
    });
    return c.json(result);
  });
  app.use('*', auth.required);
  app.post('/auth/logout', c => {
    z.strictObject({}).parse(c.get('body'));
    logout(c, services);
    return c.json({ ok: true });
  });
  app.post('/auth/password', adminOnly, async c => {
    const input = z.strictObject({ role, password: z.string().min(8).max(256) }).parse(c.get('body'));
    await changePassword(c, services, input.role, input.password);
    return c.json({ ok: true });
  });
  registerGrants(app, services);
  registerProfiles(app, services);
  registerStream(app, services);
}
