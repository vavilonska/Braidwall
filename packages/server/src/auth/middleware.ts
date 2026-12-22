import type { Context, MiddlewareHandler } from 'hono';
import { actorColor, actorSchema, slug, type Actor } from '@braidwall/shared';
import { fail, type Env, type Principal, type Services } from '../core.ts';
import { digest, matches } from './crypto.ts';
import { lookupSession, sessionCookie } from './sessions.ts';
import { actorFrom } from '../domain/store.ts';
import { permissions, profiles } from './store.ts';

function bearer(c: Context<Env>, { db, limit }: Services, authorization: string, previous?: Principal): Principal {
  const token = /^Bearer (bw_(?:act|key)_[a-z0-9_-]{43})$/i.exec(authorization)?.[1];
  if (!token) fail(401, 'Authentication failed');
  const hash = digest(token);
  const alias = c.req.header('X-Braidwall-Actor');
  if (token.startsWith('bw_act_')) {
    if (alias !== undefined) fail(400, 'Unexpected alias');
    const row = db.prepare(`${profiles} JOIN actor_secrets s ON s.actor_id=a.id
      WHERE s.digest=? AND a.origin='actor' AND a.revoked=0`).get(hash);
    if (!row) fail(401, 'Authentication failed');
    const actor = actorFrom(row);
    const access = permissions(row);
    const projects = access.allProjects ? null : JSON.parse(String(row.projects));
    return { role: 'actor', key: `actor:${actor.id}`, actor, projects, ...access };
  }
  const grant = db.prepare("SELECT id,projects FROM tokens WHERE kind='write_key' AND digest=? AND revoked=0 AND expires_at>?")
    .get(hash, Date.now());
  if (!grant) fail(401, 'Authentication failed');
  const grantId = String(grant.id);
  if (!previous) limit(c, 'write_key', grantId);
  const name = slug.parse(alias);
  const key = `key:${grantId}:${name}`;
  const body = c.get('body');
  const displayName = previous ? previous.displayName : actorSchema.shape.name.optional().parse(body.displayName);
  if (!previous) delete body.displayName;
  const row = db.prepare('SELECT * FROM actors WHERE id=?').get(key);
  if (row && (row.origin !== 'key' || row.revoked)) fail(401, 'Authentication failed');
  const actor: Actor = row ? actorFrom(row) : {
    id: key, slug: key, name: displayName ?? name, color: actorColor(key), icon: 'terminal', origin: 'key', revoked: false,
  };
  return { role: 'write_key', key, actor, grantId, displayName, projects: JSON.parse(String(grant.projects)) };
}

const publicAccess = "SELECT 1 FROM site_access WHERE id=1 AND mode='open'";

// Re-resolve the actual credential in the board's transaction. A session or
// bearer that expired while waiting must not fall back to anonymous access.
export function currentPrincipal(c: Context<Env>, services: Services): Principal {
  const previous = c.get('principal');
  if (previous.role === 'open') {
    if (!services.db.prepare(publicAccess).get()) fail(401, 'Authentication failed');
    return previous;
  }
  const current = previous.sessionId
    ? lookupSession(c, services, sessionCookie(c)!)
    : bearer(c, services, c.req.header('Authorization')!, previous);
  if (current.key !== previous.key || current.role !== previous.role) fail(401, 'Authentication failed');
  return current;
}

export function middleware(services: Services) {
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
      return bearer(c, services, authorization);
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
  const open = services.db.prepare(publicAccess);
  function identity(c: Context<Env>): Principal | undefined {
    const principal = identify(c);
    if (principal) return principal;
    if (open.get()) return { role: 'open', projects: null, key: 'open' };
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
