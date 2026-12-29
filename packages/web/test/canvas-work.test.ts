import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActivityInstance, ActivitySnapshot, Lane, Project, WallNode } from '@braidwall/shared';
import { causalLineage, layoutCausalWall, WALL_RAIL_H, WALL_RAIL_W } from '../src/canvas/causal.ts';
import { boxFor, opening, overview } from '../src/canvas/scene.ts';
import { layoutLiveWork, type WorkLayout, type WorkOptions } from '../src/work/layout.ts';

function node(id: string, laneId: string, date: string, status: WallNode['status'], parents: string[] = []): WallNode {
  return {
    id, version: 1, submittedBy: 'admin', slug: id, title: `Node ${id}`, summary: '', laneId, date, status,
    actors: ['admin'], parents, durationMs: 600_000, why: '', conclusion: '', nextStep: '', artifacts: [],
  };
}

test('causal wall layout folds dense intraday chains into waves and expands in-place clusters cleanly', () => {
  const lanes: Lane[] = [
    { id: 'l1', version: 1, submittedBy: 'admin', slug: 'l1', name: '主线', description: '', status: 'active', color: '#174783', icon: 'layers' },
  ];
  const nodes: WallNode[] = [
    node('n0', 'l1', '2026-12-28', 'done'),
    node('n1', 'l1', '2026-12-29', 'done', ['n0']),
    node('n2', 'l1', '2026-12-29', 'done', ['n1']),
    node('n3', 'l1', '2026-12-29', 'done', ['n2']),
    node('n4', 'l1', '2026-12-29', 'done', ['n3']),
    node('n5', 'l1', '2026-12-29', 'running', ['n4']),
  ];

  const folded = layoutCausalWall(nodes, nodes, lanes);
  assert.ok(folded.boxes.some(b => b.kind === 'cluster'), '5-wave intraday chain should fold middle strand into a cluster');
  assert.equal(folded.boxes.reduce((sum, b) => sum + b.members.length, 0), nodes.length);
  assert.deepEqual(folded.inset, { left: WALL_RAIL_W, top: WALL_RAIL_H });

  const openView = opening(folded, { w: 1440, h: 760 }, 'wall');
  assert.ok(openView.x >= WALL_RAIL_W, 'opening view on narrow wall starts right beside pinned lane rail');
  assert.equal(openView.y, WALL_RAIL_H, 'opening view starts flush beneath pinned date rail');
  const fitView = overview(folded, { w: 1440, h: 760 });
  assert.ok(fitView.x >= WALL_RAIL_W && fitView.y >= WALL_RAIL_H, 'overview keeps cards clear of pinned rails');

  const cluster = folded.boxes.find(b => b.kind === 'cluster')!;
  const burst = layoutCausalWall(nodes, nodes, lanes, {
    spread: { laneId: 'l1', date: '2026-12-29', clusterId: cluster.id, members: cluster.members },
  });
  assert.equal(burst.inset, undefined, 'in-place burst overlay omits pinned rails');
  assert.equal(burst.boxes.every(b => b.kind === 'node'), true);
  assert.equal(burst.boxes.length, cluster.members.length);

  const family = causalLineage(nodes, 'n3');
  assert.deepEqual([...family].sort(), ['n0', 'n1', 'n2', 'n3', 'n4', 'n5']);
});

