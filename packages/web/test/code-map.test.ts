import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CodeEdge, CodeLink, CodeMap, CodeSymbol, NowItem } from '@braidwall/shared';
import { graphLayout, graphList } from '../src/code/layout.ts';
import { activeAreas, appendPage, changeGrant, giteaSource, indexedAtFor, relatedCode, type Grants } from '../src/code/model.ts';

const revision = 'a'.repeat(40), older = 'b'.repeat(40);
function symbol(id: string): CodeSymbol {
  return { id, name:id, kind:'function', path:`src/${id}.ts`, line:2, end:5, evidence:'ast' };
}
function call(source: string, target: string, line = 4): CodeEdge {
  return { source, target, kind:'call', evidence:'ast', line };
}

test('calling and called layers meet at the root even with cycles, recursion and shared callees', () => {
  const map: CodeMap = {
    revision, indexedAt:1, root:'save', truncated:false,
    nodes:['save', 'job', 'retry', 'write', 'report', 'queue'].map(symbol),
    edges:[call('queue', 'job'), call('retry', 'save'), call('job', 'save'), call('save', 'write'),
      call('save', 'save'), call('write', 'save'), call('write', 'report'), call('job', 'report')],
  };
  const { boxes, paths, width, height } = graphLayout(map, 'calls', 355, 320);
  const root = boxes.get('save')!;
  assert.ok(boxes.get('queue')!.x < boxes.get('job')!.x);
  assert.ok(boxes.get('job')!.x < root.x && boxes.get('retry')!.x < root.x);
  assert.ok(root.x < boxes.get('write')!.x && boxes.get('write')!.x < boxes.get('report')!.x);
  assert.deepEqual(paths.map(({ edge }) => [edge.source, edge.target]), [
    ['queue', 'job'], ['retry', 'save'], ['job', 'save'], ['save', 'write'], ['save', 'save'],
    ['write', 'save'], ['write', 'report'], ['job', 'report'],
  ]);
  for (const a of boxes.values()) {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.width <= width && a.y + a.height <= height);
    for (const b of boxes.values()) if (a !== b) {
      assert.ok(Math.abs(a.x - b.x) >= a.width || Math.abs(a.y - b.y) >= a.height, 'cards must not overlap');
    }
  }
});

test('narrow graph starts at the root and preserves actual directions for indirect and reciprocal links', () => {
  const map: CodeMap = {
    revision, indexedAt:1, root:'save', truncated:false,
    nodes:['queue', 'retry', 'write', 'save', 'report', 'notify'].map(symbol),
    edges:[call('queue', 'retry'), call('retry', 'save'), call('save', 'write'),
      call('write', 'save'), call('write', 'report'), call('save', 'save'), call('save', 'notify')],
  };
  const { sections, related } = graphList(map, 'calls');
  assert.deepEqual(sections.map(group => group.nodes.map(node => node.id)), [['save'], ['retry'], ['write'], ['notify'], ['queue'], ['report']]);
  assert.deepEqual(sections.slice(1, 4).map(group => group.name), ['单向调用方', '双向调用', '单向被调用方']);
  assert.deepEqual(related.get('write')?.map(row => [row.peer.name, row.incoming]), [['save', true], ['save', false]]);
  assert.equal(related.get('queue')?.[0].peer.id, 'retry');
  assert.equal(related.get('report')?.[0].peer.id, 'write');
  assert.equal(related.get('save')?.[0].peer.id, 'save');
});

