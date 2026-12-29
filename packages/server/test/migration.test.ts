import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID, scryptSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { getRequestListener } from '@hono/node-server';
import { boardSchema, type Identity, type Lane, type ManagedActor, type WallNode } from '@braidwall/shared';
import { consumer } from '../../cli/test/consumer.ts';
import { createApp } from '../src/app.ts';
import { initializeRequests } from '../src/auth/request-schema.ts';
import type { Config } from '../src/core.ts';
import { initializeCode } from '../src/domain/code.ts';
import { listenHttp } from './fixture.ts';

function configFor(t: TestContext): Config {
  const dataDir = mkdtempSync(join(tmpdir(), 'bw-migration-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 }));
  return { dataDir, host: '127.0.0.1', publicUrl: 'https://board.invalid', port: 443, trustProxy: false, open: false };
}

function onDisk<T>(config: Config, use: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(join(config.dataDir, 'braidwall.sqlite'));
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;');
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

type HistoricalVersion = 0 | 1;

function historicalSchema(db: DatabaseSync, version: HistoricalVersion) {
  const auth = version === 0 ? 'auth-36f4059.sql' : 'auth-5ec58b6.sql';
  for (const file of [auth, 'board-5ec58b6.sql']) {
    db.exec(readFileSync(new URL(`./fixtures/${file}`, import.meta.url), 'utf8'));
  }
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, version);
}

// Compare actual DDL (including indexes and triggers) and every stored row, not
// just the migration stamp. WAL bookkeeping need not be byte-identical.
function snapshot(db: DatabaseSync) {
  const version = db.prepare('PRAGMA user_version').get()!.user_version;
  const schema = db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all();
  const rows = Object.fromEntries(schema.filter(row => row.type === 'table').map(({ name }) =>
    [String(name), db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()] as const));
  return { version, schema, rows };
}

function expectRollback(config: Config, cause?: RegExp) {
  const before = onDisk(config, snapshot);
  if (cause) assert.throws(() => restart(config), cause);
  else assert.throws(() => restart(config));
  assert.deepEqual(onDisk(config, snapshot), before);
}

function checkUpgrade(db: DatabaseSync) {
  assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 6);
  assert.deepEqual(db.prepare('SELECT * FROM site_access').all().map(row => ({ ...row })), [
    { id: 1, mode: 'protected', viewer_enabled: 0, managed: 0, version: 1 },
  ]);
  assert.deepEqual(db.prepare('SELECT * FROM activity_meta').all().map(row => ({ ...row })), [
    { id: 1, version: 0 },
  ]);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='activity_collectors'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='activity_instances'").get());
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('code_access','code_grants','code_grants_actor')").get(), undefined);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='code_links'").get());
  assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined);
  assert.deepEqual(db.prepare('SELECT * FROM request_window').all().map(row => ({ ...row })), [
    { id: 1, mode: 'closed', until_ms: null, version: 1 },
  ]);
  assert.equal(db.prepare('SELECT 1 FROM enrollment_requests').get(), undefined);
}

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

