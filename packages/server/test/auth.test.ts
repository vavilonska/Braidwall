import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/app.ts';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  actorSchema, artifactUrl, snapshotSchema, type Actor, type Board, type Grant, type Identity, type Lane,
  type ManagedActor, type Preview, type Project, type Snapshot, type WallNode,
} from '@braidwall/shared';
import { fixture } from './fixture.ts';

type Headers = Record<string, string>;
type Issued = Grant & { token: string; url?: string };
type Enrolled = Pick<Grant, 'allProjects' | 'canCreateProjects'> & { actor: Actor; token: string; projects: string[] | null };
type SiteAccess = {
  mode: 'open' | 'protected'; viewerEnabled: boolean; viewerConfigured: boolean; managed: boolean; version: number;
};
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

async function site(t: TestContext, open = false) {
  const f = await fixture({ open });
  t.after(f.close);
  const admin = await f.login();
  const get = (path: string, headers?: Headers) => f.request(path, { headers });
  const write = (path: string, body: unknown, headers = admin, method = 'POST') => f.request(path, { body, headers, method });
  const create = (slug: string) => json<Project>(write('/projects', { slug, name: slug }));
  const enroll = (token: string, slug: string, extra = {}) => write('/auth/enroll', { token, slug, name: slug, ...extra }, {});
  const grants = () => json<Grant[]>(get('/tokens', admin));
  const actors = () => json<ManagedActor[]>(get('/actors', admin));
  const profile = async (id: string) => {
    const actor = (await actors()).find(a => a.id === id);
    assert.ok(actor);
    return actor;
  };
  const patch = (id: string, body: unknown, headers = admin) => write(`/actors/${id}`, body, headers, 'PATCH');
  const revoke = (g: Grant) => json(write(`/tokens/${g.id}`, {}, admin, 'DELETE'));
  return { ...f, admin, get, write, create, enroll, grants, actors, profile, patch, revoke };
}

