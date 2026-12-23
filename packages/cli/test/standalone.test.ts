import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Actor, Board, Identity, Lane, ManagedActor, NowItem, Preview, Project, Snapshot, WallNode } from '@braidwall/shared';
import { seedProject } from '../../server/src/board.ts';
import { transaction } from '../../server/src/core.ts';
import { fixture, listenHttp } from '../../server/test/fixture.ts';
import { consumer } from './consumer.ts';

interface Enrollment { actor: Actor; projects: string[] }
interface ToolResponse { tools: { name: string }[]; content: { text: string }[]; isError?: boolean }

async function standalone(t: TestContext) {
  const f = await fixture({ seed: false });
  t.after(f.close);
  const app = consumer(t);
  const headers = await f.login();
  async function admin<T>(path: string, body?: object, method?: string) {
    const response = await f.request(path, { body, headers, method });
    assert.ok(response.ok, `${path}: HTTP ${response.status}`);
    return await response.json() as T;
  }
  return { f, app, admin };
}

test('standalone consumers outside the workspace', async t => {
  const { f, app, admin } = await standalone(t);
  const project = await admin<Project>('/projects', { slug: 'isolated', name: 'Consumer Board' });
  const scope = ['--project', project.id];
  const apiBoard = `/projects/${project.id}/board`;
  const issue = (kind: 'join' | 'write_key') => admin<{ token: string }>('/tokens', {
    kind, projects: [project.id], ...(kind === 'join' && { maxUses: 1 }),
  });
  const a = ['--profile', 'default'];
  const b = ['--profile', 'Writer-B'];
  const enroll = (profile: string[], slug: string) => ['enroll', '--url', f.origin, ...profile, '--slug', slug, '--name', `作者 ${slug}`];
  const [tokenA, tokenB] = await Promise.all([issue('join'), issue('join')]);
  const [alice, bob] = await Promise.all([
    app.ok<Enrollment>(enroll(a, 'first'), { stdin: tokenA.token + '\r\n' }),
    app.ok<Enrollment>(enroll(b, 'second'), { env: { BRAIDWALL_JOIN_TOKEN: tokenB.token } }),
  ]);
  assert.notEqual(alice.actor.id, bob.actor.id);
  assert.equal(alice.actor.name, '作者 first');
  assert.equal(bob.actor.name, '作者 second');
  assert.deepEqual(alice.projects, [project.id]);
  app.verifyProfiles();

  const [laneA, laneB] = await Promise.all([a, b].map((profile, i) => app.ok<Lane>([
    ...profile, ...scope, 'lane', 'create', '--slug', `lane-${i}`, '--name', `Lane ${i}`,
  ])));
  const [left, right] = await Promise.all([a, b].map((profile, i) => app.ok<WallNode>([
    ...profile, ...scope, 'node', 'create', '--slug', `node-${i}`, '--title', `Work ${i}`,
    '--lane-id', i === 0 ? laneA.id : laneB.id, '--status', 'forward',
  ])));
  const persisted = await admin<Board>(apiBoard);
  for (const [lane, node, author] of [[laneA, left, alice], [laneB, right, bob]] as const) {
    assert.equal(persisted.lanes.find(item => item.id === lane.id)?.submittedBy, author.actor.id);
    const item = persisted.nodes.find(item => item.id === node.id);
    assert.equal(item?.submittedBy, author.actor.id);
    assert.equal(item?.status, 'running');
  }

  await t.test('MCP over stdio initializes, constrains tool scope and persists real writes', async () => {
    await app.mcp<ToolResponse>([...b, ...scope], async rpc => {
      const names = (await rpc('tools/list', {})).tools.map(tool => tool.name);
      assert.ok(names.includes('board') && names.includes('node_create') && names.includes('now_finish'));
      assert.ok(!names.includes('code_bind'));
      const blocked = await rpc('tools/call', { name: 'board', arguments: { projectId: 'another' } });
      assert.equal(blocked.isError, true);
      const result = await rpc('tools/call', { name: 'node_create', arguments: {
        slug: 'via-mcp', title: 'MCP 写入', laneId: laneB.id, parents: [right.id], idempotencyKey: randomUUID(),
      } });
      assert.ok(!result.isError, result.content[0].text);
      const node: WallNode = JSON.parse(result.content[0].text);
      const read = await rpc('tools/call', { name: 'board', arguments: {} });
      assert.ok(!read.isError, read.content[0].text);
      const board: Board = JSON.parse(read.content[0].text);
      assert.equal(board.project.id, project.id);
      assert.equal(board.nodes.find(n => n.id === node.id)?.title, 'MCP 写入');
      const stored = (await admin<Board>(apiBoard)).nodes.find(n => n.id === node.id);
      assert.equal(stored?.submittedBy, bob.actor.id);
      assert.deepEqual(stored?.parents, [right.id]);
    });
  });

  await t.test('no default or mixed profile; case aliases, reserved names and incomplete environment fail closed', async () => {
    const unauthorized = ['node', 'create', ...scope, '--slug', 'no-owner', '--title', 'No owner', '--lane-id', laneA.id];
    const key = await issue('write_key');
    const env = { BRAIDWALL_URL: f.origin, BRAIDWALL_TOKEN: key.token };
    await Promise.all([
      app.reject(unauthorized), app.reject(['--profile', 'missing', ...unauthorized]),
      app.reject(['whoami', '--profile', 'writer-b']), app.reject(['mcp', ...scope]),
      app.reject([...a, ...unauthorized], { env: { BRAIDWALL_URL: f.origin } }),
      app.reject(unauthorized, { env }),
      app.reject(enroll(['--profile', 'CON'], 'unused'), { stdin: tokenA.token }),
    ]);
    const board = await admin<Board>(apiBoard);
    assert.ok(!board.nodes.some(item => item.slug === 'no-owner'));
    const keyed = await app.ok<WallNode>(['node', 'create', ...scope, '--slug', 'from-key', '--title', 'Key', '--lane-id', laneA.id,
      '--display-name', '自动发布'], { env: { ...env, BRAIDWALL_ACTOR: 'first' } });
    assert.notEqual(keyed.submittedBy, alice.actor.id);
    assert.match(keyed.submittedBy, /^key:/);
    assert.doesNotMatch(await app.reject([...scope, 'code', 'bind', '--provider', 'local'],
      { env: { ...env, BRAIDWALL_ACTOR: 'first' } }), /HTTP 404/);
  });

  await t.test('optimistic run updates, explicit promotion and idempotency', async () => {
    const start = [...a, ...scope, 'now', 'start', '--slug', 'doing', '--title', 'Now', '--idempotency-key', randomUUID()];
    const run = await app.ok<NowItem>(start);
    assert.equal((await app.ok<NowItem>(start)).runId, run.runId);
    const beat = await app.ok<NowItem>([...scope, ...a, 'now', 'heartbeat', run.runId, '--expected-version', String(run.version), '--summary', 'progress']);
    assert.equal(beat.summary, 'progress');
    const finish = [...scope, ...a, 'now', 'finish', run.runId, '--expected-version', String(beat.version), '--promote', 'promoted'];
    await app.reject(finish);
    const result = await app.ok<{ node: WallNode }>([...finish, '--lane-id', laneA.id]);
    assert.equal(result.node.slug, 'promoted');
    assert.equal(result.node.submittedBy, alice.actor.id);
    assert.ok(!(await admin<Board>(apiBoard)).now.some(item => item.runId === run.runId));
  });

  const config = join(app.cwd, '.braidwall.json');
  mkdirSync(join(app.cwd, '.git'));
  const nested = join(app.cwd, 'nested');
  mkdirSync(nested);
  await t.test('wrong-site hints stop before I/O, redirects never carry credentials and discovery stops at Git', async t => {
    let hits = 0;
    const trap = createServer((_req, res) => { hits++; res.writeHead(403); res.end(); });
    const { origin: hostile } = await listenHttp(trap);
    t.after(() => { trap.close(); });
    let initial = 0;
    const redirect = createServer((_req, res) => { initial++; res.writeHead(307, { Location: hostile }); res.end(); });
    const { origin } = await listenHttp(redirect);
    t.after(() => { redirect.close(); });
    const env = { BRAIDWALL_URL: origin, BRAIDWALL_TOKEN: `bw_act_${randomUUID()}` };
    const hints = JSON.stringify({ serverUrl: hostile, projectId: project.id });
    writeFileSync(join(app.root, '.braidwall.json'), hints);
    assert.equal((await app.ok<Enrollment>(['whoami', ...a], { directory: nested })).actor.id, alice.actor.id);
    await app.reject(['whoami'], { env });
    assert.equal(initial, 1);
    writeFileSync(config, hints);
    try {
      await Promise.all([
        app.reject(['whoami'], { env, directory: nested }),
        app.reject(['project', 'list'], { env }),
        app.reject(['project', 'create', '--slug', 'blocked', '--name', 'Blocked', '--idempotency-key', randomUUID()], { env }),
        app.reject(['link', ...scope], { env }),
        app.reject(['mcp', ...scope], { env }),
        app.reject(['project', 'board', ...b], { directory: nested }),
        app.reject(enroll(['--profile', 'wrong-site'], 'wrong-site'), { stdin: tokenA.token }),
      ]);
      assert.equal(initial, 1, 'mismatched hint must stop before contacting even the trusted origin');
      assert.equal(hits, 0, 'wrong origin must receive no requests');
    } finally {
      writeFileSync(config, '{}');
    }
  });

  await t.test('link stores no secrets; snapshots stay inside project including junctions and support confirmed admin import', async () => {
    await app.ok([...a, ...scope, 'link', '--file', 'review.json']);
    assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), { serverUrl: f.origin, projectId: project.id, snapshotPath: 'review.json' });
    const exported = await app.run([...b, 'snapshot', 'export'], { directory: nested });
    assert.equal(exported.code, 0, exported.stderr);
    assert.match(exported.stderr, /sensitive/i);
    const data = readFileSync(join(app.cwd, 'review.json'), 'utf8');
    assert.equal(JSON.parse(data).project.id, project.id);
    const outside = join(app.root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(app.cwd, 'bridge'), process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(outside, 'valid.json'), data);
    const session = { env: { BRAIDWALL_ADMIN_PASSWORD: f.adminPassword } };
    const manager = ['--admin', '--url', f.origin, 'snapshot'];
    await Promise.all([
      app.reject([...b, 'snapshot', 'export', '--file', '../outside/leak.json']),
      app.reject([...a, 'snapshot', 'export', '--file', 'bridge/other.json']),
      app.reject([...manager, 'preview', '--file', 'bridge/valid.json'], session),
      app.reject([...manager, 'preview', '--file', '../outside/valid.json'], session),
    ]);
    assert.ok(!existsSync(join(outside, 'leak.json')) && !existsSync(join(outside, 'other.json')));
    const preview = await app.ok<Preview>([...manager, 'preview', '--mode', 'replace'], session);
    const applied = await app.ok<Project>([...manager, 'import', '--mode', 'replace', '--board-version', String(preview.boardVersion),
      '--confirmation', preview.confirmation], { stdin: f.adminPassword + '\n' });
    assert.equal(applied.id, project.id);
    assert.ok(applied.boardVersion > preview.boardVersion);
    assert.equal((await admin<Board>(apiBoard)).project.boardVersion, applied.boardVersion);
    app.verifyProfiles();
  });

  await t.test('legacy explicit scope works, but forged identities, ambiguous scope and mixed credentials fail closed', async t => {
    const legacy = { actor: alice.actor, role: 'actor', projects: [project.id] };
    let identity: object = legacy;
    const requests: string[] = [];
    const endpoint = createServer((req, res) => {
      requests.push(req.url!);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(identity));
    });
    const { origin: serverUrl } = await listenHttp(endpoint);
    t.after(() => { endpoint.close(); });
    const token = `bw_act_${randomUUID()}`;
    const args = ['--profile', 'protocol'];
    const directory = join(app.root, 'isolated protocol');
    mkdirSync(directory);
    writeFileSync(join(app.profiles, 'protocol.json'), JSON.stringify({
      name: 'protocol', serverUrl, actorId: alice.actor.id, token, projects: [project.id],
    }), { mode: 0o600, flag: 'wx' });
    const create = ['project', 'create', '--slug', 'blocked', '--name', 'Blocked', '--idempotency-key', randomUUID()];
    await Promise.all([
      app.reject([...args, ...create], { directory, env: { BRAIDWALL_TOKEN: token } }),
      app.reject([...args, 'whoami'], { directory, env: { BRAIDWALL_ADMIN_PASSWORD: randomUUID() } }),
      app.reject([...args, 'whoami', '--url', serverUrl], { directory }),
      app.reject(['whoami'], { directory, env: { BRAIDWALL_TOKEN: token, BRAIDWALL_URL: `${serverUrl}/foo/..` } }),
    ]);
    assert.equal(requests.length, 0);
    const old = await app.ok<Identity>([...args, 'whoami'], { directory });
    assert.equal(old.allProjects, false);
    assert.equal(old.canCreateProjects, false);
    assert.deepEqual(old.projects, [project.id]);
    await app.reject([...args, ...create], { directory });
    for (const invalid of [
      { actor: bob.actor }, { role: 'admin' }, { actor: { ...alice.actor, revoked: true } },
      { projects: undefined }, { projects: null }, { projects: null, allProjects: false },
      { allProjects: true }, { allProjects: 'true', projects: null }, { canCreateProjects: 'false' },
      { projects: [project.id, project.id] }, { projects: Array.from({ length: 513 }, (_, i) => `p${i}`) },
      { actor: { ...alice.actor, name: token } },
    ]) {
      identity = { ...legacy, ...invalid };
      await app.reject([...args, 'whoami'], { directory });
    }
    identity = { ...legacy, projects: [] };
    await app.reject([...args, ...scope, 'project', 'board'], { directory });
    identity = { ...legacy, role: 'write_key', actor: { ...alice.actor, origin: 'key', id: 'key:id:alias' }, projects: null, allProjects: true };
    await app.reject(['whoami'], { directory, env: {
      BRAIDWALL_TOKEN: `bw_key_${randomUUID()}`, BRAIDWALL_ACTOR: 'alias', BRAIDWALL_URL: serverUrl,
    } });
    assert.ok(requests.every(path => path === '/api/v1/whoami'));
  });

  await t.test('revocation rejects the profile without affecting the other profile', async () => {
    await admin(`/actors/${alice.actor.id}`, { revoked: true, expectedVersion: 1 }, 'PATCH');
    await app.reject([...a, 'whoami']);
    assert.equal((await app.ok<Enrollment>([...b, 'whoami'])).actor.id, bob.actor.id);
  });
});