test('live work layout frames distinct projects into full-width islands with cross-client dispatch edges', () => {
  const now = Date.now();
  const projects: Project[] = [
    { id: 'p1', slug: 'alpha', name: 'Alpha', description: 'Primary', statusLabels: {}, archived: false, version: 1, boardVersion: 1, updatedAt: now },
    { id: 'p2', slug: 'beta', name: 'Beta', description: 'Parallel', statusLabels: {}, archived: false, version: 1, boardVersion: 1, updatedAt: now },
  ];
  const snapshot: ActivitySnapshot = {
    version: 3,
    serverTime: now,
    collectors: [{ collectorId: 'host:1', label: 'PC', submittedBy: 'admin', lastSeenAt: now, staleAfterSec: 45, online: true, sources: [] }],
    actions: [{ id: 'a1', instanceId: 'omp:1', projectId: 'p1', kind: 'approval', title: '批准发布', at: now - 5_000 }],
    totals: { actual: 1.5, tokens: 8000, unpriced: 2, active: 3, pending: 1 },
    instances: [
      {
        instanceId: 'agy:1', collectorId: 'host:1', client: 'AGY', title: '统筹', host: 'Antigravity', mode: '冲刺',
        projectId: 'p1', projectSlug: 'alpha', projectName: 'Alpha', workspaceLabel: 'Alpha', parentId: null,
        unlinked: false, nodeIds: [], phase: 'running', stale: false, startedAt: now - 120_000, lastSeenAt: now, endedAt: null,
        spend: { kind: 'subscription', value: 0, note: '' }, segments: [], events: [], actions: [], staleAfterSec: 60,
      },
      {
        instanceId: 'omp:1', collectorId: 'host:1', client: 'OMP', title: '校验', host: 'Tern', mode: '冲刺',
        projectId: 'p1', projectSlug: 'alpha', projectName: 'Alpha', workspaceLabel: 'Alpha', parentId: 'agy:1',
        unlinked: false, nodeIds: [], phase: 'approval', stale: false, startedAt: now - 90_000, lastSeenAt: now, endedAt: null,
        spend: { kind: 'actual', value: 1.5, note: '' }, segments: [], events: [],
        actions: [{ id: 'a1', kind: 'approval', title: '批准发布', at: now - 5_000 }], staleAfterSec: 60,
      },
      {
        instanceId: 'codex:1', collectorId: 'host:1', client: 'Codex', title: '复核', host: 'Codex CLI', mode: '常规',
        projectId: 'p2', projectSlug: 'beta', projectName: 'Beta', workspaceLabel: 'Beta', parentId: null,
        unlinked: false, nodeIds: [], phase: 'running', stale: false, startedAt: now - 80_000, lastSeenAt: now, endedAt: null,
        spend: { kind: 'tokens', value: 8000, note: '' }, segments: [], events: [], actions: [], staleAfterSec: 60,
      },
    ],
  };

  const tree = layoutLiveWork(snapshot, projects, 'p1', {
    mode: 'tree', project: 'all', client: 'all', phase: 'all', focus: '', folded: [],
  }, now, 1440, 760);

  assert.equal(tree.islands.length, 2);
  assert.equal(tree.islands[0]!.project.current, true);
  assert.ok(tree.boxes.every(box => !box.stack), 'no completion = no disclosure row');
  assert.equal(tree.edges.length, 1);
  assert.equal(tree.edges[0]!.dispatch, true, 'AGY -> OMP edge must be flagged as cross-client dispatch');
  assert.ok(tree.width >= 1320);

  const aligned = layoutLiveWork(snapshot, projects, 'p1', {
    mode: 'tree', project: 'all', client: 'all', phase: 'all', focus: '', folded: [],
  }, now, 1896, 1083);
  assert.equal(aligned.width, 1896, 'tree layout fills exact header content width');
  const open2560 = opening(aligned, { w: 2560, h: 1083 }, 'tree');
  assert.equal(open2560.z, 1);
  assert.equal(open2560.x, 332, 'default opening aligns left/right edges to centered header on ultrawide');

  const time = layoutLiveWork(snapshot, projects, 'p1', {
    mode: 'time', project: 'all', client: 'all', phase: 'all', focus: '', folded: [],
  }, now, 1440, 760);
  assert.equal(time.islands.length, 2);
  assert.equal(time.boxes.length, 3);
});

const clock = Date.UTC(2026, 11, 29, 7, 30);
function job(instanceId: string, phase: ActivityInstance['phase'], overrides: Partial<ActivityInstance> = {}): ActivityInstance {
  return {
    instanceId, client: 'OMP', title: instanceId, host: 'Tern', mode: '常规', collectorId: 'collector',
    projectId: 'a', projectSlug: 'alpha', projectName: 'Alpha', workspaceLabel: 'Alpha', parentId: null,
    unlinked: false, nodeIds: [], phase, stale: false, startedAt: clock - 120_000, lastSeenAt: clock - 1000,
    endedAt: phase === 'done' ? clock - 2000 : null, spend: { kind: 'tokens', value: 300, note: '' },
    segments: [], events: [], actions: [], staleAfterSec: 60, ...overrides,
  };
}

