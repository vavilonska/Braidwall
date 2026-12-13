import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { artifactUrl, type Actor, type Board, type Grant, type Identity, type Lane, type Preview, type Project, type Snapshot, type WallNode } from '@braidwall/shared';
import { fixture } from './fixture.ts';

type Headers = Record<string, string>;
type Issued = Grant & { token: string; url?: string };
type Enrolled = { actor: Actor; token: string; projects: string[] };
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const asKey = (token: string, alias: string) => ({ ...bearer(token), 'X-Braidwall-Actor': alias });

async function json<T>(response: Promise<Response>): Promise<T> {
  const res = await response;
  assert.ok(res.ok, `Unexpected status ${res.status}`);
  return await res.json() as T;
}

async function denied(response: Promise<Response>, ...codes: number[]) {
  const res = await response;
  assert.ok(codes.includes(res.status), `Expected ${codes.join('/')} but got ${res.status}`);
  await res.body?.cancel();
}

async function setup(t: TestContext, open = false) {
  const f = await fixture({ open });
  t.after(f.close);
  const admin = await f.login();
  const get = (path: string, headers?: Headers) => f.request(path, { headers });
  const write = (path: string, body: unknown, headers = admin, method = 'POST') => f.request(path, { body, headers, method });
  const create = (slug: string) => json<Project>(write('/projects', { slug, name: slug }));
  const first = await create('one');
  const other = await create('two');
  const p = `/projects/${first.id}`;
  const q = `/projects/${other.id}`;
  const grant = (kind: Grant['kind'], limits = {}) => json<Issued>(write('/tokens', { kind, projects: [first.id], ...limits }));
  const enroll = (token: string, slug: string, extra = {}) => write('/auth/enroll', { token, slug, name: slug, ...extra }, {});
  const grants = () => json<Grant[]>(get('/tokens', admin));
  const actors = () => json<Actor[]>(get('/actors', admin));
  const board = (path = p) => json<Board>(get(path + '/board', admin));
  const revoke = (g: Grant) => json(write(`/tokens/${g.id}`, {}, admin, 'DELETE'));
  const streamPath = `/stream?projectId=${first.id}`;
  async function stream(headers: Headers, projectId = first.id) {
    const response = await fetch(`${f.base}/stream?projectId=${projectId}`, { headers, signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /^text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-accel-buffering'), 'no');
    assert.equal(response.headers.get('content-encoding'), 'identity');
    const reader = response.body!.getReader();
    let buffer = '';
    const decoder = new TextDecoder();
    async function frame() {
      while (!buffer.includes('\n\n')) {
        const result = await reader.read();
        if (result.done) return null;
        buffer += decoder.decode(result.value, { stream: true });
      }
      const end = buffer.indexOf('\n\n');
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      return frame;
    }
    async function version() {
      const line = await frame();
      assert.ok(line?.startsWith('data: '));
      return JSON.parse(line!.slice(6)) as { projectId: string; boardVersion: number };
    }
    async function disconnected() {
      assert.match((await frame()) ?? '', /^event: revoked\n/);
      assert.equal(await frame(), null);
    }
    return { version, disconnected, cancel: () => reader.cancel() };
  }
  return { ...f, admin, get, write, first, other, p, q, grant, grants, enroll, revoke, actors, board, streamPath, stream };
}

test('protected authentication, exact origin, cookie flags, CSRF and credential separation', async t => {
  const f = await setup(t);
  const { get, write, admin, origin } = f;
  for (const path of ['/projects', f.p + '/board', '/actors', '/tokens', '/whoami', f.streamPath]) {
    await denied(get(path), 401);
  }
  assert.equal(await json(get('/whoami?optional=1')), null);
  const body = { role: 'admin', password: f.adminPassword };
  await denied(write('/auth/login', body, {}), 403);
  await denied(write('/auth/login', body, { Origin: origin + '.invalid' }), 403);
  await denied(write('/auth/login', body, { Origin: origin, 'Content-Type': 'text/plain' }), 415);
  await denied(write('/auth/login', body, admin), 400);
  const login = await write('/auth/login', body, { Origin: origin });
  const cookie = login.headers.get('set-cookie')!;
  for (const flag of ['HttpOnly', 'SameSite=Lax', 'Path=/']) assert.ok(cookie.includes(flag));
  assert.doesNotMatch(cookie, /Domain=/i);
  const identity = await login.json() as Identity;
  assert.equal(identity.role, 'admin');
  assert.equal(identity.actor?.id, 'admin');
  assert.ok(identity.csrf);
  assert.ok(!JSON.stringify(identity).includes(cookie.split(';')[0].split('=')[1]));
  const { Cookie, Origin } = admin;
  const project = { slug: 'forbidden', name: 'forbidden' };
  await denied(write('/projects', project, { Cookie, Origin }), 403);
  await denied(write('/projects', project, { Cookie, 'X-Braidwall-CSRF': admin['X-Braidwall-CSRF'] }), 403);
  await denied(write('/projects', project, { ...admin, Origin: 'null' }), 403);
  await denied(write('/projects', project, { ...admin, 'X-Braidwall-CSRF': identity.csrf }), 403);
  await denied(write('/auth/logout', {}, { Cookie, Origin }), 403);
  await denied(get('/auth/logout', admin), 404, 405);
  await denied(get('/projects', { Cookie: `${Cookie}; ${Cookie}` }), 400);
  await denied(get('/projects', { Cookie, ...bearer('invalid') }), 400, 401);
  await denied(get(f.streamPath, { Cookie, Origin: 'https://other.invalid' }), 403);
  await denied(get(f.streamPath + '&token=invalid', { Cookie }), 400);
  assert.equal((await json<Project[]>(get('/projects', admin))).length, 2);
  const viewer = await f.login('viewer');
  assert.equal((await json<Identity>(get('/whoami', viewer))).role, 'viewer');
  assert.ok((await get(f.p + '/board', viewer)).ok);
  for (const path of ['/tokens', '/actors', f.p + '/snapshot']) await denied(get(path, viewer), 403);
  await denied(write('/projects', project, viewer), 403);
  await denied(write('/auth/password', body, viewer), 403);
  await denied(write(f.p + '/lanes', project, viewer), 403);
});

test('open is read-only; malformed, mixed, expired and logged-out credentials never fall back', async t => {
  const f = await setup(t, true);
  assert.equal((await json<Identity>(f.get('/whoami'))).role, 'open');
  assert.ok((await f.get(f.p + '/board')).ok);
  const stream = await f.stream({});
  assert.equal((await stream.version()).projectId, f.first.id);
  await stream.cancel();
  for (const path of ['/tokens', '/actors', f.p + '/snapshot']) await denied(f.get(path), 403);
  await denied(f.write(f.p + '/lanes', { slug: 'x', name: 'X' }, {}), 403);
  const name = f.admin.Cookie.split('=')[0];
  const invalid: Headers[] = [{ Cookie: `${name}=` }, { Cookie: `${name}=invalid` }, bearer('invalid'), { Authorization: 'Basic xyz' }];
  for (const headers of invalid) {
    await denied(f.get('/whoami?optional=1', headers), 401);
    await denied(f.get('/projects', headers), 401);
    await denied(f.get(f.streamPath, headers), 401);
  }
  const viewer = await f.login('viewer');
  const active = await f.stream(viewer);
  await active.version();
  await json(f.write('/auth/logout', {}, viewer));
  await active.disconnected();
  await denied(f.get(f.streamPath, viewer), 401);
  await denied(f.get('/projects', viewer), 401);
  f.db.prepare("UPDATE sessions SET expires_at=0 WHERE role='admin'").run();
  await denied(f.get('/whoami', f.admin), 401);
  await denied(f.get(f.streamPath, f.admin), 401);
});

test('password changes terminate all affected streams and sessions, not the other role', async t => {
  const f = await setup(t);
  const viewer = await f.login('viewer');
  const second = await f.login('viewer');
  const admin = await f.stream(f.admin);
  const a = await f.stream(viewer);
  const b = await f.stream(second);
  await Promise.all([admin.version(), a.version(), b.version()]);
  const password = randomUUID();
  await json(f.write('/auth/password', { role: 'viewer', password }));
  await Promise.all([a.disconnected(), b.disconnected()]);
  for (const headers of [viewer, second]) await denied(f.get(f.streamPath, headers), 401);
  const login = (value: string) => f.write('/auth/login', { role: 'viewer', password: value }, { Origin: f.origin });
  await denied(login(f.viewPassword), 401);
  assert.equal((await json<Identity>(login(password))).role, 'viewer');
  await json(f.write('/auth/password', { role: 'admin', password: randomUUID() }));
  await admin.disconnected();
  await denied(f.get('/whoami', f.admin), 401);
  await denied(f.write('/auth/login', { role: 'admin', password: f.adminPassword }, { Origin: f.origin }), 401);
});

test('TV prefetch cannot consume a ticket; atomic pairing produces an independent scoped, revocable stream', async t => {
  const f = await setup(t, true);
  const grant = await f.grant('tv');
  assert.equal(grant.url, `${f.origin}/tv#${grant.token}`);
  assert.ok((await fetch(grant.url!, { headers: { Purpose: 'prefetch' } })).ok);
  await denied(f.get('/auth/tv/redeem?ticket=' + grant.token), 404, 405);
  const pair = (headers: Headers) => f.write('/auth/tv/redeem', { ticket: grant.token }, headers);
  await denied(pair({}), 403);
  await denied(pair({ Origin: 'https://invalid.example' }), 403);
  await denied(pair(f.admin), 400);
  assert.equal((await f.grants())[0].usesCount, 0);
  const responses = await Promise.all([pair({ Origin: f.origin }), pair({ Origin: f.origin })]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 401]);
  const result = responses.find(r => r.ok)!;
  const identity = await result.json() as Identity;
  assert.equal(identity.role, 'tv_session');
  assert.deepEqual(identity.projects, [f.first.id]);
  const tv = { Cookie: result.headers.get('set-cookie')!.split(';')[0], Origin: f.origin, 'X-Braidwall-CSRF': identity.csrf! };
  assert.notEqual(tv.Cookie, f.admin.Cookie);
  await denied(pair({ Origin: f.origin }), 401);
  // The short pairing deadline must not also be the paired device's deadline.
  f.db.prepare('UPDATE tokens SET expires_at=0 WHERE id=?').run(grant.id);
  assert.deepEqual((await json<Project[]>(f.get('/projects', tv))).map(p => p.id), [f.first.id]);
  await denied(f.get(f.q + '/board', tv), 403, 404);
  await denied(f.get('/stream?projectId=' + f.other.id, tv), 403);
  await denied(f.get(f.p + '/snapshot', tv), 403);
  await denied(f.get('/tokens', tv), 403);
  await denied(f.write(f.p + '/lanes', { slug: 'a', name: 'A' }, tv), 403);
  const tvStream = await f.stream(tv);
  const current = (await f.board()).project.boardVersion;
  assert.deepEqual(await tvStream.version(), { projectId: f.first.id, boardVersion: current });
  await json(f.write(f.q + '/lanes', { slug: 'elsewhere', name: 'Elsewhere' }));
  await json(f.write(f.p + '/lanes', { slug: 'here', name: 'Here' }));
  assert.deepEqual(await tvStream.version(), { projectId: f.first.id, boardVersion: current + 1 });
  await f.revoke(grant);
  await tvStream.disconnected();
  await denied(f.get(f.streamPath, tv), 401);
  await denied(f.get('/whoami', tv), 401);
  await denied(pair({ Origin: f.origin }), 401);
  assert.equal((await json<Identity>(f.get('/whoami', f.admin))).role, 'admin');
});

test('Join conflict rolls back use; concurrent last use cannot sign two actors or hijack a profile', async t => {
  const f = await setup(t);
  const initial = await f.grant('join');
  const alice = await json<Enrolled>(f.enroll(initial.token, 'alice'));
  const grant = await f.grant('join', { maxUses: 1 });
  await denied(f.enroll(grant.token, 'alice', { name: 'Hijacked' }), 409);
  await denied(f.enroll(grant.token, 'admin'), 409);
  await denied(f.enroll(grant.token, 'bad', { color: 'url(javascript:alert(1))' }), 400);
  await denied(f.enroll(grant.token, 'bad', { icon: '<svg onload=alert(1)>' }), 400);
  assert.equal((await f.grants()).find(g => g.id === grant.id)?.usesCount, 0);
  const attempts = await Promise.all(['one', 'two', 'three'].map(slug => f.enroll(grant.token, slug)));
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401, 401]);
  const winner = await attempts.find(r => r.ok)!.json() as Enrolled;
  const actors = await f.actors();
  assert.deepEqual(actors.find(a => a.id === alice.actor.id), alice.actor);
  assert.equal(actors.filter(a => a.origin === 'actor').length, 2);
  assert.equal((await f.grants()).find(g => g.id === grant.id)?.usesCount, 1);
  const auth = bearer(alice.token);
  const second = bearer(winner.token);
  assert.deepEqual((await json<Project[]>(f.get('/projects', auth))).map(p => p.id), [f.first.id]);
  await denied(f.get('/projects', { ...auth, Cookie: f.admin.Cookie }), 400, 401);
  await denied(f.get(f.q + '/board', auth), 403, 404);
  await denied(f.get(f.streamPath, auth), 403);
  await denied(f.get('/tokens', auth), 403);
  await denied(f.write('/tokens', { kind: 'join', projects: [f.first.id] }, auth), 403);
  await denied(f.write('/projects', { slug: 'third', name: 'Third' }, auth), 403);
  await denied(f.write(f.p, { archived: true, expectedVersion: 1 }, auth, 'PATCH'), 403);
  await denied(f.write(`/actors/${alice.actor.id}`, { name: 'changed' }, second, 'PATCH'), 403);
  const lane = await json<Lane>(f.write(f.p + '/lanes', { slug: 'a', name: 'A' }, auth));
  const data = { laneId: lane.id, slug: 'note', title: 'Note', actors: [winner.actor.id] };
  await denied(f.write(f.p + '/nodes', { ...data, submittedBy: winner.actor.id }, auth), 400);
  const node = await json<WallNode>(f.write(f.p + '/nodes', data, auth));
  assert.equal(node.submittedBy, alice.actor.id);
  assert.deepEqual(node.actors, [winner.actor.id]);
  const patch = { title: 'Hijacked', expectedVersion: node.version };
  await denied(f.write(`${f.p}/nodes/${node.id}`, patch, second, 'PATCH'), 403);
  const snapshot = await json(f.get(f.p + '/snapshot', auth));
  await denied(f.write(f.p + '/snapshot/preview', { snapshot, mode: 'merge' }, auth), 403);
  await denied(f.write(f.p + '/snapshot/import', { snapshot, mode: 'merge', confirmation: randomUUID(), boardVersion: 1 }, auth), 403);
  const visible = JSON.stringify([snapshot, actors, await f.grants(), await json(f.get('/whoami', auth))]);
  const persisted = JSON.stringify(['tokens', 'sessions', 'actor_secrets', 'passwords'].map(table => f.db.prepare(`SELECT * FROM ${table}`).all()));
  for (const secret of [f.adminPassword, f.viewPassword, f.admin.Cookie.split('=')[1], alice.token, initial.token, grant.token, winner.token]) {
    assert.ok(!visible.includes(secret) && !persisted.includes(secret));
  }
  const route = `/actors/${alice.actor.id}`;
  const updated = await json<Actor>(f.write(route, { expectedName: 'alice', name: 'Updated', color: '#123456' }, f.admin, 'PATCH'));
  assert.deepEqual((await json<Identity>(f.get('/whoami', auth))).actor, updated);
  await denied(f.write(route, { expectedName: 'alice', name: 'Stale' }, f.admin, 'PATCH'), 409);
  await json(f.write(route, { revoked: true }, f.admin, 'PATCH'));
  await denied(f.get('/whoami', auth), 401);
  await denied(f.write(route, { revoked: false }, f.admin, 'PATCH'), 400);
  await denied(f.write(f.p + '/lanes', { slug: 'after', name: 'After' }, auth), 401);
});

