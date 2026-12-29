import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../core.ts';
import { initializeActivity, validateActivity } from '../activity.ts';
import { initializeCode } from '../domain/code.ts';
import { createTables } from '../domain/store.ts';
import { ensureObjects } from '../schema.ts';
import { bootstrapPasswords } from './crypto.ts';
import { initializeRequests, validateRequests, validProjects } from './request-schema.ts';

// v1 left SQLite's application-managed user_version at zero.
const schemaVersion = 6;
const permissions = {
  all_projects: 'INTEGER NOT NULL DEFAULT 0 CHECK(all_projects IN (0,1))',
  can_create_projects: 'INTEGER NOT NULL DEFAULT 0 CHECK(can_create_projects IN (0,1))',
};
type Table = { name: string; columns: string; additions?: Record<string, string> };
const tables: Table[] = [
  {
    name: 'actors',
    columns: `id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL,
      icon TEXT NOT NULL, origin TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0`,
    additions: { ...permissions, profile_version: 'INTEGER NOT NULL DEFAULT 1 CHECK(profile_version > 0)' },
  },
  {
    name: 'actor_secrets',
    columns: 'actor_id TEXT PRIMARY KEY REFERENCES actors(id), digest TEXT UNIQUE NOT NULL',
  },
  {
    name: 'actor_projects',
    columns: `actor_id TEXT NOT NULL REFERENCES actors(id), project_id TEXT NOT NULL REFERENCES projects(id),
      PRIMARY KEY (actor_id, project_id)`,
  },
  { name: 'passwords', columns: 'role TEXT PRIMARY KEY, salt TEXT NOT NULL, hash BLOB NOT NULL' },
  {
    name: 'tokens',
    columns: `id TEXT PRIMARY KEY, kind TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, projects TEXT NOT NULL,
      expires_at INTEGER NOT NULL, max_uses INTEGER, uses_count INTEGER NOT NULL DEFAULT 0,
      revoked INTEGER NOT NULL DEFAULT 0`,
    additions: permissions,
  },
  {
    name: 'sessions',
    columns: `id TEXT PRIMARY KEY, role TEXT NOT NULL, grant_id TEXT REFERENCES tokens(id), expires_at INTEGER NOT NULL`,
  },
];

const indexes = [
  'CREATE INDEX actor_projects_project ON actor_projects(project_id,actor_id)',
  'CREATE INDEX session_expiry ON sessions(expires_at)',
  'CREATE INDEX session_grant ON sessions(grant_id)',
];

const accessTable = `CREATE TABLE site_access(
  id INTEGER PRIMARY KEY CHECK(id=1),
  mode TEXT NOT NULL CHECK(mode IN ('protected','open')),
  viewer_enabled INTEGER NOT NULL CHECK(viewer_enabled IN (0,1)),
  managed INTEGER NOT NULL CHECK(managed IN (0,1)),
  version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740990)
) STRICT`;

// Until an administrator saves the policy, a temporary open-mode preview
// must end when the environment changes. A saved policy owns both switches.
function initializeAccess(db: DatabaseSync, config: Config, create: boolean, hadViewer: boolean) {
  const mode = config.open ? 'open' : 'protected';
  const configured = Boolean(db.prepare("SELECT 1 FROM passwords WHERE role='viewer'").get());
  if (create) {
    db.prepare('INSERT INTO site_access VALUES(1,?,?,0,1)').run(mode, Number(configured));
    return;
  }
  const row = db.prepare('SELECT mode,viewer_enabled,managed FROM site_access WHERE id=1').get();
  if (!row || ((!row.managed || row.viewer_enabled) && Boolean(row.viewer_enabled) !== hadViewer)) {
    throw new Error('Inconsistent site access policy');
  }
  if (hadViewer !== configured || (!row.managed && row.mode !== mode)) {
    db.prepare('UPDATE site_access SET mode=?,viewer_enabled=?,version=version+1 WHERE id=1')
      .run(row.managed ? row.mode : mode, row.managed ? row.viewer_enabled : Number(configured));
  }
}

// Only v3 had repository ACLs. Verify the original declarations before dropping either table.
const legacyCodeAccess = [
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
];