async function setup(t: TestContext, open = false) {
  const f = await site(t, open);
  const { admin, get, write, create } = f;
  const first = await create('one');
  const other = await create('two');
  const p = `/projects/${first.id}`;
  const q = `/projects/${other.id}`;
  const grant = (kind: Grant['kind'], limits = {}) => json<Issued>(write('/tokens', { kind, projects: [first.id], ...limits }));
  const board = (path = p) => json<Board>(get(path + '/board', admin));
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
  // Drain after admin logout: the terminal frame proves no extra event was queued,
  // including duplicates with the right version or a notification for another board.
  async function watch(project = first) {
    const feed = await stream(admin, project.id);
    const expectVersion = async (boardVersion: number) =>
      assert.deepEqual(await feed.version(), { projectId: project.id, boardVersion });
    await expectVersion(project.boardVersion);
    return async (updates: number) => {
      for (let i = 1; i <= updates; i++) await expectVersion(project.boardVersion + i);
      await feed.disconnected();
    };
  }
  return { ...f, first, other, p, q, grant, board, streamPath, stream, watch };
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
  await denied(f.write('/projects', { slug: 'open', name: 'Open' }, { 'Idempotency-Key': randomUUID() }), 403);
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

test('site access requires an administrator, CSRF, a fresh version and explicit confirmation to publish', async t => {
  const f = await setup(t);
  const path = '/admin/site-access';
  const viewer = await f.login('viewer');
  const second = await f.login();
  const actor = await json<Enrolled>(f.enroll((await f.grant('join', {
    allProjects: true, projects: [], canCreateProjects: true,
  })).token, 'global', { supportsAllProjects: true }));
  const read = () => json<SiteAccess>(f.get(path, f.admin));
  const patch = (body: unknown, headers = f.admin) => f.write(path, body, headers, 'PATCH');
  const initial = await read();
  assert.deepEqual(initial, { mode: 'protected', viewerEnabled: true, viewerConfigured: true, managed: false, version: 1 });
  const publish = { mode: 'open', viewerEnabled: true, expectedVersion: initial.version };
  const open = { ...publish, confirmPublic: true };
  await denied(f.get(path), 401);
  for (const headers of [viewer, bearer(actor.token)]) {
    await denied(f.get(path, headers), 403);
    await denied(patch(open, headers), 403);
  }
  await denied(patch(open, { Cookie: f.admin.Cookie, Origin: f.origin }), 403);
  await denied(patch(open, { ...f.admin, Origin: 'https://other.invalid' }), 403);
  for (const invalid of [publish, { ...publish, confirmPublic: false }, { ...open, expectedVersion: undefined },
    { ...open, adminEnabled: false }, { ...open, viewerEnabled: 1 }, { ...open, mode: 'protected' }]) {
    await denied(patch(invalid), 400);
  }
  assert.deepEqual(await read(), initial);
  const results = await Promise.all([patch(open), patch({ mode: 'protected', viewerEnabled: false },
    { ...second, 'If-Match': `\"${initial.version}\"` })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const saved = await read();
  assert.deepEqual(await results.find(r => r.ok)!.json(), saved);
  assert.deepEqual(saved, { ...initial, mode: results[0].ok ? 'open' : 'protected',
    viewerEnabled: results[0].ok, managed: true, version: initial.version + 1 });
  await denied(patch(open), 409);
  assert.deepEqual(await read(), saved);
});

test('site access disconnects precisely the disabled audiences; rotation cannot restore a disabled login', async t => {
  const f = await setup(t, true);
  const path = '/admin/site-access';
  const read = () => json<SiteAccess>(f.get(path, f.admin));
  const patch = (body: object) => f.write(path, body, f.admin, 'PATCH');
  const signin = (password: string) => f.write('/auth/login', { role: 'viewer', password }, { Origin: f.origin });
  const viewer = await f.login('viewer');
  const second = await f.login('viewer');
  const ticket = await f.grant('tv');
  const paired = await f.write('/auth/tv/redeem', { ticket: ticket.token }, { Origin: f.origin });
  assert.equal(paired.status, 200);
  const tv = { Cookie: paired.headers.get('set-cookie')!.split(';')[0] };
  const anonymous = await f.stream({});
  const a = await f.stream(viewer);
  const b = await f.stream(second);
  const admin = await f.stream(f.admin);
  const screen = await f.stream(tv);
  await Promise.all([anonymous.version(), a.version(), b.version(), admin.version(), screen.version()]);
  const initial = await read();
  await denied(f.get(path), 403);
  const disable = { expectedVersion: initial.version, mode: 'open', confirmPublic: true, viewerEnabled: false };
  const disabled = await json<SiteAccess>(patch(disable));
  assert.deepEqual(disabled, { ...initial, managed: true, viewerEnabled: false, version: initial.version + 1 });
  await Promise.all([a.disconnected(), b.disconnected()]);
  for (const headers of [viewer, second]) await denied(f.get('/whoami?optional=1', headers), 401);
  assert.deepEqual(await json(f.get('/auth/options')), { admin: true, viewer: false });
  await denied(signin(f.viewPassword), 401);
  const password = randomUUID();
  await json(f.write('/auth/password', { role: 'viewer', password }));
  await denied(signin(password), 401);
  await denied(patch({ ...disable, viewerEnabled: true, expectedVersion: disabled.version }), 409);
  const rotated = await read();
  assert.equal(rotated.viewerEnabled, false);
  await json(f.write(f.p + '/lanes', { slug: 'shared', name: 'Shared' }));
  assert.equal((await anonymous.version()).boardVersion, f.first.boardVersion + 1);
  const closed = await json<SiteAccess>(patch({ expectedVersion: rotated.version, mode: 'protected', viewerEnabled: false }));
  await anonymous.disconnected();
  await denied(f.get(f.streamPath), 401);
  await denied(f.get(f.p + '/board'), 401);
  assert.equal(await json(f.get('/whoami?optional=1')), null);
  await json(f.write(f.p + '/lanes', { slug: 'private', name: 'Private' }));
  for (const feed of [admin, screen]) {
    assert.equal((await feed.version()).boardVersion, f.first.boardVersion + 1);
    assert.equal((await feed.version()).boardVersion, f.first.boardVersion + 2);
    await feed.cancel();
  }
  const enable = { expectedVersion: closed.version, mode: 'protected', viewerEnabled: true };
  const enabled = await json<SiteAccess>(patch(enable));
  assert.deepEqual(await json(patch({ ...enable, expectedVersion: enabled.version })), enabled);
  await denied(f.get('/whoami', viewer), 401);
  await denied(signin(f.viewPassword), 401);
  assert.equal((await json<Identity>(signin(password))).role, 'viewer');
  assert.deepEqual(await json(f.get('/auth/options')), { admin: true, viewer: true });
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
  await denied(f.write('/projects', { slug: 'tv', name: 'TV' }, { ...tv, 'Idempotency-Key': randomUUID() }), 403);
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

test('all-project Join on an empty site follows future active projects without granting creation or public credit', async t => {
  const f = await site(t, true);
  const grant = await json<Issued>(f.write('/tokens', { kind: 'join', allProjects: true, projects: [] }));
  assert.equal(grant.maxUses, 1);
  assert.equal(grant.canCreateProjects, false);
  await denied(f.enroll(grant.token, 'global'), 400);
  await denied(f.enroll(grant.token, 'global', { supportsAllProjects: false }), 400);
  assert.equal((await f.grants())[0].usesCount, 0);
  assert.deepEqual((await f.actors()).map(a => a.id), ['admin']);
  const { actor, token } = await json<Enrolled>(f.enroll(grant.token, 'global', { supportsAllProjects: true }));
  const auth = bearer(token);
  const projects = () => json<Project[]>(f.get('/projects', auth));
  assert.deepEqual(await projects(), []);
  await f.revoke(grant);
  const body = { slug: 'future', name: 'Future' };
  await denied(f.write('/projects', body, { ...auth, 'Idempotency-Key': randomUUID() }), 403);
  const future = await f.create(body.slug);
  const p = `/projects/${future.id}`;
  assert.deepEqual(await projects(), [future]);
  const board = () => json<Board>(f.get(p + '/board', auth));
  assert.deepEqual((await board()).actors.map(a => a.id), ['admin']);
  const lane = await json<Lane>(f.write(p + '/lanes', body, auth));
  assert.equal(lane.submittedBy, actor.id);
  assert.deepEqual((await board()).actors.map(a => a.id), [actor.id, 'admin']);
  const snapshot = await json<Snapshot>(f.get(p + '/snapshot', auth));
  assert.deepEqual(snapshotSchema.parse(snapshot).actors, [actorSchema.parse(actor)]);
  assert.equal(f.db.prepare('SELECT 1 FROM actor_projects WHERE actor_id=?').get(actor.id), undefined);
  const archived = await json<Project>(f.write(p, { expectedVersion: future.version }, f.admin, 'DELETE'));
  assert.deepEqual(await projects(), []);
  await denied(f.get(p + '/board', auth), 404);
  await denied(f.write(p + '/lanes', { slug: 'hidden', name: 'Hidden' }, auth), 404);
  const restored = await json<Project>(f.write(p, { archived: false, expectedVersion: archived.version }, f.admin, 'PATCH'));
  assert.deepEqual(await projects(), [restored]);
  assert.deepEqual((await board()).lanes, [lane]);
  assert.deepEqual(await f.profile(actor.id), {
    ...actor, allProjects: true, projects: [], canCreateProjects: false, profileVersion: 1,
  });
});

test('Join copies scope and creation independently; only the admin DTO includes management version', async t => {
  const f = await setup(t);
  for (const allProjects of [false, true]) {
    for (const canCreateProjects of [false, true]) {
      const scope = { allProjects, canCreateProjects, projects: allProjects ? [] : [f.first.id] };
      const maxUses = allProjects || canCreateProjects ? 1 : null;
      const grant = await f.grant('join', { ...scope, maxUses });
      const listed = (await f.grants()).find(g => g.id === grant.id)!;
      for (const item of [grant, listed]) {
        assert.equal(item.maxUses, maxUses);
        assert.equal(item.allProjects, allProjects);
        assert.equal(item.canCreateProjects, canCreateProjects);
        assert.deepEqual(item.projects, scope.projects);
      }
      const slug = `agent-${allProjects}-${canCreateProjects}`;
      const result = await json<Enrolled>(f.enroll(grant.token, slug, { supportsAllProjects: true }));
      const actor = actorSchema.parse(result.actor);
      const online = { ...scope, projects: allProjects ? null : scope.projects };
      assert.deepEqual(result.projects, online.projects);
      assert.equal(result.allProjects, allProjects);
      assert.equal(result.canCreateProjects, canCreateProjects);
      const auth = bearer(result.token);
      assert.deepEqual(await json(f.get('/whoami', auth)), { role: 'actor', actor, ...online });
      assert.deepEqual(await f.profile(actor.id), { ...actor, ...scope, profileVersion: 1 });
      const visible = await json<Project[]>(f.get('/projects', auth));
      assert.deepEqual(visible.map(p => p.id).sort(), allProjects ? [f.first.id, f.other.id].sort() : scope.projects);
      assert.equal((await f.grants()).find(g => g.id === grant.id)?.usesCount, 1);
    }
  }
  assert.deepEqual((await json<Snapshot>(f.get(f.p + '/snapshot', f.admin))).actors, []);
  const board = await f.board();
  assert.deepEqual(board.actors.map(a => actorSchema.parse(a).slug).sort(), ['admin', 'agent-false-false', 'agent-false-true']);
});

test('grants reject ambiguous, invalid and privileged multi-use scopes; enrollment cannot self-authorize', async t => {
  const f = await setup(t);
  await json(f.write(f.q, { expectedVersion: f.other.version }, f.admin, 'DELETE'));
  const projects = [f.first.id];
  const invalid = (body: object) => denied(f.write('/tokens', body), 400);
  for (const kind of ['tv', 'write_key']) {
    for (const bit of ['allProjects', 'canCreateProjects']) {
      for (const value of [true, false]) await invalid({ kind, projects, [bit]: value });
    }
    await invalid({ kind, projects: [], allProjects: true });
    await invalid({ kind, projects: [] });
  }
  for (const ids of [[], [f.first.id, f.first.id], [randomUUID()], [f.other.id]]) {
    await invalid({ kind: 'join', projects: ids });
  }
  await invalid({ kind: 'join', allProjects: true, projects });
  await invalid({ kind: 'join', allProjects: true, projects: null });
  for (const maxUses of [2, null]) {
    await invalid({ kind: 'join', allProjects: true, projects: [], maxUses });
    await invalid({ kind: 'join', canCreateProjects: true, projects, maxUses });
  }
  assert.deepEqual(await f.grants(), []);
  const ordinary = await f.grant('join', { maxUses: 2 });
  for (const extra of [{ allProjects: true }, { canCreateProjects: true }, { projects: [f.other.id] }, { origin: 'admin' }]) {
    await denied(f.enroll(ordinary.token, 'spoof', extra), 400);
  }
  assert.equal((await f.grants())[0].usesCount, 0);
  for (const slug of ['first', 'second']) {
    const result = await json<Enrolled>(f.enroll(ordinary.token, slug));
    assert.equal(result.allProjects, false);
    assert.equal(result.canCreateProjects, false);
  }
  await denied(f.enroll(ordinary.token, 'third'), 401);
  const privileged = await f.grant('join', { projects: [], allProjects: true, canCreateProjects: true });
  const race = await Promise.all(['left', 'right'].map(slug => f.enroll(privileged.token, slug, { supportsAllProjects: true })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 401]);
  const { actor } = await race.find(r => r.ok)!.json() as Enrolled;
  const winners = (await f.actors()).filter(a => a.allProjects || a.canCreateProjects);
  assert.deepEqual(winners, [{ ...actor, profileVersion: 1, projects: [], allProjects: true, canCreateProjects: true }]);
  assert.equal((await f.grants()).find(g => g.id === privileged.id)?.usesCount, 1);
});

test('a global creator is not an administrator, cannot impersonate or edit another submitter, and still needs a trusted origin', async t => {
  const f = await setup(t);
  const grant = await f.grant('join', { allProjects: true, projects: [], canCreateProjects: true });
  const { actor, token } = await json<Enrolled>(f.enroll(grant.token, 'creator', { supportsAllProjects: true }));
  const auth = bearer(token);
  for (const path of ['/tokens', '/actors', f.streamPath]) await denied(f.get(path, auth), 403);
  await denied(f.write('/tokens', { kind: 'join', projects: [f.first.id] }, auth), 403);
  await denied(f.write(`/tokens/${grant.id}`, {}, auth, 'DELETE'), 403);
  await denied(f.patch(actor.id, { expectedVersion: 1, name: 'Self' }, auth), 403);
  await denied(f.write('/auth/password', { role: 'admin', password: randomUUID() }, auth), 403);
  await denied(f.write(f.p, { expectedVersion: f.first.version, name: 'Changed' }, auth, 'PATCH'), 403);
  await denied(f.write(f.p, { expectedVersion: f.first.version }, auth, 'DELETE'), 403);
  const key = { ...auth, 'Idempotency-Key': randomUUID() };
  const body = { slug: 'forged', name: 'Forged' };
  await denied(f.write('/projects', body, { ...key, Origin: f.origin + '.invalid' }), 403);
  await denied(f.write('/projects', body, { ...key, Cookie: f.admin.Cookie }), 400);
  await denied(f.write('/projects', body, { ...key, 'X-Braidwall-CSRF': f.admin['X-Braidwall-CSRF'] }), 400);
  await denied(f.write('/projects', body, { ...key, 'X-Braidwall-Actor': 'admin' }), 400);
  const lane = await json<Lane>(f.write(f.p + '/lanes', body));
  await denied(f.write(`${f.p}/lanes/${lane.id}`, { name: 'Edited', expectedVersion: lane.version }, auth, 'PATCH'), 403);
  await denied(f.write(`${f.p}/lanes/${lane.id}`, { expectedVersion: lane.version }, auth, 'DELETE'), 403);
  const note = { laneId: lane.id, slug: 'note', title: 'Note', actors: [actor.id] };
  await denied(f.write(f.p + '/nodes', note), 409);
  await denied(f.write(f.p + '/now/start', { slug: 'run', title: 'Run', actors: [actor.id] }), 409);
  await denied(f.write(f.p + '/nodes', { ...note, submittedBy: 'admin' }, auth), 400);
  const node = await json<WallNode>(f.write(f.p + '/nodes', note, auth));
  assert.equal(node.submittedBy, actor.id);
  const snapshot = await json<Snapshot>(f.get(f.p + '/snapshot', auth));
  assert.deepEqual(snapshotSchema.parse(snapshot).actors.find(a => a.id === actor.id), actor);
  const request = { mode: 'replace', snapshot };
  await denied(f.write(f.p + '/snapshot/preview', request, auth), 403);
  const { boardVersion, confirmation } = await json<Preview>(f.write(f.p + '/snapshot/preview', request));
  await denied(f.write(f.p + '/snapshot/import', { ...request, boardVersion, confirmation }, auth), 403);
  const archived = await json<Project>(f.write(f.p, { expectedVersion: f.first.version }, f.admin, 'DELETE'));
  await denied(f.write(f.p, { expectedVersion: archived.version, archived: false }, auth, 'PATCH'), 403);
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
  assert.deepEqual(actors.find(a => a.id === alice.actor.id), {
    ...actorSchema.parse(alice.actor), profileVersion: 1, projects: [f.first.id], allProjects: false, canCreateProjects: false,
  });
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
  await denied(f.patch(alice.actor.id, { name: 'changed', expectedVersion: 1 }, second), 403);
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
  const id = alice.actor.id;
  const edit = { name: 'Updated', color: '#123456' };
  const updated = await json<ManagedActor>(f.patch(id, { expectedVersion: 1, ...edit }));
  assert.deepEqual(updated, { ...actors.find(a => a.id === id), ...edit, profileVersion: 2 });
  assert.deepEqual((await json<Identity>(f.get('/whoami', auth))).actor, { ...alice.actor, ...edit });
  await denied(f.patch(id, { expectedVersion: 1, name: 'Stale' }), 409);
  const revoked = await json<ManagedActor>(f.patch(id, { expectedVersion: 2, revoked: true }));
  assert.deepEqual(revoked, { ...updated, revoked: true, profileVersion: 3 });
  await denied(f.get('/whoami', auth), 401);
  await denied(f.patch(id, { expectedVersion: 3, revoked: false }), 400);
  await denied(f.patch(id, { expectedVersion: 3, name: 'Renamed' }), 403);
  await denied(f.patch(id, { expectedVersion: 3, canCreateProjects: true }), 403);
  await denied(f.write(f.p + '/lanes', { slug: 'after', name: 'After' }, auth), 401);
});

test('concurrent administrators cannot merge stale edits, bypass version checks or partially replace scope', async t => {
  const f = await setup(t);
  const second = await f.login();
  const { actor } = await json<Enrolled>(f.enroll((await f.grant('join')).token, 'shared'));
  const initial = await f.profile(actor.id);
  const expectedVersion = initial.profileVersion;
  const updates = await f.watch((await f.board()).project);
  const edit = { name: 'Changed' };
  await denied(f.patch(actor.id, edit), 400);
  await denied(f.patch(actor.id, { ...edit, expectedVersion }, { ...second, 'If-Match': '"2"' }), 400);
  await denied(f.patch('admin', { ...edit, expectedVersion: 1 }), 403);
  for (const fields of [
    { allProjects: true }, { projects: [] }, { allProjects: true, projects: [f.first.id] },
    { allProjects: false, projects: [f.first.id, f.first.id] }, { allProjects: false, projects: [randomUUID()] },
  ]) {
    await denied(f.patch(actor.id, { ...fields, expectedVersion, ...edit }), 400);
  }
  assert.deepEqual(await f.profile(actor.id), initial);
  const left = { name: 'Left', canCreateProjects: true };
  const right = { color: '#112233', allProjects: true, projects: [] };
  const results = await Promise.all([
    f.patch(actor.id, { expectedVersion, ...left }),
    f.patch(actor.id, right, { ...second, 'If-Match': `"${expectedVersion}"` }),
  ]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  const winner = results[0].ok ? left : right;
  const current = { ...initial, ...winner, profileVersion: expectedVersion + 1 };
  assert.deepEqual(await results.find(r => r.ok)!.json(), current);
  assert.deepEqual(await f.profile(actor.id), current);
  await denied(f.patch(actor.id, { expectedVersion, ...winner }), 409);
  assert.deepEqual(await json(f.patch(actor.id, { ...winner, expectedVersion: current.profileVersion })), current);
  assert.equal((await f.board()).project.boardVersion, f.first.boardVersion + 2);
  await json(f.write('/auth/logout', {}));
  await updates(1);
});

test('an icon-only change follows actual attribution, including snapshots, without stale or duplicate notifications', async t => {
  const f = await setup(t);
  const { actor, token } = await json<Enrolled>(f.enroll((await f.grant('join')).token, 'author'));
  const auth = bearer(token);
  await json(f.write(f.p + '/lanes', { slug: 'work', name: 'Work' }, auth));
  await json(f.patch(actor.id, { expectedVersion: 1, allProjects: true, projects: [] }));
  const first = await f.watch((await f.board()).project);
  const other = await f.watch(f.other);
  const edit = { icon: 'rocket', expectedVersion: 2 };
  await denied(f.patch(actor.id, { ...edit, icon: '<svg>' }), 400);
  await denied(f.patch('admin', { ...edit, expectedVersion: 1 }), 403);
  await denied(f.patch(actor.id, edit, auth), 403);
  const result = await json<ManagedActor>(f.patch(actor.id, edit));
  assert.equal(result.profileVersion, 3);
  assert.equal(result.icon, edit.icon);
  await denied(f.patch(actor.id, { ...edit, icon: 'user' }), 409);
  assert.deepEqual(await json(f.patch(actor.id, { ...edit, expectedVersion: 3 })), result);
  assert.deepEqual(await f.profile(actor.id), result);
  const visible = { ...actor, icon: edit.icon };
  assert.deepEqual((await json<Identity>(f.get('/whoami', auth))).actor, visible);
  assert.deepEqual((await f.board()).actors.find(a => a.id === actor.id), visible);
  assert.deepEqual((await json<Snapshot>(f.get(f.p + '/snapshot', f.admin))).actors, [visible]);
  assert.ok(!(await f.board(f.q)).actors.some(a => a.id === actor.id));
  await json(f.write('/auth/logout', {}));
  await Promise.all([first(1), other(0)]);
});

test('existing archived assignments can be retained or removed but never added; restore shows the latest profile', async t => {
  const f = await setup(t);
  const { actor } = await json<Enrolled>(f.enroll((await f.grant('join')).token, 'assigned'));
  const archived = await json<Project>(f.write(f.p, { expectedVersion: f.first.version }, f.admin, 'DELETE'));
  const both = { allProjects: false, projects: [f.first.id, f.other.id] };
  const retained = await json<ManagedActor>(f.patch(actor.id, { ...both, name: 'Latest', expectedVersion: 1 }));
  assert.deepEqual([...retained.projects].sort(), [...both.projects].sort());
  assert.equal(retained.profileVersion, 2);
  const same = await json<ManagedActor>(f.patch(actor.id, { ...both, projects: [...both.projects].reverse(), expectedVersion: 2 }));
  assert.deepEqual(same, retained);
  const restored = await json<Project>(f.write(f.p, { archived: false, expectedVersion: archived.version }, f.admin, 'PATCH'));
  assert.equal(restored.boardVersion, archived.boardVersion + 1);
  assert.deepEqual((await f.board()).actors.find(a => a.id === actor.id), { ...actor, name: 'Latest' });
  await json(f.write(f.p, { expectedVersion: restored.version }, f.admin, 'DELETE'));
  const removed = await json<ManagedActor>(f.patch(actor.id, { allProjects: false, projects: [f.other.id], expectedVersion: 2 }));
  assert.equal(removed.profileVersion, 3);
  await denied(f.patch(actor.id, { ...both, expectedVersion: 3 }), 400);
  assert.deepEqual(await f.profile(actor.id), removed);
});

test('access can move independently of attribution; only changed public projections notify each board', async t => {
  const f = await setup(t);
  const a = await f.watch();
  const b = await f.watch(f.other);
  const grant = await f.grant('join', { projects: [f.first.id, f.other.id] });
  const { actor, token } = await json<Enrolled>(f.enroll(grant.token, 'member'));
  const auth = bearer(token);
  await json(f.write(f.p + '/lanes', { slug: 'work', name: 'Work' }, auth));
  const expectBoards = async (first: number, other: number, publicActor: Actor, onOther: boolean) => {
    const p = await f.board();
    const q = await f.board(f.q);
    assert.equal(p.project.boardVersion, f.first.boardVersion + first);
    assert.equal(q.project.boardVersion, f.other.boardVersion + other);
    assert.deepEqual(p.actors.filter(a => a.id === actor.id), [publicActor]);
    assert.deepEqual(q.actors.filter(a => a.id === actor.id), onOther ? [publicActor] : []);
  };
  await expectBoards(2, 1, actor, true);
  const all = { allProjects: true, projects: [] };
  const global = await json<ManagedActor>(f.patch(actor.id, { ...all, expectedVersion: 1 }));
  assert.equal(global.profileVersion, 2);
  assert.equal(f.db.prepare('SELECT 1 FROM actor_projects WHERE actor_id=?').get(actor.id), undefined);
  await expectBoards(2, 2, actor, false);
  assert.deepEqual(await json(f.get('/whoami', auth)), { role: 'actor', actor, allProjects: true, projects: null, canCreateProjects: false });
  const creator = await json<ManagedActor>(f.patch(actor.id, { canCreateProjects: true, expectedVersion: 2 }));
  assert.deepEqual(creator, { ...global, profileVersion: 3, canCreateProjects: true });
  await expectBoards(2, 2, actor, false);
  const limited = { allProjects: false, projects: [f.other.id] };
  const moved = await json<ManagedActor>(f.patch(actor.id, { ...limited, expectedVersion: 3 }));
  assert.deepEqual(moved, { ...creator, ...limited, profileVersion: 4 });
  await expectBoards(2, 3, actor, true);
  await denied(f.get(f.p + '/board', auth), 403);
  await denied(f.get(f.p + '/snapshot', auth), 403);
  await denied(f.write(f.p + '/lanes', { slug: 'again', name: 'Again' }, auth), 403);
  assert.deepEqual((await json<Snapshot>(f.get(f.q + '/snapshot', auth))).actors, []);
  const empty = { allProjects: false, projects: [], canCreateProjects: false };
  const cleared = await json<ManagedActor>(f.patch(actor.id, { ...empty, expectedVersion: 4 }));
  assert.deepEqual(cleared, { ...moved, ...empty, profileVersion: 5 });
  assert.deepEqual(await json(f.get('/projects', auth)), []);
  assert.deepEqual(await json(f.get('/whoami', auth)), { role: 'actor', actor, ...empty });
  await denied(f.get(f.q + '/board', auth), 403);
  await expectBoards(2, 4, actor, false);
  const fields = { name: 'Historical', color: '#102030' };
  await json(f.patch(actor.id, { ...fields, expectedVersion: 5 }));
  await expectBoards(3, 4, { ...actor, ...fields }, false);
  await json(f.patch(actor.id, { revoked: true, expectedVersion: 6 }));
  const historical = { ...actor, ...fields, revoked: true };
  await expectBoards(4, 4, historical, false);
  const snapshot = await json<Snapshot>(f.get(f.p + '/snapshot', f.admin));
  assert.deepEqual(snapshotSchema.parse(snapshot).actors, [historical]);
  await json(f.write('/auth/logout', {}));
  await Promise.all([a(4), b(4)]);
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
  await json(f.patch(actor.id, { allProjects: true, projects: [], expectedVersion: 1 }));
  assert.deepEqual(await a.version(), { projectId: f.first.id, boardVersion: ++version });
  assert.ok(!(await f.board()).actors.some(item => item.id === actor.id));
  await json(f.patch(actor.id, { allProjects: false, projects: [f.first.id], expectedVersion: 2 }));
  assert.deepEqual(await a.version(), { projectId: f.first.id, boardVersion: ++version });
  await json(f.patch(actor.id, { name: 'Renamed', expectedVersion: 3 }));
  assert.equal((await a.version()).boardVersion, ++version);
  const unchanged = await json<ManagedActor>(f.patch(actor.id, { name: 'Renamed', expectedVersion: 4 }));
  assert.equal(unchanged.profileVersion, 4);
  await json(f.patch(actor.id, { revoked: true, expectedVersion: 4 }));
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
  const { project } = await f.board();
  const before = project.boardVersion;
  const a = await f.watch(project);
  const b = await f.watch(f.other);
  for (const fields of [
    { allProjects: false, projects: [] }, { allProjects: true, projects: [] },
    { canCreateProjects: true }, { canCreateProjects: false },
  ]) {
    await denied(f.patch(lane.submittedBy, { expectedVersion: 1, ...fields }), 403);
  }
  const edit = { name: 'New name', color: '#654321', icon: 'clock' };
  const alias = await json<ManagedActor>(f.patch(lane.submittedBy, { ...edit, expectedVersion: 1 }));
  assert.equal(alias.profileVersion, 2);
  const renamed = await json<Snapshot>(f.get(f.p + '/snapshot', f.admin));
  assert.equal(renamed.project.boardVersion, before + 1);
  const publicAlias = snapshotSchema.parse(renamed).actors.find(item => item.id === lane.submittedBy)!;
  assert.equal(publicAlias.name, edit.name);
  assert.equal(publicAlias.color, edit.color);
  assert.equal(publicAlias.icon, edit.icon);
  assert.deepEqual((await json<Identity>(f.get('/whoami', asKey(key.token, 'one')))).actor, publicAlias);
  await f.revoke(key);
  const after = await f.board();
  assert.equal(after.project.boardVersion, before + 2);
  assert.deepEqual(after.actors.filter(item => item.origin === 'key').map(item => item.revoked), [true, true]);
  assert.equal((await f.board(f.q)).project.boardVersion, f.other.boardVersion);
  assert.deepEqual(await f.profile(lane.submittedBy), { ...alias, profileVersion: 3, revoked: true });
  await denied(f.patch(lane.submittedBy, { expectedVersion: 3, icon: 'bot' }), 403);
  await json(f.write('/auth/logout', {}));
  await Promise.all([a(2), b(0)]);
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

test('4095 authors leave one ordered slot: displacement, backfill and overflow preserve attribution and exact events', async t => {
  const f = await setup(t);
  f.db.exec(`WITH RECURSIVE history(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n<4095)
    INSERT INTO actors(id,slug,name,color,icon,origin)
    SELECT 'past:'||n,'past:'||n,'Past','#123456','user','snapshot' FROM history;
    INSERT INTO actors(id,slug,name,color,icon,origin) VALUES
      ('0-first','first','First','#123456','bot','actor'),
      ('1-next','next','Next','#123456','bot','actor')`);
  f.db.prepare("INSERT INTO project_authors SELECT ?,id FROM actors WHERE origin='snapshot'").run(f.first.id);
  const authors = Array.from({ length: 4095 }, (_, i) => `past:${i + 1}`).sort();
  const changes = await f.watch();
  const roster = async (last: string, updates: number) => {
    const board = await f.board();
    assert.deepEqual(board.actors.map(a => a.id), [...authors, last]);
    assert.equal(board.project.boardVersion, f.first.boardVersion + updates);
    return board.actors.at(-1)!;
  };
  const explicit = { allProjects: false, projects: [f.first.id] };
  await roster('admin', 0);
  await denied(f.patch('past:1', { name: 'Tampered', expectedVersion: 1 }), 403);
  await denied(f.patch('past:1', { icon: 'rocket', expectedVersion: 1 }), 403);
  await json(f.patch('1-next', { ...explicit, expectedVersion: 1 }));
  await roster('1-next', 1);
  await json(f.patch('0-first', { ...explicit, expectedVersion: 1 }));
  await roster('0-first', 2);
  await json(f.patch('1-next', { name: 'Backfill', expectedVersion: 2 }));
  await json(f.patch('1-next', { allProjects: false, projects: [], expectedVersion: 3 }));
  await json(f.patch('1-next', { ...explicit, expectedVersion: 4 }));
  await roster('0-first', 2);
  await json(f.patch('0-first', { allProjects: true, projects: [], expectedVersion: 2 }));
  assert.equal((await roster('1-next', 3)).name, 'Backfill');
  const lane = await json<Lane>(f.write(f.p + '/lanes', { name: 'Last author', slug: 'last' }));
  await json(f.patch('1-next', { revoked: true, expectedVersion: 5 }));
  const grant = await f.grant('join', { projects: [], allProjects: true });
  const { token } = await json<Enrolled>(f.enroll(grant.token, 'overflow', { supportsAllProjects: true }));
  await denied(f.write(f.p + '/lanes', { name: 'Overflow', slug: 'overflow' }, bearer(token)), 409);
  const full = await f.board();
  assert.equal(full.project.boardVersion, f.first.boardVersion + 4);
  assert.deepEqual(full.actors.map(a => a.id), ['admin', ...authors]);
  assert.deepEqual(full.lanes, [lane]);
  const snapshot = await json<Snapshot>(f.get(f.p + '/snapshot', f.admin));
  assert.deepEqual(snapshot.actors, full.actors);
  await json(f.write('/auth/logout', {}));
  await changes(4);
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
  await denied(f.patch(alice.actor.id, { name: 'changed', expectedVersion: 1 }, first), 403);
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
  assert.deepEqual(await f.profile(alice.actor.id), {
    ...actorSchema.parse(alice.actor), profileVersion: 1, allProjects: false, canCreateProjects: false, projects: [f.first.id],
  });
  await json(f.patch(written.submittedBy, { revoked: true, expectedVersion: 1 }));
  await denied(f.patch(written.submittedBy, { name: 'Revived', expectedVersion: 2 }), 403);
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