const rotated = secret();
const salt = secret();
const hash = scryptSync(rotated, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

function populate(db: DatabaseSync, version: HistoricalVersion) {
  historicalSchema(db, version);
  const actorToken = `bw_act_${secret()}`;
  const memberToken = `bw_act_${secret()}`;
  const memberId = randomUUID();
  const key = `bw_key_${secret()}`;
  const invite = `bw_join_${secret()}`;
  const revoked = `bw_join_${secret()}`;
  const elevated = `bw_join_${secret()}`;
  const adminCookie = secret();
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
  db.prepare("INSERT INTO passwords VALUES('admin',?,?)").run(salt, hash);
  const actor = db.prepare(`INSERT INTO actors(id,slug,name,color,icon,origin)
    VALUES(?,?,?,'#123456','bot','actor')`);
  actor.run(actorId, 'agy-gemini', 'Synthetic');
  actor.run(memberId, 'legacy', 'Legacy');
  const credential = db.prepare('INSERT INTO actor_secrets VALUES(?,?)');
  credential.run(actorId, digest(actorToken));
  credential.run(memberId, digest(memberToken));
  db.prepare("INSERT INTO projects VALUES(?,'history','History','v1','{}',0,3,17,1234)").run(pid);
  const bind = db.prepare('INSERT INTO actor_projects VALUES(?,?)');
  bind.run(memberId, pid);
  if (version === 0) bind.run(actorId, pid);
  else {
    db.prepare('UPDATE actors SET all_projects=1,can_create_projects=1,profile_version=37 WHERE id=?').run(actorId);
    db.prepare(`INSERT INTO tokens(id,kind,digest,projects,expires_at,max_uses,all_projects,can_create_projects)
      VALUES('elevated','join',?,'[]',?,1,1,1)`).run(digest(elevated), expires);
  }
  db.prepare('INSERT INTO project_authors VALUES(?,?)').run(pid, actorId);
  db.prepare('INSERT INTO lanes(project_id,payload) VALUES(?,?)').run(pid, JSON.stringify(lane));
  const node = db.prepare('INSERT INTO nodes(project_id,payload) VALUES(?,?)');
  for (const item of [root, child]) node.run(pid, JSON.stringify(item));
  const projects = JSON.stringify([pid]);
  const grant = db.prepare(`INSERT INTO tokens(id,kind,digest,projects,expires_at,max_uses,uses_count,revoked)
    VALUES(?,?,?,?,?,?,?,?)`);
  grant.run('invite', 'join', digest(invite), projects, expires, 2, 1, 0);
  grant.run('revoked', 'join', digest(revoked), projects, expires, 1, 0, 1);
  grant.run('key', 'write_key', digest(key), projects, expires, null, 0, 0);
  grant.run('ticket', 'tv', digest(`bw_tv_${secret()}`), projects, expires, 1, 1, 0);
  db.prepare("INSERT INTO sessions VALUES(?,'tv_session','ticket',?)").run(digest(cookie), expires);
  db.prepare("INSERT INTO sessions VALUES(?,'admin',NULL,?)").run(digest(adminCookie), expires);
  // These keys are already in the v1 canonical order, including body fields.
  const fingerprint = digest(JSON.stringify({ body, displayName: null, params: { pid } }));
  db.prepare("INSERT INTO board_requests VALUES(?,?,'lane.create',?,?,?)")
    .run(`actor:${actorId}`, pid, idem, fingerprint, JSON.stringify(lane));
  return { actorId, actorToken, memberId, memberToken, key, invite, revoked, elevated, cookie, adminCookie,
    pid, idem, body, lane, root, child };
}

for (const version of [0, 1] as const) {
  test(`${version} → 5 preserves the packaged CLI profile, credentials, graph and receipts across restarts`, async t => {
    const cli = consumer(t);
    const server = createServer();
    const { host, port, origin } = await listenHttp(server);
    t.after(async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    });
    const config = { ...configFor(t), host, port, publicUrl: origin, adminPassword: secret() };
    const history = onDisk(config, db => populate(db, version));
    const { actorId, actorToken, memberId, memberToken, key, invite, revoked, cookie, adminCookie,
      pid, idem, body, lane, root, child } = history;
    const name = 'agy-gemini';
    const allProjects = version === 1;
    const projects = allProjects ? null : [pid];
    const profile = join(cli.profiles, `${name}.json`);
    const bytes = Buffer.from(JSON.stringify({ name, serverUrl: origin, actorId, token: actorToken, projects }) + '\n');
    mkdirSync(cli.profiles, { recursive: true, mode: 0o700 });
    writeFileSync(profile, bytes, { mode: 0o600, flag: 'wx' });
    let expected = onDisk(config, snapshot).rows;
    if (version === 0) {
      for (const row of expected.actors) Object.assign(row, { all_projects: 0, can_create_projects: 0, profile_version: 1 });
      for (const row of expected.tokens) Object.assign(row, { all_projects: 0, can_create_projects: 0 });
    }

    for (const pass of [1, 2]) {
      const { app, db, hub } = createApp(config);
      const listener = getRequestListener(app.fetch);
      server.on('request', listener);
      try {
        checkUpgrade(db);
        const current = snapshot(db).rows;
        for (const [table, rows] of Object.entries(expected)) assert.deepEqual(current[table], rows, table);
        assert.ok(db.prepare('SELECT 1 FROM project_authors WHERE project_id=? AND actor_id=?').get(pid, actorId));
        assert.ok(db.prepare('SELECT 1 FROM node_edges WHERE project_id=? AND child_id=? AND parent_id=?').get(pid, child.id, root.id));
        assert.equal(db.prepare("SELECT uses_count FROM tokens WHERE id='invite'").get()!.uses_count, pass);
        const profileVersion = db.prepare('SELECT profile_version FROM actors WHERE id=?');
        assert.equal(profileVersion.get(actorId)!.profile_version, allProjects ? 37 : 1);
        assert.equal(profileVersion.get(memberId)!.profile_version, pass);
        const request = (path: string, headers: Record<string, string>, data?: unknown) => app.request(
          `${origin}/api/v1${path}`, {
            method: data ? 'POST' : 'GET', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
            body: JSON.stringify(data),
          });
        const whoami = async (headers: Record<string, string>) => {
          const response = await request('/whoami', headers);
          assert.equal(response.status, 200);
          return await response.json() as Identity;
        };
        const member = await whoami({ Authorization: `Bearer ${memberToken}` });
        assert.equal(member.actor?.id, memberId);
        assert.deepEqual(member.projects, [pid]);
        assert.equal(member.allProjects, false);
        assert.equal(member.canCreateProjects, pass === 2);
        assert.equal((await whoami({ Cookie: `bw_session=${adminCookie}` })).role, 'admin');
        const tv = await whoami({ Cookie: `bw_session=${cookie}` });
        assert.equal(tv.role, 'tv_session');
        assert.deepEqual(tv.projects, [pid]);
        const alias = await whoami({ Authorization: `Bearer ${key}`, 'X-Braidwall-Actor': 'guest' });
        assert.equal(alias.role, 'write_key');
        assert.deepEqual(alias.projects, [pid]);
        const replay = await request(`/projects/${pid}/lanes`, {
          Authorization: `Bearer ${actorToken}`, 'Idempotency-Key': idem,
        }, body);
        assert.equal(replay.status, 200);
        assert.deepEqual(await replay.json(), lane);

        const identity = await cli.ok<Identity>(['whoami', '--profile', name]);
        assert.equal(identity.role, 'actor');
        assert.equal(identity.actor?.id, actorId);
        assert.equal(identity.actor?.slug, name);
        assert.deepEqual(identity.projects, projects);
        assert.equal(identity.allProjects, allProjects);
        assert.equal(identity.canCreateProjects, allProjects);
        const board = boardSchema.parse(await cli.ok(['project', 'board', '--profile', name, '--project', pid]));
        assert.equal(board.project.version, 3);
        assert.equal(board.project.boardVersion, pass === 1 ? 17 : 18);
        assert.deepEqual(board.actors.find(a => a.id === actorId), identity.actor);
        assert.deepEqual(board.lanes, [lane]);
        assert.deepEqual(board.nodes, [root, child]);
        assert.ok(readFileSync(profile).equals(bytes), 'legacy CLI profile changed');

        const enroll = (token: string, slug: string) => request('/auth/enroll', {}, { token, slug, name: slug });
        assert.equal((await enroll(revoked, 'invalid')).status, 401);
        assert.deepEqual(snapshot(db).rows, current);
        if (pass === 1) {
          assert.equal((await request('/auth/login', {}, { role: 'admin', password: config.adminPassword })).status, 401);
          const login = await request('/auth/login', {}, { role: 'admin', password: rotated });
          assert.equal(login.status, 200);
          const admin = await login.json() as Identity;
          const patch = await app.request(`${origin}/api/v1/actors/${memberId}`, {
            method: 'PATCH',
            headers: {
              Origin: origin, 'Content-Type': 'application/json',
              Cookie: login.headers.get('set-cookie')!.split(';')[0], 'X-Braidwall-CSRF': admin.csrf!,
            },
            body: JSON.stringify({ expectedVersion: 1, canCreateProjects: true }),
          });
          assert.equal(patch.status, 200);
          const updated = await patch.json() as ManagedActor;
          assert.equal(updated.id, memberId);
          assert.equal(updated.profileVersion, 2);
          assert.equal(updated.canCreateProjects, true);
          assert.equal((await enroll(invite, 'last')).status, 200);
          expected = snapshot(db).rows;
        } else {
          assert.equal((await enroll(invite, 'exhausted')).status, 401);
          if (version === 1) {
            const result = await request('/auth/enroll', {}, {
              token: history.elevated, slug: 'new-wide', name: 'New', supportsAllProjects: true,
            });
            assert.equal(result.status, 200);
            const grant = await result.json() as Identity;
            assert.equal(grant.allProjects, true);
            assert.equal(grant.canCreateProjects, true);
            assert.equal(grant.projects, null);
          }
        }
      } finally {
        server.off('request', listener);
        hub.close();
        db.close();
      }
    }
  });

  test(`${version} → 5 rolls back a dangling foreign key and can be retried after repair`, t => {
    const config = configFor(t);
    onDisk(config, db => {
      populate(db, version);
      db.exec(`PRAGMA foreign_keys=OFF;
        INSERT INTO actor_projects VALUES('orphan','missing');
        PRAGMA foreign_keys=ON;`);
    });
    expectRollback(config, /foreign key/i);
    onDisk(config, db => {
      assert.equal(db.prepare("DELETE FROM actor_projects WHERE actor_id='orphan'").run().changes, 1);
    });
    restart(config);
    onDisk(config, checkUpgrade);
  });

  test(`${version} → 5 refuses a conflicting active-code index without leaving schema changes`, t => {
    const config = configFor(t);
    onDisk(config, db => {
      populate(db, version);
      db.exec('CREATE INDEX enrollment_active_code ON actors(name)');
    });
    expectRollback(config);
  });

  test(`${version} → 5 rolls back the new schema on a late password bootstrap failure`, t => {
    const config = configFor(t);
    config.viewPassword = secret();
    onDisk(config, db => {
      populate(db, version);
      db.exec(`CREATE TRIGGER fail_bootstrap AFTER INSERT ON passwords
        WHEN NEW.role='viewer' AND EXISTS (SELECT 1 FROM sqlite_schema WHERE name='enrollment_requests')
        BEGIN
          SELECT RAISE(ABORT, 'injected late failure');
        END;`);
    });
    expectRollback(config, /injected late failure/);
  });
}

