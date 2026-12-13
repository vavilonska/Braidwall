import assert from 'node:assert/strict';
import { once } from 'node:events';
import test, { type TestContext } from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { Actor, Board, ManagedActor, Project } from '@braidwall/shared';
import { createApp } from '../src/app.ts';
import { connect } from '../src/connection.ts';
import type { Config, Services } from '../src/core.ts';
import { fixture } from './fixture.ts';

type Headers = Record<string, string>;
type Request = { path: string; headers: Headers; method?: string; body?: object };
type Creator = { id: string; headers: Headers };
type Publication = [string, number];

function observe({ db, hub }: Pick<Services, 'db' | 'hub'>) {
  const events: Publication[] = [];
  const publish = hub.publish.bind(hub);
  hub.publish = (id, version) => {
    assert.equal(db.isTransaction, false, 'publication before commit');
    events.push([id, version]);
    publish(id, version);
  };
  return events;
}

// DatabaseSync cannot yield between authentication and BEGIN. Park the second
// app at that boundary, letting the loopback request commit first in the same WAL.
function serveContender() {
  const { config, gate } = workerData as { config: Config; gate: Int32Array };
  const port = parentPort!;
  const { app, db, hub } = createApp(config);
  const events = observe({ db, hub });
  const exec = db.exec.bind(db);
  db.exec = sql => {
    if (/^BEGIN\b/i.test(sql)) {
      port.postMessage(sql);
      if (Atomics.wait(gate, 0, 0, 10_000) === 'timed-out') throw new Error('Unreleased transaction gate');
    }
    exec(sql);
  };
  port.on('message', async (request: Request | null) => {
    if (!request) {
      hub.close();
      db.close();
      port.close();
      return;
    }
    const { path, headers, body, method } = request;
    const response = await app.request(config.publicUrl + '/api/v1' + path, {
      method: method ?? (body ? 'POST' : 'GET'), headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    port.postMessage({ status: response.status, data: await response.json(), events: events.splice(0) });
  });
}

async function json<T>(pending: Promise<Response>): Promise<T> {
  const response = await pending;
  assert.equal(response.status, 200);
  return response.json() as Promise<T>;
}

function create(actor: Creator, slug: string, key = slug, fields: object = {}): Request {
  return { path: '/projects', headers: { ...actor.headers, 'Idempotency-Key': key }, body: { slug, name: slug, ...fields } };
}

async function setup(t: TestContext, trustProxy = false) {
  const f = await fixture({ trustProxy });
  const gate = new Int32Array(new SharedArrayBuffer(4));
  let peer: Worker | undefined;
  t.after(async () => {
    try {
      if (peer && peer.threadId !== -1) {
        const stopped = once(peer, 'exit');
        peer.postMessage(null);
        await stopped;
      }
    } finally {
      await f.close();
    }
  });
  const admin = await f.login();
  const events = observe(f);
  const published = (...expected: Publication[]) => assert.deepEqual(events.splice(0), expected);
  const send = (request: Request) => f.request(request.path, request);
  const project = (request: Request) => json<Project>(send(request));
  const manage = (path: string, body?: object, method?: string) => f.request(path, { body, method, headers: admin });
  const seed = () => json<Project>(manage('/projects', { slug: 'seed', name: 'Seed' }));
  async function enroll(slug: string, projects: string[] | null = null): Promise<Creator> {
    const join = await json<{ token: string }>(manage('/tokens', {
      kind: 'join', projects: projects ?? [], allProjects: projects === null, canCreateProjects: true,
    }));
    const { token, actor } = await json<{ token: string; actor: Actor }>(f.request('/auth/enroll', {
      body: { token: join.token, slug, name: slug, supportsAllProjects: true },
    }));
    return { id: actor.id, headers: { Authorization: `Bearer ${token}` } };
  }
  async function profile(actor: Creator) {
    const current = (await json<ManagedActor[]>(manage('/actors'))).find(a => a.id === actor.id);
    assert.ok(current);
    return current;
  }
  const patch = (actor: ManagedActor, fields: object) => json<ManagedActor>(manage(`/actors/${actor.id}`,
    { expectedVersion: actor.profileVersion, ...fields }, 'PATCH'));
  const bindings = (actor: Creator) => f.db.prepare('SELECT project_id FROM actor_projects WHERE actor_id=? ORDER BY project_id')
    .all(actor.id).map(row => row.project_id);
  const counts = () => ['projects', 'actor_projects', 'board_requests'].map(table => f.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n);

  // The delayed request must be a replay or a refusal: neither may publish.
  async function race<T>(delayed: Request, status: number, commit: () => Promise<T>) {
    const config: Config = {
      dataDir: f.dir, publicUrl: f.origin, host: '127.0.0.1', port: Number(new URL(f.origin).port), open: false, trustProxy,
    };
    peer ??= new Worker(import.meta.filename, { workerData: { config, gate } });
    Atomics.store(gate, 0, 0);
    peer.postMessage(delayed);
    const [begin] = await once(peer, 'message');
    let first: T;
    const done = once(peer, 'message');
    try {
      assert.equal(begin, delayed.body ? 'BEGIN IMMEDIATE' : 'BEGIN');
      first = await commit();
    } finally {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
    }
    const [second] = await done;
    assert.equal(second.status, status);
    assert.deepEqual(second.events, []);
    return { first, second: second.data as unknown };
  }
  return { ...f, admin, events, published, send, project, manage, seed, enroll, profile, patch, bindings, counts, race };
}

if (!isMainThread) {
  serveContender();
} else {
  test('competing creates canonicalize one receipt per principal, not one per slug or site', async t => {
    const f = await setup(t);
    const seed = await f.seed();
    const limited = await f.enroll('limited', [seed.id]);
    const global = await f.enroll('global');
    const before = await f.profile(limited);
    const all = await f.profile(global);
    const original = await json<Board>(f.manage(`/projects/${seed.id}/board`));
    f.events.length = 0;
    const request = create(limited, 'first', 'shared', { description: 'Research', statusLabels: { done: 'Ready' } });
    const reordered = { ...request, body: { statusLabels: { done: 'Ready' }, description: 'Research', name: 'first', slug: 'first' } };
    const { first, second } = await f.race(reordered, 200, () => f.project(request));
    assert.deepEqual(second, first);
    assert.equal(first.version, 1);
    assert.equal(first.boardVersion, 1);
    assert.equal(first.archived, false);
    assert.equal(first.description, 'Research');
    assert.deepEqual(first.statusLabels, { done: 'Ready' });
    f.published([first.id, 1]);
    assert.deepEqual(f.counts(), [2, 2, 1]);
    assert.deepEqual(f.bindings(limited), [seed.id, first.id].sort());
    assert.equal((await f.profile(limited)).profileVersion, before.profileVersion + 1);
    assert.deepEqual((await json<Board>(f.request(`/projects/${first.id}/board`, limited))).project, first);
    assert.deepEqual((await json<Board>(f.manage(`/projects/${seed.id}/board`))).project, original.project);

    const other = create(global, 'second', 'shared');
    const { first: next } = await f.race(create(global, 'mismatch', 'shared'), 409, () => f.project(other));
    assert.notEqual(first.id, next.id);
    assert.deepEqual(await f.project(other), next);
    assert.deepEqual(f.bindings(global), []);
    assert.deepEqual(await f.profile(global), all);
    assert.deepEqual(f.counts(), [3, 2, 2]);
    f.published([next.id, 1]);
  });

  test('slug contention and archived slugs never reveal, claim or overwrite the winning project', async t => {
    const f = await setup(t);
    const seed = await f.seed();
    const owner = await f.enroll('owner');
    const other = await f.enroll('other', [seed.id]);
    const before = await f.profile(other);
    f.events.length = 0;
    const request = create(other, 'contested', 'retry');
    const { first, second } = await f.race(request, 409, () => f.project(create(owner, 'contested', 'retry', {
      name: 'Unshared name', description: 'Unshared details',
    })));
    f.published([first.id, 1]);
    const archived = await json<Project>(f.manage(`/projects/${first.id}`, { expectedVersion: 1 }, 'DELETE'));
    assert.equal(archived.archived, true);
    f.published([first.id, 2]);
    const conflict = await f.send(request);
    assert.equal(conflict.status, 409);
    for (const result of [second, await conflict.json()]) {
      for (const value of [first.id, first.name, first.description]) assert.ok(!JSON.stringify(result).includes(value));
    }
    assert.deepEqual(await f.profile(other), before);
    assert.deepEqual(f.bindings(other), [seed.id]);
    assert.deepEqual(f.counts(), [2, 1, 1]);
    const retry = await f.project(create(other, 'available', 'retry'));
    f.published([retry.id, 1]);
  });

  test('a winning auto-binding fences a stale form; a winning capability removal fences create and replay', async t => {
    const f = await setup(t);
    const seed = await f.seed();
    const actor = await f.enroll('creator', [seed.id]);
    const form = await f.profile(actor);
    f.events.length = 0;
    const request = create(actor, 'kept');
    const { first } = await f.race({
      path: `/actors/${actor.id}`, method: 'PATCH', headers: { ...f.admin, 'If-Match': `"${form.profileVersion}"` },
      body: { name: 'Stale', projects: form.projects, allProjects: false, canCreateProjects: false },
    }, 409, () => f.project(request));
    const bound = await f.profile(actor);
    assert.deepEqual(bound, { ...form, projects: [seed.id, first.id].sort(), profileVersion: form.profileVersion + 1 });
    f.published([first.id, 1]);
    const { first: off } = await f.race(request, 403, () => f.patch(bound, { canCreateProjects: false }));
    const on = await f.patch(off, { canCreateProjects: true });
    await f.race(create(actor, 'forbidden'), 403, () => f.patch(on, { canCreateProjects: false }));
    assert.equal((await f.send(request)).status, 403);
    assert.deepEqual((await json<Board>(f.request(`/projects/${first.id}/board`, actor))).project, first);
    assert.deepEqual(f.bindings(actor), bound.projects);
    assert.deepEqual(f.counts(), [2, 2, 1]);
    f.published();
  });

  test('a create receipt cannot rebind, revive an archive or authenticate a revoked actor', async t => {
    const f = await setup(t);
    const seed = await f.seed();
    const actor = await f.enroll('creator', [seed.id]);
    const request = create(actor, 'target');
    const target = await f.project(request);
    const path = `/projects/${target.id}`;
    const bound = await f.profile(actor);
    f.events.length = 0;
    const { first: removed } = await f.race(request, 403, () => f.patch(bound, { allProjects: false, projects: [seed.id] }));
    assert.deepEqual(f.bindings(actor), [seed.id]);
    assert.deepEqual(await f.profile(actor), removed);
    f.published([target.id, 2]);
    const restored = await f.patch(removed, { allProjects: false, projects: bound.projects });
    await f.race(request, 404, () => json(f.manage(path, { expectedVersion: 1 }, 'DELETE')));
    f.published([target.id, 3], [target.id, 4]);
    await json(f.manage(path, { expectedVersion: 2, archived: false }, 'PATCH'));
    assert.deepEqual(await f.project(request), target);
    f.published([target.id, 5]);
    await f.race(request, 401, () => f.patch(restored, { revoked: true }));
    assert.equal((await f.send(request)).status, 401);
    assert.deepEqual(f.counts(), [2, 2, 1]);
    // Revocation changes the public member on both boards, in no specified
    // order. The refused replay itself must not publish a third event.
    assert.deepEqual(f.events.sort(), [[seed.id, 3], [target.id, 6]].sort());
  });

  test('ordinary list, board, export, write and replay authorize in their own snapshot, not middleware', async t => {
    const f = await setup(t);
    const seed = await f.seed();
    const actor = await f.enroll('writer', [seed.id]);
    const path = `/projects/${seed.id}`;
    const lane = { path: path + '/lanes', headers: { ...actor.headers, 'Idempotency-Key': 'lane' }, body: { slug: 'old', name: 'Old' } };
    await json(f.send(lane));
    const original = await json<Board>(f.manage(path + '/board'));
    let current = await f.profile(actor);
    f.events.length = 0;
    // Authorship remains visible even while access is removed.
    for (const request of [
      { path: '/projects', headers: actor.headers }, { path: path + '/board', headers: actor.headers },
      { path: path + '/snapshot', headers: actor.headers }, lane,
      { ...lane, headers: { ...actor.headers, 'Idempotency-Key': 'new' }, body: { slug: 'new', name: 'New' } },
    ]) {
      const list = request.path === '/projects';
      const { first, second } = await f.race(request, list ? 200 : 403, () => f.patch(current, { allProjects: false, projects: [] }));
      if (list) assert.deepEqual(second, []);
      current = await f.patch(first, { allProjects: false, projects: [seed.id] });
    }
    const after = await json<Board>(f.manage(path + '/board'));
    assert.deepEqual(after.project, original.project);
    assert.deepEqual(after.lanes, original.lanes);
    assert.deepEqual(f.counts(), [1, 1, 1]);
    f.published();

    const key = await json<{ token: string; id: string }>(f.manage('/tokens', { kind: 'write_key', projects: [seed.id] }));
    const alias = { ...lane, headers: { Authorization: `Bearer ${key.token}`, 'X-Braidwall-Actor': 'guest', 'Idempotency-Key': 'lane' },
      body: { slug: 'guest', name: 'Guest' } };
    await json(f.send(alias));
    await f.race(alias, 401, () => json(f.manage(`/tokens/${key.id}`, {}, 'DELETE')));
    await f.race({ path: '/projects', headers: f.admin, body: { slug: 'late', name: 'Late' } }, 401,
      () => json(f.manage('/auth/logout', {})));
    assert.deepEqual(f.counts(), [1, 1, 2]);
  });

  test('bad actor requests, binding/profile/receipt faults and a busy writer leave no partial creation', async t => {
    const f = await setup(t);
    const seed = await f.seed();
    const actor = await f.enroll('creator', [seed.id]);
    const before = await f.profile(actor);
    const request = create(actor, 'atomic');
    f.events.length = 0;
    assert.equal((await f.send({ ...request, headers: actor.headers })).status, 400);
    assert.equal((await f.send(create(actor, 'atomic', 'invalid key'))).status, 400);
    for (const fields of [{ archived: true }, { archived: false }, { version: 2 }, { id: 'forced' }, { submittedBy: 'admin' }]) {
      assert.equal((await f.send(create(actor, 'atomic', 'atomic', fields))).status, 400);
    }
    async function unchanged() {
      assert.deepEqual(f.counts(), [1, 1, 0]);
      assert.deepEqual(await f.profile(actor), before);
      assert.deepEqual(f.bindings(actor), [seed.id]);
      f.published();
    }
    await unchanged();
    for (const step of ['INSERT ON actor_projects', 'UPDATE OF profile_version ON actors', 'INSERT ON board_requests']) {
      f.db.exec(`CREATE TEMP TRIGGER reject_step AFTER ${step} BEGIN SELECT RAISE(ABORT, 'injected'); END`);
      assert.equal((await f.send(request)).status, 409, step);
      f.db.exec('DROP TRIGGER reject_step');
      await unchanged();
    }
    const lock = connect(f.dir);
    try {
      f.db.exec('PRAGMA busy_timeout=25');
      lock.exec('BEGIN IMMEDIATE');
      const busy = await f.send(request);
      assert.equal(busy.status, 503);
      assert.ok(Number(busy.headers.get('Retry-After')) > 0);
    } finally {
      lock.close();
    }
    await unchanged();
    const created = await f.project(request);
    assert.deepEqual(f.counts(), [2, 2, 1]);
    assert.equal((await f.profile(actor)).profileVersion, before.profileVersion + 1);
    f.published([created.id, 1]);
  });

  test('512 is an explicit scope limit, not a site limit or a reason to refuse an existing receipt', async t => {
    const f = await setup(t);
    f.db.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<513)
      INSERT INTO projects(id,slug,name,description,status_labels,archived,version,board_version,updated_at)
      SELECT 'p'||i,'p'||i,'Project '||i,'','{}',0,1,1,0 FROM seq`);
    const ids = Array.from({ length: 511 }, (_, i) => `p${i + 1}`);
    const actor = await f.enroll('limited', ids);
    const start = await f.profile(actor);
    f.events.length = 0;
    const request = create(actor, 'last');
    const last = await f.project(request);
    const full = await f.profile(actor);
    assert.equal(full.profileVersion, start.profileVersion + 1);
    assert.deepEqual(f.bindings(actor), [...ids, last.id].sort());
    const extra = create(actor, 'overflow');
    assert.equal((await f.send(extra)).status, 409);
    assert.deepEqual(await f.project(request), last);
    assert.deepEqual(await f.profile(actor), full);
    assert.deepEqual(f.counts(), [514, 512, 1]);
    f.published([last.id, 1]);
    await f.patch(full, { allProjects: false, projects: ids });
    const next = await f.project(extra);
    assert.deepEqual(f.bindings(actor), [...ids, next.id].sort());
    f.published([last.id, 2], [next.id, 1]);
  });

  test('actor budget follows the principal across IPs; hits and mismatched receipts bypass new-create charging', async t => {
    const f = await setup(t, true);
    const actor = await f.enroll('creator');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const from = (i: number) => create({ ...actor, headers: { ...actor.headers, 'X-Forwarded-For': `192.0.2.${i}` } }, `p${i}`);
    const first = await f.project(from(1));
    for (let i = 2; i <= 12; i++) {
      assert.deepEqual(await f.project(from(1)), first);
      await f.project(from(i));
    }
    const busy = await f.send(from(13));
    assert.equal(busy.status, 429);
    assert.equal(busy.headers.get('Retry-After'), '60');
    assert.deepEqual(await f.project(from(1)), first);
    assert.equal((await f.send(create(actor, 'different', 'p1'))).status, 409);
    assert.deepEqual(f.counts(), [12, 0, 12]);
    assert.equal(f.events.length, 12);
    now += 60_000;
    const next = await f.project(from(13));
    assert.equal(next.slug, 'p13');
  });

  for (const trustProxy of [false, true]) {
    test(`source budget spans actors and trusts only the configured proxy hop (trustProxy=${trustProxy})`, async t => {
      const f = await setup(t, trustProxy);
      const actors = await Promise.all(['one', 'two', 'three'].map(slug => f.enroll(slug)));
      const from = (i: number, hop = '203.0.113.1') => {
        const actor = actors[i % actors.length];
        const forwarded = `198.51.100.${i}` + (trustProxy ? `, ${hop}` : '');
        return create({ ...actor, headers: { ...actor.headers, 'X-Forwarded-For': forwarded } }, `p${i}`);
      };
      const expected: Publication[] = [];
      for (let i = 1; i <= 30; i++) {
        const created = await f.project(from(i));
        expected.push([created.id, 1]);
      }
      const busy = await f.send(from(31));
      assert.equal(busy.status, 429);
      const delay = Number(busy.headers.get('Retry-After'));
      assert.ok(delay > 0 && delay <= 60);
      assert.equal((await f.project(from(1))).id, expected[0][0]);
      assert.deepEqual(f.counts(), [30, 0, 30]);
      f.published(...expected);
      if (trustProxy) {
        const other = await f.project(from(31, '203.0.113.2'));
        f.published([other.id, 1]);
      }
    });
  }
}
