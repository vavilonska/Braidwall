-- v1 (36f4059) left user_version at SQLite's default, zero.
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
