import type { DatabaseSync } from 'node:sqlite';
import { ensureObjects } from '../schema.ts';

// Equality with IS NOT NULL checks both directions: required in the listed
// states, erased everywhere else. A nullable CHECK alone accepts SQL NULL.
function presentWhen(condition: string, ...columns: string[]) {
  return columns.map(column => `CHECK((${column} IS NOT NULL) = (${condition}))`).join(',\n');
}

// Count distinct *matching* text IDs, not JSON values coerced to strings.
// Archiving a project after approval must not invalidate the database: claim
// rechecks activity and rejects the entire request in that case.
export function validProjects(json: string, active = false) {
  return `json_array_length(${json}) = (SELECT count(DISTINCT p.id)
    FROM json_each(${json}) j JOIN projects p ON p.id=j.value
    WHERE j.type='text'${active ? ' AND p.archived=0' : ''})`;
}

const hex = '[0-9a-f]';
const uuid = `${hex.repeat(8)}-${hex.repeat(4)}-4${hex.repeat(3)}-[89ab]${hex.repeat(3)}-${hex.repeat(12)}`;
const code = `BW-${'[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]'.repeat(6)}`;
const declarations = [
  `CREATE TABLE request_window(
    id INTEGER PRIMARY KEY CHECK(id=1),
    mode TEXT NOT NULL CHECK(mode IN ('closed','timed','open')),
    until_ms INTEGER CHECK(until_ms BETWEEN 1 AND 8640000000000000),
    version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740990),
    CHECK((mode='timed') = (until_ms IS NOT NULL))
  ) STRICT`,
  `CREATE TABLE enrollment_requests(
    id TEXT PRIMARY KEY CHECK(octet_length(id)=36 AND id GLOB '${uuid}'),
    status TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER CHECK(created_at >= 0),
    expires_at INTEGER CHECK(expires_at BETWEEN 600000 AND 8640000000000000),
    slug TEXT CHECK(length(slug) BETWEEN 1 AND 64 AND slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9_-]*'),
    name TEXT CHECK(name<>''), color TEXT CHECK(color GLOB '#${'[0-9a-fA-F]'.repeat(6)}'),
    icon TEXT CHECK(icon<>''), source_ip TEXT CHECK(source_ip<>''),
    code TEXT CHECK(octet_length(code)=9 AND code GLOB '${code}'),
    poll_digest TEXT CHECK(octet_length(poll_digest)=64 AND poll_digest GLOB '${hex.repeat(64)}'),
    claim_digest TEXT CHECK(octet_length(claim_digest)=64 AND claim_digest GLOB '${hex.repeat(64)}'),
    all_projects INTEGER CHECK(all_projects IN (0,1)), projects TEXT,
    can_create_projects INTEGER CHECK(can_create_projects IN (0,1)),
    claimed_actor_id TEXT UNIQUE REFERENCES actors(id),
    claimed_at INTEGER CHECK(claimed_at BETWEEN 0 AND 8640000000000000),
    CHECK((status='pending' AND version=1) OR (status='approved' AND version=2)
      OR (status='rejected' AND version IN (2,3)) OR (status='claimed' AND version=3)),
    CHECK(expires_at=created_at+600000), CHECK(poll_digest<>claim_digest),
    ${presentWhen("status IN ('pending','approved')", 'created_at', 'slug', 'name', 'color', 'icon', 'source_ip', 'code', 'claim_digest')},
    ${presentWhen("status<>'claimed'", 'expires_at', 'poll_digest')},
    ${presentWhen("status='approved'", 'all_projects', 'projects', 'can_create_projects')},
    ${presentWhen("status='claimed'", 'claimed_actor_id', 'claimed_at')},
    CHECK(CASE WHEN projects IS NULL THEN 1 WHEN json_valid(projects) THEN
      json_type(projects)='array' AND json_array_length(projects)<=512
      AND (json_array_length(projects)=0)=all_projects ELSE 0 END)
  ) STRICT`,
  `CREATE UNIQUE INDEX enrollment_active_code ON enrollment_requests(code) WHERE status IN ('pending','approved')`,
  `CREATE INDEX enrollment_expiry ON enrollment_requests(expires_at) WHERE expires_at IS NOT NULL`,
  `CREATE INDEX enrollment_claimed_at ON enrollment_requests(claimed_at) WHERE claimed_at IS NOT NULL`,
  // SQLite does not allow subqueries in CHECK constraints.
  ...['INSERT', 'UPDATE OF status,projects'].map(event => `CREATE TRIGGER enrollment_scope_${event.split(' ')[0].toLowerCase()}
    AFTER ${event} ON enrollment_requests WHEN NEW.status='approved' AND NOT (${validProjects('NEW.projects', true)})
    BEGIN SELECT RAISE(ABORT, 'Invalid enrollment project scope'); END`),
];

export function initializeRequests(db: DatabaseSync, create: boolean) {
  ensureObjects(db, create, declarations);
  if (create) db.exec("INSERT INTO request_window VALUES(1,'closed',NULL,1)");
}

export function validateRequests(db: DatabaseSync) {
  if (!db.prepare('SELECT 1 FROM request_window WHERE id=1').get() ||
      db.prepare(`SELECT 1 FROM enrollment_requests r WHERE status='approved' AND NOT (${validProjects('r.projects')})`).get() ||
      db.prepare(`SELECT 1 FROM enrollment_requests r WHERE status='claimed' AND NOT EXISTS (
        SELECT 1 FROM actors a JOIN actor_secrets s ON s.actor_id=a.id
        WHERE a.id=r.claimed_actor_id AND a.origin='actor')`).get() ||
      db.prepare(`SELECT 1 FROM enrollment_requests WHERE status IN ('pending','approved') AND expires_at>?
        LIMIT 1 OFFSET 20`).get(Date.now())) {
    throw new Error('Inconsistent enrollment data');
  }
}