test('paging preserves separate call sites without drawing duplicate root or dependency cards', () => {
  const first: CodeMap = { revision, indexedAt:1, root:'save', nodes:['save', 'submit'].map(symbol), edges:[call('submit', 'save')],
    truncated:true, nextOffset:1 };
  const second: CodeMap = { revision, indexedAt:1, root:'save', nodes:['save', 'submit', 'ui'].map(symbol),
    edges:[call('submit', 'save'), call('submit', 'save', 20), call('ui', 'submit')], truncated:false };
  const merged = appendPage(first, second);
  assert.ok(merged);
  assert.equal(merged.truncated, false);
  assert.deepEqual(merged.nodes.map(item => item.id), ['save', 'submit', 'ui']);
  assert.deepEqual(merged.edges.map(item => item.line), [4, 20, 4]);
  assert.equal(merged.nextOffset, undefined);
  const { boxes, paths } = graphLayout(merged, 'impact', 840, 590);
  assert.deepEqual(paths.map(({ edge }) => edge.source), ['submit', 'ui']);
  assert.ok(boxes.get('ui')!.x < boxes.get('submit')!.x && boxes.get('submit')!.x < boxes.get('save')!.x);
});

test('a pinned revision uses its own snapshot time and rejects pages from a later SCIP import at the same SHA', () => {
  const status = { revision, indexedAt:30, versions:[{ revision, indexedAt:30 }, { revision:older, indexedAt:10 }] };
  const first: CodeMap = { revision:older, indexedAt:10, nodes:[symbol('save')], edges:[], truncated:true, nextOffset:1 };
  assert.equal(indexedAtFor(status, older), 10);
  status.versions[1].indexedAt = 40;
  assert.equal(indexedAtFor(status, older), 40);
  assert.equal(indexedAtFor(status, revision), 30);
  const next: CodeMap = { revision:older, indexedAt:40, truncated:false, nodes:[{ ...symbol('send'), evidence:'scip' }], edges:[] };
  assert.equal(appendPage(first, next), undefined);
  assert.equal(appendPage(first, { ...next, revision, indexedAt:10 }), undefined);
});

test('module pagination deduplicates earlier endpoints and retains an intermediate irreversible edge cut', () => {
  const first: CodeMap = { revision, indexedAt:1, nodes:[symbol('db')], edges:[], truncated:true, nextOffset:1 };
  const middle: CodeMap = { ...first, nodes:[symbol('api'), symbol('db')], edges:[call('api', 'db')],
    edgesTruncated:true, nextOffset:2 };
  const last: CodeMap = { revision, indexedAt:1, nodes:[symbol('ui'), symbol('api')], edges:[call('ui', 'api')], truncated:false };
  const partial = appendPage(first, middle);
  assert.ok(partial);
  const merged = appendPage(partial, last);
  assert.ok(merged);
  assert.deepEqual(merged.nodes.map(node => node.id), ['db', 'api', 'ui']);
  assert.deepEqual(merged.edges.map(edge => [edge.source, edge.target]), [['api', 'db'], ['ui', 'api']]);
  assert.equal(merged.nextOffset, undefined);
  assert.equal(merged.edgesTruncated, true);
  assert.equal(merged.truncated, true);
});

test('historical links distinguish same-file symbols, directory boundaries and overlapping NOW/node IDs', () => {
  const path = 'src/db/store.ts';
  const links: CodeLink[] = [
    { target:'node', id:'shared', refs:[{ path, revision:older, symbol:'save' }, { path, revision, symbol:'load' }] },
    { target:'run', id:'shared', refs:[{ path, revision }] },
    { target:'run', id:'other', refs:[{ path:'src/db-test/store.ts', revision, symbol:'test-save' }] },
  ];
  const matched = relatedCode(links, { file:path, symbol:'save' });
  assert.deepEqual(matched.nodes, new Map([['shared', new Set([older])]]));
  assert.deepEqual(matched.runs, new Map([['shared', new Set([revision])]]));
  const folder = relatedCode(links, { directory:'src/db' });
  assert.deepEqual(folder.nodes.get('shared'), new Set([older, revision]));
  assert.equal(folder.runs.has('other'), false);
});

