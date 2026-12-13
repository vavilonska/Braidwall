import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { snapshotSchema, type Board, type Lane, type NowItem, type Preview, type Project, type Snapshot, type WallNode } from '@braidwall/shared';
import { fixture } from './fixture.ts';

async function setup(t: TestContext) {
  const f = await fixture();
  t.after(f.close);
  const auth = await f.login();
  const call = (path: string, body?: unknown, method?: string, extra?: Record<string, string>) =>
    f.request(path, { body, method, headers: { ...auth, ...extra } });
  async function json<T>(path: string, body?: unknown, method?: string, extra?: Record<string, string>): Promise<T> {
    const response = await call(path, body, method, extra);
    if (!response.ok) assert.fail(`${method ?? ''} ${path}: ${response.status} ${await response.text()}`);
    return response.json() as Promise<T>;
  }
  const project = await json<Project>('/projects', { slug: 'field', name: 'Field' });
  const p = `/projects/${project.id}`;
  const lane = await json<Lane>(p + '/lanes', { name: 'Studies', slug: 'studies' });
  const node = (slug: string, parents: string[] = []) => json<WallNode>(p + '/nodes', { laneId: lane.id, slug, title: slug, parents });
  const board = () => json<Board>(p + '/board');
  const snapshot = () => json<Snapshot>(p + '/snapshot');
  const preview = (snapshot: Snapshot, mode = 'merge') => json<Preview>(p + '/snapshot/preview', { snapshot, mode });
  const apply = (snapshot: Snapshot, { boardVersion, confirmation }: Preview, mode = 'merge') =>
    call(p + '/snapshot/import', { mode, snapshot, boardVersion, confirmation });
  return { ...f, call, json, project, p, lane, node, board, snapshot, preview, apply };
}

async function signedBoard(t: TestContext) {
  const f = await setup(t);
  const grant = (kind: string) => f.json<{ token: string }>('/tokens', { kind, projects: [f.project.id] });
  const join = await grant('join');
  const enrollment = await f.request('/auth/enroll', { body: { token: join.token, slug: 'owner', name: 'Owner' } });
  assert.ok(enrollment.ok);
  const { token } = await enrollment.json() as { token: string };
  const actor = { Authorization: `Bearer ${token}` };
  const key = { Authorization: `Bearer ${(await grant('write_key')).token}`, 'X-Braidwall-Actor': 'guest' };
  async function create<T>(path: string, body: unknown, headers = actor) {
    const response = await f.request(f.p + path, { body, headers });
    assert.ok(response.ok);
    return response.json() as Promise<T>;
  }
  const signedLane = await create<Lane>('/lanes', { slug: 'signed', name: 'Signed' });
  const signedNode = await create<WallNode>('/nodes', { slug: 'signed', title: 'Signed', laneId: signedLane.id });
  const signedRun = await create<NowItem>('/now/start', { slug: 'signed', title: 'Signed', laneId: signedLane.id });
  const guest = await create<Lane>('/lanes', { slug: 'guest', name: 'Guest' }, key);
  return { ...f, actor, key, signedLane, signedNode, signedRun, keyId: guest.submittedBy };
}

