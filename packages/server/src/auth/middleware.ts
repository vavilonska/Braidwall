import type { Context, MiddlewareHandler } from 'hono';
import { actorColor, actorSchema, slug, type Actor } from '@braidwall/shared';
import { fail, type Env, type Principal, type Services } from '../core.ts';
import { digest, matches } from './crypto.ts';
import type { RateLimiter } from './rate-limit.ts';
import { lookupSession, sessionCookie } from './sessions.ts';
import { actorRecord } from './store.ts';

function bearer(c: Context<Env>, { db }: Services, limit: RateLimiter, authorization: string): Principal {
  const token = /^Bearer (bw_(?:act|key)_[a-z0-9_-]{43})$/i.exec(authorization)?.[1];
  if (!token) fail(401, 'Authentication failed');
  const hash = digest(token);
  const alias = c.req.header('X-Braidwall-Actor');
  if (token.startsWith('bw_act_')) {
    if (alias !== undefined) fail(400, 'Unexpected alias');
    const row = db.prepare(`SELECT a.* FROM actors a JOIN actor_secrets s ON s.actor_id=a.id
      WHERE s.digest=? AND a.origin='actor' AND a.revoked=0`).get(hash);
    if (!row) fail(401, 'Authentication failed');
    const actor = actorRecord(row);
    const projects = db.prepare('SELECT project_id FROM actor_projects WHERE actor_id=? ORDER BY project_id')
      .all(actor.id).map(p => String(p.project_id));
    return { role: 'actor', key: `actor:${actor.id}`, actor, projects };
  }
  const grant = db.prepare("SELECT id,projects FROM tokens WHERE kind='write_key' AND digest=? AND revoked=0 AND expires_at>?")
    .get(hash, Date.now());
  if (!grant) fail(401, 'Authentication failed');
  const grantId = String(grant.id);
  limit(c, 'write_key', grantId);
  const name = slug.parse(alias);
  const key = `key:${grantId}:${name}`;
  const body = c.get('body');
  const displayName = actorSchema.shape.name.optional().parse(body.displayName);
  delete body.displayName;
  const row = db.prepare('SELECT * FROM actors WHERE id=?').get(key);
  if (row && (row.origin !== 'key' || row.revoked)) fail(401, 'Authentication failed');
  const actor: Actor = row ? actorRecord(row) : {
    id: key, slug: key, name: displayName ?? name, color: actorColor(key), icon: 'terminal', origin: 'key', revoked: false,
  };
  return { role: 'write_key', key, actor, grantId, displayName, projects: JSON.parse(String(grant.projects)) };
}

export function middleware(services: Services, limit: RateLimiter) {
  const origin: MiddlewareHandler<Env> = async (c, next) => {
    const supplied = c.req.header('Origin');
    if (supplied !== undefined && supplied !== services.config.publicUrl) fail(403, 'Invalid origin');
    await next();
  };
  function identify(c: Context<Env>) {
    const cookie = sessionCookie(c);
    const authorization = c.req.header('Authorization');
    if (authorization !== undefined) {
      if (cookie !== undefined || c.req.header('X-Braidwall-CSRF') !== undefined) fail(400, 'Mixed credentials');
      return bearer(c, services, limit, authorization);
    }
    if (c.req.header('X-Braidwall-Actor') !== undefined) fail(401, 'Authentication failed');
    if (cookie !== undefined) return lookupSession(c, services, cookie);
    if (c.req.header('X-Braidwall-CSRF') !== undefined) fail(401, 'Authentication failed');
    return undefined;
  }
  const guest = (browser: boolean): MiddlewareHandler<Env> => async (c, next) => {
    if (browser && !c.req.header('Origin')) fail(403, 'Origin required');
    if (identify(c)) fail(400, 'Mixed credentials');
    await next();
  };
  function identity(c: Context<Env>): Principal | undefined {
    const principal = identify(c);
    if (principal) return principal;
    if (services.config.open) return { role: 'open', projects: null, key: 'open' };
  }
  const required: MiddlewareHandler<Env> = async (c, next) => {
    const p = identity(c);
    if (!p) fail(401, 'Authentication failed');
    if (p.sessionId && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      const token = c.req.header('X-Braidwall-CSRF');
      if (!c.req.header('Origin') || !token || !matches(Buffer.from(token), Buffer.from(p.csrf!))) {
        fail(403, 'Origin and CSRF token required');
      }
    }
    c.set('principal', p);
    await next();
  };
  return { origin, guest, identity, required };
}

export const adminOnly: MiddlewareHandler<Env> = async (c, next) => {
  if (c.get('principal').role !== 'admin') fail(403, 'Administrator required');
  await next();
};