function ensureTable(db: DatabaseSync, { name, columns, additions = {} }: Table, fresh: boolean, version: number) {
  const planned = Object.keys(additions);
  const present = fresh ? planned : db.prepare(`PRAGMA table_info(${name})`).all().map(row => String(row.name))
    .filter(column => Object.hasOwn(additions, column));
  const extra = present.map(column => `${column} ${additions[column]}`);
  ensureObjects(db, fresh, [`CREATE TABLE ${name}(${[columns, ...extra].join(', ')}) STRICT`]);
  for (const column of planned) {
    if (present.includes(column)) continue;
    // Only v1 (user_version=0) predates these columns. A newer version without
    // every column is mislabeled, not a candidate for an automatic repair.
    if (version !== 0) throw new Error(`Missing column in current schema: ${name}.${column}`);
    db.exec(`ALTER TABLE ${name} ADD COLUMN ${column} ${additions[column]}`);
  }
}

function validateAuth(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM actors WHERE id='admin' AND slug='admin' AND origin='admin' AND revoked=0").get() ||
      db.prepare(`SELECT 1 FROM actors WHERE origin NOT IN ('admin','actor','key','snapshot')
        OR (origin='admin' AND id<>'admin') OR revoked NOT IN (0,1)
        OR (origin<>'actor' AND (all_projects OR can_create_projects
          OR EXISTS (SELECT 1 FROM actor_secrets WHERE actor_id=actors.id)))
        OR ((origin<>'actor' OR all_projects) AND EXISTS (SELECT 1 FROM actor_projects WHERE actor_id=actors.id))`).get() ||
      db.prepare('SELECT 1 FROM actor_projects GROUP BY actor_id HAVING count(*)>512').get() ||
      db.prepare(`SELECT 1 FROM tokens t WHERE kind NOT IN ('join','tv','write_key') OR revoked NOT IN (0,1)
        OR uses_count<0 OR max_uses<1 OR uses_count>max_uses
        OR (kind='tv' AND max_uses IS NOT 1) OR (kind='write_key' AND max_uses IS NOT NULL)
        OR ((all_projects OR can_create_projects) AND (kind<>'join' OR max_uses IS NOT 1))
        OR NOT json_valid(projects) OR json_type(projects)<>'array' OR json_array_length(projects)>512
        OR (json_array_length(projects)=0)<>all_projects OR NOT (${validProjects('t.projects')})`).get() ||
      db.prepare(`SELECT 1 FROM sessions s LEFT JOIN tokens t ON t.id=s.grant_id
        WHERE s.role NOT IN ('admin','viewer','tv_session') OR (s.role='tv_session')<>(s.grant_id IS NOT NULL)
          OR (s.role='viewer' AND NOT EXISTS (SELECT 1 FROM site_access WHERE viewer_enabled=1))
          OR (s.role='tv_session' AND (t.kind<>'tv' OR t.revoked))`).get()) {
    throw new Error('Inconsistent authentication data');
  }
}

// The caller holds BEGIN IMMEDIATE through the final version stamp, including
// board DDL, missing password bootstrap, and all cross-table checks.
export function initializeSchema(db: DatabaseSync, config: Config): void {
  if (!db.isTransaction) throw new Error('Schema initialization requires a transaction');
  const version = db.prepare('PRAGMA user_version').get()!.user_version;
  if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4 && version !== 5 && version !== schemaVersion) {
    throw new Error(`Unsupported database schema version: ${version}`);
  }
  const fresh = version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get();
  for (const table of tables) ensureTable(db, table, fresh, version);
  ensureObjects(db, fresh, indexes);
  createTables(db, fresh);
  if (fresh) {
    db.exec(`INSERT INTO actors(id,slug,name,color,icon,origin)
      VALUES ('admin','admin','管理员','#38bdf8','user','admin')`);
  }
  initializeRequests(db, version < 2);
  initializeCode(db, version < 3);
  ensureObjects(db, version < 3, [`CREATE INDEX nodes_recent ON nodes(project_id,json_extract(payload,'$.date'))`]);
  if (version === 3) {
    ensureObjects(db, false, legacyCodeAccess);
  } else if (db.prepare(`SELECT 1 FROM sqlite_schema
    WHERE name COLLATE NOCASE IN ('code_access','code_grants','code_grants_actor')`).get()) {
    throw new Error('Incompatible database schema: unexpected repository ACL');
  }
  ensureObjects(db, version < 5, [accessTable]);
  initializeActivity(db, version < 6);
  const hadViewer = Boolean(db.prepare("SELECT 1 FROM passwords WHERE role='viewer'").get());
  bootstrapPasswords(db, config);
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('Database integrity check failed');
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Database foreign key check failed');
  if (version === 3) db.exec('DROP TABLE code_grants; DROP TABLE code_access');
  initializeAccess(db, config, version < 5, hadViewer);
  validateAuth(db);
  validateRequests(db);
  validateActivity(db);
  if (version !== schemaVersion) db.exec(`PRAGMA user_version=${schemaVersion}`);
}
