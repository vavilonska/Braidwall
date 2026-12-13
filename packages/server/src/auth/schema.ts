import type { DatabaseSync } from 'node:sqlite';

// v1 left SQLite's application-managed user_version at zero.
const schemaVersion = 1;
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

// table_info reports columns in declaration order but omits CHECK, UNIQUE and
// foreign keys. Match the complete known STRICT declarations, not a CHECK
// substring that could occur inside a comment or a weaker expression.
function normalized(sql: string) {
  return sql.toLowerCase().replace(/\s+/g, '').replace('check(profile_version>=1)', 'check(profile_version>0)');
}

function ensureTable(db: DatabaseSync, { name, columns, additions = {} }: Table, fresh: boolean, version: number) {
  const planned = Object.keys(additions);
  const present = fresh ? planned : db.prepare(`PRAGMA table_info(${name})`).all().map(row => String(row.name))
    .filter(column => Object.hasOwn(additions, column));
  const extra = present.map(column => `${column} ${additions[column]}`);
  const expected = `CREATE TABLE ${name}(${[columns, ...extra].join(', ')}) STRICT`;
  if (fresh) {
    db.exec(expected);
    return;
  }
  const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name)?.sql;
  if (typeof sql !== 'string' || normalized(sql) !== normalized(expected)) {
    throw new Error(`Incompatible authentication schema: ${name}`);
  }
  for (const column of planned) {
    if (present.includes(column)) continue;
    if (version === schemaVersion) throw new Error(`Missing column in current schema: ${name}.${column}`);
    db.exec(`ALTER TABLE ${name} ADD COLUMN ${column} ${additions[column]}`);
  }
}

// Called under the auth initializer's BEGIN IMMEDIATE, before password bootstrap.
export function initializeSchema(db: DatabaseSync): void {
  if (!db.isTransaction) throw new Error('Schema initialization requires a transaction');
  const version = db.prepare('PRAGMA user_version').get()!.user_version;
  if (version !== 0 && version !== schemaVersion) throw new Error(`Unsupported database schema version: ${version}`);
  const fresh = version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").get();
  for (const table of tables) ensureTable(db, table, fresh, version);
  if (fresh) {
    db.exec(`INSERT INTO actors(id,slug,name,color,icon,origin)
      VALUES ('admin','admin','管理员','#38bdf8','user','admin');
      CREATE INDEX actor_projects_project ON actor_projects(project_id,actor_id);
      CREATE INDEX session_expiry ON sessions(expires_at);
      CREATE INDEX session_grant ON sessions(grant_id);`);
  }
  if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') throw new Error('Database integrity check failed');
  if (db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Database foreign key check failed');
  if (!db.prepare("SELECT 1 FROM actors WHERE id='admin' AND origin='admin'").get() ||
      db.prepare(`SELECT 1 FROM actors WHERE (origin<>'actor' AND (all_projects OR can_create_projects))
        OR (all_projects AND EXISTS (SELECT 1 FROM actor_projects WHERE actor_id=actors.id))`).get() ||
      db.prepare(`SELECT 1 FROM tokens WHERE NOT json_valid(projects) OR json_type(projects)<>'array'
        OR (json_array_length(projects)=0)<>all_projects
        OR ((all_projects OR can_create_projects) AND (kind<>'join' OR max_uses IS NOT 1))`).get()) {
    throw new Error('Inconsistent authentication data');
  }
  if (version !== schemaVersion) db.exec(`PRAGMA user_version=${schemaVersion}`);
}
