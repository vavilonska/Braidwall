import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { formatWithOptions } from 'node:util';
import { actorColor, boardSchema, snapshotSchema, type Actor, type Identity, type ManagedActor, type Project } from '@braidwall/shared';
import { createApp } from '../src/app.ts';
import { connect } from '../src/connection.ts';
import { fixture } from './fixture.ts';

type Headers = Record<string, string>;
type Ticket = {
  requestId: string; code: string; serverTime: number; expiresAt: number; pollSecret: string; claimSecret: string;
};
type Scope = { allProjects: boolean; projects: string[]; canCreateProjects: boolean };
type Enrollment = Omit<Scope, 'projects'> & { projects: string[] | null; actor: Actor; token: string };
type Drawer = {
  serverTime: number; window: { mode: string; version: number; untilMs: number | null };
  requests: (Partial<Scope> & { requestId: string; code: string; status: string; version: number })[];
};
const machine = '/auth/requests';
const drawer = '/admin/requests';
const windowPath = '/admin/request-window';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const all: Scope = { allProjects: true, projects: [], canCreateProjects: false };
const explicit = (...projects: string[]): Scope => ({ ...all, allProjects: false, projects });
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const approval = ({ code }: Ticket, scope = all) => ({ expectedVersion: 1, code, ...scope });
const polling = ({ requestId, pollSecret }: Ticket) => ({ requestId, pollSecret });
const claiming = ({ requestId, claimSecret }: Ticket) => ({ requestId, claimSecret });
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const pending = (r: Ticket, slug: string) => ({
  requestId: r.requestId, code: r.code, version: 1, status: 'pending', createdAt: r.serverTime, expiresAt: r.expiresAt,
  slug, name: slug, color: actorColor(slug), icon: 'bot', sourceIp: '192.0.2.7',
});

async function json<T = unknown>(response: Promise<Response>, status = 200): Promise<T> {
  const res = await response;
  assert.equal(res.status, status);
  return res.json() as Promise<T>;
}

