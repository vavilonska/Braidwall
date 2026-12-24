import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { IndexError, type GraphView } from '../src/model.ts';
import { codeMap, explore } from '../src/query.ts';
import { GraphStore } from '../src/store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'braidwall-graph-'));
  const root = join(dir, 'repository', 'graph');
  let store = new GraphStore(root);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root, store, reopen() { store.close(); return store = new GraphStore(root); } };
}

function symbol(graph: GraphView, path: string, name: string) {
  const hit = [...graph.nodes.values()].find(n => n.name === name && n.path === path);
  assert.ok(hit, `Missing ${name} in ${path}`);
  return hit;
}

function linked(graph: GraphView, from: string, to: string, kind: string) {
  return graph.edges.find(e => e.source === from && e.target === to && e.kind === kind);
}

const math = '/** 两数求和 */\nexport function sum(x: number, y: number): number { return x + y; }\n';
const client = `import { sum as add } from './math.js';\nexport function total() { return add(2, 3); }\n`;

test('empty revisions, missing modules, deletion and reattachment of unchanged callers', async t => {
  const f = fixture(t);
  assert.equal(f.store.current(), undefined);
  assert.equal(f.store.at('a'), undefined);
  const empty = await f.store.index('a', new Map());
  assert.equal(empty.nodes.size, 0);
  const first = await f.store.index('b', new Map([['client.ts', client]]));
  const total = symbol(first, 'client.ts', 'total');
  assert.ok(!first.edges.some(e => e.source === total.id && e.kind === 'calls'));
  const graph = await f.store.index('c', new Map([['math.ts', math]]));
  const sum = symbol(graph, 'math.ts', 'sum');
  assert.match(sum.signature!, /x: number, y: number/);
  assert.match(sum.doc!, /两数求和/);
  assert.equal(sum.line, 2);
  assert.equal(graph.files.get('math.ts'), createHash('sha256').update(math).digest('hex'));
  assert.equal(graph.source('client.ts'), client);
  assert.equal(graph.source('../client.ts'), undefined);
  const source = symbol(graph, 'client.ts', 'client.ts');
  const target = symbol(graph, 'math.ts', 'math.ts');
  assert.equal(source.kind, 'file');
  assert.ok(linked(graph, source.id, target.id, 'imports'));
  assert.ok(linked(graph, target.id, sum.id, 'contains'));
  const callers = graph.edges.filter(e => e.target === sum.id && e.kind === 'calls');
  assert.deepEqual(callers, [{ source: total.id, target: sum.id, kind: 'calls', line: 2, evidence: 'name' }]);
  const deleted = await f.store.index('d', new Map([['math.ts', null], ['other.ts', math]]));
  assert.equal(deleted.source('math.ts'), undefined);
  assert.ok(!deleted.edges.some(e => e.source === total.id && e.kind === 'calls'), 'do not repair broken imports by name');
  assert.equal(graph.source('math.ts'), math);
  const restored = await f.store.index('e', new Map([['math.ts', math]]));
  assert.ok(linked(restored, total.id, symbol(restored, 'math.ts', 'sum').id, 'calls'));
  const cleared = await f.store.index('f', new Map([...restored.files.keys()].map(p => [p, null])));
  assert.equal(cleared.files.size, 0);
  assert.equal(cleared.nodes.size, 0);
  assert.deepEqual(cleared.edges, []);
  const restarted = f.reopen();
  assert.equal(restarted.current()?.files.size, 0);
  assert.equal(restarted.at('c')?.source('math.ts'), math);
  assert.ok(linked(restarted.at('c')!, total.id, sum.id, 'calls'));
  assert.equal(explore(restarted.current()!, { query: 'math.ts:2' }, false).outcome, 'miss');
  const historical = explore(restarted.at('c')!, { query: 'math.ts:2' }, false);
  assert.equal(historical.outcome, 'hit');
  assert.match(historical.text, /#1 sum math\.ts:2 function \[ast\]/);
});

test('module pagination includes both directions across page boundaries and signals dropped edges', async t => {
  const { store } = fixture(t);
  const files = new Map<string, string>();
  for (let i = 0; i <= 36; i++) {
    const name = String(i).padStart(2, '0');
    const peer = i === 0 ? '36' : '00';
    files.set(`part${name}/index.ts`, `import { fn${peer} } from '../part${peer}/index';\nexport function fn${name}() { return fn${peer}(); }`);
  }
  const graph = await store.index('paged', files);
  const first = codeMap(graph, { view:'modules', limit:36 }, false);
  const last = codeMap(graph, { view:'modules', offset:first.nextOffset, limit:36 }, false);
  assert.equal(first.nextOffset, 36);
  assert.deepEqual(last.nodes.map(node => node.path).sort(), ['part00', 'part36']);
  assert.deepEqual(last.edges.map(edge => `${edge.source}>${edge.target}`).sort(),
    ['module:part00>module:part36', 'module:part36>module:part00']);
  assert.equal(last.truncated, false);
  const imports = Array.from({ length: 12 }, (_, i) => {
    const name = String(i).padStart(2, '0');
    return `import { fn${name} } from '../part${name}/index';`;
  }).join('\n');
  const dense = await store.index('dense', new Map([['part35/index.ts', imports]]));
  const capped = codeMap(dense, { view:'modules', offset:35, limit:1 }, false);
  assert.equal(capped.nextOffset, 36);
  assert.equal(capped.edgesTruncated, true);
  assert.equal(capped.edges.length, 4);
});

test('caller pages retain a late reciprocal edge and reserve room for callers ahead of parallel sites', async t => {
  const { store } = fixture(t);
  const callers = Array.from({ length: 36 }, (_, i) => `function caller${i}() { return root(0); }`).join('\n');
  const root = 'function root(n: number): number { return n ? loop(n - 1) : 0; }';
  const loop = 'function loop(n: number): number { return n ? root(n - 1) : 0; }';
  const graph = await store.index('cycle', new Map([['flow.ts', [root, callers, loop].join('\n')]]));
  const id = symbol(graph, 'flow.ts', 'root').id, other = symbol(graph, 'flow.ts', 'loop').id;
  const input = { view:'calls' as const, symbol:id, depth:1, limit:36 };
  const first = codeMap(graph, input, false);
  assert.equal(first.nextOffset, 36);
  assert.ok(first.edges.some(edge => edge.source === id && edge.target === other));
  const last = codeMap(graph, { ...input, offset:first.nextOffset }, false);
  assert.equal(last.truncated, false);
  assert.ok(last.nodes.some(node => node.id === other));
  assert.ok(last.edges.some(edge => edge.source === other && edge.target === id));
  const incoming = [...first.edges, ...last.edges].filter(edge => edge.target === id);
  assert.equal(new Set(incoming.map(edge => edge.source)).size, 37);

  const busy = `function repeated() {\n${'root(0);\n'.repeat(180)}}`;
  const many = await store.index('many', new Map([['flow.ts', [root, busy, callers, loop].join('\n')]]));
  const capped = codeMap(many, input, false);
  assert.equal(capped.nextOffset, 36);
  assert.equal(capped.edgesTruncated, true);
  assert.equal(capped.edges.length, 144);
  assert.equal(capped.nodes.length, 37);
});

test('semantic identities survive line shifts and unique moves, never guessed on duplicate names', async t => {
  const { store } = fixture(t);
  const initial = await store.index('a', new Map([['math.ts', math], ['client.ts', client]]));
  const sum = symbol(initial, 'math.ts', 'sum');
  const shifted = await store.index('b', new Map([['math.ts', '\n\n' + math]]));
  assert.equal(shifted.nodes.get(sum.id)?.line, 4);
  const moved = await store.index('c', new Map([
    ['calc.ts', math], ['math.ts', null], ['client.ts', client.replace('math.js', 'calc')],
  ]));
  assert.equal(moved.nodes.get(sum.id)?.path, 'calc.ts');
  assert.ok(linked(moved, symbol(moved, 'client.ts', 'total').id, sum.id, 'calls'));
  const reused = await store.index('d', new Map([['math.ts', math], ['global.ts', 'function run() { return sum(1,2) }']]));
  const duplicate = symbol(reused, 'math.ts', 'sum');
  assert.notEqual(duplicate.id, sum.id, 'recreating the old path must not take the moved id');
  assert.equal(reused.nodes.get(sum.id)?.path, 'calc.ts');
  const run = symbol(reused, 'global.ts', 'run');
  assert.ok(!reused.edges.some(e => e.source === run.id && e.kind === 'calls'));
  const ambiguous = await store.index('e', new Map([['calc.ts', null], ['math.ts', null], ['new.ts', math]]));
  const current = symbol(ambiguous, 'new.ts', 'sum');
  assert.ok(![sum.id, duplicate.id].includes(current.id));
  assert.equal(linked(ambiguous, run.id, current.id, 'calls')?.evidence, 'name');
});

test('isolated overlays rebind both directions, share unchanged symbols and may delete every file', async t => {
  const f = fixture(t);
  const base = await f.store.index('base', new Map([['client.ts', client], ['math.ts', math]]));
  const sum = symbol(base, 'math.ts', 'sum');
  const total = symbol(base, 'client.ts', 'total');
  const [deleted, edited, shifted, empty] = await Promise.all([
    f.store.overlay(base, new Map([['math.ts', null]])),
    f.store.overlay(base, new Map([['client.ts', client.replace('add(2, 3)', '42')]])),
    f.store.overlay(base, new Map([['math.ts', '\n' + math], ['other.js', '']])),
    f.store.overlay(base, new Map([['client.ts', null], ['math.ts', null]])),
  ]);
  assert.equal(deleted.revision, 'base');
  assert.equal(deleted.source('math.ts'), undefined);
  assert.equal(deleted.nodes.get(total.id), total);
  assert.equal(deleted.nodes.has(sum.id), false);
  assert.equal(explore(deleted, { query: 'math.ts:2' }, false).outcome, 'miss');
  assert.ok(deleted.edges.every(e => deleted.nodes.has(e.source) && deleted.nodes.has(e.target)));
  assert.equal(edited.source('math.ts'), math);
  assert.equal(edited.nodes.get(sum.id), sum);
  assert.equal(linked(edited, total.id, sum.id, 'calls'), undefined);
  assert.equal(shifted.nodes.get(sum.id)?.line, 3);
  assert.equal(shifted.source('other.js'), '');
  assert.ok(linked(shifted, total.id, sum.id, 'calls'));
  const location = explore(shifted, { query: 'math.ts:3' }, false);
  assert.equal(location.outcome, 'hit');
  assert.match(location.text, /#1 sum math\.ts:3 function \[ast\]/);
  assert.match(explore(base, { query: 'math.ts:2' }, false).text, /#1 sum math\.ts:2 function \[ast\]/);
  assert.deepEqual([...empty.files], []);
  assert.deepEqual([...empty.nodes], []);
  assert.deepEqual(empty.edges, []);
  assert.equal(base.source('math.ts'), math);
  assert.equal(base.source('other.js'), undefined);
  assert.ok(linked(base, total.id, sum.id, 'calls'));
  assert.equal(f.store.current(), base);
  assert.equal(f.reopen().current()?.source('client.ts'), client);
});

test('JS callbacks and Python bindings are references to real definitions, not same-name imports', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['callback.js', 'export function filterItems(item) { return item.active; }'],
    ['list.js', `import { filterItems } from './callback';\nexport function visible(items) { return items.filter(filterItems); }`],
    ['stats.py', 'def filterItems(values):\n    return len(values)\n'],
    ['report.py', 'from stats import filterItems as count\n\ndef report(values):\n    return count(values)\n'],
  ]));
  const js = symbol(graph, 'callback.js', 'filterItems');
  const py = symbol(graph, 'stats.py', 'filterItems');
  const visible = symbol(graph, 'list.js', 'visible');
  const report = symbol(graph, 'report.py', 'report');
  assert.ok(linked(graph, visible.id, js.id, 'references'));
  assert.equal(linked(graph, visible.id, js.id, 'calls'), undefined);
  assert.ok(linked(graph, report.id, py.id, 'calls'));
  assert.equal(linked(graph, report.id, js.id, 'calls'), undefined);
});

