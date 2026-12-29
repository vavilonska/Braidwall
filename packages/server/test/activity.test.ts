import assert from 'node:assert/strict';
import test from 'node:test';
import { activitySnapshotSchema, type ActivitySnapshot, type Board, type Project } from '@braidwall/shared';
import { fixture } from './fixture.ts';

async function readEvent(reader: ReadableStreamDefaultReader<Uint8Array>, decoder = new TextDecoder()) {
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return buffer;
    buffer += decoder.decode(value, { stream: true });
    if (buffer.includes('\n\n')) return buffer;
  }
}

test('activity reports are decoupled from boardVersion, reject late/spoofed writes, enforce project isolation, and stream over SSE', async t => {
  const f = await fixture();
  t.after(() => f.close());
  const admin = await f.login('admin');

  const createProject = async (slug: string, name: string) => {
    const res = await f.request('/projects', { headers: admin, body: { slug, name, description: '', statusLabels: {}, archived: false } });
    assert.equal(res.status, 200);
    return await res.json() as Project;
  };
  const projectA = await createProject('alpha', 'Alpha Project');
  const projectB = await createProject('beta', 'Beta Project');

  // Enroll one all-project relay actor and one project-A-only actor + project-A-only TV session.
  const issueJoin = async (body: object) => {
    const res = await f.request('/tokens', { headers: admin, body: { kind: 'join', ...body } });
    assert.equal(res.status, 200);
    return (await res.json() as { token: string }).token;
  };
  const enroll = async (token: string, slug: string) => {
    const res = await f.request('/auth/enroll', { body: { token, slug, name: slug, supportsAllProjects: true } });
    assert.equal(res.status, 200);
    return (await res.json() as { token: string }).token;
  };
  const wideToken = await enroll(await issueJoin({ projects: [], allProjects: true }), 'relay-wide');
  const scopedToken = await enroll(await issueJoin({ projects: [projectA.id] }), 'relay-alpha');
  const tvRes = await f.request('/tokens', { headers: admin, body: { kind: 'tv', projects: [projectA.id] } });
  const tvToken = (await tvRes.json() as { token: string }).token;
  const tvRedeem = await f.request('/auth/tv/redeem', { headers: { Origin: f.origin }, body: { ticket: tvToken } });
  assert.equal(tvRedeem.status, 200);
  const tvCookie = tvRedeem.headers.get('set-cookie')!.split(';')[0];

  const boardBefore = await (await f.request(`/projects/${projectA.id}/board`, { headers: admin })).json() as Board;
  const initialBoardVersion = boardBefore.project.boardVersion;

  // Connect independent activity SSE stream as admin.
  const sseAbort = new AbortController();
  const sseRes = await fetch(`${f.base}/activity/stream`, { headers: { Cookie: admin.Cookie }, signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const initialEvent = await readEvent(reader);
  assert.match(initialEvent, /"activityVersion":0/);

  const now = Date.now();
  const reportBody = {
    collector: {
      collectorId: 'host:workstation',
      label: 'Dev PC',
      staleAfterSec: 45,
      sources: [
        { client: 'AGY', ok: true, detail: '1 active' },
        { client: 'OMP', ok: true, detail: '1 active' },
        { client: 'Codex', ok: true, detail: '1 observed' },
      ],
    },
    reportedAt: now,
    instances: [
      {
        instanceId: 'agy:root-a',
        client: 'AGY',
        title: 'Alpha Orchestrator',
        host: 'Antigravity',
        mode: '冲刺',
        projectId: projectA.id,
        workspaceLabel: 'Alpha',
        parentId: null,
        unlinked: false,
        nodeIds: [],
        phase: 'running',
        startedAt: now - 120_000,
        lastSeenAt: now,
        spend: { kind: 'subscription', value: 0, note: '订阅额度' },
        segments: [{ from: now - 120_000, to: null, phase: 'running' }],
        events: [{ at: now - 120_000, label: '开始执行' }],
        actions: [],
        staleAfterSec: 60,
      },
      {
        instanceId: 'omp:child-a',
        client: 'OMP',
        title: 'Alpha Verification',
        host: 'Tern',
        mode: '冲刺',
        projectId: projectA.id,
        workspaceLabel: 'Alpha',
        parentId: 'agy:root-a',
        unlinked: false,
        nodeIds: [],
        phase: 'approval',
        startedAt: now - 60_000,
        lastSeenAt: now,
        spend: { kind: 'actual', value: 1.25, note: 'OMP 实付' },
        segments: [{ from: now - 60_000, to: null, phase: 'approval' }],
        events: [{ at: now - 10_000, label: '等待审批' }],
        actions: [{ id: 'act-1', kind: 'approval', title: '批准写入配置？', at: now - 10_000 }],
        staleAfterSec: 60,
      },
      {
        instanceId: 'codex:beta-1',
        client: 'Codex',
        title: 'Beta Check',
        host: 'Codex CLI',
        mode: '常规',
        projectId: projectB.id,
        workspaceLabel: 'Beta',
        parentId: null,
        unlinked: false,
        nodeIds: [],
        phase: 'observed',
        startedAt: null,
        lastSeenAt: now - 15_000,
        spend: { kind: 'tokens', value: 9400, note: '仅 Token' },
        segments: [],
        events: [{ at: now - 15_000, label: '观测到线程' }],
        actions: [],
        staleAfterSec: 120,
      },
      {
        instanceId: 'omp:unmapped',
        client: 'OMP',
        title: 'Unmapped Local',
        host: '终端',
        mode: '常规',
        projectId: null,
        workspaceLabel: 'scratch',
        parentId: null,
        unlinked: true,
        nodeIds: [],
        phase: 'running',
        startedAt: now - 20_000,
        lastSeenAt: now,
        spend: { kind: 'actual', value: 0.42, note: 'OMP 实付' },
        segments: [{ from: now - 20_000, to: null, phase: 'running' }],
        events: [{ at: now - 20_000, label: '开始执行' }],
        actions: [],
        staleAfterSec: 60,
      },
    ],
  };

  const post = await f.request('/activity/report', {
    headers: { Authorization: `Bearer ${wideToken}` },
    body: reportBody,
  });
  assert.equal(post.status, 200);
  const posted = await post.json() as { version: number; accepted: number; ignored: number };
  assert.equal(posted.version, 1);
  assert.equal(posted.accepted, 4);
  assert.equal(posted.ignored, 0);

  // Activity SSE receives version 1 while boardVersion remains untouched!
  const nextEvent = await readEvent(reader);
  assert.match(nextEvent, /"activityVersion":1/);
  sseAbort.abort();
  const boardAfter = await (await f.request(`/projects/${projectA.id}/board`, { headers: admin })).json() as Board;
  assert.equal(boardAfter.project.boardVersion, initialBoardVersion);

  // Admin sees all 4 instances and honest totals ($1.25 + $0.42 = $1.67, 9400 tokens, 2 unpriced).
  const adminSnap = activitySnapshotSchema.parse(
    await (await f.request('/activity', { headers: admin })).json(),
  ) as ActivitySnapshot;
  assert.equal(adminSnap.instances.length, 4);
  assert.equal(adminSnap.totals.actual, 1.67);
  assert.equal(adminSnap.totals.tokens, 9400);
  assert.equal(adminSnap.totals.unpriced, 2);
  assert.equal(adminSnap.totals.pending, 1);
  assert.equal(adminSnap.collectors[0]!.online, true);

  // TV session scoped only to Project A MUST NOT see Project B or unmapped instances or their totals!
  const tvSnap = activitySnapshotSchema.parse(
    await (await f.request('/activity', { headers: { Cookie: tvCookie } })).json(),
  );
  assert.deepEqual(tvSnap.instances.map(i => i.instanceId).sort(), ['agy:root-a', 'omp:child-a']);
  assert.equal(tvSnap.totals.actual, 1.25);
  assert.equal(tvSnap.totals.tokens, 0);

  // Scoped actor cannot hijack another actor's collector, cannot write to Project B, and cannot write unmapped!
  const hijack = await f.request('/activity/report', {
    headers: { Authorization: `Bearer ${scopedToken}` },
    body: { ...reportBody, instances: [reportBody.instances[0]] },
  });
  assert.equal(hijack.status, 403);
  const crossProject = await f.request('/activity/report', {
    headers: { Authorization: `Bearer ${scopedToken}` },
    body: { ...reportBody, collector: { ...reportBody.collector, collectorId: 'host:alpha' }, instances: [reportBody.instances[2]] },
  });
  assert.equal(crossProject.status, 403);
  const unmappedWrite = await f.request('/activity/report', {
    headers: { Authorization: `Bearer ${scopedToken}` },
    body: { ...reportBody, collector: { ...reportBody.collector, collectorId: 'host:alpha' }, instances: [reportBody.instances[3]] },
  });
  assert.equal(unmappedWrite.status, 403);

  // Complete omp:child-a, then send a late/out-of-order frame trying to reopen it -> MUST be ignored!
  const doneAt = now + 5_000;
  const finishRes = await f.request('/activity/report', {
    headers: { Authorization: `Bearer ${wideToken}` },
    body: {
      ...reportBody,
      reportedAt: doneAt,
      replaceCollector: false,
      instances: [{
        ...reportBody.instances[1],
        phase: 'done',
        lastSeenAt: doneAt,
        endedAt: doneAt,
        actions: [],
      }],
    },
  });
  assert.equal(finishRes.status, 200);

  const lateRes = await f.request('/activity/report', {
    headers: { Authorization: `Bearer ${wideToken}` },
    body: {
      ...reportBody,
      reportedAt: now + 6_000,
      replaceCollector: false,
      instances: [{
        ...reportBody.instances[1],
        phase: 'approval',
        lastSeenAt: now + 2_000, // older than doneAt!
      }],
    },
  });
  assert.equal(lateRes.status, 200);
  const lateJson = await lateRes.json() as { accepted: number; ignored: number };
  assert.equal(lateJson.accepted, 0);
  assert.equal(lateJson.ignored, 1);

  const afterLate = activitySnapshotSchema.parse(
    await (await f.request('/activity', { headers: admin })).json(),
  );
  const child = afterLate.instances.find(i => i.instanceId === 'omp:child-a')!;
  assert.equal(child.phase, 'done');
  assert.equal(child.actions.length, 0);

  // Simulate collector going stale -> live instances degrade honestly to 'lost'.
  f.db.prepare('UPDATE activity_collectors SET last_seen_at=? WHERE collector_id=?').run(now - 120_000, 'host:workstation');
  const staleSnap = activitySnapshotSchema.parse(
    await (await f.request('/activity', { headers: admin })).json(),
  );
  assert.equal(staleSnap.collectors[0]!.online, false);
  const staleRoot = staleSnap.instances.find(i => i.instanceId === 'agy:root-a')!;
  assert.equal(staleRoot.phase, 'lost');
  assert.equal(staleRoot.stale, true);
  // Already-done instance stays 'done' even if collector goes offline.
  assert.equal(staleSnap.instances.find(i => i.instanceId === 'omp:child-a')!.phase, 'done');
});
