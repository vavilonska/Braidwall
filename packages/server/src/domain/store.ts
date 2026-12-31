import type { DatabaseSync } from 'node:sqlite';
import type { Actor, Board, Lane, NowItem, Project, Snapshot, WallNode } from '@braidwall/shared';
import { maxJsonBytes } from '@braidwall/shared';
import { fail, type Principal, type Services } from '../core.ts';
import { ensureObjects } from '../schema.ts';

// Payloads are the validated public records. Generated columns and the edge index
// let SQLite enforce project boundaries without a second mutable copy of a graph.
const declarations = [
    `CREATE TABLE projects (
      id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL,
      status_labels TEXT NOT NULL, archived INTEGER NOT NULL, version INTEGER NOT NULL,
      board_version INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT`,
    `CREATE TABLE project_authors (
      project_id TEXT NOT NULL REFERENCES projects(id), actor_id TEXT NOT NULL REFERENCES actors(id),
      PRIMARY KEY(project_id, actor_id)
    ) STRICT`,
    `CREATE TABLE lanes (
      project_id TEXT NOT NULL REFERENCES projects(id), payload TEXT NOT NULL,
      id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) STORED NOT NULL,
      slug TEXT GENERATED ALWAYS AS (json_extract(payload,'$.slug')) STORED NOT NULL,
      version INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.version')) STORED NOT NULL,
      submitted_by_actor_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.submittedBy')) STORED NOT NULL REFERENCES actors(id),
      UNIQUE(project_id, id), UNIQUE(project_id, slug)
    ) STRICT`,
    `CREATE TABLE nodes (
      project_id TEXT NOT NULL REFERENCES projects(id), payload TEXT NOT NULL,
      id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) STORED NOT NULL,
      slug TEXT GENERATED ALWAYS AS (json_extract(payload,'$.slug')) STORED NOT NULL,
      version INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.version')) STORED NOT NULL,
      submitted_by_actor_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.submittedBy')) STORED NOT NULL REFERENCES actors(id),
      lane_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.laneId')) STORED NOT NULL,
      UNIQUE(project_id, id), UNIQUE(project_id, slug),
      FOREIGN KEY(project_id, lane_id) REFERENCES lanes(project_id, id)
    ) STRICT`,
    `CREATE INDEX nodes_lane ON nodes(project_id, lane_id)`,
    `CREATE TABLE node_edges (
      project_id TEXT NOT NULL, child_id TEXT NOT NULL, parent_id TEXT NOT NULL,
      PRIMARY KEY(project_id, child_id, parent_id),
      FOREIGN KEY(project_id, child_id) REFERENCES nodes(project_id, id) ON DELETE CASCADE,
      FOREIGN KEY(project_id, parent_id) REFERENCES nodes(project_id, id) DEFERRABLE INITIALLY DEFERRED
    ) STRICT`,
    `CREATE INDEX edge_children ON node_edges(project_id, parent_id)`,
    `CREATE TRIGGER index_parents AFTER INSERT ON nodes BEGIN
      INSERT INTO node_edges SELECT NEW.project_id, NEW.id, value FROM json_each(NEW.payload, '$.parents');
    END`,
    `CREATE TRIGGER reindex_parents AFTER UPDATE OF payload ON nodes
    WHEN json_extract(NEW.payload, '$.parents') <> json_extract(OLD.payload, '$.parents') BEGIN
      DELETE FROM node_edges WHERE project_id=OLD.project_id AND child_id=OLD.id;
      INSERT INTO node_edges SELECT NEW.project_id, NEW.id, value FROM json_each(NEW.payload, '$.parents');
    END`,
    `CREATE TABLE now_items (
      run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
      version INTEGER NOT NULL, submitted_by_actor_id TEXT NOT NULL REFERENCES actors(id),
      state TEXT NOT NULL CHECK(state IN ('active','finished','dismissed','replaced')),
      payload TEXT, slug TEXT GENERATED ALWAYS AS (json_extract(payload,'$.slug')) STORED,
      lane_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.laneId')) STORED,
      CHECK((state='active') = (payload IS NOT NULL)), UNIQUE(project_id, slug),
      FOREIGN KEY(project_id, lane_id) REFERENCES lanes(project_id, id)
    ) STRICT`,
    `CREATE INDEX active_runs ON now_items(project_id, lane_id) WHERE state='active'`,
    `CREATE TABLE import_ids (
      project_id TEXT NOT NULL REFERENCES projects(id), source_project TEXT NOT NULL, kind TEXT NOT NULL,
      source_id TEXT NOT NULL, local_id TEXT NOT NULL, PRIMARY KEY(project_id, source_project, kind, source_id)
    ) STRICT`,
    // A replacement removes the visible roster and graph, not the evidence
    // that a particular record was actually submitted here. Never store text
    // or credentials in tombstones. NOW has its own generation tombstones.
    `CREATE TABLE retired_records (
      project_id TEXT NOT NULL REFERENCES projects(id), kind TEXT NOT NULL, record_id TEXT NOT NULL,
      actor_id TEXT NOT NULL REFERENCES actors(id), version INTEGER,
      PRIMARY KEY(project_id, kind, record_id)
    ) STRICT`,
    `CREATE TRIGGER retire_lane AFTER DELETE ON lanes BEGIN
      INSERT INTO retired_records VALUES(OLD.project_id,'lane',OLD.id,OLD.submitted_by_actor_id,OLD.version)
        ON CONFLICT(project_id,kind,record_id) DO UPDATE SET version=excluded.version;
    END`,
    `CREATE TRIGGER retire_node AFTER DELETE ON nodes BEGIN
      INSERT INTO retired_records VALUES(OLD.project_id,'node',OLD.id,OLD.submitted_by_actor_id,OLD.version)
        ON CONFLICT(project_id,kind,record_id) DO UPDATE SET version=excluded.version;
    END`,
    `CREATE TRIGGER retire_credit AFTER DELETE ON project_authors BEGIN
      INSERT OR IGNORE INTO retired_records VALUES(OLD.project_id,'actor',OLD.actor_id,OLD.actor_id,NULL);
    END`,
    `CREATE TABLE board_requests (
      principal_key TEXT NOT NULL, project_id TEXT NOT NULL, operation TEXT NOT NULL, idem_key TEXT NOT NULL,
      request_hash TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(principal_key, project_id, operation, idem_key)
    ) STRICT`,
];