test('v1 credentials follow live grants, independent creation rights and tightening without rewriting the profile', async t => {
  const { f, app, admin } = await standalone(t);
  const joinToken = async (allProjects: boolean, projects: string[]) => (await admin<{ token: string }>('/tokens', {
    kind: 'join', maxUses: 1, projects, allProjects,
  })).token;
  const wide = ['--profile', 'dynamic'];
  const dynamic = await app.ok<Identity>(['enroll', '--url', f.origin, ...wide, '--slug', 'dynamic', '--name', 'Dynamic'],
    { stdin: await joinToken(true, []) });
  assert.equal(dynamic.allProjects, true);
  assert.equal(dynamic.canCreateProjects, false);
  assert.equal(dynamic.projects, null);
  const saved = JSON.parse(readFileSync(join(app.profiles, 'dynamic.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['actorId', 'name', 'projects', 'serverUrl', 'token']);
  assert.equal(saved.projects, null);
  assert.equal(saved.actorId, dynamic.actor!.id);
  assert.deepEqual(await app.ok([...wide, 'project', 'list']), []);

  const newProject = (slug: string) => ['project', 'create', '--slug', slug, '--name', slug];
  const create = (slug: string) => [...newProject(slug), '--idempotency-key', randomUUID()];
  await app.reject([...wide, ...create('forbidden')]);
  const adminArgs = ['--admin', '--url', f.origin, ...newProject('initial')];
  const adminSession = { env: { BRAIDWALL_ADMIN_PASSWORD: f.adminPassword } };
  const initial = await app.ok<Project>(adminArgs, adminSession);
  await app.reject(adminArgs, adminSession);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()!.n, 1, 'only the fixture login should remain');
  assert.deepEqual((await app.ok<Project[]>([...wide, 'project', 'list'])).map(p => p.id), [initial.id]);
  const write = (slug: string) => ['lane', 'create', '--slug', slug, '--name', slug];
  const dynamicLane = await app.ok<Lane>([...wide, '--project', initial.id, ...write('future')]);
  assert.equal(dynamicLane.submittedBy, dynamic.actor!.id);
  const bindings = (id: string) => f.db.prepare('SELECT project_id FROM actor_projects WHERE actor_id=? ORDER BY project_id')
    .all(id).map(row => row.project_id);
  assert.deepEqual(bindings(dynamic.actor!.id), []);

  // Exchange an ordinary Join exactly as a v1 client did. No v1.1 profile writer is involved.
  const response = await f.request('/auth/enroll', {
    body: { token: await joinToken(false, [initial.id]), slug: 'agy-gemini', name: 'Synthetic' },
  });
  assert.equal(response.status, 200);
  const { actor, token } = await response.json() as { actor: Actor; token: string };
  const name = 'agy-gemini';
  const profile = ['--profile', name];
  const path = join(app.profiles, `${name}.json`);
  const original = JSON.stringify({ name, serverUrl: f.origin, actorId: actor.id, token, projects: [initial.id] }) + '\n';
  writeFileSync(path, original, { mode: 0o600, flag: 'wx' });
  app.verifyProfiles();
  const current = async () => (await admin<ManagedActor[]>('/actors')).find(item => item.id === actor.id)!;
  const patch = async (changes: object) => admin<ManagedActor>(`/actors/${actor.id}`,
    { ...changes, expectedVersion: (await current()).profileVersion }, 'PATCH');
  const whoami = () => app.ok<Identity>([...profile, 'whoami']);
  const before = await whoami();
  assert.deepEqual(before.actor, actor);
  assert.deepEqual(before.projects, [initial.id]);
  assert.equal(before.allProjects, false);
  assert.equal(before.canCreateProjects, false);
  await app.reject([...profile, ...create('before')]);
  assert.equal((await app.ok<Board>([...profile, 'project', 'board', '--project', initial.id])).project.id, initial.id);

  const full = await patch({ allProjects: true, projects: [], canCreateProjects: true });
  const elevated = await whoami();
  assert.deepEqual(elevated.actor, actor);
  assert.equal(elevated.allProjects, true);
  assert.equal(elevated.projects, null);
  assert.equal(elevated.canCreateProjects, true);
  await Promise.all([
    app.reject([...profile, ...newProject('no-key')]),
    app.reject([...profile, ...create('archived-override'), '--archived', 'false']),
    app.reject([...profile, 'project', 'update', '--project', initial.id, '--expected-version', '1', '--name', 'Denied']),
  ]);
  const publications: [string, number][] = [];
  const publish = f.hub.publish.bind(f.hub);
  f.hub.publish = (id, version) => { publications.push([id, version]); publish(id, version); };
  const config = join(app.cwd, '.braidwall.json');
  async function createOnce(args: string[], prior: ManagedActor) {
    const start = publications.length;
    const project = await app.ok<Project>(args);
    assert.deepEqual(await app.ok(args), project);
    assert.deepEqual(publications.slice(start), [[project.id, 1]]);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM projects WHERE slug=?').get(project.slug)!.n, 1);
    assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM board_requests
      WHERE principal_key=? AND project_id='' AND operation='project.create' AND idem_key=?`).get(`actor:${actor.id}`, args.at(-1)!)!.n, 1);
    assert.deepEqual(bindings(actor.id), prior.allProjects ? [] : [project.id]);
    assert.equal((await current()).profileVersion, prior.profileVersion + Number(!prior.allProjects));
    return project;
  }
  async function linkAndWrite(project: Project, directory: string) {
    const target = ['--project', project.id];
    const opts = { directory };
    await app.ok(['link', ...profile, ...target], opts);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, '.braidwall.json'), 'utf8')), { serverUrl: f.origin, projectId: project.id });
    assert.equal((await app.ok<Board>([...profile, 'project', 'board'], opts)).project.id, project.id);
    const lane = [...profile, ...write('attached')];
    await app.reject(lane, opts);
    const submitted = await app.ok<Lane>([...lane, ...target], opts);
    assert.equal(submitted.submittedBy, actor.id);
    assert.equal((await admin<Board>(`/projects/${project.id}/board`)).lanes[0].id, submitted.id);
  }
  const unlimitedArgs = [...profile, ...create('unlimited')];
  const unlimited = await createOnce(unlimitedArgs, full);
  assert.equal(existsSync(config), false);
  const archived = await admin<Project>('/projects', { slug: 'archived', name: 'Archived', archived: true });
  for (const id of [archived.id, randomUUID()]) {
    await Promise.all(['link', 'mcp'].map(command => app.reject([command, ...profile, '--project', id])));
    assert.equal(existsSync(config), false);
  }
  await linkAndWrite(unlimited, app.cwd);
  const conflict = [...profile, '--project', initial.id];
  await Promise.all([
    app.reject([...conflict, ...write('wrong-board')]), app.reject([...conflict, 'link']), app.reject([...conflict, 'mcp']),
  ]);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).projectId, unlimited.id);

  await app.mcp<ToolResponse>([...profile, '--project', unlimited.id], async rpc => {
    const tools = (await rpc('tools/list', {})).tools.map(tool => tool.name);
    assert.ok(tools.includes('code_bind'));
    assert.ok(tools.every(tool => /^(whoami|board|code_explore|code_status|code_bind|lane_.+|node_.+|now_.+)$/.test(tool)));
    const call = (name: string, args = {}) => rpc('tools/call', { name, arguments: args });
    const own = await call('whoami');
    const identity = JSON.parse(own.content[0].text);
    assert.deepEqual(identity.actor, actor);
    assert.equal(identity.role, 'actor');
    assert.equal(identity.projectId, unlimited.id);
    assert.equal(identity.allProjects, true);
    assert.equal(identity.canCreateProjects, true);
    assert.equal(JSON.parse((await call('board')).content[0].text).project.id, unlimited.id);
    const fields = { slug: 'via-mcp', name: 'MCP', idempotencyKey: randomUUID() };
    for (const override of [{ projectId: initial.id }, { serverUrl: f.origin }, { profile: 'dynamic' }, { token: 'forged' }]) {
      assert.equal((await call('lane_create', { ...fields, ...override })).isError, true);
    }
    assert.equal((await call('project_create', {})).isError, true);
    assert.equal(JSON.parse((await call('lane_create', fields)).content[0].text).submittedBy, actor.id);
    await patch({ allProjects: false, projects: [] });
    assert.ok(!(await rpc('tools/list', {})).tools.some(tool => tool.name === 'code_bind'));
    assert.ok((await call('code_bind', { provider: 'local' })).isError);
    for (const tool of ['whoami', 'board', 'lane_create']) {
      assert.equal((await call(tool, tool === 'lane_create' ? fields : {})).isError, true);
    }
  });
  assert.deepEqual((await whoami()).projects, []);
  assert.deepEqual(await app.ok([...profile, 'project', 'list']), []);
  await app.reject([...profile, 'project', 'board']);
  assert.match(await app.reject(unlimitedArgs), /HTTP 403/);
  const directory = join(app.root, 'new link');
  mkdirSync(directory);
  await app.reject([...profile, '--project', initial.id, 'project', 'board'], { directory });
  const limitedArgs = [...profile, ...create('limited')];
  const limited = await createOnce(limitedArgs, await current());
  assert.deepEqual((await whoami()).projects, [limited.id]);
  assert.equal(JSON.parse(readFileSync(config, 'utf8')).projectId, unlimited.id);
  await linkAndWrite(limited, directory);
  await patch({ canCreateProjects: false });
  await app.reject(limitedArgs);
  assert.equal((await whoami()).canCreateProjects, false);
  await app.reject(['mcp', ...profile, '--project', unlimited.id]);
  await app.mcp<ToolResponse>([...profile, '--project', limited.id], async rpc => {
    const call = (name: string) => rpc('tools/call', { name, arguments: {} });
    assert.equal(JSON.parse((await call('whoami')).content[0].text).actor.id, actor.id);
    await patch({ revoked: true });
    assert.equal((await call('whoami')).isError, true);
    assert.equal((await call('board')).isError, true);
  }, directory);
  await Promise.all([app.reject([...profile, 'whoami']), app.reject(limitedArgs), app.reject([...profile, 'project', 'board'], { directory })]);
  assert.ok(readFileSync(path, 'utf8') === original, 'v1 profile bytes changed');
  app.verifyProfiles();
});

test('a dense 5,000-node export fits the upload limit and restores all 139,216 edges', async t => {
  const f = await fixture();
  t.after(f.close);
  const app = consumer(t);
  const owner = randomUUID(), laneId = randomUUID();
  const ids = Array.from({ length: 5000 }, () => randomUUID());
  const roots = ids.slice(0, 28);
  const data: Snapshot = {
    schema: 'braidwall.snapshot/v1',
    project: { id: 'dense', slug: 'dense', name: 'Dense', description: '', statusLabels: {}, archived: false,
      version: 1, boardVersion: 1, updatedAt: 1 },
    actors: [{ id: owner, slug: 'writer', name: 'Writer', origin: 'snapshot', color: '#55ddaa', icon: 'bot', revoked: false }],
    lanes: [{ id: laneId, slug: 'track', name: 'Track', description: '', color: '#55ddaa',
      status: 'active', icon: 'book', version: 1, submittedBy: owner }],
    nodes: ids.map((id, i) => ({
      id, slug: `n${i}`, title: '节点', laneId, submittedBy: owner, version: 1, date: '2026-01-01', status: 'done',
      summary: '', why: '', conclusion: '', nextStep: '', artifacts: [], actors: [], durationMs: null,
      parents: i < roots.length ? [] : roots,
    })),
    now: [],
  };
  assert.ok(Buffer.byteLength(JSON.stringify(data, null, 2)) > 8 * 1024 * 1024);
  transaction(f.db, () => seedProject(f.db, data));
  const args = ['--admin', '--url', f.origin, '--project', 'dense', 'snapshot'];
  const session = { env: { BRAIDWALL_ADMIN_PASSWORD: f.adminPassword } };
  const exported = await app.ok<{ file: string }>([...args, 'export'], session);
  assert.ok(readFileSync(exported.file).length <= 8 * 1024 * 1024);
  const preview = await app.ok<Preview>([...args, 'preview', '--mode', 'replace'], session);
  assert.deepEqual(preview.conflicts, []);
  const restored = await app.ok<Project>([...args, 'import', '--mode', 'replace',
    '--board-version', String(preview.boardVersion), '--confirmation', preview.confirmation], session);
  assert.equal(restored.boardVersion, preview.boardVersion + 1);
  const response = await f.request('/projects/dense/snapshot', { headers: await f.login() });
  const { nodes } = await response.json() as Snapshot;
  assert.equal(nodes.length, ids.length);
  assert.equal(nodes.reduce((sum, node) => sum + node.parents.length, 0), 139216);
  assert.deepEqual(nodes.find(node => node.id === ids.at(-1))?.parents, roots);
});