function scene(instances: ActivityInstance[], options: Partial<WorkOptions> = {}, width = 1896) {
  const actions = instances.flatMap(i => i.actions.map(a => ({ ...a, instanceId: i.instanceId, projectId: i.projectId })));
  return layoutLiveWork({
    version: 1, serverTime: clock, collectors: [], actions, instances,
    totals: { actual: 0, tokens: 0, unpriced: 0, active: 0, pending: actions.length },
  }, [], 'a', { mode: 'tree', project: 'all', client: 'all', phase: 'all', focus: '', folded: [], ...options },
  clock, width, 1083);
}

function checkGeometry(layout: WorkLayout, instances: ActivityInstance[]) {
  assert.deepEqual(layout.boxes.flatMap(b => b.members).sort(), instances.map(i => i.instanceId).sort(),
    'camera and project totals must neither duplicate nor drop a member');
  for (const [index, box] of layout.boxes.entries()) {
    const island = layout.islands.find(i => i.project.slug === box.projectSlug)!;
    assert.ok(box.x >= island.x && box.x + box.w <= island.x + island.w);
    assert.ok(box.y >= island.headerY + island.headerH && box.y + box.h <= island.y + island.h);
    for (const other of layout.boxes.slice(index + 1)) {
      assert.ok(box.x + box.w <= other.x || other.x + other.w <= box.x ||
        box.y + box.h <= other.y || other.y + other.h <= box.y, `${box.id} overlaps ${other.id}`);
    }
  }
}

const beta = { projectId: 'b', projectSlug: 'beta', projectName: 'Beta' };
const expandedDone = new Set(['a']);
test('17 parallel completions share one project-local disclosure and one camera owner in both views', () => {
  const done = Array.from({ length: 17 }, (_, n) => job(`archived-${n}`, 'done', {
    endedAt: n === 4 ? clock : clock - 2000,
  }));
  const instances = [job('live-1', 'running'), ...done, job('live-2', 'running'), job('other', 'done', beta)];
  for (const mode of ['tree', 'time'] as const) {
    const closed = scene(instances, { mode });
    const first = closed.boxes[0];
    assert.equal(first.stack?.count, 17);
    assert.equal(first.stack?.latest.instanceId, 'archived-4');
    assert.equal(first.stack?.expanded, false);
    assert.equal(boxFor(closed, 'archived-16'), first);
    assert.deepEqual(closed.boxes.filter(b => !b.stack).map(b => b.id), ['live-1', 'live-2']);
    assert.equal(closed.islands[0].count, 19);
    assert.equal(closed.islands[0].tokens, 5700);
    assert.equal(closed.islands[0].running, 2);
    assert.equal(closed.width, 1896);
    assert.equal(opening(closed, { w: 2560, h: 1083 }, mode).x, 332);
    const open = scene(instances, { mode, expandedDone });
    assert.ok(open.boxes[0].stack?.expanded);
    assert.equal(open.boxes.at(-1)?.stack?.expanded, false);
    assert.equal(open.islands[0].tokens, closed.islands[0].tokens);
    for (const instance of done) {
      const box = boxFor(open, instance.instanceId)!;
      assert.equal(box.id, instance.instanceId);
      assert.ok(box.y > open.boxes[0].y && box.y < boxFor(open, 'live-1')!.y);
    }
    checkGeometry(closed, instances);
    checkGeometry(open, instances);
  }
});

