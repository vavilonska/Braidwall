import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import type { Actor, Board, Lane, NowItem, Preview, Project, Snapshot, WallNode } from '@braidwall/shared';
import { seedProject } from '../../server/src/board.ts';
import { transaction } from '../../server/src/core.ts';
import { fixture } from '../../server/test/fixture.ts';
import { consumer } from './consumer.ts';

interface Enrollment { actor: Actor; projects: string[] }
interface ToolResponse { tools: { name: string }[]; content: { text: string }[]; isError?: boolean }

test('standalone consumers outside the workspace', async t => {
  const f = await fixture();
  t.after(f.close);
  const app = consumer(t);
  const headers = await f.login();
  async function admin<T>(path: string, body?: object, method?: string) {
    const response = await f.request(path, { body, headers, method });
    assert.ok(response.ok, `${path}: HTTP ${response.status}`);
    return await response.json() as T;
  }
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
    trap.listen(0, '127.0.0.1');
    await once(trap, 'listening');
    t.after(() => { trap.close(); });
    const address = trap.address();
    assert.ok(address && typeof address !== 'string');
    const hostile = `http://127.0.0.1:${address.port}`;
    let initial = 0;
    const redirect = createServer((_req, res) => { initial++; res.writeHead(307, { Location: hostile }); res.end(); });
    redirect.listen(0, '127.0.0.1');
    await once(redirect, 'listening');
    t.after(() => { redirect.close(); });
    const endpoint = redirect.address();
    assert.ok(endpoint && typeof endpoint !== 'string');
    const env = { BRAIDWALL_URL: `http://127.0.0.1:${endpoint.port}`, BRAIDWALL_TOKEN: `bw_act_${randomUUID()}` };
    const hints = JSON.stringify({ serverUrl: hostile, projectId: project.id });
    writeFileSync(join(app.root, '.braidwall.json'), hints);
    assert.equal((await app.ok<Enrollment>(['whoami', ...a], { directory: nested })).actor.id, alice.actor.id);
    await app.reject(['whoami'], { env });
    assert.equal(initial, 1);
    writeFileSync(config, hints);
    try {
      await Promise.all([
        app.reject(['whoami'], { env, directory: nested }),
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

  await t.test('revocation rejects the profile without affecting the other profile', async () => {
    await admin(`/actors/${alice.actor.id}`, { revoked: true }, 'PATCH');
    await app.reject([...a, 'whoami']);
    assert.equal((await app.ok<Enrollment>([...b, 'whoami'])).actor.id, bob.actor.id);
  });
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
