import type { DatabaseSync } from 'node:sqlite';
import { codePermission, type CodeAccess, type CodeLink, type CodePermission, type CodeRef } from '@braidwall/shared';
import { fail, type Principal } from '../core.ts';
import { ensureObjects } from '../schema.ts';
import { nextVersion, snapshotBudget } from './store.ts';

// A grant row implies read. Neither a display alias nor a historical author
// can satisfy the actor_secrets foreign key. Versions survive an empty ACL.
const declarations = [
  `CREATE TABLE code_access (
    project_id TEXT NOT NULL REFERENCES projects(id), repository_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740990),
    PRIMARY KEY(project_id,repository_id)
  ) STRICT`,
  `CREATE TABLE code_grants (
    project_id TEXT NOT NULL, repository_id TEXT NOT NULL, actor_id TEXT NOT NULL REFERENCES actor_secrets(actor_id),
    source INTEGER NOT NULL CHECK(source IN (0,1)), sync INTEGER NOT NULL CHECK(sync IN (0,1)),
    PRIMARY KEY(project_id,repository_id,actor_id),
    FOREIGN KEY(project_id,repository_id) REFERENCES code_access(project_id,repository_id)
  ) STRICT`,
  `CREATE INDEX code_grants_actor ON code_grants(actor_id,project_id)`,
  `CREATE TABLE code_links (
    project_id TEXT NOT NULL REFERENCES projects(id), repository_id TEXT NOT NULL,
    target TEXT NOT NULL CHECK(target IN ('run','node')), record_id TEXT NOT NULL,
    refs TEXT NOT NULL CHECK(json_valid(refs) AND json_type(refs)='array' AND json_array_length(refs) BETWEEN 1 AND 32),
    PRIMARY KEY(project_id,repository_id,target,record_id)
  ) STRICT`,
  `CREATE INDEX code_links_record ON code_links(project_id,target,record_id)`,
  `CREATE TRIGGER remove_node_links AFTER DELETE ON nodes BEGIN
    DELETE FROM code_links WHERE project_id=OLD.project_id AND target='node' AND record_id=OLD.id;
  END`,
  `CREATE TRIGGER remove_run_links AFTER UPDATE OF state ON now_items WHEN NEW.state<>'active' BEGIN
    DELETE FROM code_links WHERE project_id=OLD.project_id AND target='run' AND record_id=OLD.run_id;
  END`,
];

function eligible(actor = '?', project = '?') {
  return `SELECT 1 FROM actors a JOIN actor_secrets s ON s.actor_id=a.id
    WHERE a.origin='actor' AND a.revoked=0 AND a.id=${actor} AND (a.all_projects OR EXISTS (
      SELECT 1 FROM actor_projects p WHERE p.actor_id=a.id AND p.project_id=${project}))`;
}

export function initializeCode(db: DatabaseSync, create: boolean) {
  ensureObjects(db, create, declarations);
  if (db.prepare(`SELECT 1 FROM code_grants g WHERE NOT EXISTS (${eligible('g.actor_id', 'g.project_id')}) LIMIT 1`).get()) {
    throw new Error('Inconsistent repository access');
  }
}

// Called once after the final membership set has been installed. Temporarily
// deleting and rebinding an unchanged project must not revoke that grant.
export function removeLostGrants(db: DatabaseSync, actorId: string) {
  const removed = db.prepare(`DELETE FROM code_grants WHERE actor_id=? AND NOT EXISTS (
    ${eligible('code_grants.actor_id', 'code_grants.project_id')}) RETURNING project_id,repository_id`).all(actorId);
  if (!removed.length) return;
  const advance = db.prepare('UPDATE code_access SET version=version+1 WHERE project_id=? AND repository_id=?');
  for (const row of removed) advance.run(row.project_id, row.repository_id);
}

function permissions(row: Record<string, unknown>): CodePermission[] {
  const result: CodePermission[] = ['code.read'];
  if (row.source) result.push('code.source');
  if (row.sync) result.push('code.sync');
  return result;
}

export function codeActor(p: Principal): string {
  if (p.role === 'admin') return 'admin';
  if (p.role === 'actor' && p.actor?.origin === 'actor' && !p.actor.revoked) return p.actor.id;
  fail(403, 'Code access denied');
}

// Subject and active project are checked in the same transaction by the caller.
export function codePermissions(db: DatabaseSync, p: Principal, pid: string, repositoryId: string): CodePermission[] {
  if (p.role === 'admin') return codePermission.options;
  const row = db.prepare('SELECT source,sync FROM code_grants WHERE project_id=? AND repository_id=? AND actor_id=?')
    .get(pid, repositoryId, codeActor(p));
  if (!row) fail(403, 'Code access denied');
  return permissions(row);
}