test('scoped enrollment, rename and revocation leave another board, stream and import preview intact', async t => {
  const f = await setup(t);
  const snapshot = await json<Snapshot>(f.get(f.q + '/snapshot', f.admin));
  snapshot.project.name = 'Restored';
  const request = { mode: 'replace', snapshot };
  const { boardVersion, confirmation, conflicts } = await json<Preview>(f.write(f.q + '/snapshot/preview', request));
  assert.deepEqual(conflicts, []);
  const a = await f.stream(f.admin);
  const b = await f.stream(f.admin, f.other.id);
  let version = (await a.version()).boardVersion;
  assert.deepEqual(await b.version(), { projectId: f.other.id, boardVersion });

  const { actor } = await json<Enrolled>(f.enroll((await f.grant('join')).token, 'scoped'));
  assert.deepEqual(await a.version(), { projectId: f.first.id, boardVersion: ++version });
  assert.deepEqual((await f.board()).actors.find(item => item.id === actor.id), actor);
  assert.equal((await f.board(f.q)).project.boardVersion, boardVersion);
  const route = `/actors/${actor.id}`;
  await json(f.write(route, { name: 'Renamed' }, f.admin, 'PATCH'));
  assert.equal((await a.version()).boardVersion, ++version);
  await json(f.write(route, { name: 'Renamed' }, f.admin, 'PATCH'));
  await json(f.write(route, { revoked: true }, f.admin, 'PATCH'));
  assert.equal((await a.version()).boardVersion, ++version);
  const current = await f.board();
  assert.equal(current.project.boardVersion, version);
  assert.deepEqual(current.actors.find(item => item.id === actor.id), { ...actor, name: 'Renamed', revoked: true });
  assert.equal((await f.board(f.q)).project.boardVersion, boardVersion);

  const restored = await json<Board>(f.write(f.q + '/snapshot/import', { ...request, boardVersion, confirmation }));
  assert.equal(restored.project.name, 'Restored');
  assert.equal(restored.project.boardVersion, boardVersion + 1);
  // Import must be B's first update. Logout fences both queues, even if a
  // spurious notification happened to carry the same version as the import.
  assert.deepEqual(await b.version(), { projectId: f.other.id, boardVersion: boardVersion + 1 });
  await json(f.write('/auth/logout', {}));
  await Promise.all([a.disconnected(), b.disconnected()]);
});

