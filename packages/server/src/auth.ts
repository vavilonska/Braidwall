import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { actorSchema, color, id, version } from '@braidwall/shared';
import { fail, transaction, type Env, type Services } from './core.ts';
import { digest, randomSecret } from './auth/crypto.ts';
import { adminOnly, currentPrincipal, middleware } from './auth/middleware.ts';
import { changePassword, consume, login, logout, pair, publicIdentity } from './auth/sessions.ts';
import { bindProjects, grantFields, grantRecord, initialize, managedActor, profileChange, profiles } from './auth/store.ts';
import { activeProjects, identityFields, issueActor, projectIds } from './auth/enrollment.ts';
import { registerRequestAdmin } from './auth/requests.ts';
import { consistentRead, nextVersion } from './domain/store.ts';
import { registerStream } from './sse.ts';

export { materializeAlias } from './auth/store.ts';
export { createHub } from './sse.ts';

const role = z.enum(['admin', 'viewer']);
const secret = z.string().min(1).max(1024);
const name = actorSchema.shape.name;
const enroll = z.strictObject({
  token: secret, ...identityFields, supportsAllProjects: z.boolean().optional(),
});
const permissions = { allProjects: z.boolean().optional(), canCreateProjects: z.boolean().optional() };
const profile = z.strictObject({
  name: name.optional(), color: color.optional(), icon: actorSchema.shape.icon.optional(), revoked: z.literal(true).optional(),
  expectedVersion: version, projects: projectIds.optional(), ...permissions,
}).refine(p => (p.projects === undefined) === (p.allProjects === undefined) && !(p.allProjects && p.projects?.length))
  .refine(p => p.name !== undefined || p.color !== undefined || p.icon !== undefined || p.revoked || p.projects || p.canCreateProjects !== undefined);
const day = 86_400;
const grant = z.strictObject({
  kind: z.enum(['join', 'tv', 'write_key']),
  projects: projectIds, ...permissions,
  ttlSec: z.int().min(1).max(365 * day).optional(),
  maxUses: z.int().min(1).max(1_000_000).nullable().optional(),
}).refine(g => g.kind === 'join' || (g.allProjects === undefined && g.canCreateProjects === undefined))
  .refine(g => g.allProjects ? !g.projects.length : g.projects.length > 0)
  .refine(g => !(g.allProjects || g.canCreateProjects) || g.maxUses === undefined || g.maxUses === 1);

const accessUpdate = z.strictObject({
  expectedVersion: version, mode: z.enum(['protected', 'open']), viewerEnabled: z.boolean(),
  confirmPublic: z.literal(true).optional(),
}).refine(p => (p.mode === 'open') === Boolean(p.confirmPublic));

function registerSiteAccess(app: Hono<Env>, services: Services) {
  const { db, hub } = services;
  const path = '/admin/site-access';
  const read = () => {
    const row = db.prepare(`SELECT mode,viewer_enabled,managed,version,
      EXISTS(SELECT 1 FROM passwords WHERE role='viewer') AS configured FROM site_access WHERE id=1`).get()!;
    return {
      mode: row.mode as 'protected' | 'open', viewerEnabled: Boolean(row.viewer_enabled),
      viewerConfigured: Boolean(row.configured), managed: Boolean(row.managed), version: Number(row.version),
    };
  };
  app.get(path, adminOnly, c => c.json(consistentRead(db, () => {
    currentPrincipal(c, services);
    return read();
  })));
  app.patch(path, adminOnly, c => {
    const { mode, viewerEnabled, expectedVersion } = accessUpdate.parse(c.get('body'));
    const result = transaction(db, () => {
      currentPrincipal(c, services);
      const current = read();
      if (current.version !== expectedVersion) fail(409, 'Site access changed');
      if (viewerEnabled && !current.viewerConfigured) fail(400, 'Set a viewer password first');
      if (current.managed && current.mode === mode && current.viewerEnabled === viewerEnabled) {
        return { policy: current };
      }
      const version = nextVersion(expectedVersion);
      db.prepare('UPDATE site_access SET mode=?,viewer_enabled=?,managed=1,version=? WHERE id=1')
        .run(mode, Number(viewerEnabled), version);
      const disableViewer = current.viewerEnabled && !viewerEnabled;
      if (disableViewer) db.exec("DELETE FROM sessions WHERE role='viewer'");
      return { policy: { ...current, mode, viewerEnabled, managed: true, version },
        disableViewer, closePublic: current.mode === 'open' && mode === 'protected' };
    });
    if (result.disableViewer) hub.revokeRole('viewer');
    if (result.closePublic) hub.revokeRole('open');
    return c.json(result.policy);
  });
}

function checkProjects({ db }: Services, ids: string[], existing: string[] = []) {
  if (!ids.length) return;
  if (existing.length) {
    const keep = new Set(existing);
    ids = ids.filter(id => !keep.has(id));
  }
  if (!activeProjects(db, ids)) fail(400, 'Unknown or archived project');
}

