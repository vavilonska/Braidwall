-- Board DDL shared by v1 and v1.1, frozen separately from production initialization.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT NOT NULL,
  status_labels TEXT NOT NULL, archived INTEGER NOT NULL, version INTEGER NOT NULL,
  board_version INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS project_authors (
  project_id TEXT NOT NULL REFERENCES projects(id), actor_id TEXT NOT NULL REFERENCES actors(id),
  PRIMARY KEY(project_id, actor_id)
) STRICT;
CREATE TABLE IF NOT EXISTS lanes (
  project_id TEXT NOT NULL REFERENCES projects(id), payload TEXT NOT NULL,
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) STORED NOT NULL,
  slug TEXT GENERATED ALWAYS AS (json_extract(payload,'$.slug')) STORED NOT NULL,
  version INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.version')) STORED NOT NULL,
  submitted_by_actor_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.submittedBy')) STORED NOT NULL REFERENCES actors(id),
  UNIQUE(project_id, id), UNIQUE(project_id, slug)
) STRICT;
CREATE TABLE IF NOT EXISTS nodes (
  project_id TEXT NOT NULL REFERENCES projects(id), payload TEXT NOT NULL,
  id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.id')) STORED NOT NULL,
  slug TEXT GENERATED ALWAYS AS (json_extract(payload,'$.slug')) STORED NOT NULL,
  version INTEGER GENERATED ALWAYS AS (json_extract(payload,'$.version')) STORED NOT NULL,
  submitted_by_actor_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.submittedBy')) STORED NOT NULL REFERENCES actors(id),
  lane_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.laneId')) STORED NOT NULL,
  UNIQUE(project_id, id), UNIQUE(project_id, slug),
  FOREIGN KEY(project_id, lane_id) REFERENCES lanes(project_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS nodes_lane ON nodes(project_id, lane_id);
CREATE TABLE IF NOT EXISTS node_edges (
  project_id TEXT NOT NULL, child_id TEXT NOT NULL, parent_id TEXT NOT NULL,
  PRIMARY KEY(project_id, child_id, parent_id),
  FOREIGN KEY(project_id, child_id) REFERENCES nodes(project_id, id) ON DELETE CASCADE,
  FOREIGN KEY(project_id, parent_id) REFERENCES nodes(project_id, id) DEFERRABLE INITIALLY DEFERRED
) STRICT;
CREATE INDEX IF NOT EXISTS edge_children ON node_edges(project_id, parent_id);
CREATE TRIGGER IF NOT EXISTS index_parents AFTER INSERT ON nodes BEGIN
  INSERT INTO node_edges SELECT NEW.project_id, NEW.id, value FROM json_each(NEW.payload, '$.parents');
END;
CREATE TRIGGER IF NOT EXISTS reindex_parents AFTER UPDATE OF payload ON nodes
WHEN json_extract(NEW.payload, '$.parents') <> json_extract(OLD.payload, '$.parents') BEGIN
  DELETE FROM node_edges WHERE project_id=OLD.project_id AND child_id=OLD.id;
  INSERT INTO node_edges SELECT NEW.project_id, NEW.id, value FROM json_each(NEW.payload, '$.parents');
END;
CREATE TABLE IF NOT EXISTS now_items (
  run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  version INTEGER NOT NULL, submitted_by_actor_id TEXT NOT NULL REFERENCES actors(id),
  state TEXT NOT NULL CHECK(state IN ('active','finished','dismissed','replaced')),
  payload TEXT, slug TEXT GENERATED ALWAYS AS (json_extract(payload,'$.slug')) STORED,
  lane_id TEXT GENERATED ALWAYS AS (json_extract(payload,'$.laneId')) STORED,
  CHECK((state='active') = (payload IS NOT NULL)), UNIQUE(project_id, slug),
  FOREIGN KEY(project_id, lane_id) REFERENCES lanes(project_id, id)
) STRICT;
CREATE INDEX IF NOT EXISTS active_runs ON now_items(project_id, lane_id) WHERE state='active';
CREATE TABLE IF NOT EXISTS import_ids (
  project_id TEXT NOT NULL REFERENCES projects(id), source_project TEXT NOT NULL, kind TEXT NOT NULL,
  source_id TEXT NOT NULL, local_id TEXT NOT NULL, PRIMARY KEY(project_id, source_project, kind, source_id)
) STRICT;
CREATE TABLE IF NOT EXISTS retired_records (
  project_id TEXT NOT NULL REFERENCES projects(id), kind TEXT NOT NULL, record_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES actors(id), version INTEGER,
  PRIMARY KEY(project_id, kind, record_id)
) STRICT;
CREATE TRIGGER IF NOT EXISTS retire_lane AFTER DELETE ON lanes BEGIN
  INSERT INTO retired_records VALUES(OLD.project_id,'lane',OLD.id,OLD.submitted_by_actor_id,OLD.version)
    ON CONFLICT(project_id,kind,record_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER IF NOT EXISTS retire_node AFTER DELETE ON nodes BEGIN
  INSERT INTO retired_records VALUES(OLD.project_id,'node',OLD.id,OLD.submitted_by_actor_id,OLD.version)
    ON CONFLICT(project_id,kind,record_id) DO UPDATE SET version=excluded.version;
END;
CREATE TRIGGER IF NOT EXISTS retire_credit AFTER DELETE ON project_authors BEGIN
  INSERT OR IGNORE INTO retired_records VALUES(OLD.project_id,'actor',OLD.actor_id,OLD.actor_id,NULL);
END;
CREATE TABLE IF NOT EXISTS board_requests (
  principal_key TEXT NOT NULL, project_id TEXT NOT NULL, operation TEXT NOT NULL, idem_key TEXT NOT NULL,
  request_hash TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY(principal_key, project_id, operation, idem_key)
) STRICT;
