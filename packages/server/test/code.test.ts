import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { buffer } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import {
  boardSchema, snapshotSchema, type Actor, type CodeAccess, type CodeLink, type CodeMap, type CodePermission,
  type CodeStatus, type Lane, type NowItem, type Project, type WallNode,
} from '@braidwall/shared';
import { configuration } from '../src/config.ts';
import { fixture, listenHttp } from './fixture.ts';

type Headers = Record<string, string>;
const revision = 'e'.repeat(64);
const first = { path: 'src/private-file.ts', revision, symbol: 'internal-symbol' };
const second = { path: 'src/other-private-file.ts', revision };
const privateText = /codeRefs|private-file\.ts|internal-symbol|eeeeeeeeeeeeeeee|diagnostic-secret/;
const all: CodePermission[] = ['code.read', 'code.source', 'code.sync'];

async function json<T>(request: Promise<Response>) {
  const response = await request;
  assert.equal(response.status, 200);
  return await response.json() as T;
}

async function denied(request: Promise<Response>, status: number) {
  const response = await request;
  assert.equal(response.status, status);
  assert.doesNotMatch(await response.text(), privateText);
}

// An isolated HTTP peer controls the timing and malformed responses that a
// real indexer deliberately does not expose as testing switches.
async function gateway(t: TestContext) {
  const indexerKey = randomUUID();
  const webhookKey = randomUUID();
  const requests: { pid: string; operation: string; envelope: Record<string, unknown> }[] = [];
  const deliveries: { body: Buffer; headers: IncomingHttpHeaders }[] = [];
  const upstream = {
    repositoryId: 'repo-a', failure: 0, redirects: 0,
    interrupt: undefined as ((operation: string) => Promise<void>) | undefined,
  };
  const peer = createServer(async (request, response) => {
    const bytes = await buffer(request);
    const [, , pid, operation] = request.url!.split('/');
    const send = (data: object, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    if (request.url === '/redirected') upstream.redirects++;
    if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${indexerKey}`) return send({}, 401);
    if (operation === 'hook') {
      deliveries.push({ body: bytes, headers: request.headers });
      const signature = createHmac('sha256', webhookKey).update(bytes).digest('hex');
      if (request.headers['x-gitea-signature'] !== signature) return send({ error: 'diagnostic-secret' }, 403);
      return send({ queued: deliveries.length === 1 });
    }
    const envelope = JSON.parse(bytes.toString());
    requests.push({ pid, operation, envelope });
    await upstream.interrupt?.(operation);
    if (upstream.failure === 307) return response.writeHead(307, { Location: '/redirected' }).end();
    if (upstream.failure) return send({ error: 'diagnostic-secret' }, upstream.failure);
    if (operation === 'status') return send({
      repositoryId: upstream.repositoryId, repository: 'isolated', provider: 'local', branch: 'local', revision,
      workspace: envelope.input.workspace, state: 'ready', files: 1, symbols: 1, edges: 0, scip: 0, versions: [],
      stats: { queries: 0, hits: 0, tokens: 0, fallbacks: 0, reportedFallbacks: 0 }, permissions: all, error: 'diagnostic-secret',
    });
    if (envelope.repositoryId !== upstream.repositoryId) return send({}, 409);
    if (operation === 'map') return send({ revision, indexedAt: 100, nodes: [{ id: 'a', name: 'a', kind: 'function', line: 1, end: 1,
      path: 'a.ts', signature: 'sensitive signature', doc: 'sensitive doc', evidence: 'ast' }], edges: [], truncated: false });
    if (operation === 'explore') return send({ revision, text: envelope.source && envelope.input.source ? 'body' : 'result',
      tokens: 1, outcome: 'hit', truncated: false });
    if (operation === 'sync') return send({ queued: true });
    send({}, 404);
  });
  const { origin: indexerUrl } = await listenHttp(peer);
  t.after(async () => {
    const closed = once(peer, 'close');
    peer.close();
    peer.closeAllConnections();
    await closed;
  });
  const f = await fixture({ open: true, indexerUrl, indexerKey });
  t.after(f.close);
  const admin = await f.login();
  const write = (path: string, body: unknown, headers = admin, method = 'POST') => f.request(path, { body, headers, method });
  const get = (path: string, headers?: Headers) => f.request(path, { headers });
  const create = (slug: string) => json<Project>(write('/projects', { slug, name: slug }));
  const project = await create('with-code');
  const p = `/projects/${project.id}`;
  const code = `${p}/code`;
  const token = (kind: string, projects = [project.id], extra = {}) => json<{ token: string }>(write('/tokens', { kind, projects, ...extra }));
  const enroll = async (slug: string, projects = [project.id], extra = {}) => {
    const credential = await token('join', projects, extra);
    const result = await json<{ actor: Actor; token: string }>(write('/auth/enroll', {
      token: credential.token, slug, name: slug, supportsAllProjects: true,
    }, {}));
    return { id: result.actor.id, headers: { Authorization: `Bearer ${result.token}` } };
  };
  const { id: actorId, headers: actor } = await enroll('author');
  const access = () => json<CodeAccess>(get(code + '/access', admin));
  const patch = (expectedVersion: number, grants: unknown, repositoryId = upstream.repositoryId) =>
    write(code + '/access', { expectedVersion, grants, repositoryId }, admin, 'PATCH');
  const grant = (expectedVersion: number, permissions: CodePermission[] = ['code.read']) =>
    json<CodeAccess>(patch(expectedVersion, [{ actorId, permissions }]));
  const links = (headers: Headers = actor) => json<CodeLink[]>(get(code + '/links', headers));
  return { ...f, project, p, code, admin, actor, actorId, get, write, create, token, enroll, access, patch, grant, links,
    webhookKey, upstream, requests, deliveries };
}

test('no implicit endpoint or credentials, no public HTTP or credential-bearing indexer URL', async t => {
  const key = randomUUID();
  const configure = (url?: string, token?: string) => configuration({ BRAIDWALL_INDEXER_URL: url, BRAIDWALL_INDEXER_KEY: token });
  for (const url of ['http://example.org', 'http://127.0.0.1.invalid', 'http://172.32.0.1', 'https://user:pass@example.org', 'file:///x', 'https://example.org/?secret']) {
    assert.throws(() => configure(url, key), /BRAIDWALL_INDEXER_URL/);
  }
  assert.throws(() => configure('https://example.org', 'short'), /BRAIDWALL_INDEXER_KEY/);
  for (const url of ['http://indexer:9000', 'http://172.16.1.2', 'http://[::1]', 'https://example.org/base']) {
    assert.equal(configure(url + '/', key).indexerUrl, url);
  }
  const f = await fixture({ open: true });
  t.after(f.close);
  const headers = await f.login();
  const { id } = await json<Project>(f.request('/projects', { headers, body: { slug: 'bare', name: 'Bare' } }));
  await denied(f.request(`/projects/${id}/code/status`, { headers }), 404);
  await denied(f.request(`/projects/${id}/now/start`, { headers, body: { slug: 'x', title: 'X', codeRefs: [first] } }), 404);
  const board = boardSchema.parse(await json(f.request(`/projects/${id}/board`)));
  assert.deepEqual(board.now, []);
});

test('board visibility and aliases grant no code permissions; ACL binds enrolled actors and the current repository', async t => {
  const f = await gateway(t);
  const { admin, actor, actorId, p, code, get, write, patch, upstream } = f;
  const viewer = await f.login('viewer');
  const tv = await write('/auth/tv/redeem', { ticket: (await f.token('tv')).token }, { Origin: f.origin });
  assert.equal(tv.status, 200);
  const key = { Authorization: `Bearer ${(await f.token('write_key')).token}`, 'X-Braidwall-Actor': 'author' };
  const alias = await json<NowItem>(write(p + '/now/start', { title: 'Alias', slug: 'alias' }, key));
  const readers: Headers[] = [{}, viewer, { Cookie: tv.headers.get('set-cookie')!.split(';')[0] }, key, actor];
  await tv.body?.cancel();
  for (const headers of readers) {
    assert.equal((await json<{ project: Project }>(get(p + '/board', headers))).project.id, f.project.id);
    await denied(get(code + '/status', headers), 403);
    await denied(get(code + '/links', headers), 403);
    await denied(get(code + '/access', headers), 403);
  }
  await denied(write(code + '/access', { repositoryId: 'repo-a', grants: [], expectedVersion: 0 }, actor, 'PATCH'), 403);
  await denied(write(code + '/map', { view: 'files' }, { Cookie: admin.Cookie }), 403);
  await denied(write(p + '/now/start', { title: 'Alias', slug: 'other', codeRefs: [first] }, key), 403);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(await f.access(), { repositoryId: 'repo-a', grants: [], version: 0 });
  assert.deepEqual((await json<CodeStatus>(get(code + '/status', admin))).permissions, all);
  const outside = await f.create('outside');
  const foreign = await f.enroll('foreign', [outside.id]);
  const valid = { actorId, permissions: ['code.read'] };
  for (const grants of [
    [valid, valid], [{ actorId, permissions: ['code.read', 'code.read'] }],
    [{ actorId, permissions: ['code.sync'] }], [{ actorId, permissions: ['code.source'] }],
    ...[foreign.id, 'author', alias.submittedBy, 'admin'].map(id => [{ ...valid, actorId: id }]),
  ]) await denied(patch(0, grants), 400);
  assert.deepEqual(await f.grant(0), { repositoryId: 'repo-a', version: 1, grants: [valid] });
  await denied(patch(0, []), 409);
  await denied(get(`/projects/${outside.id}/code/status`, actor), 403);
  const status = await json<CodeStatus>(get(code + '/status?workspace=review', actor));
  assert.deepEqual(status.permissions, ['code.read']);
  assert.doesNotMatch(status.error!, /diagnostic-secret/);
  assert.deepEqual(f.requests.at(-1), { pid: f.project.id, operation: 'status', envelope: { actorId, source: false, input: { workspace: 'review' } } });
  upstream.repositoryId = 'repo-b';
  await denied(get(code + '/status', actor), 403);
  await denied(get(code + '/links', actor), 403);
  await denied(patch(1, [valid], 'repo-a'), 409);
  assert.deepEqual(await f.access(), { repositoryId: 'repo-b', grants: [], version: 0 });
  const dynamic = await f.enroll('dynamic', [], { allProjects: true });
  await json(patch(0, [{ actorId: dynamic.id, permissions: ['code.read'] }]));
  assert.equal((await json<CodeStatus>(get(code + '/status', dynamic.headers))).repositoryId, 'repo-b');
  await json(write(p, { expectedVersion: 1 }, admin, 'DELETE'));
  for (const headers of [admin, dynamic.headers]) await denied(get(code + '/status', headers), 404);
  await denied(get(code + '/access', admin), 404);
});

test('map, explore and sync verify the true subject, independent permissions and bounded inputs', async t => {
  const f = await gateway(t);
  const { actor, actorId, code, write, grant } = f;
  await grant(0);
  const query = { view: 'calls', workspace: 'review' };
  const map = await json<CodeMap>(write(code + '/map', query, actor));
  assert.equal(map.nodes[0].name, 'a');
  assert.equal(map.nodes[0].signature, undefined);
  assert.equal(map.nodes[0].doc, undefined);
  assert.deepEqual(f.requests.at(-1)?.envelope, { actorId, repositoryId: 'repo-a', source: false, input: query });
  const explore = { query: 'where?' };
  await denied(write(code + '/map', { ...query, actorId: 'admin' }, actor), 400);
  await denied(write(code + '/explore', { ...explore, source: true }, actor), 403);
  await denied(write(code + '/sync', { action: 'refresh' }, actor), 403);
  await grant(1, ['code.read', 'code.source']);
  assert.equal((await json<CodeMap>(write(code + '/map', query, actor))).nodes[0].signature, 'sensitive signature');
  assert.deepEqual(f.requests.at(-1)?.envelope, { actorId, repositoryId: 'repo-a', source: true, input: query });
  const run = (input: object) => json<{ text: string }>(write(code + '/explore', input, actor));
  assert.equal((await run(explore)).text, 'result');
  assert.equal((await run({ ...explore, source: true })).text, 'body');
  await denied(write(code + '/sync', { action: 'refresh' }, actor), 403);
  await grant(2, ['code.read', 'code.sync']);
  await denied(write(code + '/explore', { ...explore, source: true }, actor), 403);
  const sync = (input: object) => write(code + '/sync', input, actor);
  await denied(sync({ action: 'plan', repositoryId: 'old', files: [] }), 409);
  await denied(sync({ action: 'plan', repositoryId: 'repo-a', files: [{ path: 'dist/vendor.ts', hash: revision }] }), 400);
  await denied(sync({ action: 'upload', ticket: randomUUID(), files: [{ path: 'a.ts', content: '界'.repeat(350_000) }] }), 413);
  assert.deepEqual(await json(sync({ action: 'refresh' })), { queued: true });
  assert.deepEqual(f.requests.at(-1)?.envelope, { actorId, repositoryId: 'repo-a', source: false, input: { action: 'refresh' } });
});

test('in-flight reads and writes reauthorize after I/O; removing and restoring board scope never restores a code grant', async t => {
  const f = await gateway(t);
  const { actor, actorId, admin, code, p, get, write, grant } = f;
  await grant(0, all);
  async function during(operation: string, request: () => Promise<Response>, change: () => Promise<unknown>) {
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    f.upstream.interrupt = async op => {
      if (operation !== op) return;
      f.upstream.interrupt = undefined;
      entered.resolve();
      await released.promise;
    };
    const response = request();
    try {
      assert.equal(await Promise.race([entered.promise, response]), undefined);
      await change();
    } finally {
      released.resolve();
    }
    return response;
  }
  await denied(during('map', () => write(code + '/map', { view: 'files' }, actor), () => grant(1)), 403);
  const start = () => write(p + '/now/start', { slug: 'r', title: 'R', codeRefs: [first] }, actor);
  await denied(during('status', start, () => json(f.patch(2, []))), 403);
  assert.deepEqual(boardSchema.parse(await json(get(p + '/board'))).now, []);
  await grant(3);
  const profile = (expectedVersion: number, changes: object) => json(write('/actors/' + actorId, { expectedVersion, ...changes }, admin, 'PATCH'));
  await profile(1, { allProjects: false, projects: [] });
  await denied(get(code + '/status', actor), 403);
  await profile(2, { allProjects: false, projects: [f.project.id] });
  await denied(get(code + '/status', actor), 403);
  assert.deepEqual(await f.access(), { repositoryId: 'repo-a', grants: [], version: 5 });
  await grant(5);
  await denied(during('explore', () => write(code + '/explore', { query: 'where?' }, actor), () => profile(3, { revoked: true })), 401);
  await denied(get(code + '/status', actor), 401);
  assert.deepEqual((await f.access()).grants, []);
  await denied(f.patch(7, [{ actorId, permissions: all }]), 400);
});

test('private run references follow successful promotion exactly once, not the public wall, events, exports, or receipts', async t => {
  const f = await gateway(t);
  const { p, project, actor, admin, get, write, links } = f;
  await f.grant(0);
  const { id: laneId } = await json<Lane>(write(p + '/lanes', { slug: 'main', name: 'Main' }));
  const feed = await fetch(`${f.base}/stream?projectId=${project.id}`, { signal: AbortSignal.timeout(5000) });
  assert.equal(feed.status, 200);
  const headers = { ...actor, 'Idempotency-Key': randomUUID() };
  const body = { slug: 'work', title: 'Work', codeRefs: [first] };
  const start = () => write(p + '/now/start', body, headers);
  const run = await json<NowItem>(start());
  assert.deepEqual(await json(start()), run);
  await denied(write(p + '/now/start', { ...body, codeRefs: [second] }, headers), 409);
  assert.deepEqual(await links(), [{ target: 'run', id: run.runId, refs: [first] }]);
  const path = `${p}/now/${run.runId}`;
  await json(write(path, { expectedVersion: 1, codeRefs: [second] }, actor, 'PATCH'));
  await json(write(path, { expectedVersion: 2, title: 'Retain refs' }, actor, 'PATCH'));
  const promote = { slug: 'milestone', laneId };
  await denied(write(path + '/finish', { expectedVersion: 3, promote: { ...promote, codeRefs: [first] } }, actor), 400);
  await denied(write(path + '/finish', { expectedVersion: 3, codeRefs: [], promote: { ...promote, laneId: 'missing' } }, actor), 409);
  assert.deepEqual(await links(), [{ target: 'run', id: run.runId, refs: [second] }]);
  const finish = () => write(path + '/finish', { expectedVersion: 3, promote }, headers);
  const result = await json<{ node: WallNode }>(finish());
  assert.deepEqual(await json(finish()), result);
  assert.deepEqual(await links(), [{ target: 'node', id: result.node.id, refs: [second] }]);
  const board = boardSchema.parse(await json(get(p + '/board')));
  assert.deepEqual(board.now, []);
  assert.deepEqual(board.nodes, [result.node]);
  const exported = snapshotSchema.parse(await json(get(p + '/snapshot', actor)));
  assert.deepEqual(exported.nodes, board.nodes);
  const receipts = f.db.prepare('SELECT response FROM board_requests WHERE project_id=?').all(project.id);
  assert.doesNotMatch(JSON.stringify([run, result, board, exported, receipts]), privateText);
  await json(f.patch(1, []));
  await denied(start(), 403);
  await denied(write(`${p}/nodes/${result.node.id}`, { expectedVersion: 1, codeRefs: [] }, actor, 'PATCH'), 403);
  assert.deepEqual(await links(admin), [{ target: 'node', id: result.node.id, refs: [second] }]);
  await json(write(p, { expectedVersion: 1 }, admin, 'DELETE'));
  const frames = await feed.text();
  assert.match(frames, /event: archived/);
  assert.doesNotMatch(frames, privateText);
});

test('explicit refs replace and clear only owned records; rebindings isolate associations', async t => {
  const f = await gateway(t);
  const { p, actor, admin, write, links } = f;
  await f.grant(0);
  const { id: laneId } = await json<Lane>(write(p + '/lanes', { slug: 'main', name: 'Main' }));
  const node = await json<WallNode>(write(p + '/nodes', { slug: 'result', title: 'Result', laneId, codeRefs: [first] }));
  const path = `${p}/nodes/${node.id}`;
  await denied(write(path, { expectedVersion: 1, codeRefs: [] }, actor, 'PATCH'), 403);
  assert.deepEqual(await links(), [{ target: 'node', id: node.id, refs: [first] }]);
  await json(write(path, { expectedVersion: 1, codeRefs: [] }, admin, 'PATCH'));
  assert.deepEqual(await links(), []);
  const run = await json<NowItem>(write(p + '/now/start', { slug: 'work', title: 'Work', codeRefs: [first] }));
  await json(write(`${p}/now/${run.runId}/finish`, {
    expectedVersion: 1, codeRefs: [second], promote: { slug: node.slug, laneId, expectedVersion: 2 },
  }));
  assert.deepEqual(await links(), [{ target: 'node', id: node.id, refs: [second] }]);
  f.upstream.repositoryId = 'new';
  assert.deepEqual(await links(admin), []);
  await f.grant(0);
  assert.deepEqual(await links(), []);
  await json(write(path, { expectedVersion: 3, codeRefs: [first] }, admin, 'PATCH'));
  assert.deepEqual(await links(), [{ target: 'node', id: node.id, refs: [first] }]);
  await json(write(path, { expectedVersion: 4 }, admin, 'DELETE'));
  assert.deepEqual(await links(), []);
});

test('summary limits only recent nodes, searches before limiting, and leaves the full board URL untouched', async t => {
  const f = await gateway(t);
  const { p, get, write, project } = f;
  const lane = await json<Lane>(write(p + '/lanes', { slug: 'main', name: 'Main' }));
  const nodes: WallNode[] = [];
  for (let day = 1; day <= 11; day++) {
    nodes.push(await json<WallNode>(write(p + '/nodes', { slug: `d${day}`, title: `Day ${day}`, laneId: lane.id,
      date: `2026-01-${String(day).padStart(2, '0')}`, summary: 'not projected' })));
  }
  const run = await json<NowItem>(write(p + '/now/start', { slug: 'd1', title: 'Pending' }));
  const full = boardSchema.parse(await json(get(p + '/board?slug=d1')));
  assert.equal(full.nodes.length, 11);
  const summary = (filter = '') => json<{ nodes: WallNode[]; now: NowItem[] }>(get(p + '/board?summary=1' + filter));
  const projectView = { id: project.id, name: project.name, slug: project.slug, boardVersion: full.project.boardVersion };
  const view = ({ id, slug, title, laneId, version, submittedBy }: WallNode) => ({ id, slug, title, laneId, version, submittedBy });
  const current = { runId: run.runId, slug: 'd1', title: 'Pending', laneId: null, version: 1, submittedBy: 'admin' };
  assert.deepEqual(await summary(), { project: projectView, lanes: [{ id: lane.id, name: lane.name }],
    now: [current], nodes: nodes.slice(1).reverse().map(view) });
  assert.deepEqual((await summary('&slug=d1')).nodes, [view(nodes[0])]);
  assert.deepEqual((await summary('&target=' + nodes[0].id)).now, []);
  assert.deepEqual((await summary('&target=' + run.runId)).now, [current]);
  assert.deepEqual((await summary('&slug=d2&target=' + nodes[0].id)).nodes, []);
});

test('signed push uses the exact bytes and selected headers, preserves duplicate outcomes, rejects mixed auth and rate limits', async t => {
  const f = await gateway(t);
  const url = `${f.base}/code-hooks/${f.project.id}`;
  const body = Buffer.from(' { "ref" : "refs/heads/main", "extra" : "保留" }\r\n');
  const delivery = randomUUID();
  const signature = createHmac('sha256', f.webhookKey).update(body).digest('hex');
  const headers = { 'Content-Type': 'application/json; charset=UTF-8', 'x-gitea-event': 'push',
    'x-gitea-delivery': delivery, 'x-gitea-signature': signature, 'x-private-header': 'do-not-forward' };
  const push = (extra = {}, payload: BodyInit = body) => fetch(url, { method: 'POST', headers: { ...headers, ...extra }, body: payload });
  assert.deepEqual(await json(push()), { queued: true });
  assert.deepEqual(await json(push()), { queued: false });
  const observed = f.deliveries[0];
  assert.ok(observed.body.equals(body));
  assert.equal(observed.headers['x-gitea-delivery'], delivery);
  assert.equal(observed.headers['x-gitea-event'], 'push');
  assert.equal(observed.headers['x-private-header'], undefined);
  await denied(push({}, 'not JSON'), 403);
  await denied(push({ 'x-gitea-event': 'issues' }), 400);
  await denied(push(f.admin), 400);
  await denied(push({ 'Content-Type': 'text/plain' }), 415);
  await denied(push({}, new Blob([new Uint8Array(1024 * 1024 + 1)])), 413);
  assert.equal(f.deliveries.length, 3);
  let limited = false;
  for (let i = 0; i < 31; i++) {
    const result = await fetch(url);
    await result.body?.cancel();
    if (result.status === 429) {
      assert.ok(Number(result.headers.get('retry-after')) > 0);
      limited = true;
      break;
    }
    assert.equal(result.status, 405);
  }
  assert.ok(limited);
});

test('indexer errors cannot return private text or redirect the service credential', async t => {
  const f = await gateway(t);
  for (const failure of [404, 409, 422, 500, 503, 307, 200]) {
    f.upstream.failure = failure;
    await denied(f.get(f.code + '/status', f.admin), failure >= 400 && failure < 500 ? failure : 503);
  }
  assert.equal(f.upstream.redirects, 0);
});