test('fresh and partially upgraded stores enforce binary permissions and positive profile versions', t => {
  for (const partial of [false, true]) {
    const config = configFor(t);
    if (partial) onDisk(config, db => {
      historicalSchema(db, 0);
      db.exec(`ALTER TABLE actors ADD COLUMN profile_version INTEGER NOT NULL DEFAULT 1 CHECK(profile_version >= 1);
        ALTER TABLE tokens ADD COLUMN can_create_projects INTEGER NOT NULL DEFAULT 0 CHECK(can_create_projects IN (0, 1));`);
    });
    restart(config);
    restart(config);
    onDisk(config, db => {
      checkUpgrade(db);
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
      assert.throws(() => db.exec('UPDATE site_access SET version=0'), /CHECK/);
      assert.throws(() => db.exec('UPDATE site_access SET viewer_enabled=2'), /CHECK/);
      assert.throws(() => db.exec("UPDATE site_access SET mode='public'"), /CHECK/);
      assert.throws(() => db.exec('UPDATE site_access SET managed=2'), /CHECK/);
      assert.throws(() => db.exec("INSERT INTO site_access VALUES(2,'open',1,1,1)"), /CHECK/);
    });
  }
});

test('startup rejects incompatible versions, columns and integrity violations without stamping a migration', t => {
  for (const change of [
    'PRAGMA user_version=7',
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
    onDisk(config, db => {
      historicalSchema(db, 0);
      db.exec(change);
    });
    expectRollback(config);
  }
});

test('a v1.1 store cannot skip migration by claiming version 2', t => {
  const config = configFor(t);
  onDisk(config, db => {
    populate(db, 1);
    db.exec('PRAGMA user_version=2');
  });
  expectRollback(config);
});

test('2 → 6 adds private links, site access and activity without resetting the enrollment window or historical rows', t => {
  const config = configFor(t);
  const before = onDisk(config, db => {
    populate(db, 1);
    initializeRequests(db, true);
    db.exec(`UPDATE request_window SET mode='open',version=5; PRAGMA user_version=2`);
    return snapshot(db).rows;
  });
  restart(config);
  restart(config);
  onDisk(config, db => {
    const { version, rows: { site_access, activity_meta, activity_collectors, activity_instances, ...rows } } = snapshot(db);
    assert.equal(version, 6);
    assert.deepEqual(site_access.map(row => ({ ...row })), [
      { id: 1, mode: 'protected', viewer_enabled: 0, managed: 0, version: 1 },
    ]);
    assert.deepEqual(activity_meta.map(row => ({ ...row })), [{ id: 1, version: 0 }]);
    assert.deepEqual(activity_collectors, []);
    assert.deepEqual(activity_instances, []);
    assert.deepEqual(rows, { ...before, code_links: [] });
  });
});

function populateV4(db: DatabaseSync) {
  const history = populate(db, 1);
  initializeRequests(db, true);
  initializeCode(db, true);
  db.exec(`CREATE INDEX nodes_recent ON nodes(project_id,json_extract(payload,'$.date'));
    PRAGMA user_version=4`);
  const repository = randomUUID();
  db.prepare("INSERT INTO code_links VALUES(?,?,'node',?,?)")
    .run(history.pid, repository, history.child.id, JSON.stringify([{ path: 'src/app.ts', revision: 'a'.repeat(40) }]));
  return { ...history, repository };
}

function populateV3(db: DatabaseSync) {
  const { pid, memberId, child, repository } = populateV4(db);
  db.exec(`
    CREATE TABLE code_access (
      project_id TEXT NOT NULL REFERENCES projects(id), repository_id TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version BETWEEN 1 AND 9007199254740990),
      PRIMARY KEY(project_id,repository_id)
    ) STRICT;
    CREATE TABLE code_grants (
      project_id TEXT NOT NULL, repository_id TEXT NOT NULL, actor_id TEXT NOT NULL REFERENCES actor_secrets(actor_id),
      source INTEGER NOT NULL CHECK(source IN (0,1)), sync INTEGER NOT NULL CHECK(sync IN (0,1)),
      PRIMARY KEY(project_id,repository_id,actor_id),
      FOREIGN KEY(project_id,repository_id) REFERENCES code_access(project_id,repository_id)
    ) STRICT;
    CREATE INDEX code_grants_actor ON code_grants(actor_id,project_id);
    PRAGMA user_version=3;
  `);
  db.prepare('INSERT INTO code_access VALUES(?,?,7)').run(pid, repository);
  db.prepare('INSERT INTO code_grants VALUES(?,?,?,1,0)').run(pid, repository, memberId);
  return child.id;
}

test('3 → 6 removes only repository ACLs and preserves private links across restarts', t => {
  const config = configFor(t);
  const childId = onDisk(config, populateV3);
  const before = onDisk(config, snapshot);
  const { code_access, code_grants, ...retained } = before.rows;
  assert.equal(code_access[0].version, 7);
  assert.equal(code_grants[0].source, 1);
  const schema = before.schema.filter(row => row.tbl_name !== 'code_access' && row.tbl_name !== 'code_grants');
  const added = new Set(['site_access', 'activity_meta', 'activity_collectors', 'activity_instances']);
  for (let pass = 0; pass < 2; pass++) {
    restart(config);
    onDisk(config, db => {
      checkUpgrade(db);
      const current = snapshot(db);
      const { site_access, activity_meta, activity_collectors, activity_instances, ...rows } = current.rows;
      assert.deepEqual(rows, retained);
      assert.deepEqual(current.schema.filter(row => !added.has(String(row.tbl_name))), schema);
    });
  }
  onDisk(config, db => {
    db.prepare('DELETE FROM nodes WHERE id=?').run(childId);
    assert.equal(db.prepare('SELECT 1 FROM code_links').get(), undefined);
  });
});

test('3 → 5 rejects incompatible ACLs and rolls back both tables if the second drop fails', t => {
  for (const [change, cause] of [
    ['DROP INDEX code_grants_actor', /code_grants_actor/],
    ['ALTER TABLE code_access ADD COLUMN extra TEXT', /code_access/],
    ['DROP TABLE code_grants', /code_grants/],
    ["PRAGMA foreign_keys=OFF; UPDATE code_grants SET actor_id='missing'", /foreign key/i],
    ['PRAGMA ignore_check_constraints=ON; UPDATE code_grants SET sync=2', /integrity/i],
    [`CREATE TABLE dependent (
       project_id TEXT, repository_id TEXT,
       FOREIGN KEY(project_id,repository_id) REFERENCES code_access(project_id,repository_id)
     ) STRICT;
     INSERT INTO dependent SELECT project_id,repository_id FROM code_access`, /foreign key/i],
  ] as const) {
    const config = configFor(t);
    onDisk(config, db => {
      populateV3(db);
      db.exec(change);
    });
    expectRollback(config, cause);
  }
});

test('4 → 6 preserves all previous rows and inherits existing viewer credentials and the temporary open mode', t => {
  const config = { ...configFor(t), open: true };
  const before = onDisk(config, db => {
    populateV4(db);
    db.prepare("INSERT INTO passwords VALUES('viewer',?,?)").run(salt, hash);
    db.prepare("INSERT INTO sessions VALUES(?,'viewer',NULL,?)").run(digest(secret()), Date.now() + 600_000);
    return snapshot(db);
  });
  const added = new Set(['site_access', 'activity_meta', 'activity_collectors', 'activity_instances']);
  for (const open of [true, false]) {
    restart({ ...config, open });
    const { version, schema, rows: { site_access, activity_meta, activity_collectors, activity_instances, ...rows } } = onDisk(config, snapshot);
    assert.equal(version, 6);
    assert.deepEqual(schema.filter(row => !added.has(String(row.tbl_name))), before.schema);
    assert.deepEqual(rows, before.rows);
    assert.deepEqual(activity_meta.map(row => ({ ...row })), [{ id: 1, version: 0 }]);
    assert.deepEqual(activity_collectors, []);
    assert.deepEqual(activity_instances, []);
    assert.deepEqual(site_access.map(row => ({ ...row })), [
      { id: 1, mode: open ? 'open' : 'protected', viewer_enabled: 1, managed: 0, version: open ? 1 : 2 },
    ]);
  }
});

test('4 → 5 rejects a conflicting access table or a false migration stamp atomically', t => {
  for (const change of ['CREATE TABLE site_access(id TEXT PRIMARY KEY) STRICT', 'PRAGMA user_version=5']) {
    const config = configFor(t);
    onDisk(config, db => {
      populateV4(db);
      db.exec(change);
    });
    expectRollback(config, /site_access/);
  }
});

test('a saved site policy survives restart, late viewer bootstrap and subsequent environment changes', async t => {
  const config = configFor(t);
  const { adminCookie } = onDisk(config, populateV4);
  const Cookie = `bw_session=${adminCookie}`;
  const path = '/api/v1/admin/site-access';
  const password = secret();
  for (const phase of ['save', 'bootstrap', 'restart']) {
    const { app, db, hub } = createApp({ ...config, open: phase === 'bootstrap',
      viewPassword: phase === 'bootstrap' ? password : undefined });
    try {
      const identity = await app.request('/api/v1/whoami', { headers: { Cookie } });
      assert.equal(identity.status, 200);
      const { csrf } = await identity.json() as Identity;
      const headers = { Cookie, Origin: config.publicUrl, 'X-Braidwall-CSRF': csrf!, 'Content-Type': 'application/json' };
      const response = await app.request(path, { headers });
      assert.equal(response.status, 200);
      const current = await response.json() as { version: number };
      const save = (mode: 'open' | 'protected', viewerEnabled: boolean) => app.request(path, {
        method: 'PATCH', headers, body: JSON.stringify({ mode, viewerEnabled,
          expectedVersion: current.version, ...(mode === 'open' && { confirmPublic: true }) }),
      });
      const effective = await app.request('/api/v1/whoami?optional=1');
      const options = await app.request('/api/v1/auth/options');
      assert.deepEqual(await options.json(), { admin: true, viewer: phase === 'restart' });
      if (phase === 'restart') {
        assert.equal((await effective.json() as Identity).role, 'open');
        assert.deepEqual(current, { version: 4, mode: 'open', managed: true, viewerConfigured: true, viewerEnabled: true });
      } else {
        assert.equal(await effective.json(), null);
        if (phase === 'save') {
          assert.equal((await save('protected', true)).status, 400);
          assert.equal((await save('protected', false)).status, 200);
        } else {
          assert.deepEqual(current, { version: 3, mode: 'protected', managed: true, viewerConfigured: true, viewerEnabled: false });
          assert.equal((await save('open', true)).status, 200);
        }
      }
    } finally {
      hub.close();
      db.close();
    }
  }
});

test('version 6 is revalidated instead of silently repaired or reset', t => {
  for (const change of [
    'PRAGMA user_version=7',
    'PRAGMA user_version=5',
    'DROP TABLE activity_meta',
    'DELETE FROM activity_meta',
    'DROP TABLE activity_instances',
    'DROP TABLE activity_collectors',
    'PRAGMA user_version=4',
    'DROP TABLE site_access',
    'DELETE FROM site_access',
    'ALTER TABLE site_access ADD COLUMN extra INTEGER',
    'UPDATE site_access SET viewer_enabled=1,managed=1',
    "PRAGMA ignore_check_constraints=ON; UPDATE site_access SET mode='invalid'",
    'PRAGMA user_version=3',
    'CREATE TABLE code_access(id TEXT PRIMARY KEY) STRICT',
    'DROP TRIGGER remove_run_links',
    'DROP INDEX code_links_record',
    'DROP TABLE code_links',
    'ALTER TABLE actors DROP COLUMN can_create_projects',
    'DROP INDEX enrollment_active_code; CREATE INDEX enrollment_active_code ON enrollment_requests(code)',
    'DROP INDEX enrollment_expiry',
    'DROP TABLE import_ids',
    'DELETE FROM request_window',
    "PRAGMA ignore_check_constraints=ON; UPDATE request_window SET mode='timed',until_ms=NULL",
    `PRAGMA ignore_check_constraints=ON;
      INSERT INTO enrollment_requests(id,status,version,expires_at,poll_digest)
        VALUES('${randomUUID()}','approved',2,${Date.now() + 600_000},'${digest(secret())}')`,
    "UPDATE actors SET can_create_projects=1 WHERE id='admin'",
  ]) {
    const config = configFor(t);
    restart(config);
    onDisk(config, db => db.exec(change));
    expectRollback(config);
  }
});
