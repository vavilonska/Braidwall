import type { DatabaseSync } from 'node:sqlite';
import type { CodeLink, CodeRef } from '@braidwall/shared';
import { fail, type Principal } from '../core.ts';
import { ensureObjects } from '../schema.ts';
import { snapshotBudget } from './store.ts';

const declarations = [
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

export function initializeCode(db: DatabaseSync, create: boolean) {
  ensureObjects(db, create, declarations);
}

export function codeActor(p: Principal): string {
  if (p.role === 'admin') return 'admin';
  if (p.role === 'actor' && p.actor?.origin === 'actor' && !p.actor.revoked) return p.actor.id;
  fail(403, 'Code access requires an enrolled actor in the project scope or an administrator; viewer and Write Key identities cannot access code.');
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
