import type { DatabaseSync } from 'node:sqlite';
import type { Context } from 'hono';
import type { Identity } from '@braidwall/shared';
import { fail, transaction, type Env, type Principal, type Services } from '../core.ts';
import { actorFrom } from '../domain/store.ts';
import { permissions } from './store.ts';
import { csrfFor, derive, digest, matches, randomSecret } from './crypto.ts';

type PasswordRole = 'admin' | 'viewer';
type SessionRole = PasswordRole | 'tv_session';
const sessionName = 'bw_session';

export function sessionCookie(c: Context<Env>) {
  let cookie: string | undefined;
  for (const part of c.req.header('Cookie')?.split(';') ?? []) {
    const [name, ...value] = part.trim().split('=');
    if (name.trim() !== sessionName) continue;
    if (cookie !== undefined) fail(400, 'Ambiguous session');
    cookie = value.join('=');
  }
  return cookie;
}

function setCookie(c: Context<Env>, { config }: Services, value: string, maxAge: number) {
  const secure = config.publicUrl.startsWith('https:') ? '; Secure' : '';
  c.header('Set-Cookie', `${sessionName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

export function lookupSession(c: Context<Env>, services: Services, cookie: string): Principal {
  const { db } = services;
  const sessionId = digest(cookie);
  const row = db.prepare(`SELECT s.role, s.grant_id, t.projects FROM sessions s
    LEFT JOIN tokens t ON t.id=s.grant_id
    WHERE s.id=? AND s.expires_at>? AND (s.role!='tv_session' OR (t.kind='tv' AND t.revoked=0))`)
    .get(sessionId, Date.now());
  if (!row) {
    setCookie(c, services, '', 0);
    fail(401, 'Authentication failed');
  }
  const role = row.role as SessionRole;
  const p: Principal = { role, key: role, sessionId, projects: null, csrf: csrfFor(cookie) };
  if (role === 'admin') p.actor = actorFrom(db.prepare("SELECT * FROM actors WHERE id='admin'").get()!);
  if (role === 'tv_session') {
    p.projects = JSON.parse(String(row.projects));
    p.grantId = String(row.grant_id);
  }
  return p;
}

export function publicIdentity(p: Principal): Identity {
  const { role, projects, actor, csrf, allProjects, canCreateProjects } = p;
  return { role, projects, actor, csrf, allProjects, canCreateProjects };
}

export function consume(db: DatabaseSync, kind: 'join' | 'tv', token: string) {
  const hash = digest(token);
  const update = db.prepare(`UPDATE tokens SET uses_count=uses_count+1
    WHERE digest=? AND kind=? AND revoked=0 AND expires_at>?
    AND (max_uses IS NULL OR uses_count<max_uses)
    RETURNING id,projects,all_projects,can_create_projects`).get(hash, kind, Date.now());
  if (!update) fail(401, 'Authentication failed');
  return { id: String(update.id), projects: JSON.parse(String(update.projects)) as string[], ...permissions(update) };
}

function issue(c: Context<Env>, services: Services, role: SessionRole, authorize: () => string | null) {
  const cookie = randomSecret();
  const maxAge = (role === 'tv_session' ? 365 : 7) * 86_400;
  const identity = transaction(services.db, () => {
    const grantId = authorize();
    const now = Date.now();
    services.db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(now);
    services.db.prepare('INSERT INTO sessions(id,role,grant_id,expires_at) VALUES (?,?,?,?)')
      .run(digest(cookie), role, grantId, now + maxAge * 1000);
    return publicIdentity(lookupSession(c, services, cookie));
  });
  setCookie(c, services, cookie, maxAge);
  return identity;
}

export async function login(c: Context<Env>, services: Services, role: PasswordRole, password: string) {
  const { db } = services;
  const record = db.prepare(`SELECT p.salt,p.hash,a.version FROM passwords p JOIN site_access a ON a.id=1
    WHERE p.role=? AND (p.role='admin' OR a.viewer_enabled=1)`).get(role);
  const salt = record ? String(record.salt) : randomSecret();
  const hash = await derive(password, salt);
  if (!record || !matches(hash, record.hash as Uint8Array)) fail(401, 'Authentication failed');
  return issue(c, services, role, () => {
    // A reset or a disable/re-enable during scrypt must not mint a stale session.
    if (!db.prepare(`SELECT 1 FROM passwords p JOIN site_access a ON a.id=1
      WHERE p.role=? AND p.salt=? AND (p.role='admin' OR (a.viewer_enabled=1 AND a.version=?))`)
      .get(role, salt, record.version)) fail(401, 'Authentication failed');
    return null;
  });
}

export function pair(c: Context<Env>, services: Services, ticket: string) {
  return issue(c, services, 'tv_session', () => consume(services.db, 'tv', ticket).id);
}

export function logout(c: Context<Env>, services: Services) {
  const { sessionId } = c.get('principal');
  if (!sessionId) fail(403, 'Session required');
  services.db.prepare('DELETE FROM sessions WHERE id=?').run(sessionId);
  services.hub.revoke([sessionId]);
  setCookie(c, services, '', 0);
}

export async function changePassword(c: Context<Env>, services: Services, role: PasswordRole, password: string) {
  const { db, hub } = services;
  const salt = randomSecret();
  const hash = await derive(password, salt);
  transaction(db, () => {
    // Revalidate the authorizing admin after yielding to the worker pool.
    const current = c.get('principal').sessionId!;
    if (!db.prepare("SELECT 1 FROM sessions WHERE id=? AND role='admin' AND expires_at>?").get(current, Date.now())) {
      fail(401, 'Authentication failed');
    }
    db.prepare(`INSERT INTO passwords(role,salt,hash) VALUES (?,?,?)
      ON CONFLICT(role) DO UPDATE SET salt=excluded.salt, hash=excluded.hash`).run(role, salt, hash);
    // A first password enables legacy installations, never a disabled managed login.
    if (role === 'viewer') db.exec(`UPDATE site_access SET
      viewer_enabled=CASE WHEN managed THEN viewer_enabled ELSE 1 END, version=version+1 WHERE id=1`);
    db.prepare('DELETE FROM sessions WHERE role=?').run(role);
  });
  hub.revokeRole(role);
  if (role === 'admin') setCookie(c, services, '', 0);
}
