-- Fresh v1.1 (5ec58b6), independent of the v1 upgrade path.
CREATE TABLE actors(
  id TEXT PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL, color TEXT NOT NULL,
  icon TEXT NOT NULL, origin TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0,
  all_projects INTEGER NOT NULL DEFAULT 0 CHECK(all_projects IN (0,1)),
  can_create_projects INTEGER NOT NULL DEFAULT 0 CHECK(can_create_projects IN (0,1)),
  profile_version INTEGER NOT NULL DEFAULT 1 CHECK(profile_version > 0)
) STRICT;
CREATE TABLE actor_secrets(
  actor_id TEXT PRIMARY KEY REFERENCES actors(id), digest TEXT UNIQUE NOT NULL
) STRICT;
CREATE TABLE actor_projects(
  actor_id TEXT NOT NULL REFERENCES actors(id), project_id TEXT NOT NULL REFERENCES projects(id),
  PRIMARY KEY (actor_id, project_id)
) STRICT;
CREATE TABLE passwords(role TEXT PRIMARY KEY, salt TEXT NOT NULL, hash BLOB NOT NULL) STRICT;
CREATE TABLE tokens(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, projects TEXT NOT NULL,
  expires_at INTEGER NOT NULL, max_uses INTEGER, uses_count INTEGER NOT NULL DEFAULT 0,
  revoked INTEGER NOT NULL DEFAULT 0,
  all_projects INTEGER NOT NULL DEFAULT 0 CHECK(all_projects IN (0,1)),
  can_create_projects INTEGER NOT NULL DEFAULT 0 CHECK(can_create_projects IN (0,1))
) STRICT;
CREATE TABLE sessions(
  id TEXT PRIMARY KEY, role TEXT NOT NULL, grant_id TEXT REFERENCES tokens(id), expires_at INTEGER NOT NULL
) STRICT;
INSERT INTO actors(id,slug,name,color,icon,origin)
  VALUES ('admin','admin','管理员','#38bdf8','user','admin');
CREATE INDEX actor_projects_project ON actor_projects(project_id,actor_id);
CREATE INDEX session_expiry ON sessions(expires_at);
CREATE INDEX session_grant ON sessions(grant_id);
PRAGMA user_version=1;
