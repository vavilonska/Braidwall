import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActivitySnapshot, Lane, Project, WallNode } from '@braidwall/shared';
import { causalLineage, layoutCausalWall, WALL_RAIL_H, WALL_RAIL_W } from '../src/canvas/causal.ts';
import { opening, overview } from '../src/canvas/scene.ts';
import { layoutLiveWork } from '../src/work/layout.ts';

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