function accessVersion(db: DatabaseSync, pid: string, repositoryId: string) {
  return Number(db.prepare('SELECT version FROM code_access WHERE project_id=? AND repository_id=?')
    .get(pid, repositoryId)?.version ?? 0);
}

export function codeAccess(db: DatabaseSync, pid: string, repositoryId: string): CodeAccess {
  const grants = db.prepare(`SELECT actor_id,source,sync FROM code_grants
    WHERE project_id=? AND repository_id=? ORDER BY actor_id`).all(pid, repositoryId)
    .map(row => ({ actorId: String(row.actor_id), permissions: permissions(row) }));
  return { repositoryId, version: accessVersion(db, pid, repositoryId), grants };
}

export function replaceAccess(db: DatabaseSync, pid: string, repositoryId: string, expectedVersion: number, grants: CodeAccess['grants']) {
  if (expectedVersion !== accessVersion(db, pid, repositoryId)) fail(409, 'Code access changed');
  const allowed = db.prepare(eligible());
  const seen = new Set<string>();
  for (const { actorId, permissions } of grants) {
    if (seen.has(actorId) || !allowed.get(actorId, pid)) fail(400, 'Expected distinct enrolled project actors');
    seen.add(actorId);
    if (new Set(permissions).size !== permissions.length || (permissions.length && !permissions.includes('code.read'))) {
      fail(400, 'Code permissions must be distinct and include code.read');
    }
  }
  db.prepare(`INSERT INTO code_access(project_id,repository_id,version) VALUES(?,?,?)
    ON CONFLICT(project_id,repository_id) DO UPDATE SET version=excluded.version`)
    .run(pid, repositoryId, nextVersion(expectedVersion));
  db.prepare('DELETE FROM code_grants WHERE project_id=? AND repository_id=?').run(pid, repositoryId);
  const grant = db.prepare('INSERT INTO code_grants(project_id,repository_id,actor_id,source,sync) VALUES(?,?,?,?,?)');
  for (const { actorId, permissions } of grants) {
    if (permissions.length) grant.run(pid, repositoryId, actorId, Number(permissions.includes('code.source')), Number(permissions.includes('code.sync')));
  }
  return codeAccess(db, pid, repositoryId);
}

export type LinkUpdate = { repositoryId: string; refs: CodeRef[] };

export function replaceLinks(db: DatabaseSync, pid: string, target: CodeLink['target'], id: string, { repositoryId, refs }: LinkUpdate) {
  if (!refs.length) {
    db.prepare('DELETE FROM code_links WHERE project_id=? AND repository_id=? AND target=? AND record_id=?')
      .run(pid, repositoryId, target, id);
    return;
  }
  db.prepare(`INSERT INTO code_links(project_id,repository_id,target,record_id,refs) VALUES(?,?,?,?,?)
    ON CONFLICT(project_id,repository_id,target,record_id) DO UPDATE SET refs=excluded.refs`)
    .run(pid, repositoryId, target, id, JSON.stringify(refs));
  const { size } = db.prepare(`SELECT sum(octet_length(refs)) AS size FROM code_links
    WHERE project_id=? AND repository_id=?`).get(pid, repositoryId)!;
  if (Number(size) > snapshotBudget) fail(413, 'Code link size limit exceeded');
}

// Move before closing the run. An explicit update on finish (even []) takes
// priority. An ordinary finish works offline and never sees any private text.
export function promoteLinks(db: DatabaseSync, pid: string, runId: string, nodeId: string, replaced?: string) {
  db.prepare(`INSERT INTO code_links(project_id,repository_id,target,record_id,refs)
    SELECT project_id,repository_id,'node',?,refs FROM code_links
    WHERE project_id=? AND target='run' AND record_id=? AND repository_id<>?
    ON CONFLICT(project_id,repository_id,target,record_id) DO UPDATE SET refs=excluded.refs`)
    .run(nodeId, pid, runId, replaced ?? '');
}

export function codeLinks(db: DatabaseSync, pid: string, repositoryId: string): CodeLink[] {
  return db.prepare(`SELECT target,record_id,refs FROM code_links l WHERE project_id=? AND repository_id=? AND (
    (target='node' AND EXISTS (SELECT 1 FROM nodes n WHERE n.project_id=l.project_id AND n.id=l.record_id)) OR
    (target='run' AND EXISTS (SELECT 1 FROM now_items r WHERE r.project_id=l.project_id AND r.run_id=l.record_id AND r.state='active')))
    ORDER BY target,record_id`).all(pid, repositoryId)
    .map(row => ({ target: row.target as CodeLink['target'], id: String(row.record_id), refs: JSON.parse(String(row.refs)) }));
}