test('mixed archives attach surviving children to the first stack, preserving dispatch, descent and pending counts', () => {
  const ongoing = ['running', 'approval', 'waiting_user', 'async', 'upstream', 'lost', 'observed'] as const;
  const instances = [
    job('root', 'running'), job('bridge', 'done', { client: 'AGY', parentId: 'root' }),
    ...ongoing.map(phase => job(phase, phase, { parentId: 'bridge',
      actions: phase === 'approval' ? [{ id: 'ok', kind: 'approval', title: '确认', at: clock }] : [] })),
    job('leaf', 'running', { parentId: 'running' }),
    job('past', 'done', { endedAt: null, spend: { kind: 'actual', value: 1.25, note: '' } }),
    job('past-child', 'done', { parentId: 'past' }),
    job('side', 'running', beta),
  ];
  const closed = scene(instances);
  const stack = closed.boxes[0];
  assert.equal(stack.stack?.parent?.instanceId, 'bridge');
  assert.equal(stack.stack?.latest.instanceId, 'past');
  assert.equal(stack.stack?.count, 3);
  assert.equal(closed.islands[0].actual, 1.25);
  assert.equal(closed.islands[0].pending, 1);
  for (const phase of ongoing) {
    assert.ok(closed.edges.some(e => e.from === stack.id && e.to === phase && e.dispatch));
    assert.equal(closed.boxes.find(b => b.id === phase)?.depth, 1);
  }
  assert.equal(closed.boxes.find(b => b.id === 'leaf')?.depth, 2);
  assert.equal(boxFor(closed, 'past-child'), stack);
  const open = scene(instances, { expandedDone });
  assert.ok(open.edges.some(e => e.from === 'root' && e.to === 'bridge' && e.dispatch));
  assert.ok(open.edges.some(e => e.from === 'bridge' && e.to === 'approval' && e.dispatch));
  assert.ok(open.edges.some(e => e.from === 'running' && e.to === 'leaf' && !e.dispatch));
  assert.ok(open.edges.some(e => e.from === 'past' && e.to === 'past-child' && !e.dispatch));
  assert.equal(open.boxes.find(b => b.id === 'leaf')?.depth, 3);
  const manual = scene(instances, { folded: ['running'] });
  assert.equal(boxFor(manual, 'leaf')?.id, 'running');
  const jump = scene(instances, { folded: ['root'], expandedDone, focus: 'bridge' });
  assert.equal(boxFor(jump, 'bridge')?.id, 'bridge');
  assert.equal(boxFor(jump, 'past-child')?.id, 'past-child');
  for (const layout of [closed, open, manual, jump, scene(instances, { expandedDone }, 1080),
    scene(instances, { mode: 'time', expandedDone })]) checkGeometry(layout, instances);
});

test('an entirely finished tree occupies one row until opened; done-only overrides are scoped to the filter', () => {
  const instances = [job('parent', 'done'), job('child', 'done', { parentId: 'parent' }),
    job('parallel', 'done', beta), job('active', 'running', beta)];
  for (const mode of ['tree', 'time'] as const) {
    const closed = scene(instances, { mode, project: 'a' });
    assert.equal(closed.boxes.length, 1);
    assert.equal(closed.boxes[0].stack?.count, 2);
    const opened = scene(instances, { mode, expandedDone });
    assert.equal(opened.boxes.find(b => b.id === 'child')?.depth, 1);
    assert.equal(opened.boxes.find(b => b.members.includes('parallel'))?.stack?.count, 1);
    const filtered = scene(instances, { mode, phase: 'done', expandedDone, folded: ['parent'] });
    assert.equal(boxFor(filtered, 'active'), undefined);
    for (const id of ['parent', 'child', 'parallel']) assert.equal(boxFor(filtered, id)?.id, id);
    const collapsedDone = new Set(['a']);
    const override = scene(instances, { mode, phase: 'done', expandedDone, collapsedDone });
    assert.equal(override.boxes.find(b => b.members.includes('child'))?.stack?.expanded, false);
    assert.equal(boxFor(override, 'parallel')?.id, 'parallel');
    const restored = scene(instances, { mode, expandedDone, collapsedDone });
    assert.equal(boxFor(restored, 'child')?.id, 'child');
    assert.equal(restored.boxes.find(b => b.members.includes('parallel'))?.stack?.expanded, false);
    checkGeometry(filtered, instances.filter(i => i.phase === 'done'));
    checkGeometry(restored, instances);
  }
});

test('filtering out a completed parent does not manufacture a stack or hide its live child', () => {
  const parent = job('dispatch', 'done', { client: 'AGY' });
  const child = job('worker', 'waiting_user', { parentId: parent.instanceId });
  for (const filter of [{ client: 'OMP' }, { phase: 'waiting_user' }] as const) {
    const result = scene([parent, child], filter);
    assert.deepEqual(result.boxes.map(box => [box.id, box.depth]), [['worker', 0]]);
    assert.equal(result.islands[0].count, 1);
    assert.deepEqual(result.edges, []);
  }
  const empty = scene([parent, child], { phase: 'running' });
  assert.deepEqual(empty.islands, []);
  assert.deepEqual(empty.boxes, []);
});
