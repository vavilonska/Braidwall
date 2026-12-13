import type { DatabaseSync } from 'node:sqlite';
import type { Actor, Grant, ManagedActor } from '@braidwall/shared';
import { fail, transaction, type Principal, type Services } from '../core.ts';
import { actorFrom, boardActors, nextVersion } from '../domain/store.ts';
import { initializeSchema } from './schema.ts';
import { bootstrapPasswords } from './crypto.ts';

export function initialize({ db, config }: Services) {
  transaction(db, () => {
    initializeSchema(db);
    bootstrapPasswords(db, config);
  });
}

export const profiles = `SELECT a.*, (SELECT json_group_array(project_id ORDER BY project_id)
  FROM actor_projects WHERE actor_id=a.id) AS projects FROM actors a`;

export function permissions(row: Record<string, unknown>) {
  return { allProjects: Boolean(row.all_projects), canCreateProjects: Boolean(row.can_create_projects) };
}

export function managedActor(row: Record<string, unknown>): ManagedActor {
  return {
    ...actorFrom(row), ...permissions(row),
    projects: JSON.parse(String(row.projects)), profileVersion: Number(row.profile_version),
  };
}

export const grantFields = 'id,kind,projects,expires_at,max_uses,uses_count,revoked,all_projects,can_create_projects';

export function grantRecord(row: Record<string, unknown>): Grant {
  return {
    id: String(row.id), kind: row.kind as Grant['kind'], projects: JSON.parse(String(row.projects)),
    ...permissions(row),
    expiresAt: Number(row.expires_at), maxUses: row.max_uses === null ? null : Number(row.max_uses),
    usesCount: Number(row.uses_count), revoked: Boolean(row.revoked),
  };
}

export function insertActor(db: DatabaseSync, actor: Actor, allProjects = false, canCreateProjects = false) {
  db.prepare('INSERT INTO actors(id,slug,name,color,icon,origin,all_projects,can_create_projects) VALUES (?,?,?,?,?,?,?,?)')
    .run(actor.id, actor.slug, actor.name, actor.color, actor.icon, actor.origin, Number(allProjects), Number(canCreateProjects));
}

export function bindProjects(db: DatabaseSync, actorId: string, projects: string[]) {
  if (!projects.length) return;
  db.prepare('INSERT INTO actor_projects(actor_id,project_id) SELECT ?,value FROM json_each(?)')
    .run(actorId, JSON.stringify(projects));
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

type Observe = (actors: string[], newProjects?: string[]) => void;

// Call observe before changing a profile or its memberships. Only those IDs
// can change rank or public fields. A displaced/backfilled member necessarily
// coincides with an observed ID entering/leaving the truncated roster.
export function profileChange<T>({ db, hub }: Services, update: (observe: Observe) => T): T {
  const { result, versions } = transaction(db, () => {
    const before = new Map<string, { roster: string; version: number }>();
    let ids: string;
    const result = update((actors, newProjects = []) => {
      ids = JSON.stringify(actors);
      const affected = db.prepare(`WITH changed AS (SELECT value FROM json_each(?))
        SELECT id,board_version FROM projects WHERE archived=0 AND id IN (
          SELECT project_id FROM project_authors WHERE actor_id IN changed
          UNION ALL SELECT project_id FROM actor_projects WHERE actor_id IN changed
          UNION ALL SELECT value FROM json_each(?)
        )`).all(ids, JSON.stringify(newProjects));
      for (const row of affected) {
        const pid = String(row.id);
        before.set(pid, { roster: JSON.stringify(boardActors(db, pid, ids)), version: Number(row.board_version) });
      }
    });
    const versions = [];
    for (const [id, old] of before) {
      if (old.roster === JSON.stringify(boardActors(db, id, ids!))) continue;
      const board_version = nextVersion(old.version);
      db.prepare('UPDATE projects SET board_version=? WHERE id=?').run(board_version, id);
      versions.push({ id, board_version });
    }
    return { result, versions };
  });
  for (const row of versions) hub.publish(String(row.id), Number(row.board_version));
  return result;
}
