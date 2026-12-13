import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { boardSchema, type Identity, type Lane, type ManagedActor, type WallNode } from '@braidwall/shared';
import { createApp } from '../src/app.ts';
import { connect } from '../src/connection.ts';
import type { Config } from '../src/core.ts';
import { createTables } from '../src/domain/store.ts';

function configFor(t: TestContext): Config {
  const dataDir = mkdtempSync(join(tmpdir(), 'bw-migration-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 }));
  return { dataDir, host: '127.0.0.1', publicUrl: 'https://board.invalid', port: 443, trustProxy: false, open: false };
}

function onDisk<T>(config: Config, use: (db: DatabaseSync) => T) {
  const db = connect(config.dataDir);
  try {
    return use(db);
  } finally {
    db.close();
  }
}

function restart(config: Config) {
  const { db, hub } = createApp(config);
  hub.close();
  db.close();
}

// Frozen v1 auth DDL (36f4059). The board schema is unchanged in v1.1.
function createV1(db: DatabaseSync) {
  db.exec(`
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
  `);
  createTables(db);
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

test('v1 migration rolls back on a dangling FK, then preserves live identities, graph and receipts across restarts', async t => {
  const config = configFor(t);
  config.adminPassword = secret();
  const rotated = secret();
  const salt = secret();
  const hash = scryptSync(rotated, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const actorToken = `bw_act_${secret()}`;
  const key = `bw_key_${secret()}`;
  const invite = `bw_join_${secret()}`;
  const revoked = `bw_join_${secret()}`;
  const cookie = secret();
  const actorId = randomUUID();
  const pid = randomUUID();
  const idem = randomUUID();
  const body = { name: 'History', slug: 'history' };
  const lane: Lane = { ...body, id: randomUUID(), version: 1, submittedBy: actorId,
    description: '', status: 'active', icon: 'layers', color: '#123456' };
  const root: WallNode = {
    id: randomUUID(), version: 1, submittedBy: actorId, slug: 'a', title: 'Root', laneId: lane.id,
    date: '2026-01-01', status: 'done', actors: [actorId], parents: [], durationMs: null,
    summary: '', why: '', conclusion: '', nextStep: '', artifacts: [],
  };
  const child = { ...root, id: randomUUID(), slug: 'b', title: 'Child', parents: [root.id] };
  const expires = Date.now() + 86_400_000;
  onDisk(config, db => {
    createV1(db);
    db.prepare("INSERT INTO passwords VALUES('admin',?,?)").run(salt, hash);
    db.prepare("INSERT INTO actors VALUES(?,'legacy','Legacy','#123456','bot','actor',0)").run(actorId);
    db.prepare('INSERT INTO actor_secrets VALUES(?,?)').run(actorId, digest(actorToken));
    db.prepare("INSERT INTO projects VALUES(?,'history','History','v1','{}',0,3,17,1234)").run(pid);
    db.prepare('INSERT INTO actor_projects VALUES(?,?)').run(actorId, pid);
    db.prepare('INSERT INTO project_authors VALUES(?,?)').run(pid, actorId);
    db.prepare('INSERT INTO lanes(project_id,payload) VALUES(?,?)').run(pid, JSON.stringify(lane));
    const node = db.prepare('INSERT INTO nodes(project_id,payload) VALUES(?,?)');
    for (const item of [root, child]) node.run(pid, JSON.stringify(item));
    const projects = JSON.stringify([pid]);
    const grant = db.prepare('INSERT INTO tokens VALUES(?,?,?,?,?,?,?,?)');
    grant.run('invite', 'join', digest(invite), projects, expires, 2, 1, 0);
    grant.run('revoked', 'join', digest(revoked), projects, expires, 1, 0, 1);
    grant.run('key', 'write_key', digest(key), projects, expires, null, 0, 0);
    grant.run('ticket', 'tv', digest(`bw_tv_${secret()}`), projects, expires, 1, 1, 0);
    db.prepare("INSERT INTO sessions VALUES(?,'tv_session','ticket',?)").run(digest(cookie), expires);
    // These keys are already in the v1 canonical order, including body fields.
    const fingerprint = digest(JSON.stringify({ body, displayName: null, params: { pid } }));
    db.prepare("INSERT INTO board_requests VALUES(?,?,'lane.create',?,?,?)")
      .run(`actor:${actorId}`, pid, idem, fingerprint, JSON.stringify(lane));
    db.exec(`PRAGMA foreign_keys=OFF;
      INSERT INTO actor_projects VALUES('orphan','missing');
      PRAGMA foreign_keys=ON;`);
  });

  assert.throws(() => restart(config), /foreign key/i);
  onDisk(config, db => {
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 0);
    for (const table of ['actors', 'tokens']) {
      const names = db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
      assert.ok(!names.some(name => ['all_projects', 'can_create_projects', 'profile_version'].includes(String(name))));
    }
    assert.equal(db.prepare("DELETE FROM actor_projects WHERE actor_id='orphan'").run().changes, 1);
  });

  const actor = { Authorization: `Bearer ${actorToken}` };
  for (const pass of [1, 2]) {
    const { app, db, hub } = createApp(config);
    try {
      const request = (path: string, headers: Record<string, string>, data?: unknown) => app.request(
        `${config.publicUrl}/api/v1${path}`, {
          method: data ? 'POST' : 'GET', headers: { Origin: config.publicUrl, 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify(data),
        });
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1);
      assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
      assert.ok(db.prepare("SELECT 1 FROM passwords WHERE role='admin' AND salt=? AND hash=?").get(salt, hash));
      assert.ok(db.prepare('SELECT 1 FROM project_authors WHERE project_id=? AND actor_id=?').get(pid, actorId));
      assert.ok(db.prepare('SELECT 1 FROM node_edges WHERE project_id=? AND child_id=? AND parent_id=?').get(pid, child.id, root.id));
      assert.equal(db.prepare('SELECT 1 FROM tokens WHERE all_projects OR can_create_projects').get(), undefined);
      assert.equal(db.prepare("SELECT uses_count FROM tokens WHERE id='invite'").get()!.uses_count, pass);
      assert.equal(db.prepare('SELECT profile_version FROM actors WHERE id=?').get(actorId)!.profile_version, pass);
      const identity = await (await request('/whoami', actor)).json() as Identity;
      assert.equal(identity.actor?.id, actorId);
      assert.deepEqual(identity.projects, [pid]);
      assert.equal(identity.allProjects, false);
      assert.equal(identity.canCreateProjects, pass === 2);
      const tv = await (await request('/whoami', { Cookie: `bw_session=${cookie}` })).json() as Identity;
      assert.equal(tv.role, 'tv_session');
      assert.deepEqual(tv.projects, [pid]);
      const alias = await (await request('/whoami', { Authorization: `Bearer ${key}`, 'X-Braidwall-Actor': 'guest' })).json() as Identity;
      assert.equal(alias.role, 'write_key');
      assert.deepEqual(alias.projects, [pid]);
      const replay = await request(`/projects/${pid}/lanes`, { ...actor, 'Idempotency-Key': idem }, body);
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), lane);
      const board = boardSchema.parse(await (await request(`/projects/${pid}/board`, actor)).json());
      assert.equal(board.project.version, 3);
      assert.equal(board.project.boardVersion, pass === 1 ? 17 : 18);
      assert.deepEqual(board.lanes, [lane]);
      assert.deepEqual(board.nodes, [root, child]);
      const enroll = (token: string, slug: string) => request('/auth/enroll', {}, { token, slug, name: slug });
      assert.equal((await enroll(revoked, 'invalid')).status, 401);
      if (pass === 1) {
        assert.equal((await request('/auth/login', {}, { role: 'admin', password: config.adminPassword })).status, 401);
        const login = await request('/auth/login', {}, { role: 'admin', password: rotated });
        assert.equal(login.status, 200);
        const admin = await login.json() as Identity;
        const patch = await app.request(`${config.publicUrl}/api/v1/actors/${actorId}`, {
          method: 'PATCH',
          headers: {
            Origin: config.publicUrl, 'Content-Type': 'application/json',
            Cookie: login.headers.get('set-cookie')!.split(';')[0], 'X-Braidwall-CSRF': admin.csrf!,
          },
          body: JSON.stringify({ expectedVersion: 1, canCreateProjects: true }),
        });
        assert.equal(patch.status, 200);
        const updated = await patch.json() as ManagedActor;
        assert.equal(updated.id, actorId);
        assert.equal(updated.profileVersion, 2);
        assert.equal(updated.canCreateProjects, true);
        assert.equal((await enroll(invite, 'last')).status, 200);
      } else {
        assert.equal((await enroll(invite, 'exhausted')).status, 401);
      }
    } finally {
      hub.close();
      db.close();
    }
  }
});

test('fresh and partially upgraded stores enforce binary permissions and positive profile versions', t => {
  for (const partial of [false, true]) {
    const config = configFor(t);
    if (partial) onDisk(config, db => {
      createV1(db);
      db.exec(`ALTER TABLE actors ADD COLUMN profile_version INTEGER NOT NULL DEFAULT 1 CHECK(profile_version >= 1);
        ALTER TABLE tokens ADD COLUMN can_create_projects INTEGER NOT NULL DEFAULT 0 CHECK(can_create_projects IN (0, 1));`);
    });
    restart(config);
    restart(config);
    onDisk(config, db => {
      assert.ok(db.prepare("SELECT 1 FROM actors WHERE id='admin' AND profile_version=1 AND all_projects=0 AND can_create_projects=0").get());
      db.prepare(`INSERT INTO tokens(id,kind,digest,projects,expires_at,max_uses)
        VALUES('test','join',?,'[]',0,1)`).run(digest(secret()));
      for (const table of ['actors', 'tokens']) {
        for (const column of ['all_projects', 'can_create_projects']) {
          assert.throws(() => db.exec(`UPDATE ${table} SET ${column}=2`), /CHECK/);
          assert.throws(() => db.exec(`UPDATE ${table} SET ${column}=NULL`), /NOT NULL/);
        }
      }
      assert.throws(() => db.exec('UPDATE actors SET profile_version=0'), /CHECK/);
    });
  }
});

test('startup rejects incompatible versions, columns and integrity violations without stamping a migration', t => {
  for (const change of [
    'PRAGMA user_version=2',
    'PRAGMA user_version=1',
    'ALTER TABLE tokens ADD COLUMN all_projects TEXT NOT NULL DEFAULT 0 CHECK(all_projects IN (0,1))',
    'ALTER TABLE tokens ADD COLUMN all_projects INTEGER DEFAULT 0 CHECK(all_projects IN (0,1))',
    'ALTER TABLE tokens ADD COLUMN all_projects INTEGER NOT NULL DEFAULT 1 CHECK(all_projects IN (0,1))',
    'ALTER TABLE tokens ADD COLUMN all_projects INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE actors ADD COLUMN profile_version INTEGER NOT NULL DEFAULT 1 CHECK(profile_version>=0)',
    `PRAGMA ignore_check_constraints=ON;
      INSERT INTO projects VALUES('p','p','P','','{}',0,1,1,1234);
      INSERT INTO now_items(run_id,project_id,version,submitted_by_actor_id,state) VALUES('run','p',1,'admin','active');`,
  ]) {
    const config = configFor(t);
    const before = onDisk(config, db => {
      createV1(db);
      db.exec(change);
      return db.prepare('PRAGMA user_version').get()!.user_version;
    });
    assert.throws(() => restart(config), change);
    onDisk(config, db => {
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, before);
      assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('actors') WHERE name='all_projects'").get(), undefined);
    });
  }
});