async function setup(t: TestContext, open = false) {
  const f = await fixture({ open, trustProxy: true });
  t.after(f.close);
  const admin = await f.login();
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);
  const { db, hub, request } = f;
  const events: [string, number][] = [];
  const publish = hub.publish.bind(hub);
  hub.publish = (id, version) => {
    assert.equal(db.isTransaction, false, 'project event before commit');
    events.push([id, version]);
    publish(id, version);
  };
  const get = (path: string, headers = admin) => request(path, { headers });
  const write = (path: string, body: object, headers = admin, method = 'POST') => request(path, { headers, body, method });
  const win = await json<Drawer['window']>(write(windowPath, { expectedVersion: 1, mode: 'open' }, admin, 'PATCH'));
  const list = () => json<Drawer>(get(drawer));
  const receipt = (r: Ticket) => get(`${drawer}/${r.requestId}`);
  const create = (slug: string) => json<Project>(write('/projects', { slug, name: slug }));
  const actors = () => json<ManagedActor[]>(get('/actors'));
  async function enroll(slug: string, scope: Scope) {
    const { token } = await json<{ token: string }>(write('/tokens', { kind: 'join', ...scope }));
    return json<Enrollment>(write('/auth/enroll', { slug, name: slug, token, supportsAllProjects: true }, {}));
  }
  // Separate synthetic sources keep validation cases independent of submission budgets.
  let source = 10;
  const post = (body: object, ip = `192.0.2.${source++}`) => write(machine, body, { 'X-Forwarded-For': ip });
  async function submit(slug: string, fields = {}, ip?: string) {
    const r = await json<Ticket>(post({ slug, name: slug, supportsAllProjects: true, ...fields }, ip), 201);
    assert.deepEqual(Object.keys(r).sort(), ['claimSecret', 'code', 'expiresAt', 'pollSecret', 'requestId', 'serverTime']);
    assert.match(r.requestId, uuid);
    assert.match(r.code, /^BW-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
    assert.equal(r.serverTime, clock.now);
    assert.equal(r.expiresAt, clock.now + 600_000);
    for (const secret of [r.pollSecret, r.claimSecret]) {
      assert.match(secret, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(Buffer.from(secret, 'base64url').toString('base64url'), secret);
    }
    assert.notEqual(r.pollSecret, r.claimSecret);
    return r;
  }
  const status = (r: Ticket) => write(machine + '/status', polling(r), {});
  const claim = (r: Ticket) => write(machine + '/claim', claiming(r), {});
  const decision = (r: Ticket, action: string, body: object, headers = admin) =>
    write(`${drawer}/${r.requestId}/${action}`, body, headers);
  const approve = (r: Ticket, scope = all) => decision(r, 'approve', approval(r, scope));
  const reject = (r: Ticket) => decision(r, 'reject', { expectedVersion: 1 });
  const revoke = (r: Ticket) => decision(r, 'revoke', { expectedVersion: 2 });
  const row = (r: Ticket) => db.prepare('SELECT * FROM enrollment_requests WHERE id=?').get(r.requestId);
  const retained = (r: Ticket) => Object.fromEntries(Object.entries(row(r)!).filter(([, value]) => value !== null));
  const state = () => ['actors', 'actor_secrets', 'actor_projects', 'projects', 'board_requests']
    .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  async function rejected(r: Ticket, version: number, pollDigest: string) {
    assert.deepEqual(retained(r), {
      id: r.requestId, status: 'rejected', version, expires_at: r.expiresAt, poll_digest: pollDigest,
    });
    assert.deepEqual(await json(status(r)), { status: 'rejected' });
    await json(claim(r), 401);
    await json(receipt(r), 404);
    assert.ok(!(await list()).requests.some(item => item.requestId === r.requestId));
  }
  return { ...f, admin, clock, events, get, write, win, list, receipt, create, actors, enroll, post, submit,
    status, claim, decision, approve, reject, revoke, row, retained, state, rejected };
}

test('only registration fields and the right purpose- and request-bound proof are accepted', async t => {
  const f = await setup(t);
  const input = { slug: 'agent', name: 'Agent', supportsAllProjects: true };
  for (const extra of [
    { supportsAllProjects: undefined }, { supportsAllProjects: false }, { supportsAllProjects: 1 },
    { slug: undefined }, { slug: 'UPPER' }, { slug: 'key:alias' }, { slug: 'a'.repeat(65) },
    { name: undefined }, { name: ' ' }, { color: 'transparent' }, { icon: '<svg>' },
    { origin: 'actor' }, { id: randomUUID() }, { role: 'admin' }, { allProjects: false }, { canCreateProjects: false },
    { projects: [] }, { revoked: false }, { token: 'token' }, { pollSecret: 'poll' }, { claimSecret: 'claim' }, { other: 1 },
  ]) await json(f.post({ ...input, ...extra }), 400);
  assert.deepEqual((await f.list()).requests, []);
  const a = await f.submit('agent');
  const b = await f.submit('agent');
  assert.notEqual(a.requestId, b.requestId);
  assert.notEqual(a.code, b.code);
  assert.equal(new Set([a.pollSecret, b.pollSecret, a.claimSecret, b.claimSecret]).size, 4);
  const first = f.row(a)!;
  for (const key of ['claim_digest', 'poll_digest']) assert.match(String(first[key]), /^[a-f0-9]{64}$/);
  assert.notEqual(first.claim_digest, first.poll_digest);
  assert.notEqual(first.claim_digest, digest(a.claimSecret));
  assert.notEqual(first.poll_digest, digest(a.pollSecret));
  for (const [path, field] of [['status', 'pollSecret'], ['claim', 'claimSecret']] as const) {
    const valid = { requestId: a.requestId, [field]: a[field] };
    for (const extra of [{ requestId: undefined }, { requestId: a.code }, { [field]: undefined }, { [field]: 1 }, { code: a.code }]) {
      await json(f.write(`${machine}/${path}`, { ...valid, ...extra }, {}), 400);
    }
  }
  f.clock.now += 60_000;
  assert.deepEqual(await json(f.status(a)), { status: 'pending' });
  const failure = await json(f.claim(a), 401);
  await json(f.approve(a));
  await json(f.approve(b));
  for (const pollSecret of [a.code, b.pollSecret, a.claimSecret]) await json(f.status({ ...a, pollSecret }), 401);
  for (const claimSecret of [a.code, b.claimSecret, a.pollSecret]) {
    assert.deepEqual(await json(f.claim({ ...a, claimSecret }), 401), failure);
  }
  assert.deepEqual(await json(f.claim({ ...a, requestId: randomUUID() }), 401), failure);
  await json(f.status({ ...a, requestId: randomUUID() }), 401);
  f.clock.now += 60_000;
  // A plain hash of the secret would pass cross-order checks but accept a transplanted row.
  const set = f.db.prepare('UPDATE enrollment_requests SET poll_digest=?,claim_digest=? WHERE id=?');
  const second = f.row(b)!;
  set.run(second.poll_digest, second.claim_digest, a.requestId);
  await json(f.status({ ...a, pollSecret: b.pollSecret }), 401);
  await json(f.claim({ ...a, claimSecret: b.claimSecret }), 401);
  set.run(first.claim_digest, first.poll_digest, a.requestId);
  await json(f.status({ ...a, pollSecret: a.claimSecret }), 401);
  await json(f.claim({ ...a, claimSecret: a.pollSecret }), 401);
  set.run(first.poll_digest, first.claim_digest, a.requestId);
  for (let i = 0; i < 2; i++) assert.deepEqual(await json(f.status(a)), { status: 'approved' });
  await json(f.claim(a));
  assert.deepEqual(await json(f.claim(a), 401), failure);
  await json(f.status(a), 401);
  assert.deepEqual(await json(f.claim(b), 401), failure);
  await f.rejected(b, 3, String(second.poll_digest));
});

test('occupied slugs submit identically, never reserve or replace an existing identity, including after revocation', async t => {
  const f = await setup(t);
  const p = await f.create('existing');
  const old = await f.enroll('agy-gemini', explicit(p.id));
  const revoked = await f.enroll('retired', all);
  await json(f.write(`/actors/${old.actor.id}`, { expectedVersion: 1, canCreateProjects: true }, f.admin, 'PATCH'));
  await json(f.write(`/actors/${revoked.actor.id}`, { expectedVersion: 1, revoked: true }, f.admin, 'PATCH'));
  f.db.exec(`INSERT INTO actors(id,slug,name,color,icon,origin) VALUES
    ('past:1','history','Past','#123456','user','snapshot'),('key:legacy:alias','alias','Key','#123456','terminal','key')`);
  const original = f.state();
  const identity = await json(f.get('/whoami', bearer(old.token)));
  f.events.length = 0;
  for (const slug of ['agy-gemini', 'admin', 'retired', 'history', 'alias']) {
    const r = await f.submit(slug, { name: 'Replacement' });
    const before = f.row(r);
    await json(f.approve(r, { ...all, canCreateProjects: true }), 409);
    assert.deepEqual(f.row(r), before);
    assert.deepEqual(await json(f.status(r)), { status: 'pending' });
    await json(f.claim(r), 401);
  }
  assert.deepEqual(f.state(), original);
  assert.deepEqual(f.events, []);
  const r = await f.submit('contested');
  await json(f.approve(r, explicit(p.id)));
  const winner = await f.enroll('contested', all);
  const afterJoin = f.state();
  const denied = await json(f.claim({ ...r, requestId: randomUUID() }), 401);
  const poll = String(f.row(r)!.poll_digest);
  assert.deepEqual(await json(f.claim(r), 401), denied);
  await f.rejected(r, 3, poll);
  assert.deepEqual(f.state(), afterJoin);
  assert.deepEqual(f.events, []);
  assert.deepEqual(await json(f.get('/whoami', bearer(old.token))), identity);
  assert.deepEqual((await json<Identity>(f.get('/whoami', bearer(winner.token)))).actor, winner.actor);
  await json(f.get('/whoami', bearer(revoked.token)), 401);
});

test('all four scope and creation combinations survive claim without admin rights, including a site with no projects', async t => {
  const f = await setup(t);
  assert.deepEqual(await f.list(), { window: f.win, requests: [], serverTime: f.clock.now });
  const dynamic: Headers[] = [];
  for (const allProjects of [true, false]) {
    const seed = allProjects ? undefined : await f.create('explicit');
    for (const canCreateProjects of [false, true]) {
      const slug = `agent-${allProjects}-${canCreateProjects}`;
      const scope = { allProjects, projects: seed ? [seed.id] : [], canCreateProjects };
      f.clock.now += 60_000;
      const r = await f.submit(slug, {}, '192.0.2.7');
      const row = pending(r, slug);
      const before = f.state();
      f.events.length = 0;
      assert.deepEqual((await f.list()).requests, [row]);
      assert.deepEqual(await json(f.approve(r, scope)), { requestId: r.requestId, status: 'approved', version: 2 });
      assert.deepEqual(await f.list(), { window: f.win, serverTime: f.clock.now,
        requests: [{ ...row, ...scope, status: 'approved', version: 2 }] });
      assert.deepEqual(f.state(), before);
      assert.deepEqual(f.events, []);
      const result = await json<Enrollment>(f.claim(r));
      const { actor, token } = result;
      assert.match(actor.id, uuid);
      assert.notEqual(actor.id, r.requestId);
      assert.match(token, /^bw_act_[\w-]{43}$/);
      assert.deepEqual(actor, { id: actor.id, slug, name: slug, color: actorColor(slug), icon: 'bot', origin: 'actor', revoked: false });
      const online = { ...scope, projects: allProjects ? null : scope.projects };
      assert.deepEqual(result, { actor, token, ...online });
      assert.deepEqual((await f.actors()).find(a => a.id === actor.id), { ...actor, ...scope, profileVersion: 1 });
      const auth = bearer(token);
      assert.deepEqual(await json(f.get('/whoami', auth)), { role: 'actor', actor, ...online });
      assert.deepEqual((await json<Project[]>(f.get('/projects', auth))).map(p => p.id), scope.projects);
      assert.deepEqual(f.events, seed ? [[seed.id, seed.boardVersion + (canCreateProjects ? 2 : 1)]] : []);
      if (allProjects) dynamic.push(auth);
      await json(f.get(drawer, auth), 403);
      await json(f.write('/projects', { slug, name: slug }, { ...auth, 'Idempotency-Key': randomUUID() }), canCreateProjects ? 200 : 403);
    }
    if (allProjects) {
      const future = await json<Project[]>(f.get('/projects'));
      assert.equal(future.length, 1);
      for (const auth of dynamic) assert.deepEqual(await json(f.get('/projects', auth)), future);
    }
  }
});

test('approval requires a complete and unambiguous selection of up to 512 distinct active projects', async t => {
  const f = await setup(t);
  f.db.exec(`WITH RECURSIVE p(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM p WHERE n<513)
    INSERT INTO projects SELECT 'p'||n,'p'||n,'Project','','{}',0,1,1,1 FROM p`);
  const ids = Array.from({ length: 513 }, (_, i) => `p${i + 1}`);
  const r = await f.submit('many');
  const before = f.row(r);
  const valid = approval(r, explicit(ids[0]));
  const edit = (extra: object, status: number) => json(f.decision(r, 'approve', { ...valid, ...extra }), status);
  for (const field of Object.keys(valid)) await edit({ [field]: undefined }, 400);
  for (const changes of [
    { projects: [] }, { projects: [ids[0], ids[0]] }, { projects: ids }, { projects: null }, { projects: ['!'] },
    { allProjects: true }, { allProjects: 1 }, { canCreateProjects: 'false' }, { role: 'admin' }, { slug: 'edited' },
  ]) await edit(changes, 400);
  await edit({ projects: [ids[0], randomUUID()] }, 409);
  assert.deepEqual(f.row(r), before);
  const chosen = ids.slice(0, 512).sort();
  await json(f.approve(r, explicit(...chosen)));
  const { token, projects } = await json<Enrollment>(f.claim(r));
  assert.deepEqual(projects, chosen);
  assert.deepEqual((await json<Project[]>(f.get('/projects', bearer(token)))).map(p => p.id).sort(), chosen);
  assert.deepEqual(f.events.map(([id]) => id).sort(), chosen);
  assert.ok(f.events.every(([, version]) => version === 2));
});

test('administrator transitions bind code, version and state; reject and revoke retain only polling evidence', async t => {
  const f = await setup(t);
  const a = await f.submit('first');
  const b = await f.submit('second');
  const before = f.state();
  const valid = approval(a);
  const pollA = String(f.row(a)!.poll_digest);
  const pollB = String(f.row(b)!.poll_digest);
  const match = (version: number) => ({ ...f.admin, 'If-Match': `"${version}"` });
  const unknown = { ...a, requestId: randomUUID() };
  await json(f.get(drawer, {}), 401);
  await json(f.get(`${drawer}/${a.requestId}`, {}), 401);
  await json(f.write(windowPath, { mode: 'closed', expectedVersion: f.win.version }, {}, 'PATCH'), 401);
  for (const action of ['approve', 'reject', 'revoke']) {
    const body = action === 'approve' ? valid : { expectedVersion: 1 };
    await json(f.decision(a, action, body, {}), 401);
    await json(f.decision(unknown, action, body), 404);
    await json(f.decision(a, action, { ...body, expectedVersion: undefined }), 400);
    await json(f.decision(a, action, body, match(2)), 400);
    await json(f.decision(a, action, { ...body, expectedVersion: 2 }), 409);
    await json(f.decision(a, action, { ...body, extra: true }), 400);
  }
  await json(f.decision(a, 'revoke', { expectedVersion: 1 }), 409);
  await json(f.decision(a, 'approve', { ...valid, code: b.code }), 409);
  await json(f.receipt(a), 404);
  assert.equal(f.row(a)!.version, 1);
  assert.deepEqual(await json(f.decision(a, 'approve', { code: a.code, ...all }, match(1))),
    { requestId: a.requestId, status: 'approved', version: 2 });
  await json(f.receipt(a), 404);
  await json(f.decision(a, 'approve', { ...valid, expectedVersion: 2 }), 409);
  await json(f.decision(a, 'reject', { expectedVersion: 2 }), 409);
  await json(f.decision(a, 'revoke', { expectedVersion: 1 }), 409);
  assert.deepEqual(await json(f.decision(a, 'revoke', {}, match(2))), { requestId: a.requestId, status: 'rejected', version: 3 });
  assert.deepEqual(await json(f.decision(b, 'reject', {}, match(1))), { requestId: b.requestId, status: 'rejected', version: 2 });
  for (const [r, version, poll] of [[a, 3, pollA], [b, 2, pollB]] as const) {
    for (const action of ['approve', 'reject', 'revoke']) {
      await json(f.decision(r, action, { ...(action === 'approve' ? approval(r) : {}), expectedVersion: version }), 409);
    }
    await f.rejected(r, version, poll);
  }
  assert.deepEqual(await f.list(), { window: f.win, requests: [], serverTime: f.clock.now });
  assert.deepEqual(f.state(), before);
  assert.deepEqual(f.events, []);
});

test('all management paths require a live administrator; even a valid admin cookie needs exact Origin and CSRF to write', async t => {
  const f = await setup(t, true);
  const p = await f.create('scope');
  const grant = (kind: string) => json<{ token: string }>(f.write('/tokens', { kind, projects: [p.id] }));
  const key = { ...bearer((await grant('write_key')).token), 'X-Braidwall-Actor': 'guest' };
  const redemption = await f.write('/auth/tv/redeem', { ticket: (await grant('tv')).token }, { Origin: f.origin });
  const tv = { Cookie: redemption.headers.get('set-cookie')!.split(';')[0], Origin: f.origin,
    'X-Braidwall-CSRF': (await redemption.json() as Identity).csrf! };
  const claimed = await f.submit('claimed');
  await json(f.approve(claimed, { ...all, canCreateProjects: true }));
  const actor = bearer((await json<Enrollment>(f.claim(claimed))).token);
  const pending = await f.submit('waiting');
  const approved = await f.submit('ready');
  await json(f.approve(approved));
  const initial = await f.list();
  const writes = async (headers: Headers, status = 403) => {
    await json(f.write(windowPath, { mode: 'closed', expectedVersion: f.win.version }, headers, 'PATCH'), status);
    await json(f.decision(pending, 'approve', approval(pending), headers), status);
    await json(f.decision(pending, 'reject', { expectedVersion: 1 }, headers), status);
    await json(f.decision(approved, 'revoke', { expectedVersion: 2 }, headers), status);
  };
  const roles: Record<string, Headers> = { open: {}, viewer: await f.login('viewer'), tv_session: tv, actor, write_key: key };
  for (const [role, credentials] of Object.entries(roles)) {
    assert.equal((await json<Identity>(f.get('/whoami', credentials))).role, role);
    await json(f.get(drawer, credentials), 403);
    await json(f.get(`${drawer}/${claimed.requestId}`, credentials), 403);
    await writes(credentials);
  }
  const { Cookie, Origin } = f.admin;
  const invalid: Headers[] = [
    { Cookie, Origin }, { Cookie, 'X-Braidwall-CSRF': f.admin['X-Braidwall-CSRF'] },
    { ...f.admin, Origin: 'null' }, { ...f.admin, Origin: Origin + '.invalid' }, { ...f.admin, 'X-Braidwall-CSRF': 'wrong' },
  ];
  for (const headers of invalid) await writes(headers);
  const loggedOut = await f.login();
  await json(f.write('/auth/logout', {}, loggedOut));
  await writes(loggedOut, 401);
  await json(f.get(drawer, loggedOut), 401);
  await json(f.get(`${drawer}/${claimed.requestId}`, loggedOut), 401);
  assert.deepEqual(await f.list(), initial);
  await json(f.receipt(claimed));
});

test('two administrators, double claim and claim versus revocation each have exactly one winner', async t => {
  const f = await setup(t);
  const other = await f.login();
  const p = await f.create('target');
  f.events.length = 0;
  const scope = explicit(p.id);
  const a = await f.submit('race');
  const b = await f.submit('pending');
  const c = await f.submit('last');
  const contenders = [scope, { ...all, canCreateProjects: true }];
  const approvals = await Promise.all(contenders.map((s, i) => f.decision(a, 'approve', approval(a, s), i ? other : f.admin)));
  assert.deepEqual(approvals.map(r => r.status).sort(), [200, 409]);
  const winner = contenders[approvals.findIndex(r => r.ok)];
  const decisions = await Promise.all([f.approve(b), f.decision(b, 'reject', { expectedVersion: 1 }, other)]);
  assert.deepEqual(decisions.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual(await json(f.status(b)), { status: decisions[0].ok ? 'approved' : 'rejected' });
  assert.equal(f.row(b)!.version, 2);
  await json(f.approve(c, scope));
  assert.deepEqual(f.events, []);
  const claims = await Promise.all([f.claim(a), f.claim(a)]);
  assert.deepEqual(claims.map(r => r.status).sort(), [200, 401]);
  const result = await claims.find(r => r.ok)!.json() as Enrollment;
  assert.deepEqual(result, { actor: result.actor, token: result.token, ...winner, projects: winner.allProjects ? null : winner.projects });
  assert.deepEqual(await json(f.receipt(a)), { status: 'claimed', version: 3, requestId: a.requestId,
    claimedActorId: result.actor.id, claimedAt: f.clock.now });
  await json(f.decision(a, 'revoke', { expectedVersion: 3 }), 409);
  const [revoke, claim] = await Promise.all([f.revoke(c), f.claim(c)]);
  assert.deepEqual([revoke.status, claim.status], claim.ok ? [409, 200] : [200, 401]);
  assert.equal(f.row(c)!.status, claim.ok ? 'claimed' : 'rejected');
  assert.equal(f.row(c)!.version, 3);
  await json(f.receipt(c), claim.ok ? 200 : 404);
  assert.deepEqual((await f.actors()).map(a => a.slug).sort(), claim.ok ? ['admin', 'last', 'race'] : ['admin', 'race']);
  assert.equal(f.db.prepare('SELECT count(*) n FROM actor_secrets').get()!.n, claim.ok ? 2 : 1);
  const updates = Number(!winner.allProjects) + Number(claim.ok);
  assert.deepEqual(f.events, Array.from({ length: updates }, (_, i) => [p.id, p.boardVersion + i + 1]));
  assert.deepEqual((await f.list()).window, f.win);
});

// Hold the writer slot in a second WAL connection until the authenticated request
// reaches BEGIN. Releasing it here makes the ordering deterministic without sleeps.
async function delayed(f: { db: DatabaseSync; dir: string }, send: () => Promise<Response>,
  change: (peer: DatabaseSync) => void, expected: number, read = false) {
  const peer = connect(f.dir);
  const exec = f.db.exec.bind(f.db);
  const begins: string[] = [];
  try {
    peer.exec('BEGIN IMMEDIATE');
    f.db.exec = sql => {
      if (/^BEGIN\b/i.test(sql)) {
        begins.push(sql);
        change(peer);
        peer.exec('COMMIT');
      }
      exec(sql);
    };
    const result = await json(send(), expected);
    assert.deepEqual(begins, [read ? 'BEGIN' : 'BEGIN IMMEDIATE']);
    return result;
  } finally {
    f.db.exec = exec;
    peer.close();
  }
}

test('authorization is checked again within the drawer and receipt snapshots and every management write lock', async t => {
  const f = await setup(t);
  const a = await f.submit('active');
  const b = await f.submit('ready');
  const c = await f.submit('finished');
  await json(f.approve(b));
  await json(f.approve(c));
  await json(f.claim(c));
  const before = await f.list();
  const expiry = f.db.prepare('SELECT expires_at FROM sessions').get()!.expires_at;
  const expire = (peer: DatabaseSync) => peer.exec('UPDATE sessions SET expires_at=0');
  for (const send of [() => f.get(drawer), () => f.receipt(c)]) {
    await delayed(f, send, expire, 401, true);
    f.db.prepare('UPDATE sessions SET expires_at=?').run(expiry);
  }
  for (const send of [() => f.approve(a), () => f.reject(a), () => f.revoke(b),
    () => f.write(windowPath, { expectedVersion: f.win.version, mode: 'closed' }, f.admin, 'PATCH')]) {
    await delayed(f, send, expire, 401);
    f.db.prepare('UPDATE sessions SET expires_at=?').run(expiry);
  }
  assert.deepEqual(await f.list(), before);
  assert.deepEqual(f.events, []);
});

test('drawer never combines a new window with old requests across a concurrent WAL commit', async t => {
  const f = await setup(t);
  const r = await f.submit('before');
  const initial = await f.list();
  const peer = connect(f.dir);
  const prepare = f.db.prepare.bind(f.db);
  let committed = false;
  try {
    f.db.prepare = sql => {
      // The session lookup has pinned the authorized snapshot; now replace both projections.
      if (!committed && f.db.isTransaction && /request_window|enrollment_requests/i.test(sql)) {
        peer.exec(`BEGIN IMMEDIATE; UPDATE request_window SET mode='closed',version=version+1;
          DELETE FROM enrollment_requests; COMMIT`);
        committed = true;
      }
      return prepare(sql);
    };
    assert.deepEqual(await f.list(), initial);
    assert.equal(committed, true);
  } finally {
    f.db.prepare = prepare;
    peer.close();
  }
  assert.equal(f.row(r), undefined);
  assert.deepEqual(await f.list(), { window: { mode: 'closed', version: f.win.version + 1, untilMs: null },
    requests: [], serverTime: f.clock.now });
});

test('archival while waiting for approval keeps the draft; archival or a name collision at claim commits rejection', async t => {
  const f = await setup(t);
  const one = await f.create('one');
  const two = await f.create('two');
  const scope = explicit(one.id, two.id);
  f.events.length = 0;
  const a = await f.submit('agent');
  const b = await f.submit('taken');
  const archive = (peer: DatabaseSync) => { peer.prepare('UPDATE projects SET archived=1 WHERE id=?').run(two.id); };
  const pending = f.row(a)!;
  await delayed(f, () => f.approve(a, scope), archive, 409);
  assert.deepEqual(f.row(a), pending);
  f.db.exec('UPDATE projects SET archived=0');
  await json(f.approve(a, scope));
  await json(f.approve(b, explicit(one.id)));
  const denied = await json(f.claim({ ...a, requestId: randomUUID() }), 401);
  assert.deepEqual(await delayed(f, () => f.claim(a), archive, 401), denied);
  await f.rejected(a, 3, String(pending.poll_digest));
  f.db.exec('UPDATE projects SET archived=0');
  await json(f.claim(a), 401);
  const poll = String(f.row(b)!.poll_digest);
  const occupy = (peer: DatabaseSync) => peer.exec(`INSERT INTO actors(id,slug,name,color,icon,origin,revoked)
    VALUES ('legacy','taken','Old','#123456','bot','actor',1)`);
  assert.deepEqual(await delayed(f, () => f.claim(b), occupy, 401), denied);
  await f.rejected(b, 3, poll);
  assert.deepEqual((await f.actors()).map(a => a.id).sort(), ['admin', 'legacy']);
  assert.deepEqual(f.db.prepare('SELECT * FROM actor_projects').all(), []);
  assert.deepEqual(f.db.prepare('SELECT * FROM actor_secrets').all(), []);
  assert.deepEqual(f.events, []);
});

test('approval and claim re-evaluate the hard expiry under lock; expiry is immediate, physical cleanup periodic', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await setup(t);
  const a = await f.submit('pending');
  f.clock.now++;
  const b = await f.submit('crashed');
  const c = await f.submit('denied');
  await json(f.reject(c));
  f.clock.now = a.expiresAt - 1;
  await json(f.approve(b));
  assert.equal(f.row(b)!.expires_at, b.expiresAt);
  assert.deepEqual(await json(f.status(b)), { status: 'approved' });
  await delayed(f, () => f.approve(a), () => { f.clock.now = a.expiresAt; }, 409);
  await delayed(f, () => f.claim(b), () => { f.clock.now = b.expiresAt; }, 401);
  await json(f.reject(a), 409);
  await json(f.revoke(b), 409);
  assert.deepEqual((await f.list()).requests, []);
  for (const r of [a, b, c]) assert.deepEqual(await json(f.status(r)), { status: 'expired' });
  t.mock.timers.tick(59_999);
  assert.ok(f.row(a) && f.row(b) && f.row(c));
  t.mock.timers.tick(1);
  for (const r of [a, b, c]) {
    assert.equal(f.row(r), undefined);
    await json(f.status(r), 401);
    await json(f.claim(r), 401);
    await json(f.approve(r), 404);
  }
  assert.deepEqual((await f.actors()).map(a => a.id), ['admin']);
  assert.deepEqual(f.events, []);
});

test('a reused code cannot identify an orphan; only its full UUID locates a minimal 24h receipt, even across startup', async t => {
  const f = await setup(t);
  const first = await f.submit('original');
  await json(f.approve(first));
  f.clock.now += 180_000;
  const { actor, token } = await json<Enrollment>(f.claim(first));
  const claimedAt = f.clock.now;
  const receipt = { requestId: first.requestId, claimedActorId: actor.id, claimedAt, status: 'claimed', version: 3 };
  assert.deepEqual(f.retained(first), { id: first.requestId, claimed_actor_id: actor.id, claimed_at: claimedAt, status: 'claimed', version: 3 });
  const next = await f.submit('successor');
  f.db.prepare('UPDATE enrollment_requests SET code=? WHERE id=?').run(first.code, next.requestId);
  next.code = first.code;
  await json(f.approve(next));
  f.clock.now += 1000;
  const successor = await json<Enrollment>(f.claim(next));
  assert.notEqual(actor.id, successor.actor.id);
  for (const id of [first.code, first.requestId.slice(0, 8), actor.slug]) await json(f.get(`${drawer}/${id}`), 400);
  await json(f.get(`${drawer}/${actor.id}`), 404);
  assert.deepEqual(await json(f.receipt(first)), receipt);
  await json(f.claim(first), 401);
  const orphan = await f.submit('never-claimed');
  await json(f.approve(orphan));
  const restart = () => {
    const app = createApp({ publicUrl: f.origin, host: '127.0.0.1', port: Number(new URL(f.origin).port),
      open: false, trustProxy: true, dataDir: f.dir });
    app.hub.close();
    app.db.close();
  };
  f.clock.now = claimedAt + 86_400_000 - 1;
  restart();
  assert.equal(f.row(orphan), undefined);
  assert.deepEqual(await json(f.receipt(first)), receipt);
  f.clock.now++;
  await json(f.receipt(first), 404);
  assert.ok(f.row(first));
  restart();
  assert.equal(f.row(first), undefined);
  assert.deepEqual(await json(f.receipt(next)), { ...receipt, requestId: next.requestId,
    claimedAt: claimedAt + 1000, claimedActorId: successor.actor.id });
  assert.deepEqual((await f.actors()).map(a => a.slug).sort(), ['admin', 'original', 'successor']);
  const profile = (await f.actors()).find(a => a.id === successor.actor.id)!;
  await json(f.write(`/actors/${profile.id}`, { revoked: true, expectedVersion: profile.profileVersion }, f.admin, 'PATCH'));
  await json(f.get('/whoami', bearer(successor.token)), 401);
  assert.deepEqual((await json<Identity>(f.get('/whoami', bearer(token)))).actor, actor);
});

test('a different proof or a new slug owner committed just before BEGIN cannot be bypassed', async t => {
  const f = await setup(t);
  const a = await f.submit('free');
  const b = await f.submit('reserved');
  await json(f.approve(a));
  const original = f.row(a)!;
  await delayed(f, () => f.claim(a), peer => {
    peer.prepare('UPDATE enrollment_requests SET claim_digest=? WHERE id=?').run(f.row(b)!.claim_digest, a.requestId);
  }, 401);
  assert.equal(f.row(a)!.status, 'approved');
  assert.deepEqual((await f.actors()).map(actor => actor.id), ['admin']);
  await delayed(f, () => f.approve(b), peer => {
    peer.exec(`INSERT INTO actors(id,slug,name,color,icon,origin)
      VALUES ('historical','reserved','Existing','#123456','bot','snapshot')`);
  }, 409);
  assert.deepEqual(await json(f.status(b)), { status: 'pending' });
  f.db.prepare('UPDATE enrollment_requests SET claim_digest=? WHERE id=?').run(original.claim_digest, a.requestId);
  await json(f.claim(a));
  assert.deepEqual((await f.actors()).map(actor => actor.slug).sort(), ['admin', 'free', 'reserved']);
});

test('every registration step, including a deferred COMMIT failure, rolls back without consuming proof or publishing', async t => {
  const f = await setup(t);
  const p = await f.create('alpha');
  const q = await f.create('bravo');
  const scope = explicit(p.id, q.id);
  f.events.length = 0;
  const db = f.db;
  const miss = 'SELECT RAISE(IGNORE)';
  async function interrupt(step: string, send: () => Promise<Response>, fault = "SELECT RAISE(ABORT,'injected')", expected = 409) {
    const state = f.state();
    const requests = db.prepare('SELECT * FROM enrollment_requests ORDER BY id').all();
    db.exec(`CREATE TEMP TRIGGER stop_step ${fault === miss ? 'BEFORE' : 'AFTER'} ${step} BEGIN ${fault}; END`);
    try {
      const response = await send();
      assert.equal(response.status, expected, step);
      assert.doesNotMatch(await response.text(), /bw_act_|injected/);
    } finally {
      db.exec('DROP TRIGGER stop_step');
    }
    assert.equal(db.isTransaction, false);
    assert.deepEqual(f.state(), state, step);
    assert.deepEqual(db.prepare('SELECT * FROM enrollment_requests ORDER BY id').all(), requests, step);
    assert.deepEqual(f.events, [], step);
  }
  await interrupt('INSERT ON enrollment_requests', () => f.post({ slug: 'partial', name: 'Partial', supportsAllProjects: true }));
  const r = await f.submit('atomic');
  const transition = 'UPDATE OF status ON enrollment_requests';
  await interrupt(transition, () => f.reject(r));
  await interrupt(transition, () => f.approve(r, scope));
  await interrupt(transition, () => f.approve(r, scope), miss);
  await json(f.approve(r, scope));
  await interrupt(transition, () => f.revoke(r));
  await interrupt(transition, () => f.revoke(r), miss);
  await interrupt(transition, () => f.claim(r), miss, 401);
  for (const step of [
    'INSERT ON actors', 'INSERT ON actor_secrets',
    'INSERT ON actor_projects WHEN (SELECT count(*) FROM actor_projects WHERE actor_id=NEW.actor_id)=2',
    transition, 'UPDATE OF board_version ON projects',
  ]) {
    await interrupt(step, () => f.claim(r));
    f.clock.now += 60_000;
  }
  // Both node_edges foreign keys are deferred: the application has built its
  // response and staged both versions by the time COMMIT itself fails.
  await interrupt('UPDATE OF board_version ON projects', () => f.claim(r),
    "INSERT INTO node_edges VALUES(NEW.id,'missing-child','missing-parent')");
  assert.deepEqual(await json(f.status(r)), { status: 'approved' });
  const result = await json<Enrollment>(f.claim(r));
  assert.deepEqual(result.projects?.sort(), scope.projects.sort());
  assert.deepEqual(f.events.sort(), [[p.id, p.boardVersion + 1], [q.id, q.boardVersion + 1]].sort());
  assert.deepEqual((await f.actors()).map(a => a.slug), ['admin', 'atomic']);
});

test('only a changed public roster publishes: no invalidation for full boards, dynamic access or unrelated projects', async t => {
  const f = await setup(t);
  const visible = await f.create('visible');
  const full = await f.create('packed');
  const other = await f.create('unrelated');
  f.db.exec(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<4096)
    INSERT INTO actors(id,slug,name,color,icon,origin)
    SELECT 'past:'||n,'past:'||n,'Past','#123456','user','snapshot' FROM history`);
  f.db.prepare("INSERT INTO project_authors SELECT ?,id FROM actors WHERE origin='snapshot'").run(full.id);
  f.events.length = 0;
  const a = await f.submit('dynamic');
  const b = await f.submit('member');
  await json(f.approve(a));
  await json(f.approve(b, explicit(full.id, visible.id)));
  await json(f.claim(a));
  assert.deepEqual(f.events, []);
  const { actor } = await json<Enrollment>(f.claim(b));
  assert.deepEqual(f.events, [[visible.id, visible.boardVersion + 1]]);
  for (const p of [visible, full, other]) {
    const board = boardSchema.parse(await json(f.get(`/projects/${p.id}/board`)));
    assert.equal(board.actors.some(item => item.id === actor.id), p === visible);
    assert.equal(board.project.boardVersion, p.boardVersion + Number(p === visible));
  }
});

test('generated proofs and token stay out of database pages, WAL, receipts, logs, admin DTOs and project channels', async t => {
  const f = await setup(t, true);
  const logs: string[] = [];
  for (const key of ['error', 'log', 'info', 'warn', 'debug'] as const) {
    t.mock.method(console, key, (...args: unknown[]) => {
      logs.push(formatWithOptions({ depth: null, maxStringLength: null }, ...args));
    });
  }
  f.db.exec('PRAGMA wal_autocheckpoint=0');
  const p = await json<Project>(f.write('/projects', { slug: 'public', name: 'Public' },
    { ...f.admin, 'Idempotency-Key': randomUUID() }));
  const path = `/projects/${p.id}`;
  const viewer = await f.login('viewer');
  const stream = await fetch(`${f.base}/stream?projectId=${p.id}`, { headers: viewer, signal: AbortSignal.timeout(10_000) });
  assert.equal(stream.status, 200);
  const views = async () => ({
    board: boardSchema.parse(await json(f.get(path + '/board', {}))),
    snapshot: snapshotSchema.parse(await json(f.get(path + '/snapshot'))),
    projects: await json(f.get('/projects', viewer)), admin: await json(f.get('/whoami')),
    viewer: await json(f.get('/whoami', viewer)), open: await json(f.get('/whoami', {})),
    grants: await json(f.get('/tokens')), actors: await f.actors(),
  });
  const initial = await views();
  const receipts = f.db.prepare('SELECT * FROM board_requests').all();
  assert.deepEqual(JSON.parse(String(receipts[0].response)), p);
  const fields = { name: '<img src=x onerror=alert(1)>', color: '#123456', icon: 'rocket' };
  const r = await f.submit('private', fields, '192.0.2.7');
  const secrets = [r.pollSecret, r.claimSecret];
  const row = f.row(r)!;
  const hashes = [String(row.poll_digest), String(row.claim_digest)];
  const external: unknown[] = [];
  const projectData: unknown[] = [];
  function scanPages(marker = r.requestId) {
    const file = join(f.dir, 'braidwall.sqlite');
    const wal = readFileSync(file + '-wal');
    assert.ok(wal.includes(marker), 'expected committed data in WAL');
    assert.equal(f.db.prepare('PRAGMA wal_checkpoint(FULL)').get()!.busy, 0);
    const main = readFileSync(file);
    assert.ok(main.includes(r.requestId), 'expected request data in checkpointed pages');
    for (const secret of secrets) {
      for (const value of [secret, Buffer.from(secret.replace(/^bw_act_/, ''), 'base64url')]) {
        assert.ok(!wal.includes(value), 'plaintext in WAL');
        assert.ok(!main.includes(value), 'plaintext in database pages');
      }
    }
    assert.deepEqual(f.db.prepare('SELECT * FROM board_requests').all(), receipts);
  }
  const expected = { ...pending(r, 'private'), ...fields };
  const queue = await f.list();
  assert.deepEqual(queue.requests, [expected]);
  external.push(queue, await json(f.status(r)));
  assert.deepEqual(await views(), initial);
  scanPages();
  const scope = explicit(p.id);
  external.push(await json(f.approve(r, scope)), await f.list(), await json(f.status(r)));
  const refused = await f.submit('refused');
  const canceled = await f.submit('canceled');
  secrets.push(refused.pollSecret, refused.claimSecret, canceled.pollSecret, canceled.claimSecret);
  external.push(await json(f.reject(refused)), await json(f.approve(canceled)), await json(f.revoke(canceled)));
  assert.deepEqual(await views(), initial);
  scanPages();
  const { actor, token } = await json<Enrollment>(f.claim(r));
  assert.deepEqual(actor, { id: actor.id, slug: 'private', origin: 'actor', revoked: false, ...fields });
  secrets.push(token);
  const tokenHash = String(f.db.prepare('SELECT digest FROM actor_secrets WHERE actor_id=?').get(actor.id)!.digest);
  assert.equal(tokenHash, digest(token));
  hashes.push(tokenHash);
  external.push(await f.list(), await json(f.receipt(r)), await json(f.claim(r), 401), await json(f.status(r), 401));
  scanPages();
  const after = await views();
  assert.deepEqual(after.board.actors.find(item => item.id === actor.id), actor);
  assert.deepEqual(after.snapshot.actors, []);
  assert.deepEqual(after.admin, initial.admin);
  assert.deepEqual(after.viewer, initial.viewer);
  assert.deepEqual(after.open, initial.open);
  await json(f.write('/auth/logout', {}, viewer));
  const frames = await stream.text();
  const frame = (boardVersion: number) => `data: ${JSON.stringify({ projectId: p.id, boardVersion })}\n\n`;
  assert.equal(frames, frame(p.boardVersion) + frame(p.boardVersion + 1) + 'event: revoked\ndata: {}\n\n');
  const auth = bearer(token);
  await json(f.write(path + '/lanes', { slug: 'credit', name: 'Credit' }, auth));
  const snapshot = snapshotSchema.parse(await json(f.get(path + '/snapshot', auth)));
  assert.deepEqual(snapshot.actors, [actor]);
  projectData.push(frames, after, snapshot, await json(f.get(path + '/board', auth)), await json(f.get('/whoami', auth)));
  // Exercise the unexpected-error logger with an actual credential-bearing error.
  const prepare = f.db.prepare.bind(f.db);
  try {
    f.db.prepare = () => { throw new Error('test\n' + secrets.join(' ')); };
    external.push(await json(f.status(refused), 500));
  } finally {
    f.db.prepare = prepare;
  }
  assert.ok(logs.length > 0);
  const visible = JSON.stringify([external, projectData, logs, receipts]);
  for (const value of [...secrets, ...hashes]) assert.ok(!visible.includes(value), 'credential or digest disclosed');
  const publicData = JSON.stringify(projectData);
  for (const value of [r.requestId, r.code, refused.requestId, canceled.requestId, expected.sourceIp]) {
    assert.ok(!publicData.includes(value), 'request metadata disclosed outside the drawer');
  }
  scanPages(p.id);
});