test('moving a stable symbol retains its history but does not move file or folder associations', () => {
  const oldPath = 'src/legacy/store.ts', file = 'src/db/persist.ts';
  const links: CodeLink[] = [
    { target:'node', id:'before-move', refs:[{ path:oldPath, revision:older, symbol:'save' }] },
    { target:'node', id:'old-file', refs:[{ path:oldPath, revision:older }] },
    { target:'node', id:'sibling', refs:[{ path:file, revision, symbol:'load' }] },
  ];
  const history = relatedCode(links, { file, symbol:'save' });
  assert.deepEqual(history.nodes, new Map([['before-move', new Set([older])]]));
  assert.deepEqual([...relatedCode(links, { file }).nodes.keys()], ['sibling']);
  assert.deepEqual([...relatedCode(links, { directory:'src/db' }).nodes.keys()], ['sibling']);
  assert.deepEqual([...relatedCode(links, { file:oldPath }).nodes.keys()], ['before-move', 'old-file']);
});

test('NOW areas follow explicit live references at the indexed tip, not older versions or same-file siblings', () => {
  const run: NowItem = {
    runId:'79c74152-e241-4210-b8b8-bbad8a836ef6', slug:'save', title:'保存', summary:'', version:1,
    laneId:null, actors:[], submittedBy:'agent', startedAt:1000, lastHeartbeatAt:2000, staleAfterSec:60,
  };
  const path = 'src/db/store.ts';
  const links: CodeLink[] = [
    { target:'run', id:run.runId, refs:[
      { path, revision, symbol:'save' }, { path, revision }, { path:'src/db/api/rpc.ts', revision },
      { path:'src/db-test/case.ts', revision:older, symbol:'oldTest' },
    ] },
    { target:'node', id:run.runId, refs:[{ path, revision, symbol:'load' }] },
    { target:'run', id:'finished', refs:[{ path, revision, symbol:'removed' }] },
  ];
  const areas = activeAreas([run], links, revision, { revision, view:'calls' });
  assert.deepEqual([...areas.keys()], ['save']);
  assert.equal(activeAreas([run], links, revision, { revision:older, view:'symbols' }).size, 0);
  const root = activeAreas([run], links, revision, { revision, view:'modules' });
  assert.deepEqual(root.get('src'), new Set([run]));
  const folder = activeAreas([run], links, revision, { revision, view:'modules', path:'src/db' });
  assert.deepEqual([...folder.keys()], [path, 'src/db/api']);
  assert.equal(activeAreas([run], links, revision, { revision, view:'modules', path:'src/d' }).size, 0);
});

test('Gitea source links pin the selected digest and encode each file segment under a self-hosted prefix', () => {
  const repo = { provider:'gitea', webUrl:'https://forge.invalid/apps/gitea/team/notes/' } as const;
  assert.equal(giteaSource(repo, older, 'src/例 #1%.ts', 42),
    `https://forge.invalid/apps/gitea/team/notes/src/commit/${older}/src/%E4%BE%8B%20%231%25.ts#L42`);
  assert.equal(giteaSource(repo, 'main', 'src/main.ts'), undefined);
  assert.equal(giteaSource({ ...repo, provider:'local' }, older, 'src/main.ts'), undefined);
  for (const webUrl of ['https://user:pass@forge.invalid/team/notes', 'https://forge.invalid/notes?key=x', 'data:text/plain,test']) {
    assert.equal(giteaSource({ provider:'gitea', webUrl }, older, 'src/main.ts'), undefined);
  }
});

test('removing code.read revokes source and sync only for the chosen registered actor', () => {
  const initial: Grants = [{ actorId:'reader', permissions:['code.read'] }];
  const withSync = changeGrant(initial, 'worker', 'code.sync', true);
  assert.deepEqual(withSync[1].permissions, ['code.read', 'code.sync']);
  const next = changeGrant(withSync, 'worker', 'code.source', true);
  assert.deepEqual(changeGrant(next, 'worker', 'code.source', false), withSync);
  assert.deepEqual(changeGrant(next, 'worker', 'code.read', false), initial);
});