// Encode actual SCIP protobuf documents (Document.relative_path + Occurrence
// range/symbol/roles). No compiler subprocess or generated code is required.
function document(path: string, line: number, column: number, definition: boolean) {
  const field = (tag: number, value: Buffer) => {
    const size = value.length;
    const len = size < 128 ? [size] : [(size & 127) | 128, size >>> 7];
    return Buffer.concat([Buffer.from([(tag << 3) | 2, ...len]), value]);
  };
  const occurrence = Buffer.concat([
    field(1, Buffer.from([line, column, column + 3])),
    field(2, Buffer.from('scip-typescript npm arithmetic 1.0.0 `math.ts`/sum().')),
    Buffer.from([3 << 3, definition ? 1 : 8]),
  ]);
  return field(2, Buffer.concat([field(1, Buffer.from(path)), field(2, occurrence)]));
}

test('late SCIP enrichment is revision-local, survives restart, and never contaminates a patch', async t => {
  const f = fixture(t);
  const directory = join(f.dir, 'proof');
  mkdirSync(directory);
  const caller = `import { sum } from './math';\nexport function total() {\n  return sum(2, 3);\n}`;
  const base = await f.store.index('a', new Map([['client.ts', caller], ['math.ts', math]]));
  const total = symbol(base, 'client.ts', 'total');
  const sum = symbol(base, 'math.ts', 'sum');
  assert.equal(linked(base, total.id, sum.id, 'calls')?.evidence, 'name');
  const artifact = join(directory, 'typed.scip');
  writeFileSync(artifact, Buffer.concat([document('math.ts', 1, 16, true), document('client.ts', 2, 9, false)]));
  const precise = await f.store.index('a', new Map(), [directory]);
  const before = codeMap(base, { view:'calls', symbol:sum.id }, false);
  const after = codeMap(precise, { view:'calls', symbol:sum.id }, false);
  assert.equal(before.revision, after.revision);
  assert.ok(after.indexedAt > before.indexedAt);
  assert.equal(after.indexedAt, f.store.versions()[0].indexedAt);
  assert.equal(after.edges.find(edge => edge.source === total.id)?.evidence, 'scip');
  assert.equal(precise.nodes.get(sum.id)?.evidence, 'scip');
  assert.equal(linked(precise, total.id, sum.id, 'calls')?.evidence, 'scip');
  assert.equal(linked(base, total.id, sum.id, 'calls')?.evidence, 'name');
  assert.deepEqual(f.store.versions().map(v => v.revision), ['a']);
  const locate = (view: GraphView, line = 2) => explore(view, { query: `math.ts:${line}`, mode: 'precise' }, false);
  assert.equal(locate(base).outcome, 'unconfirmed');
  const definition = locate(precise);
  assert.equal(definition.outcome, 'hit');
  assert.match(definition.text, /#1 sum math\.ts:2 function \[scip\]/);
  rmSync(artifact);
  const store = f.reopen();
  const current = store.current()!;
  assert.equal(linked(current, total.id, sum.id, 'calls')?.evidence, 'scip');
  const changed = await store.overlay(current, new Map([['math.ts', '\n' + math]]));
  assert.equal(linked(changed, total.id, sum.id, 'calls')?.evidence, 'name');
  assert.equal(changed.nodes.get(sum.id)?.evidence, 'ast');
  const patch = locate(changed, 3);
  assert.equal(patch.outcome, 'unconfirmed');
  assert.match(patch.text, /#1 sum math\.ts:3 function \[ast\]/);
  const next = await store.index('b', new Map());
  assert.equal(linked(next, total.id, sum.id, 'calls')?.evidence, 'name');
  assert.equal(linked(store.at('a')!, total.id, sum.id, 'calls')?.evidence, 'scip');
  writeFileSync(artifact, Buffer.alloc(0));
  await assert.rejects(store.index('c', new Map([['math.ts', null]]), [artifact]), IndexError);
  assert.equal(store.current(), next);
  assert.equal(store.at('c'), undefined);
  const restarted = f.reopen();
  assert.equal(restarted.current()?.source('math.ts'), math);
  assert.equal(locate(restarted.current()!).outcome, 'unconfirmed');
  const historical = locate(restarted.at('a')!);
  assert.equal(historical.outcome, 'hit');
  assert.match(historical.text, /#1 sum math\.ts:2 function \[scip\]/);
});

test('history retains ten complete source snapshots and cannot be overwritten by a stale writer', async t => {
  const f = fixture(t);
  const stale = new GraphStore(f.root);
  try {
    await f.store.index('0', new Map([['fixed.ts', math]]));
    await assert.rejects(stale.index('bad', new Map([['rogue.ts', client]])), IndexError);
  } finally { stale.close(); }
  const revisions = Array.from({ length: 11 }, (_, i) => String(i + 1));
  for (const revision of revisions) {
    await f.store.index(revision, new Map([['tick.ts', `\uFEFFexport const tick = ${revision};\r\n`]]));
  }
  const store = f.reopen();
  assert.deepEqual(store.versions().map(v => v.revision), revisions.slice(-10).reverse());
  assert.equal(store.at('1'), undefined);
  assert.equal(store.at('bad'), undefined);
  assert.equal(store.at('2')?.source('tick.ts'), '\uFEFFexport const tick = 2;\r\n');
  assert.equal(store.current()?.source('tick.ts'), '\uFEFFexport const tick = 11;\r\n');
  assert.equal(store.current()?.source('fixed.ts'), math);
  assert.equal(store.current()?.source('rogue.ts'), undefined);
});