test('file WAL, foreign keys, busy writer returns retryable 503 without committing', async t => {
  const f = await setup(t);
  assert.equal(f.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
  assert.equal(f.db.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
  assert.equal(f.db.prepare('PRAGMA busy_timeout').get()?.timeout, 1500);
  const old = await f.board();
  const writer = new DatabaseSync(join(f.dir, 'braidwall.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    const result = await f.call(f.p, { expectedVersion: f.project.version, name: 'Renamed' }, 'PATCH');
    assert.equal(result.status, 503);
    assert.ok(Number(result.headers.get('Retry-After')) > 0);
  } finally {
    writer.exec('ROLLBACK');
    writer.close();
  }
  assert.deepEqual((await f.board()).project, old.project);
  const updated = await f.json<Project>(f.p, { expectedVersion: old.project.version, name: 'Renamed' }, 'PATCH');
  assert.equal(updated.version, old.project.version + 1);
  assert.equal(updated.boardVersion, old.project.boardVersion + 1);
});

test('scoped idempotency, conditional partial edits, array replacement and status normalization', async t => {
  const f = await setup(t);
  const path = f.p + '/nodes';
  const body = { slug: 'first', laneId: f.lane.id, title: 'First', status: 'forward', artifacts: ['draft.md'] };
  const headers = { 'Idempotency-Key': randomUUID() };
  const start = (await f.board()).project.boardVersion;
  const [one, two] = await Promise.all([f.json<WallNode>(path, body, 'POST', headers), f.json<WallNode>(path, body, 'POST', headers)]);
  assert.deepEqual(one, two);
  assert.equal(one.status, 'running');
  assert.equal((await f.board()).project.boardVersion, start + 1);
  assert.equal((await f.call(path, { ...body, title: 'Changed' }, 'POST', headers)).status, 409);
  const updated = await f.json<WallNode>(path + '/' + one.id, { artifacts: [] }, 'PATCH', { ...headers, 'If-Match': `"${one.version}"` });
  assert.equal(updated.title, 'First');
  assert.deepEqual(updated.artifacts, []);
  assert.equal(updated.version, one.version + 1);
  assert.equal((await f.call(path + '/' + one.id, { title: 'Stale', expectedVersion: one.version }, 'PATCH')).status, 409);
  assert.deepEqual(await f.json(path, body, 'POST', headers), one);
  const other = await f.json<Project>('/projects', { slug: 'elsewhere', name: 'Elsewhere' });
  const lane = await f.json<Lane>(`/projects/${other.id}/lanes`, { name: 'Other', slug: 'other' });
  const independent = await f.json<WallNode>(`/projects/${other.id}/nodes`, { ...body, laneId: lane.id }, 'POST', headers);
  assert.notEqual(independent.id, one.id);
  for (const fields of [{ laneId: lane.id }, { parents: [independent.id] }]) {
    const bad = await f.call(path + '/' + one.id, { expectedVersion: updated.version, ...fields }, 'PATCH');
    assert.ok([400, 404, 409, 422].includes(bad.status));
  }
  assert.deepEqual((await f.board()).nodes, [updated]);
  const edit = { expectedVersion: f.lane.version, color: '#abcdef' };
  const route = f.p + '/lanes/' + f.lane.id;
  assert.equal((await f.json<Lane>(route, edit, 'PATCH')).version, f.lane.version + 1);
  assert.equal((await f.call(route, edit, 'PATCH')).status, 409);
});

test('opposite edges race on the final graph; unlink retains and versions child', async t => {
  const f = await setup(t);
  const a = await f.node('a');
  const b = await f.node('b');
  const link = (n: WallNode, other: WallNode) => f.call(f.p + '/nodes/' + n.id, { expectedVersion: n.version, parents: [other.id] }, 'PATCH');
  const responses = await Promise.all([link(a, b), link(b, a)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const { nodes } = await f.board();
  const parent = nodes.find(n => !n.parents.length)!;
  const child = nodes.find(n => n.parents.includes(parent.id))!;
  const path = f.p + '/nodes/' + parent.id;
  assert.equal((await f.call(path, { expectedVersion: parent.version }, 'DELETE')).status, 409);
  await f.json(path, { expectedVersion: parent.version, unlinkChildren: true }, 'DELETE');
  assert.deepEqual((await f.board()).nodes, [{ ...child, parents: [], version: child.version + 1 }]);
});

test('run generation fencing, replay, heartbeat, double finish and promote rollback', async t => {
  const f = await setup(t);
  const start = f.p + '/now/start';
  const payload = { title: 'Sampling', slug: 'sample' };
  const key = { 'Idempotency-Key': randomUUID() };
  const run = await f.json<NowItem>(start, payload, 'POST', key);
  assert.deepEqual(await f.json(start, payload, 'POST', key), run);
  const old = f.p + '/now/' + run.runId;
  const pulse = await f.json<NowItem>(old + '/heartbeat', { expectedVersion: run.version, summary: 'live' });
  assert.equal(pulse.version, run.version + 1);
  assert.equal((await f.call(old + '/heartbeat', { expectedVersion: run.version })).status, 409);
  const node = await f.node('result');
  const finish = old + '/finish';
  const before = await f.snapshot();
  const promote = { slug: node.slug, laneId: f.lane.id };
  for (const bad of [{ slug: 'result' }, promote, { ...promote, expectedVersion: 20 }, { ...promote, expectedVersion: node.version, parents: [node.id] }]) {
    const res = await f.call(finish, { expectedVersion: pulse.version, promote: bad });
    assert.ok([400, 409, 422].includes(res.status));
    assert.deepEqual(await f.snapshot(), before);
  }
  const result = await Promise.all(Array.from({ length: 2 }, () => f.call(finish, {
    expectedVersion: pulse.version, promote: { ...promote, expectedVersion: node.version, title: 'Saved' },
  })));
  assert.equal(result.filter(r => r.ok).length, 1);
  assert.equal(result.filter(r => r.status === 409).length, 1);
  const saved = await result.find(r => r.ok)!.json() as { durationMs: number; node: WallNode };
  assert.ok(saved.durationMs >= pulse.lastHeartbeatAt - run.startedAt && saved.durationMs <= Date.now() - run.startedAt);
  assert.equal(saved.node.durationMs, saved.durationMs);
  assert.equal(saved.node.version, node.version + 1);
  const board = await f.board();
  assert.equal(board.project.boardVersion, before.project.boardVersion + 1);
  assert.deepEqual(board.nodes, [saved.node]);
  assert.deepEqual(board.now, []);
  const next = await f.json<NowItem>(start, payload);
  assert.notEqual(next.runId, run.runId);
  for (const action of ['heartbeat', 'finish', 'dismiss']) {
    assert.equal((await f.call(old + '/' + action, { expectedVersion: next.version })).status, 409);
  }
  assert.deepEqual((await f.board()).now, [next]);
  await f.json(f.p + '/now/' + next.runId + '/dismiss', { expectedVersion: next.version });
  assert.equal((await f.call(f.p + '/now/' + next.runId + '/heartbeat', { expectedVersion: next.version })).status, 409);
  const fresh = await f.json<NowItem>(start, payload);
  const created = await f.json<{ node: WallNode }>(f.p + '/now/' + fresh.runId + '/finish', {
    expectedVersion: fresh.version, promote: { slug: 'another', laneId: f.lane.id },
  });
  assert.equal(created.node.slug, 'another');
  assert.equal(created.node.laneId, f.lane.id);
});

test('snapshot whitelist and deterministic export, mapped actor isolation, repeat merge and closed runs', async t => {
  const f = await setup(t);
  const grant = await f.json<{ token: string }>('/tokens', { kind: 'join', projects: [f.project.id] });
  const enrolled = await f.request('/auth/enroll', { body: { token: grant.token, slug: 'notes', name: 'Notes' } });
  assert.ok(enrolled.ok);
  const { token, actor } = await enrolled.json() as { token: string; actor: { id: string } };
  const result = await f.request(f.p + '/nodes', { body: { laneId: f.lane.id, slug: 'signed', title: 'Signed' }, headers: { Authorization: `Bearer ${token}` } });
  assert.ok(result.ok);
  const parent = await f.node('anchor');
  const original = await f.snapshot();
  assert.deepEqual(snapshotSchema.parse(original), original);
  const text = JSON.stringify(original);
  assert.equal(JSON.stringify(await f.snapshot()), text);
  for (const sensitive of [token, grant.token, f.adminPassword, 'csrf', 'deviceHint', 'sessionId', 'tokenHash']) assert.ok(!text.includes(sensitive));
  const next = structuredClone(original);
  const stranger = { ...next.actors.find(a => a.id === actor.id)!, id: randomUUID() };
  // A different source attribution uses the same slug as the local account.
  // The snapshot itself still has a unique roster and a complete parent chain.
  next.actors = next.actors.map(a => a.id === actor.id ? stranger : a);
  next.nodes = [parent, { ...parent, id: randomUUID(), slug: 'extra', submittedBy: stranger.id, actors: [stranger.id], parents: [parent.id] }];
  for (let i = 0; i < 2; i++) {
    const plan = await f.preview(next);
    assert.deepEqual(plan.conflicts, []);
    assert.ok((await f.apply(next, plan)).ok);
  }
  const board = await f.board();
  const added = board.nodes.find(n => n.slug === 'extra')!;
  assert.notEqual(added.submittedBy, actor.id);
  assert.equal(board.actors.find(a => a.id === added.submittedBy)?.origin, 'snapshot');
  assert.deepEqual(added.actors, [added.submittedBy]);
  assert.deepEqual(added.parents, [parent.id]);
  assert.equal(board.nodes.length, 3);
  const attempt = await f.request(f.p + '/nodes/' + added.id, { method: 'PATCH', body: { expectedVersion: added.version, title: 'Hijack' }, headers: { Authorization: `Bearer ${token}` } });
  assert.equal(attempt.status, 403);
  const run = await f.json<NowItem>(f.p + '/now/start', { slug: 'working', title: 'In flight' });
  const live = await f.snapshot();
  await f.json(f.p + '/now/' + run.runId + '/dismiss', { expectedVersion: run.version });
  const plan = await f.preview(live);
  assert.ok(plan.conflicts.length);
  assert.equal((await f.apply(live, plan)).status, 409);
  assert.deepEqual((await f.board()).now, []);
});

test('neither import mode can transfer existing ownership; contributor credit does not confer edit rights', async t => {
  const f = await signedBoard(t);
  for (const mode of ['merge', 'replace']) {
    const original = await f.snapshot();
    for (const group of ['lanes', 'nodes', 'now'] as const) {
      const forged = structuredClone(original);
      const item = forged[group].find(r => r.slug === 'signed')!;
      item.submittedBy = f.keyId;
      item.version++;
      const review = await f.preview(forged, mode);
      assert.ok(review.conflicts.length);
      assert.equal((await f.apply(forged, review, mode)).status, 409);
    }
    assert.deepEqual(await f.snapshot(), original);

    for (const item of [original.nodes[0], original.now[0]]) {
      item.actors = [f.keyId];
      item.version++;
    }
    const review = await f.preview(original, mode);
    assert.deepEqual(review.conflicts, []);
    assert.ok((await f.apply(original, review, mode)).ok);
    const saved = await f.snapshot();
    const lane = saved.lanes.find(r => r.id === f.signedLane.id)!;
    const node = saved.nodes[0];
    const run = saved.now[0];
    assert.deepEqual(node.actors, [f.keyId]);
    assert.deepEqual(run.actors, [f.keyId]);
    for (const [item, path, method, fields] of [
      [lane, `/lanes/${lane.id}`, 'PATCH', { name: 'Owner edit' }],
      [node, `/nodes/${node.id}`, 'PATCH', { title: 'Owner edit' }],
      [run, `/now/${run.runId}/heartbeat`, 'POST', { summary: 'Owner edit' }],
    ] as const) {
      assert.equal(item.submittedBy, f.signedLane.submittedBy);
      const body = { expectedVersion: item.version, ...fields };
      assert.equal((await f.request(f.p + path, { body, method, headers: f.key })).status, 403);
      assert.ok((await f.request(f.p + path, { body, method, headers: f.actor })).ok);
    }
  }

  // Even after replacing the roster, the run's tombstone proves who submitted it.
  const backup = await f.snapshot();
  const empty = { ...backup, actors: [], lanes: [], nodes: [], now: [] };
  assert.ok((await f.apply(empty, await f.preview(empty, 'replace'), 'replace')).ok);
  const changed = structuredClone(backup);
  changed.now[0].submittedBy = f.keyId;
  const review = await f.preview(changed, 'replace');
  assert.ok(review.conflicts.length);
  assert.equal((await f.apply(changed, review, 'replace')).status, 409);
  assert.ok((await f.apply(backup, await f.preview(backup, 'replace'), 'replace')).ok);
  assert.equal((await f.snapshot()).now[0].submittedBy, f.signedRun.submittedBy);
});

for (const mode of ['merge', 'replace']) {
  test(`${mode} isolates new records claiming local admin, key and actor IDs without losing credits`, async t => {
    const f = await signedBoard(t);
    const input = await f.snapshot();
    const actors = [f.signedNode.submittedBy, f.keyId, f.lane.submittedBy];
    const laneId = randomUUID();
    input.lanes.push({ ...f.lane, id: laneId, slug: 'imported' });
    input.nodes.push({ ...f.signedNode, id: randomUUID(), slug: 'imported', laneId, actors, submittedBy: f.keyId });
    input.now.push({ ...f.signedRun, runId: randomUUID(), slug: 'imported', laneId, actors });
    const review = await f.preview(input, mode);
    assert.deepEqual(review.conflicts, []);
    assert.ok((await f.apply(input, review, mode)).ok);
    const saved = await f.snapshot();
    const lane = saved.lanes.find(r => r.slug === 'imported')!;
    const node = saved.nodes.find(r => r.slug === 'imported')!;
    const run = saved.now.find(r => r.slug === 'imported')!;
    const owners = [lane.submittedBy, node.submittedBy, run.submittedBy];
    assert.equal(new Set(owners).size, 3);
    for (const id of owners) assert.equal(saved.actors.find(a => a.id === id)?.origin, 'snapshot');
    assert.deepEqual(node.actors, actors);
    assert.deepEqual(run.actors, actors);
    assert.equal((await f.request(`${f.p}/nodes/${node.id}`, {
      headers: f.key, method: 'PATCH', body: { expectedVersion: node.version, title: 'Claimed' },
    })).status, 403);
    assert.equal((await f.request(`${f.p}/now/${run.runId}/finish`, {
      headers: f.actor, body: { expectedVersion: run.version },
    })).status, 403);

    // Both the source document and its re-export must resolve to the same records.
    for (const source of [input, saved]) {
      const replay = await f.preview(source);
      assert.deepEqual(replay.conflicts, []);
      assert.ok((await f.apply(source, replay)).ok);
      const after = await f.snapshot();
      assert.deepEqual(after.actors, saved.actors);
      assert.deepEqual(after.lanes, saved.lanes);
      assert.deepEqual(after.nodes, saved.nodes);
      assert.deepEqual(after.now, saved.now);
    }
  });
}

test('successive empty, signed and mixed restores retain only proven local ownership', async t => {
  const f = await setup(t);
  async function replace(input: Snapshot) {
    const preview = await f.preview(input, 'replace');
    assert.deepEqual(preview.conflicts, []);
    assert.equal((await f.apply(input, preview, 'replace')).status, 200);
    return f.snapshot();
  }
  const s0 = await replace({ ...await f.snapshot(), actors: [], lanes: [] });
  const join = await f.json<{ token: string }>('/tokens', { kind: 'join', projects: [f.project.id] });
  const registration = await f.request('/auth/enroll', { body: { token: join.token, slug: 'author', name: 'Author' } });
  const credentials = await registration.json() as { token: string; actor: { id: string } };
  const headers = { Authorization: `Bearer ${credentials.token}` };
  const signed = (path: string, body: object, method = 'POST') => f.request(f.p + path, { headers, method, body });
  assert.ok((await signed('/lanes', { slug: 'work', name: 'Work' })).ok);
  const s1 = await f.snapshot();
  await replace(s0);
  const s2 = await replace(s1);
  const lane = s2.lanes[0];
  assert.equal(lane.submittedBy, credentials.actor.id);
  assert.equal((await signed(`/lanes/${lane.id}`, { expectedVersion: s1.lanes[0].version, name: 'Old' }, 'PATCH')).status, 409);
  assert.ok((await signed('/nodes', { laneId: lane.id, slug: 'entry', title: 'Entry' })).ok);
  const s3 = await f.snapshot();
  await replace(s2);
  const restored = await replace(s3);
  assert.equal(restored.nodes[0].submittedBy, credentials.actor.id);
  assert.deepEqual((await replace(s3)).nodes, restored.nodes);

  // An unverified imported record does get a historical owner H. Remove
  // native A from the roster, then replay an export with A and H together.
  const incoming = structuredClone(restored);
  incoming.lanes.push({ ...lane, id: randomUUID(), slug: 'external' });
  const mixed = await replace(incoming);
  const history = mixed.lanes.find(item => item.slug === 'external')!;
  const historical = mixed.actors.find(item => item.id === history.submittedBy)!;
  assert.equal(historical.origin, 'snapshot');
  const onlyHistory = { ...mixed, actors: [historical], lanes: [history], nodes: [] };
  await replace(onlyHistory);
  const forged = structuredClone(mixed);
  forged.nodes[0].submittedBy = historical.id;
  assert.ok((await f.preview(forged, 'replace')).conflicts.length);
  for (let i = 0; i < 2; i++) {
    const result = await replace(mixed);
    assert.deepEqual(result.actors, mixed.actors);
    assert.equal(result.nodes[0].submittedBy, credentials.actor.id);
    const prior = result.lanes.find(item => item.id === history.id)!;
    assert.equal(prior.submittedBy, historical.id);
    assert.equal((await signed(`/lanes/${prior.id}`, { expectedVersion: prior.version, name: 'Claim' }, 'PATCH')).status, 403);
  }
});

test('a native admin export 512 bytes below the record budget restores after leaf deletion', async t => {
  const f = await setup(t);
  const chunk = '\0'.repeat(2048);
  for (let i = 0; i < 18; i++) {
    await f.json(f.p + '/nodes', {
      laneId: f.lane.id, slug: `large-${i}`, title: 'Large', artifacts: Array(32).fill(chunk),
    });
  }
  const leaf = await f.node('leaf');
  const bytes = (s: Snapshot) => s.actors.length * 1024 + [...s.lanes, ...s.nodes]
    .reduce((acc, item) => acc + Buffer.byteLength(JSON.stringify(item)), 0);
  const target = 7 * 1024 * 1024 - 512;
  const space = target - bytes(await f.snapshot());
  const perChunk = Buffer.byteLength(JSON.stringify(chunk)) + 1;
  const count = Math.floor(space / perChunk);
  const rest = space - count * perChunk + 1;
  const saved = await f.json<WallNode>(`${f.p}/nodes/${leaf.id}`, {
    expectedVersion: leaf.version, artifacts: Array(count).fill(chunk),
    summary: '\0'.repeat(Math.floor(rest / 6)) + 'x'.repeat(rest % 6),
  }, 'PATCH');
  const backup = await f.snapshot();
  assert.equal(bytes(backup), target);
  assert.equal(saved.submittedBy, 'admin');
  await f.json(`${f.p}/nodes/${leaf.id}`, { expectedVersion: saved.version }, 'DELETE');
  const review = await f.preview(backup, 'replace');
  assert.deepEqual(review.conflicts, []);
  const response = await f.apply(backup, review, 'replace');
  assert.equal(response.status, 200);
  const result = await response.json() as Board;
  assert.equal(result.nodes.length, backup.nodes.length);
  assert.deepEqual(result.actors, backup.actors);
  assert.deepEqual(result.nodes.find(item => item.id === leaf.id), { ...saved, version: saved.version + 1 });
});

test('active merge rotates only changed runs atomically, remembers source aliases and fences late writes', async t => {
  const f = await setup(t);
  const old = await f.json<NowItem>(f.p + '/now/start', { slug: 'changing', title: 'Before' });
  const other = await f.json<NowItem>(f.p + '/now/start', { slug: 'unchanged', title: 'Keep' });
  const before = await f.snapshot();
  const input = structuredClone(before);
  const changed = input.now.find(r => r.runId === old.runId)!;
  changed.version++;
  changed.summary = 'New heartbeat';
  changed.lastHeartbeatAt += 100;
  const review = await f.preview(input);
  assert.deepEqual(review.conflicts, []);
  f.db.exec(`CREATE TEMP TRIGGER reject_rotation AFTER INSERT ON now_items BEGIN
    INSERT INTO project_authors(project_id,actor_id) VALUES(NEW.project_id,'missing');
  END;`);
  assert.equal((await f.apply(input, review)).status, 409);
  f.db.exec('DROP TRIGGER reject_rotation');
  assert.deepEqual(await f.snapshot(), before);

  async function merge(snapshot: Snapshot) {
    const plan = await f.preview(snapshot);
    assert.deepEqual(plan.conflicts, []);
    assert.ok((await f.apply(snapshot, plan)).ok);
    const result = await f.snapshot();
    assert.equal(result.now.length, 2);
    assert.deepEqual(result.now.find(r => r.slug === other.slug), other);
    return result.now.find(r => r.slug === old.slug)!;
  }
  const first = await merge(input);
  assert.notEqual(first.runId, old.runId);
  assert.deepEqual(first, { ...changed, runId: first.runId });
  assert.deepEqual(await merge(input), first);

  const exported = await f.snapshot();
  const update = exported.now.find(r => r.runId === first.runId)!;
  update.version++;
  update.title = 'New title';
  const second = await merge(exported);
  assert.notEqual(second.runId, first.runId);
  assert.deepEqual(second, { ...update, runId: second.runId });
  for (const runId of [old.runId, first.runId]) {
    for (const action of ['heartbeat', 'finish']) {
      assert.equal((await f.call(`${f.p}/now/${runId}/${action}`, { expectedVersion: second.version })).status, 409);
    }
  }
  update.runId = old.runId;
  assert.deepEqual(await merge(exported), second);
  await f.json(`${f.p}/now/${second.runId}/finish`, { expectedVersion: second.version });
  const closed = await f.preview(exported);
  assert.ok(closed.conflicts.length);
  assert.equal((await f.apply(exported, closed)).status, 409);
  assert.deepEqual((await f.snapshot()).now, [other]);
});

test('two acyclic graphs conflict on merge; rejected imports do not broadcast or leave partial state', async t => {
  const f = await setup(t);
  const b = await f.node('b');
  const a = await f.node('a', [b.id]);
  const base = await f.snapshot();
  const incoming = structuredClone(base);
  incoming.nodes.find(n => n.id === a.id)!.parents = [];
  const changed = incoming.nodes.find(n => n.id === b.id)!;
  changed.parents = [a.id];
  changed.version++;
  const stream = await f.call('/stream?projectId=' + f.project.id);
  assert.equal(stream.status, 200);
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  let buffer = '';
  async function version() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const event = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = event.split('\n').find(line => line.startsWith('data:'));
        if (data) return JSON.parse(data.slice(5)).boardVersion;
      } else {
        const chunk = await reader.read();
        assert.ok(!chunk.done);
        buffer += chunk.value.replaceAll('\r', '');
      }
    }
  }
  assert.equal(await version(), base.project.boardVersion);
  const plan = await f.preview(incoming);
  assert.match(plan.conflicts.join(' '), /cycle|环/i);
  assert.equal((await f.apply(incoming, plan)).status, 409);
  const collision = structuredClone(base);
  collision.nodes.push({ ...collision.nodes[0], id: randomUUID() });
  const conflict = await f.call(f.p + '/snapshot/preview', { snapshot: collision, mode: 'merge' });
  assert.ok([400, 409, 422].includes(conflict.status) || (await conflict.json() as Preview).conflicts.length);
  for (const malform of [
    { schema: 'unknown' }, { sessions: ['bad'] }, { lanes: [{ ...base.lanes[0], color: 'red' }] },
    { actors: [{ ...base.actors[0], icon: '<svg>' }] }, { nodes: [b, { ...a, parents: [randomUUID()] }] },
  ]) {
    const bad = { ...base, ...malform };
    const response = await f.call(f.p + '/snapshot/preview', { snapshot: bad, mode: 'replace' });
    assert.ok([400, 409, 422].includes(response.status) || (await response.json() as Preview).conflicts.length);
    assert.ok(!(await f.apply(bad as Snapshot, plan, 'replace')).ok);
  }
  // Corrupt a deferred parent reference only at insert time, after replacement
  // cleared the old graph. A COMMIT failure must undo every table and event.
  const replacement = structuredClone(base);
  replacement.nodes[0].title = 'Uncommitted';
  const reviewed = await f.preview(replacement, 'replace');
  f.db.exec(`CREATE TEMP TRIGGER bad_reference AFTER INSERT ON nodes BEGIN
    INSERT INTO node_edges(project_id,child_id,parent_id) VALUES(NEW.project_id,NEW.id,'missing');
  END;`);
  assert.equal((await f.apply(replacement, reviewed, 'replace')).status, 409);
  f.db.exec('DROP TRIGGER bad_reference');
  assert.deepEqual(await f.snapshot(), base);
  await f.node('commit');
  assert.equal(await version(), base.project.boardVersion + 1);
});

test('replace binds preview to payload/version, restores only target with fresh run IDs and original timing', async t => {
  const f = await setup(t);
  const other = await f.json<Project>('/projects', { name: 'Keep', slug: 'keep' });
  const otherPath = `/projects/${other.id}/snapshot`;
  const otherBefore = await f.json<Snapshot>(otherPath);
  const run = await f.json<NowItem>(f.p + '/now/start', { slug: 'restore', title: 'Restore' });
  const original = await f.snapshot();
  const stale = await f.preview(original, 'replace');
  const modified = structuredClone(original);
  modified.lanes[0].name = 'Not reviewed';
  assert.ok(!(await f.apply(modified, stale, 'replace')).ok);
  await f.node('later');
  assert.equal((await f.apply(original, stale, 'replace')).status, 409);
  assert.equal((await f.board()).nodes.length, 1);
  const fresh = await f.preview(original, 'replace');
  assert.ok((await f.apply(original, fresh, 'replace')).ok);
  assert.deepEqual(await f.json(otherPath), otherBefore);
  const board = await f.board();
  assert.deepEqual(board.nodes, []);
  assert.equal(board.now.length, 1);
  assert.notEqual(board.now[0].runId, run.runId);
  assert.equal(board.now[0].startedAt, run.startedAt);
  assert.equal(board.now[0].lastHeartbeatAt, run.lastHeartbeatAt);
  assert.equal((await f.call(f.p + '/now/' + run.runId + '/heartbeat', { expectedVersion: run.version })).status, 409);
  assert.equal(board.project.boardVersion, fresh.boardVersion + 1);
});
