import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Actor, Board, Grant, Lane, Project, WallNode } from '@braidwall/shared';
import { fixture } from './fixture.ts';
import { createApp } from '../src/app.ts';
import { configuration } from '../src/config.ts';

test('an unconfigured installation has no passwords, admin session or default data', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-empty-'));
  const settings = configuration({ BRAIDWALL_DATA_DIR: dir });
  assert.equal(settings.host, '127.0.0.1');
  const { app, db, hub } = createApp(settings);
  t.after(() => { hub.close(); db.close(); rmSync(dir, { recursive: true }); });
  const enabled = await app.request('/api/v1/auth/options');
  assert.deepEqual(await enabled.json(), { viewer: false, admin: false });
  assert.equal((await app.request('/api/v1/projects')).status, 401);
  const attempt = await app.request('/api/v1/auth/login', {
    method: 'POST', headers: { Origin: settings.publicUrl, 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'admin', password: randomUUID() }),
  });
  assert.equal(attempt.status, 401);
  assert.equal(attempt.headers.get('set-cookie'), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM projects').get()?.n, 0);
});

test('same request key under two actors never leaks results; unlink cannot mutate a different author’s node', async t => {
  const f = await fixture();
  t.after(f.close);
  const headers = await f.login();
  async function post<T>(path: string, body: object, credentials: Record<string, string> = headers): Promise<T> {
    const r = await f.request(path, { headers: credentials, body });
    assert.ok(r.ok, `POST ${path} failed: ${r.status}`);
    return r.json() as Promise<T>;
  }
  const p = await post<Project>('/projects', { slug: 'proof', name: 'Proofs' });
  const path = `/projects/${p.id}`;
  const lane = await post<Lane>(path + '/lanes', { slug: 'editorial', name: 'Editorial' });
  const grant = await post<Grant & { token: string }>('/tokens', { kind: 'join', projects: [p.id], maxUses: 2 });
  const key = randomUUID();
  const [first, second] = await Promise.all(['alice', 'bob'].map(async slug => {
    const { token, actor } = await post<{ token: string; actor: Actor }>('/auth/enroll', { slug, name: slug, token: grant.token }, {});
    return { actor, auth: { Authorization: `Bearer ${token}`, 'Idempotency-Key': key } };
  }));
  const parent = await post<WallNode>(path + '/nodes', { slug: 'one', title: 'One', laneId: lane.id, actors: [second.actor.id] }, first.auth);
  const child = await post<WallNode>(path + '/nodes', { slug: 'two', title: 'Two', laneId: lane.id, parents: [parent.id], actors: [first.actor.id] }, second.auth);
  assert.equal(parent.submittedBy, first.actor.id);
  assert.equal(child.submittedBy, second.actor.id);
  const deletion = await f.request(path + '/nodes/' + parent.id, {
    method: 'DELETE', headers: first.auth, body: { expectedVersion: parent.version, unlinkChildren: true },
  });
  assert.equal(deletion.status, 403);
  const board = await (await f.request(path + '/board', { headers })).json() as Board;
  assert.deepEqual(board.nodes.find(n => n.id === child.id)?.parents, [parent.id]);
  assert.equal(board.nodes.length, 2);
});

test('archiving a project removes it from public reads, restoration keeps custom status labels and history', async t => {
  const f = await fixture({ open: true, seed: true });
  t.after(f.close);
  const headers = await f.login();
  const projects = await (await f.request('/projects')).json() as Project[];
  const original = projects[0];
  const path = `/projects/${original.id}`;
  const before = await (await f.request(path + '/board')).json() as Board;
  const labels = { running: '试运行' };
  const patched = await f.request(path, { headers, method: 'PATCH', body: { expectedVersion: original.version, statusLabels: labels } });
  assert.equal(patched.status, 200);
  const changed = await patched.json() as Project;
  assert.equal(changed.version, original.version + 1);
  const archive = await f.request(path, { headers, method: 'DELETE', body: { expectedVersion: changed.version } });
  assert.equal(archive.status, 200);
  const archived = await archive.json() as Project;
  assert.equal(archived.archived, true);
  assert.equal((await f.request(path + '/board')).status, 404);
  assert.equal((await f.request('/stream?projectId=' + original.id)).status, 404);
  assert.deepEqual(await (await f.request('/projects')).json(), projects.slice(1));
  const restored = await f.request(path, { headers, method: 'PATCH', body: { expectedVersion: archived.version, archived: false } });
  assert.equal(restored.status, 200);
  const after = await (await f.request(path + '/board')).json() as Board;
  assert.deepEqual(after.project.statusLabels, labels);
  assert.deepEqual(after.nodes, before.nodes);
  assert.equal(after.project.boardVersion, before.project.boardVersion + 3);
});

