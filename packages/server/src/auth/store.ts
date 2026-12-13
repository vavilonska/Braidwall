import type { DatabaseSync } from 'node:sqlite';
import type { Actor, Grant } from '@braidwall/shared';
import { fail, transaction, type Principal, type Services } from '../core.ts';
import { bootstrapPasswords } from './crypto.ts';

export function initialize({ db, config }: Services) {
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS actors(
      id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL,
      icon TEXT NOT NULL, origin TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    INSERT OR IGNORE INTO actors(id,slug,name,color,icon,origin)
      VALUES ('admin','admin','管理员','#38bdf8','user','admin');
    CREATE TABLE IF NOT EXISTS actor_secrets(
      actor_id TEXT PRIMARY KEY REFERENCES actors(id), digest TEXT UNIQUE NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS actor_projects(
      actor_id TEXT NOT NULL REFERENCES actors(id), project_id TEXT NOT NULL REFERENCES projects(id),
      PRIMARY KEY (actor_id, project_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS actor_projects_project ON actor_projects(project_id,actor_id);
    CREATE TABLE IF NOT EXISTS passwords(role TEXT PRIMARY KEY, salt TEXT NOT NULL, hash BLOB NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS tokens(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, projects TEXT NOT NULL,
      expires_at INTEGER NOT NULL, max_uses INTEGER, uses_count INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS sessions(
      id TEXT PRIMARY KEY, role TEXT NOT NULL, grant_id TEXT REFERENCES tokens(id), expires_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires_at);
    CREATE INDEX IF NOT EXISTS session_grant ON sessions(grant_id);
  `));
  bootstrapPasswords(db, config);
}

export function actorRecord(row: Record<string, unknown>): Actor {
  const { id, slug, name, color, icon, origin, revoked } = row;
  return { id, slug, name, color, icon, origin, revoked: Boolean(revoked) } as Actor;
}

export function grantRecord(row: Record<string, unknown>): Grant {
  return {
    id: String(row.id), kind: row.kind as Grant['kind'], projects: JSON.parse(String(row.projects)),
    expiresAt: Number(row.expires_at), maxUses: row.max_uses === null ? null : Number(row.max_uses),
    usesCount: Number(row.uses_count), revoked: Boolean(row.revoked),
  };
}

export function insertActor(db: DatabaseSync, actor: Actor) {
  db.prepare('INSERT INTO actors(id,slug,name,color,icon,origin) VALUES (?,?,?,?,?,?)')
    .run(actor.id, actor.slug, actor.name, actor.color, actor.icon, actor.origin);
}

// Called by board mutations after authorization, inside the business transaction.
// A read, rejected write or rolled back mutation must never claim an alias.
export function materializeAlias(db: DatabaseSync, principal: Principal) {
  if (principal.role !== 'write_key') return;
  const actor = principal.actor!;
  if (!db.isTransaction) throw new Error('Alias creation requires a transaction');
  const current = db.prepare('SELECT origin,revoked FROM actors WHERE id=?').get(actor.id);
  if (!current) insertActor(db, actor);
  else if (current.origin !== 'key' || current.revoked) fail(401, 'Authentication failed');
}

export function profileChange<T>({ db, hub }: Services, update: (changed: (actorId: string) => void) => T): T {
  const actorIds: string[] = [];
  const { result, versions } = transaction(db, () => {
    const result = update(id => actorIds.push(id));
    // Match snapshot() and board(): authors always appear. Remaining slots go
    // to registered contributors and admin in ID order, skipping duplicates.
    const versions = actorIds.length ? db.prepare(`
      WITH changed AS (SELECT value FROM json_each(?))
      UPDATE projects SET board_version=board_version+1 WHERE id IN (
        SELECT project_id FROM project_authors WHERE actor_id IN changed
        UNION ALL
        SELECT m.project_id FROM actor_projects m WHERE m.actor_id IN changed AND (
          SELECT count(*) FROM (
            SELECT actor_id FROM project_authors WHERE project_id=m.project_id
            UNION SELECT actor_id FROM actor_projects WHERE project_id=m.project_id AND actor_id<m.actor_id
            UNION SELECT 'admin' WHERE 'admin'<m.actor_id
          )
        ) < 4096
      ) RETURNING id,board_version`).all(JSON.stringify(actorIds)) : [];
    return { result, versions };
  });
  for (const row of versions) hub.publish(String(row.id), Number(row.board_version));
  return result;
}