function registerGrants(app: Hono<Env>, services: Services) {
  const { db, hub, config } = services;
  app.get('/tokens', adminOnly, c => {
    const rows = db.prepare(`SELECT ${grantFields} FROM tokens ORDER BY rowid DESC`).all();
    return c.json(rows.map(grantRecord));
  });
  app.post('/tokens', adminOnly, c => {
    const { kind, projects, ttlSec, maxUses, allProjects = false, canCreateProjects = false } = grant.parse(c.get('body'));
    if (kind === 'tv' && ((ttlSec ?? 0) > day || (maxUses !== undefined && maxUses !== 1))) fail(400, 'Invalid ticket limits');
    if (kind === 'write_key' && maxUses != null) fail(400, 'Invalid key limits');
    const ttl = ttlSec ?? (kind === 'tv' ? 600 : kind === 'join' ? day : 365 * day);
    const uses = kind === 'write_key' ? null : maxUses === undefined ? 1 : maxUses;
    const token = `bw_${kind === 'write_key' ? 'key' : kind}_${randomSecret()}`;
    const result = transaction(db, () => {
      currentPrincipal(c, services);
      checkProjects(services, projects);
      const row = db.prepare(`INSERT INTO tokens(id,kind,digest,projects,expires_at,max_uses,all_projects,can_create_projects)
        VALUES (?,?,?,?,?,?,?,?) RETURNING ${grantFields}`)
        .get(randomUUID(), kind, digest(token), JSON.stringify(projects), Date.now() + ttl * 1000, uses,
          Number(allProjects), Number(canCreateProjects))!;
      return grantRecord(row);
    });
    return c.json({ ...result, token, publicUrl: config.publicUrl, url: kind === 'tv' ? `${config.publicUrl}/tv#${token}` : undefined });
  });
  app.delete('/tokens/:id', adminOnly, c => {
    const grantId = id.parse(c.req.param('id'));
    z.strictObject({}).parse(c.get('body'));
    const sessions = profileChange(services, observe => {
      currentPrincipal(c, services);
      const row = db.prepare('UPDATE tokens SET revoked=1 WHERE id=? RETURNING kind').get(grantId);
      if (!row) fail(404, 'Grant not found');
      if (row.kind === 'write_key') {
        const aliases = db.prepare("SELECT id FROM actors WHERE origin='key' AND revoked=0 AND id GLOB ?")
          .all(`key:${grantId}:*`).map(a => String(a.id));
        if (aliases.length) {
          observe(aliases);
          db.prepare(`UPDATE actors SET revoked=1,profile_version=profile_version+1
            WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(aliases));
        }
      }
      return db.prepare('DELETE FROM sessions WHERE grant_id=? RETURNING id').all(grantId).map(s => String(s.id));
    });
    hub.revoke(sessions);
    return c.json({ ok: true });
  });
}

function registerProfiles(app: Hono<Env>, services: Services) {
  const { db } = services;
  app.get('/actors', adminOnly, c => c.json(db.prepare(`${profiles} ORDER BY slug`).all().map(managedActor)));
  app.patch('/actors/:id', adminOnly, c => {
    const actorId = id.parse(c.req.param('id'));
    const patch = profile.parse(c.get('body'));
    const actor = profileChange(services, observe => {
      currentPrincipal(c, services);
      const row = db.prepare(`${profiles} WHERE a.id=?`).get(actorId);
      if (!row) fail(404, 'Actor not found');
      const current = managedActor(row);
      if (current.origin !== 'actor' && current.origin !== 'key') fail(403, 'Immutable profile');
      if (current.profileVersion !== patch.expectedVersion) fail(409, 'Profile changed');
      if (current.revoked) fail(403, 'Revoked profile');
      if (current.origin === 'key' && (patch.projects || patch.canCreateProjects !== undefined)) {
        fail(403, 'Key permissions belong to the grant');
      }
      const name = patch.name ?? current.name;
      const color = patch.color ?? current.color;
      const icon = patch.icon ?? current.icon;
      const revoked = patch.revoked ?? current.revoked;
      const allProjects = patch.allProjects ?? current.allProjects;
      const canCreateProjects = patch.canCreateProjects ?? current.canCreateProjects;
      const projects = patch.projects?.sort() ?? current.projects;
      const membership = projects.length !== current.projects.length || projects.some((id, i) => id !== current.projects[i]);
      const visible = name !== current.name || color !== current.color || icon !== current.icon || revoked !== current.revoked;
      if (!visible && !membership && allProjects === current.allProjects && canCreateProjects === current.canCreateProjects) {
        return current;
      }
      if (membership) checkProjects(services, projects, current.projects);
      if (visible || membership) observe([actorId], projects);
      if (membership) {
        db.prepare('DELETE FROM actor_projects WHERE actor_id=?').run(actorId);
        bindProjects(db, actorId, projects);
      }
      const profileVersion = nextVersion(current.profileVersion);
      db.prepare(`UPDATE actors SET name=?,color=?,icon=?,revoked=?,all_projects=?,can_create_projects=?,profile_version=? WHERE id=?`)
        .run(name, color, icon, Number(revoked), Number(allProjects), Number(canCreateProjects), profileVersion, actorId);
      return { ...current, name, color, icon, revoked, projects, allProjects, canCreateProjects, profileVersion };
    });
    return c.json(actor);
  });
}

export function registerAuth(app: Hono<Env>, services: Services) {
  const { db, limit } = services;
  initialize(services);
  const auth = middleware(services);
  app.use('*', auth.origin);
  app.get('/auth/options', c => {
    auth.identity(c);
    const row = db.prepare(`SELECT EXISTS(SELECT 1 FROM passwords WHERE role='admin') AS admin,
      viewer_enabled FROM site_access WHERE id=1`).get()!;
    return c.json({ admin: Boolean(row.admin), viewer: Boolean(row.viewer_enabled) });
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
    const result = profileChange(services, observe => {
      const grant = consume(db, 'join', input.token);
      if (grant.allProjects && !input.supportsAllProjects) fail(400, 'Upgrade client for all-project enrollment');
      return issueActor(db, observe, input, grant);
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
  registerSiteAccess(app, services);
  registerGrants(app, services);
  registerProfiles(app, services);
  registerRequestAdmin(app, services);
  registerStream(app, services);
}