test('write-key profile changes follow attribution, not grant scope, once per project per transaction', async t => {
  const f = await setup(t);
  const key = await f.grant('write_key', { projects: [f.first.id, f.other.id] });
  const lane = await json<Lane>(f.write(f.p + '/lanes', { name: 'Data', slug: 'data' }, asKey(key.token, 'one')));
  await json(f.write(f.p + '/now/start', { slug: 'work', title: 'Work' }, asKey(key.token, 'two')));
  const before = (await f.board()).project.boardVersion;
  await json(f.write(`/actors/${lane.submittedBy}`, { name: 'New name' }, f.admin, 'PATCH'));
  const renamed = await json<Snapshot>(f.get(f.p + '/snapshot', f.admin));
  assert.equal(renamed.project.boardVersion, before + 1);
  assert.equal(renamed.actors.find(item => item.id === lane.submittedBy)?.name, 'New name');
  await f.revoke(key);
  const after = await f.board();
  assert.equal(after.project.boardVersion, before + 2);
  assert.deepEqual(after.actors.filter(item => item.origin === 'key').map(item => item.revoked), [true, true]);
  assert.equal((await f.board(f.q)).project.boardVersion, f.other.boardVersion);
});

test('registered profiles outside a full board roster do not invalidate it', async t => {
  const f = await setup(t);
  f.db.exec(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<4096)
    INSERT INTO actors(id,slug,name,color,icon,origin)
    SELECT 'past:'||n,'past:'||n,'Past','#123456','user','snapshot' FROM history`);
  f.db.prepare("INSERT INTO project_authors SELECT ?,id FROM actors WHERE origin='snapshot'").run(f.other.id);
  const grant = await f.grant('join', { projects: [f.first.id, f.other.id] });
  const { actor } = await json<Enrolled>(f.enroll(grant.token, 'both'));
  const other = await f.board(f.q);
  assert.equal(other.actors.some(item => item.id === actor.id), false);
  assert.equal(other.project.boardVersion, f.other.boardVersion);
  assert.equal((await f.board()).project.boardVersion, f.first.boardVersion + 1);
});

test('write-key aliases materialize only upon successful write, remain scoped to their key and show their origin', async t => {
  const f = await setup(t);
  const alice = await json<Enrolled>(f.enroll((await f.grant('join')).token, 'alice'));
  const key = await f.grant('write_key');
  const another = await f.grant('write_key');
  const first = asKey(key.token, 'alice');
  const second = asKey(another.token, 'alice');
  const other = asKey(key.token, 'other');
  const before = await f.actors();
  const identity = await json<Identity>(f.get('/whoami', first));
  assert.equal(identity.role, 'write_key');
  assert.deepEqual(identity.projects, [f.first.id]);
  assert.equal(identity.actor?.id, `key:${key.id}:alice`);
  assert.equal(identity.actor?.origin, 'key');
  await denied(f.get('/whoami', bearer(key.token)), 400);
  await denied(f.get('/whoami', asKey(key.token, 'key:other:alice')), 400);
  await denied(f.get('/whoami', asKey(key.token, 'a b')), 400);
  await denied(f.get(f.streamPath, first), 403);
  await denied(f.get(f.p + '/snapshot', first), 403);
  await denied(f.get('/actors', first), 403);
  await denied(f.write('/tokens', { kind: 'join', projects: [f.first.id] }, first), 403);
  await denied(f.get(f.q + '/board', first), 403, 404);
  const lane = { name: 'Data', slug: 'data', displayName: '数据机器人' };
  await denied(f.write(f.q + '/lanes', lane, first), 403, 404);
  await denied(f.write('/projects', lane, first), 403);
  await denied(f.write(f.p + '/lanes', { ...lane, color: 'invalid' }, first), 400);
  await denied(f.write(`/actors/${alice.actor.id}`, { name: 'changed' }, first, 'PATCH'), 403);
  assert.deepEqual(await f.actors(), before);
  const written = await json<Lane>(f.write(f.p + '/lanes', lane, first));
  assert.equal(written.submittedBy, identity.actor?.id);
  const patch = { name: 'Changed', expectedVersion: written.version };
  for (const headers of [second, other, bearer(alice.token)]) {
    await denied(f.write(`${f.p}/lanes/${written.id}`, patch, headers, 'PATCH'), 403);
  }
  assert.equal((await f.actors()).filter(a => a.origin === 'key').length, 1);
  const secondLane = await json<Lane>(f.write(f.p + '/lanes', { ...lane, slug: 'second' }, second));
  assert.equal(secondLane.submittedBy, `key:${another.id}:alice`);
  const board = await f.board();
  const alias = board.actors.find(a => a.id === written.submittedBy);
  assert.equal(alias?.name, lane.displayName);
  assert.equal(alias?.origin, 'key');
  assert.deepEqual((await f.actors()).find(a => a.id === alice.actor.id), alice.actor);
  await json(f.write(`/actors/${written.submittedBy}`, { revoked: true }, f.admin, 'PATCH'));
  await denied(f.get('/whoami', first), 401);
  await denied(f.write(f.p + '/lanes', { ...lane, slug: 'again' }, first), 401);
  assert.equal((await json<Identity>(f.get('/whoami', other))).role, 'write_key');
  await f.revoke(key);
  await denied(f.get('/whoami', other), 401);
  assert.equal((await json<Identity>(f.get('/whoami', second))).actor?.id, secondLane.submittedBy);
  assert.equal((await json<Identity>(f.get('/whoami', bearer(alice.token)))).actor?.id, alice.actor.id);
});

test('expired and revoked grants, independent credential and source limits, uniform denial', async t => {
  const f = await setup(t);
  const expired = await f.grant('join');
  const revoked = await f.grant('join');
  const key = await f.grant('write_key');
  const tv = await f.grant('tv');
  f.db.prepare('UPDATE tokens SET expires_at=0 WHERE id IN (?,?,?)').run(expired.id, key.id, tv.id);
  await f.revoke(revoked);
  await denied(f.get('/whoami', asKey(key.token, 'alias')), 401);
  await denied(f.write('/auth/tv/redeem', { ticket: tv.token }, { Origin: f.origin }), 401);
  const unknown = randomUUID();
  const denials = await Promise.all([expired.token, revoked.token, unknown].map(token => f.enroll(token, 'a')));
  for (const r of denials) assert.equal(r.status, 401);
  const texts = await Promise.all(denials.map(r => r.text()));
  assert.equal(new Set(texts).size, 1);
  for (let i = 1; i < 12; i++) await denied(f.enroll(unknown, 'a'), 401);
  await denied(f.enroll(unknown, 'a'), 429);
  for (let i = 15; i < 30; i++) await denied(f.enroll(randomUUID(), 'a'), 401);
  await denied(f.write('/auth/enroll', { token: randomUUID(), slug: 'a', name: 'A' }, { 'X-Forwarded-For': '192.0.2.20' }), 429);
  assert.ok((await f.grants()).every(g => !g.usesCount));
});

test('write-key quota is shared across aliases; a different grant is independent', async t => {
  const f = await setup(t);
  const first = await f.grant('write_key');
  const second = await f.grant('write_key');
  for (let i = 0; i < 120; i++) {
    const account = await json<Identity>(f.get('/whoami', asKey(first.token, `worker-${i}`)));
    assert.equal(account.role, 'write_key');
  }
  await denied(f.get('/whoami', asKey(first.token, 'different')), 429);
  assert.equal((await json<Identity>(f.get('/whoami', asKey(second.token, 'different')))).role, 'write_key');
  assert.ok((await f.actors()).every(a => a.origin !== 'key'));
});

test('an open stream expires on its own without waiting for another board event', async t => {
  const f = await setup(t);
  const viewer = await f.login('viewer');
  f.db.prepare("UPDATE sessions SET expires_at=? WHERE role='viewer'").run(Date.now() + 750);
  const stream = await f.stream(viewer);
  await stream.version();
  await stream.disconnected();
  await denied(f.get(f.streamPath, viewer), 401);
});

test('absent admin stays disabled, later bootstrap is allowed, and password rotation survives restart', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bw-auth-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 4 }));
  const Origin = 'https://board.invalid';
  const config = { dataDir, host: '127.0.0.1', publicUrl: Origin, port: 443, trustProxy: false, open: true };
  const original = randomUUID();
  const rotated = randomUUID();
  for (const phase of ['disabled', 'bootstrap', 'restart']) {
    const { app, hub, db } = createApp({ ...config, adminPassword: phase === 'disabled' ? undefined : original });
    try {
      const headers = { Origin, 'Content-Type': 'application/json' };
      const auth = (password: string) => app.request(`${Origin}/api/v1/auth/login`, {
        method: 'POST', headers, body: JSON.stringify({ role: 'admin', password }),
      });
      const options = await app.request(`${Origin}/api/v1/auth/options`);
      assert.deepEqual(await options.json(), { admin: phase !== 'disabled', viewer: false });
      if (phase !== 'bootstrap') {
        assert.equal((await auth(original)).status, 401);
        if (phase === 'restart') assert.equal((await auth(rotated)).status, 200);
        continue;
      }
      const login = await auth(original);
      assert.equal(login.status, 200);
      const cookie = login.headers.get('set-cookie')!;
      assert.match(cookie, /; Secure/i);
      const identity = await login.json() as Identity;
      const change = await app.request(`${Origin}/api/v1/auth/password`, {
        method: 'POST', headers: { ...headers, Cookie: cookie.split(';')[0], 'X-Braidwall-CSRF': identity.csrf! },
        body: JSON.stringify({ role: 'admin', password: rotated }),
      });
      assert.equal(change.status, 200);
    } finally {
      hub.close();
      db.close();
    }
  }
});

test('untrusted artifacts are never interpreted as executable links', () => {
  for (const text of ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', '<img src=x onerror=alert(1)>']) {
    assert.equal(artifactUrl(text), null);
  }
});