export function createTables(db: DatabaseSync, fresh = true) {
  ensureObjects(db, fresh, declarations);
}

// A deferred read transaction pins the same WAL snapshot across all projections,
// without reserving the writer slot for board polling, exports or previews.
export function consistentRead<T>(db: DatabaseSync, read: () => T): T {
  db.exec('BEGIN');
  try {
    const value = read();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function conflict(issue: string): never {
  fail(409, issue, [issue]);
}

export function nextVersion(current: number) {
  if (current >= Number.MAX_SAFE_INTEGER - 1) conflict('Version limit reached');
  return current + 1;
}

type Row = Record<string, unknown>;
function toProject(row: Row): Project {
  return {
    id: String(row.id), slug: String(row.slug), name: String(row.name), description: String(row.description),
    statusLabels: JSON.parse(String(row.status_labels)), archived: Boolean(row.archived),
    version: Number(row.version), boardVersion: Number(row.board_version), updatedAt: Number(row.updated_at),
  };
}

export function projects(db: DatabaseSync, archived: boolean, scope: string[] | null) {
  return db.prepare(`SELECT * FROM projects WHERE (? OR archived=0)
    AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY slug`)
    .all(Number(archived), scope === null ? null : 1, JSON.stringify(scope)).map(toProject);
}

export function getProject(db: DatabaseSync, pid: string): Project {
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(pid);
  if (!row) fail(404, 'Project not found');
  return toProject(row);
}

export function accessible(services: Services, p: Principal, pid: string, allowArchived = false): Project {
  if (p.projects !== null && !p.projects.includes(pid)) fail(403, 'Project outside authorized scope');
  const project = getProject(services.db, pid);
  if (project.archived && !allowArchived) fail(404, 'Project not found');
  return project;
}

export function saveProject(db: DatabaseSync, p: Project) {
  if (db.prepare('SELECT 1 FROM projects WHERE slug=? AND id<>?').get(p.slug, p.id)) {
    conflict(`Project slug already exists: ${p.slug}`);
  }
  db.prepare(`INSERT INTO projects(id,slug,name,description,status_labels,archived,version,board_version,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET slug=excluded.slug,name=excluded.name,
    description=excluded.description,status_labels=excluded.status_labels,archived=excluded.archived,
    version=excluded.version,board_version=excluded.board_version,updated_at=excluded.updated_at`)
    .run(p.id, p.slug, p.name, p.description, JSON.stringify(p.statusLabels), Number(p.archived),
      p.version, p.boardVersion, p.updatedAt);
}

export function actorFrom(row: Row): Actor {
  return {
    id: String(row.id), slug: String(row.slug), name: String(row.name), color: String(row.color),
    icon: row.icon as Actor['icon'], origin: row.origin as Actor['origin'], revoked: Boolean(row.revoked),
  };
}

export function saveHistorical(db: DatabaseSync, actors: Actor[]) {
  if (!actors.length) return;
  const insert = db.prepare(`INSERT INTO actors(id,slug,name,color,icon,origin,revoked) VALUES(?,?,?,?,?,'snapshot',?)`);
  for (const a of actors) insert.run(a.id, a.slug, a.name, a.color, a.icon, Number(a.revoked));
}

// Historical attribution never grants access. Dynamic access alone also
// doesn't make somebody an author or a candidate for third-party attribution.
export function rememberActors(db: DatabaseSync, pid: string, ids: string[]) {
  if (!ids.length) return;
  db.prepare(`INSERT OR IGNORE INTO project_authors(project_id,actor_id) SELECT ?,value FROM json_each(?)`)
    .run(pid, JSON.stringify(ids));
}

export function attribute(db: DatabaseSync, pid: string, owner: string, ids: string[] = []) {
  if (ids.length) {
    const invalid = db.prepare(`SELECT value FROM json_each(?) WHERE value<>? AND value<>'admin'
      AND value NOT IN (SELECT actor_id FROM project_authors WHERE project_id=?)
      AND value NOT IN (SELECT actor_id FROM actor_projects WHERE project_id=?) LIMIT 1`)
      .get(JSON.stringify(ids), owner, pid, pid);
    if (invalid) conflict(`Actor not in this project: ${invalid.value}`);
  }
  rememberActors(db, pid, [owner, ...ids]);
}

function records(db: DatabaseSync, pid: string) {
  return {
    lanes: db.prepare('SELECT payload FROM lanes WHERE project_id=? ORDER BY slug').all(pid).map(decode<Lane>),
    nodes: db.prepare('SELECT payload FROM nodes WHERE project_id=? ORDER BY slug').all(pid).map(decode<WallNode>),
    now: db.prepare("SELECT payload FROM now_items WHERE project_id=? AND state='active' ORDER BY slug")
      .all(pid).map(decode<NowItem>),
  };
}

export function snapshot(db: DatabaseSync, project: Project): Snapshot {
  const actors = db.prepare(`SELECT a.id,a.slug,a.name,a.color,a.icon,a.origin,a.revoked FROM actors a
    JOIN project_authors pa ON pa.actor_id=a.id WHERE pa.project_id=? ORDER BY a.id`).all(project.id).map(actorFrom);
  return { schema: 'braidwall.snapshot/v1', project, actors, ...records(db, project.id) };
}

// Keep every author; only fill spare slots with explicit members and admin.
// Apply any observation filter *after* truncation so displacement is visible.
export function boardActors(db: DatabaseSync, pid: string, observe?: string) {
  return db.prepare(`WITH roster AS (
      SELECT actor_id, 0 AS tier FROM project_authors WHERE project_id=?
      UNION ALL
      SELECT actor_id, 1 FROM (SELECT actor_id FROM actor_projects WHERE project_id=? UNION SELECT 'admin')
      WHERE actor_id NOT IN (SELECT actor_id FROM project_authors WHERE project_id=?)
      ORDER BY tier,actor_id LIMIT 4096
    )
    SELECT a.id,a.slug,a.name,a.color,a.icon,a.origin,a.revoked FROM roster r JOIN actors a ON a.id=r.actor_id
    WHERE ? IS NULL OR a.id IN (SELECT value FROM json_each(?)) ORDER BY r.tier,a.id`)
    .all(pid, pid, pid, observe ?? null, observe ?? null).map(actorFrom);
}

export function board(db: DatabaseSync, project: Project): Board {
  return { project, actors: boardActors(db, project.id), ...records(db, project.id), serverTime: Date.now() };
}

export function boardSummary(db: DatabaseSync, { id, slug, name, boardVersion }: Project, match?: string, target?: string) {
  const args = [id];
  if (match !== undefined) args.push(match);
  if (target !== undefined) args.push(target);
  const filters = (key: 'id' | 'run_id') =>
    (match === undefined ? '' : ' AND slug=?') + (target === undefined ? '' : ` AND ${key}=?`);
  const fields = `slug,json_extract(payload,'$.title') AS title,version,lane_id AS laneId,submitted_by_actor_id AS submittedBy`;
  // A targeted readback verifies a promotion without fetching the full board or its code links.
  const milestone = match !== undefined || target !== undefined
    ? `,json_extract(payload,'$.status') AS status,json_extract(payload,'$.date') AS date` : '';
  return {
    project: { id, slug, name, boardVersion },
    lanes: db.prepare(`SELECT id,json_extract(payload,'$.name') AS name FROM lanes WHERE project_id=? ORDER BY slug`).all(id),
    now: db.prepare(`SELECT run_id AS runId,${fields} FROM now_items
      WHERE project_id=? AND state='active'${filters('run_id')} ORDER BY slug`).all(...args),
    nodes: db.prepare(`SELECT id,${fields}${milestone} FROM nodes WHERE project_id=?${filters('id')}
      ORDER BY json_extract(payload,'$.date') DESC,rowid DESC LIMIT 10`).all(...args),
  };
}

function decode<T>(row: Row): T {
  return JSON.parse(String(row.payload));
}

type Entities = { lanes: Lane; nodes: WallNode };
export function findEntity<K extends keyof Entities>(db: DatabaseSync, pid: string, table: K, field: 'id' | 'slug', value: string): Entities[K] | undefined {
  const row = db.prepare(`SELECT payload FROM ${table} WHERE project_id=? AND ${field}=?`).get(pid, value);
  return row && decode<Entities[K]>(row);
}

export function getEntity<K extends keyof Entities>(db: DatabaseSync, pid: string, table: K, entityId: string): Entities[K] {
  return findEntity(db, pid, table, 'id', entityId) ?? fail(404, 'Record not found');
}

export function ensureSlug(db: DatabaseSync, pid: string, table: 'lanes' | 'nodes' | 'now_items', slug: string, except = '') {
  const key = table === 'now_items' ? 'run_id' : 'id';
  if (db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND slug=? AND ${key}<>?`).get(pid, slug, except)) {
    conflict(`${table} slug already exists: ${slug}`);
  }
}

export function ensureLane(db: DatabaseSync, pid: string, laneId: string | null) {
  if (laneId !== null && !db.prepare('SELECT 1 FROM lanes WHERE project_id=? AND id=?').get(pid, laneId)) {
    conflict(`Lane not in this project: ${laneId}`);
  }
}

export function childrenOf(db: DatabaseSync, pid: string, parentId: string) {
  return db.prepare(`SELECT n.payload FROM node_edges e JOIN nodes n ON n.project_id=e.project_id AND n.id=e.child_id
    WHERE e.project_id=? AND e.parent_id=?`).all(pid, parentId).map(decode<WallNode>);
}

export function saveEntities(db: DatabaseSync, pid: string, table: 'lanes' | 'nodes', items: (Lane | WallNode)[]) {
  if (!items.length) return;
  const save = db.prepare(`INSERT INTO ${table}(project_id,payload) VALUES(?,?)
    ON CONFLICT(project_id,id) DO UPDATE SET payload=excluded.payload`);
  for (const item of items) save.run(pid, JSON.stringify(item));
}

export function activeRun(db: DatabaseSync, pid: string, runId: string): NowItem {
  const row = db.prepare('SELECT payload FROM now_items WHERE project_id=? AND run_id=?').get(pid, runId);
  if (!row) fail(404, 'Run not found');
  if (row.payload === null) conflict(`Run already closed: ${runId}`);
  return decode<NowItem>(row);
}

export function saveRuns(db: DatabaseSync, pid: string, items: NowItem[]) {
  if (!items.length) return;
  const save = db.prepare(`INSERT INTO now_items(run_id,project_id,version,submitted_by_actor_id,state,payload)
    VALUES(?,?,?,?,'active',?) ON CONFLICT(run_id) DO UPDATE SET version=excluded.version,payload=excluded.payload
    WHERE now_items.project_id=excluded.project_id AND now_items.state='active'
      AND now_items.submitted_by_actor_id=excluded.submitted_by_actor_id`);
  for (const item of items) {
    const result = save.run(item.runId, pid, item.version, item.submittedBy, JSON.stringify(item));
    if (!result.changes) conflict(`Run already used: ${item.runId}`);
  }
}

export function closeRun(db: DatabaseSync, pid: string, run: NowItem, state: 'finished' | 'dismissed') {
  db.prepare('UPDATE now_items SET state=?,version=?,payload=NULL WHERE project_id=? AND run_id=?')
    .run(state, nextVersion(run.version), pid, run.runId);
}

// Stored payloads and preview have the same budget. The remaining MiB covers
// metadata, separators, the request envelope and growth of revision counters
// (at most 15 extra digits per record). Content is charged at a one-digit version.
export const snapshotBudget = maxJsonBytes - 1024 * 1024;
export const actorBudget = 1024;

export function checkCapacity(db: DatabaseSync, pid: string) {
  const rows = db.prepare(`SELECT 'lanes' AS kind, count(*) AS n, sum(octet_length(payload)-length(version)+1) AS bytes
      FROM lanes WHERE project_id=?
    UNION ALL SELECT 'nodes',count(*),sum(octet_length(payload)-length(version)+1) FROM nodes WHERE project_id=?
    UNION ALL SELECT 'now',count(*),sum(octet_length(payload)-length(version)+1) FROM now_items WHERE project_id=? AND state='active'
    UNION ALL SELECT 'actors',count(*),count(*)*? FROM project_authors WHERE project_id=?`).all(pid, pid, pid, actorBudget, pid);
  const max = { lanes: 256, nodes: 5000, now: 512, actors: 4096 };
  let total = 0;
  for (const row of rows) {
    if (Number(row.n) > max[row.kind as keyof typeof max]) conflict(`${row.kind} limit exceeded`);
    total += Number(row.bytes);
  }
  if (total > snapshotBudget) conflict('Project snapshot size limit exceeded');
}