test('archiving ends only the selected TV stream; the same pairing can switch projects until revoked', async t => {
  const f = await fixture({ open: true });
  t.after(f.close);
  const admin = await f.login();
  async function create(slug: string) {
    const response = await f.request('/projects', { headers: admin, body: { slug, name: slug } });
    assert.equal(response.status, 200);
    return await response.json() as Project;
  }
  const a = await create('alpha');
  const b = await create('beta');
  const outside = await create('outside');
  const issued = await f.request('/tokens', { headers: admin, body: { kind: 'tv', projects: [a.id, b.id] } });
  assert.equal(issued.status, 200);
  const grant = await issued.json() as Grant & { token: string };
  const paired = await f.request('/auth/tv/redeem', { headers: { Origin: f.origin }, body: { ticket: grant.token } });
  assert.equal(paired.status, 200);
  const identity = await paired.json();
  const headers = { Cookie: paired.headers.get('set-cookie')!.split(';')[0] };
  const get = (path: string) => f.request(path, { headers });
  const streamPath = (id: string) => `/stream?projectId=${id}`;
  async function visible() {
    const response = await get('/projects');
    assert.equal(response.status, 200);
    return (await response.json() as Project[]).map(p => p.id);
  }
  async function stream(id: string, credentials: Record<string, string> = headers) {
    const response = await fetch(f.base + streamPath(id), { headers: credentials, signal: AbortSignal.timeout(5_000) });
    assert.equal(response.status, 200);
    return response;
  }
  async function archive(project: Project) {
    const [active, operator] = await Promise.all([stream(project.id), stream(project.id, admin)]);
    const response = await f.request(`/projects/${project.id}`, {
      headers: admin, method: 'DELETE', body: { expectedVersion: project.version },
    });
    assert.equal(response.status, 200);
    for (const events of await Promise.all([active.text(), operator.text()])) {
      assert.match(events, /\n\nevent: archived\ndata: .+\n\n$/);
      assert.doesNotMatch(events, /^event: revoked/m);
    }
    // A client that missed the terminal event must not reopen the archived project.
    assert.equal((await get(streamPath(project.id))).status, 404);
    assert.equal((await f.request(streamPath(project.id), { headers: admin })).status, 404);
    assert.equal((await get(`/projects/${project.id}/board`)).status, 404);
    return await response.json() as Project;
  }

  assert.deepEqual(await visible(), [a.id, b.id]);
  await archive(a);
  assert.deepEqual(await (await get('/whoami?optional=1')).json(), identity);
  assert.deepEqual(await visible(), [b.id]);
  assert.equal((await (await get(`/projects/${b.id}/board`)).json() as Board).project.id, b.id);
  const archived = await archive(b);
  assert.deepEqual(await visible(), []);
  assert.equal((await get(streamPath(outside.id))).status, 403);
  assert.equal((await get(`/projects/${outside.id}/board`)).status, 403);

  const restored = await f.request(`/projects/${b.id}`, {
    headers: admin, method: 'PATCH', body: { expectedVersion: archived.version, archived: false },
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(await visible(), [b.id]);
  const active = await stream(b.id);
  assert.equal((await f.request(`/tokens/${grant.id}`, { headers: admin, method: 'DELETE', body: {} })).status, 200);
  assert.match(await active.text(), /\n\nevent: revoked\ndata: .+\n\n$/);
  assert.equal((await get('/projects')).status, 401);
  assert.equal((await get(streamPath(b.id))).status, 401);
});

test('oversized snapshot requests are rejected before validation, even without Content-Length', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-limit-'));
  const { app, db, hub } = createApp(configuration({ BRAIDWALL_DATA_DIR: dir }));
  t.after(() => { hub.close(); db.close(); rmSync(dir, { recursive: true }); });
  const payload = new Blob(['{"snapshot":"', new Uint8Array(8 * 1024 * 1024).fill(97), '"}']);
  const response = await app.request('/api/v1/projects/target/snapshot/preview', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: payload,
  });
  assert.equal(response.status, 413);
});
