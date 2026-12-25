import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { CodeAnswer } from '@braidwall/shared';
import type { GraphView } from '../src/model.ts';
import { createIndexer } from '../src/service.ts';
import { GraphStore } from '../src/store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'braidwall-ts-'));
  const root = join(dir, 'graph');
  let store = new GraphStore(root);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root, store, reopen() { store.close(); return store = new GraphStore(root); } };
}

function edges(graph: GraphView, path: string, name: string) {
  const source = [...graph.nodes.values()].find(n => n.path === path && n.name === name);
  assert.ok(source, `Missing ${name} in ${path}`);
  return graph.edges.filter(e => e.source === source.id && e.kind !== 'contains').map(e => {
    const target = graph.nodes.get(e.target)!;
    return [e.kind, e.line, target.path, target.name, target.line, e.evidence];
  });
}

function symbol(graph: GraphView, path: string, name: string) {
  const hit = [...graph.nodes.values()].find(n => n.path === path && n.name === name);
  assert.ok(hit, `Missing ${name} in ${path}`);
  return hit;
}

// Encode minimal SCIP protobuf Document + Occurrences for testing SCIP survival.
function scipDocument(path: string, occurrences: [line: number, column: number, symbolId: string, definition: boolean][]) {
  const field = (tag: number, value: Buffer) => {
    const size = value.length;
    const len = size < 128 ? [size] : [(size & 127) | 128, size >>> 7];
    return Buffer.concat([Buffer.from([(tag << 3) | 2, ...len]), value]);
  };
  const encoded = occurrences.map(([line, column, symbolId, definition]) => field(2, Buffer.concat([
    field(1, Buffer.from([line, column, column + 4])),
    field(2, Buffer.from(symbolId)),
    Buffer.from([3 << 3, definition ? 1 : 8]),
  ])));
  return field(2, Buffer.concat([field(1, Buffer.from(path)), ...encoded]));
}

test('unknown, external, shadowed, dynamic and reassigned TS/JS receivers never link to unrelated members', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['app.ts', `import fs from 'node:fs';
import { parse } from 'external-parser';
import * as cmd from './pkg/commands.js';
import type { Worker } from './pkg/worker.js';
import { Worker as RealWorker } from './pkg/worker.js';

export function load(req: unknown, res: any, parser: unknown, key: string) {
  fs.open('x');
  res.json({ ok: true });
  parser.error('bad');
  parse('raw');
  const map = new Map<string, string>();
  map.get('k');
  (res as any)[key]();
  return decode('x');
}

function decode(data: string) { return data; }

export function shadow(cmd: unknown, items: unknown[]) {
  cmd.execute();
  cmd.stream.open();
  cmd.factory().open();
  try {
    for (const execute of items) {
      execute();
    }
  } catch (err) {
    err.open();
  }
  const { execute } = { execute: () => {} };
  execute();
}

export function reassigned(other: unknown) {
  let w = new RealWorker();
  w = other;
  w.open();

  let w2 = new RealWorker();
  ({ w2 } = { w2: other });
  w2.open();
}

export function typeOnlyAndAmbiguous(pair: RealWorker | Other, boxed: Box<RealWorker>) {
  pair.open();
  boxed.open();
  const ref = Worker;
  return ref;
}

export class DynamicHolder {
  w = new RealWorker();
  reset(other: unknown) { this.w = other; }
  run() { this.w.open(); }
}

interface Other { open(): void }
interface Box<T> { open(): T }
`],
    ['pkg/commands.ts', 'export function execute() {}\n'],
    ['pkg/worker.ts', 'export class Worker {\n  open() {}\n}\n'],
    ['other.ts', `export class Store {
  open() {}
  json() {}
  error() {}
  get() {}
}
export function parse() {}
export function execute() {}
`],
  ]));

  assert.deepEqual(edges(graph, 'app.ts', 'load'), [
    ['calls', 15, 'app.ts', 'decode', 18, 'ast'],
  ]);
  assert.deepEqual(edges(graph, 'app.ts', 'shadow'), []);
  assert.deepEqual(
    edges(graph, 'app.ts', 'reassigned').filter(([kind]) => kind === 'calls'),
    [],
  );
  assert.deepEqual(
    edges(graph, 'app.ts', 'typeOnlyAndAmbiguous').filter(([kind]) => kind === 'calls' || kind === 'instantiates'),
    [],
  );
  assert.ok(
    !edges(graph, 'app.ts', 'typeOnlyAndAmbiguous').some(([, line]) => line === 48),
    'import type binding must never emit runtime value reference',
  );
  assert.deepEqual(edges(graph, 'app.ts', 'run'), []);
});

test('this, new, typed parameters/variables/fields and import-type receivers bind accurately to declaring classes', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['pkg/client.ts', `import type { Worker as TypeOnlyWorker } from './worker.js';
import { Worker as Job, submit as start } from './worker.js';
import * as api from './worker.js';

export class Client {
  private readonly worker: TypeOnlyWorker;
  handler = () => this.open();

  constructor(private svc: Job) {
    this.worker = svc;
  }

  run() {
    this.open();
    this.worker.open();
    this.svc.open();
    const nested = function () { return this.open(); };
    const literal = { open() {}, go() { return this.open(); } };
    return [nested, literal];
  }

  open() {}
}

export function launch(
  job: TypeOnlyWorker | undefined,
  nullable?: Job | null,
  nsJob?: api.Worker,
) {
  job?.open();
  nullable!.open();
  nsJob?.open();
  const constructed = new Job();
  constructed.open();
  const nsConstructed = new api.Worker();
  nsConstructed.open();
  new Job().open();
  api.submit();
  start();
  Job.create();
}
`],
    ['pkg/worker.ts', `export class Worker {
  static create() { return new Worker(); }
  open() {}
}

export function submit() {}
`],
    ['unrelated.ts', `export class Fake {
  open() {}
  create() {}
}
export function submit() {}
`],
  ]));

  assert.deepEqual(edges(graph, 'pkg/client.ts', 'handler'), [
    ['calls', 7, 'pkg/client.ts', 'open', 22, 'ast'],
  ]);
  assert.deepEqual(edges(graph, 'pkg/client.ts', 'run'), [
    ['calls', 14, 'pkg/client.ts', 'open', 22, 'ast'],
    ['calls', 15, 'pkg/worker.ts', 'open', 3, 'ast'],
    ['calls', 16, 'pkg/worker.ts', 'open', 3, 'ast'],
  ]);
  assert.deepEqual(
    edges(graph, 'pkg/client.ts', 'launch').filter(([kind]) => kind === 'calls' || kind === 'instantiates'),
    [
      ['calls', 30, 'pkg/worker.ts', 'open', 3, 'ast'],
      ['calls', 31, 'pkg/worker.ts', 'open', 3, 'ast'],
      ['calls', 32, 'pkg/worker.ts', 'open', 3, 'ast'],
      ['instantiates', 33, 'pkg/worker.ts', 'Worker', 1, 'ast'],
      ['calls', 34, 'pkg/worker.ts', 'open', 3, 'ast'],
      ['instantiates', 35, 'pkg/worker.ts', 'Worker', 1, 'ast'],
      ['calls', 36, 'pkg/worker.ts', 'open', 3, 'ast'],
      ['instantiates', 37, 'pkg/worker.ts', 'Worker', 1, 'ast'],
      ['calls', 37, 'pkg/worker.ts', 'open', 3, 'ast'],
      ['calls', 38, 'pkg/worker.ts', 'submit', 6, 'ast'],
      ['calls', 39, 'pkg/worker.ts', 'submit', 6, 'ast'],
      ['calls', 40, 'pkg/worker.ts', 'create', 2, 'ast'],
    ],
  );
});

test('ESM imports, extension mapping, multi-hop barrel re-exports and cyclic barrels resolve safely', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['impl/worker.ts', `export default class Worker {
  open() {}
}
function internalRun() {}
export { internalRun as run };
`],
    ['impl/widget.tsx', `export function Widget() { return null; }
`],
    ['impl/extra.mts', `export function ping() {}
`],
    ['impl/reexport-local.ts', `import { run } from './worker.js';
export { run as relay };
`],
    ['impl/mid.ts', `export { default as DefaultWorker, run as start } from './worker.js';
export * as extraNs from './extra.mjs';
export * from './widget.js';
export * from './reexport-local.js';
`],
    ['impl/index.ts', `export * from './mid.js';
`],
    ['impl/default-barrel.ts', `export { default } from './worker.js';
`],
    ['impl/star-only.ts', `export * from './worker.js';
`],
    ['cycle/a.ts', `export * from './b.js';
export { ghost as phantom } from './b.js';
`],
    ['cycle/b.ts', `export * from './a.js';
export { phantom as ghost } from './a.js';
`],
    ['app.ts', `import DirectWorker from './impl/worker.js';
import BarrelDefault from './impl/default-barrel.js';
import StarDefault from './impl/star-only.js';
import { DefaultWorker, start as launch, Widget, extraNs, relay } from './impl';
import { ghost, missing } from './cycle/a.js';

export function main() {
  const d = new DirectWorker();
  d.open();
  const bd = new BarrelDefault();
  bd.open();
  const sd = new StarDefault();
  sd.open();
  const b = new DefaultWorker();
  b.open();
  launch();
  Widget();
  extraNs.ping();
  relay();
  ghost();
  missing();
}
`],
  ]));

  assert.deepEqual(edges(graph, 'app.ts', 'main'), [
    ['instantiates', 8, 'impl/worker.ts', 'Worker', 1, 'ast'],
    ['calls', 9, 'impl/worker.ts', 'open', 2, 'ast'],
    ['instantiates', 10, 'impl/worker.ts', 'Worker', 1, 'ast'],
    ['calls', 11, 'impl/worker.ts', 'open', 2, 'ast'],
    ['instantiates', 14, 'impl/worker.ts', 'Worker', 1, 'ast'],
    ['calls', 15, 'impl/worker.ts', 'open', 2, 'ast'],
    ['calls', 16, 'impl/worker.ts', 'internalRun', 4, 'ast'],
    ['calls', 17, 'impl/widget.tsx', 'Widget', 1, 'ast'],
    ['calls', 18, 'impl/extra.mts', 'ping', 1, 'ast'],
    ['calls', 19, 'impl/worker.ts', 'internalRun', 4, 'ast'],
  ]);
});

test('registry object literals, shorthand properties, arrays, callbacks, returns and exports capture exact lines without false positives', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['handlers.ts', `export function run() {}
export function stop() {}
`],
    ['catalog.ts', `import { run, stop as halt } from './handlers.js';
import * as api from './handlers.js';

function register(..._fns: unknown[]) {}
function localHelper() {}

export const REGISTRY = {
  run,
  cb: api.stop,
  aliased: halt,
  notARefKey: 'api.stop',
  template: \`run \${'halt'}\`, // run api.stop
  /* localHelper */
  list: [run, api.stop],
  nested: register(localHelper, api.run),
};

export function pick(flag: boolean) {
  const chosen = flag ? run : halt;
  return chosen ? localHelper : api.stop;
}

export { localHelper as exportedHelper };
export default run;
`],
  ]));

  assert.deepEqual(edges(graph, 'catalog.ts', 'REGISTRY'), [
    ['references', 8, 'handlers.ts', 'run', 1, 'ast'],
    ['references', 9, 'handlers.ts', 'stop', 2, 'ast'],
    ['references', 10, 'handlers.ts', 'stop', 2, 'ast'],
    ['references', 14, 'handlers.ts', 'run', 1, 'ast'],
    ['references', 14, 'handlers.ts', 'stop', 2, 'ast'],
    ['calls', 15, 'catalog.ts', 'register', 4, 'ast'],
    ['references', 15, 'catalog.ts', 'localHelper', 5, 'ast'],
    ['references', 15, 'handlers.ts', 'run', 1, 'ast'],
  ]);

  assert.deepEqual(edges(graph, 'catalog.ts', 'pick'), [
    ['references', 19, 'handlers.ts', 'run', 1, 'ast'],
    ['references', 19, 'handlers.ts', 'stop', 2, 'ast'],
    ['references', 20, 'catalog.ts', 'localHelper', 5, 'ast'],
    ['references', 20, 'handlers.ts', 'stop', 2, 'ast'],
  ]);

  const fileRefs = edges(graph, 'catalog.ts', 'catalog.ts').filter(([kind]) => kind === 'references');
  assert.deepEqual(fileRefs, [
    ['references', 23, 'catalog.ts', 'localHelper', 5, 'ast'],
    ['references', 24, 'handlers.ts', 'run', 1, 'ast'],
  ]);
});

test('incremental edits, barrel changes, deletions and overlays invalidate and rebuild TS/JS edges accurately', async t => {
  const { store } = fixture(t);
  const caller = `import { run } from './pkg';\nexport const table = { run };\nexport function go() { return run(); }\n`;
  const barrel = `export { impl as run } from './impl.js';\n`;
  const impl = `export function impl() { return 1; }\n`;

  const v1 = await store.index('v1', new Map([
    ['app.ts', caller],
    ['pkg/index.ts', barrel],
    ['elsewhere/impl.ts', 'export function run() { return 0; }\n'],
  ]));
  assert.deepEqual(edges(v1, 'app.ts', 'go'), []);
  assert.deepEqual(edges(v1, 'app.ts', 'table'), []);

  // Adding the missing leaf behind the barrel attaches unchanged caller via negative read invalidation.
  const v2 = await store.index('v2', new Map([['pkg/impl.ts', impl]]));
  assert.deepEqual(edges(v2, 'app.ts', 'go'), [['calls', 3, 'pkg/impl.ts', 'impl', 1, 'ast']]);
  assert.deepEqual(edges(v2, 'app.ts', 'table'), [['references', 2, 'pkg/impl.ts', 'impl', 1, 'ast']]);

  // Editing the intermediate barrel breaks the chain; unchanged caller must drop edge and never fall back.
  const v3 = await store.index('v3', new Map([['pkg/index.ts', 'export { other as run } from "./impl.js";\n']]));
  assert.deepEqual(edges(v3, 'app.ts', 'go'), []);
  assert.deepEqual(edges(v3, 'app.ts', 'table'), []);

  // Restoring barrel and deleting target in an overlay isolates base vs overlay.
  const v4 = await store.index('v4', new Map([['pkg/index.ts', barrel]]));
  assert.deepEqual(edges(v4, 'app.ts', 'go'), [['calls', 3, 'pkg/impl.ts', 'impl', 1, 'ast']]);
  const removed = await store.overlay(v4, new Map([['pkg/impl.ts', null]]));
  assert.deepEqual(edges(removed, 'app.ts', 'go'), []);
  assert.deepEqual(edges(removed, 'app.ts', 'table'), []);
  // Base remains intact.
  assert.deepEqual(edges(v4, 'app.ts', 'go'), [['calls', 3, 'pkg/impl.ts', 'impl', 1, 'ast']]);
});

test('TSX, JSX and JS files extract components, callbacks, classes and ESM imports cleanly', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['ui/Button.tsx', `export function Button({ onClick }: { onClick: () => void }) {
  return <button onClick={onClick}>Save</button>;
}
`],
    ['ui/Panel.tsx', `import { Button } from './Button.js';
import { save } from '../logic/actions.js';

export function Panel() {
  return <div><Button onClick={save} /></div>;
}
`],
    ['logic/actions.js', `export class Runner {
  exec() {}
}
export function save() {
  const r = new Runner();
  r.exec();
}
`],
    ['legacy/Card.jsx', `import { save } from '../logic/actions';
export function Card() {
  return <section onClick={save} />;
}
`],
  ]));

  assert.deepEqual(edges(graph, 'ui/Panel.tsx', 'Panel'), [
    ['references', 5, 'ui/Button.tsx', 'Button', 1, 'ast'],
    ['references', 5, 'logic/actions.js', 'save', 4, 'ast'],
  ]);
  assert.deepEqual(edges(graph, 'logic/actions.js', 'save'), [
    ['instantiates', 5, 'logic/actions.js', 'Runner', 1, 'ast'],
    ['calls', 6, 'logic/actions.js', 'exec', 2, 'ast'],
  ]);
  assert.deepEqual(edges(graph, 'legacy/Card.jsx', 'Card'), [
    ['references', 3, 'logic/actions.js', 'save', 4, 'ast'],
  ]);
});

test('GraphStore smoothly upgrades v1 (and v0) databases to v2 preserving symbol IDs, Python rows and SCIP proofs', async t => {
  const f = fixture(t);
  const scipDir = join(f.dir, 'scip');
  mkdirSync(scipDir);

  const files = new Map([
    ['pkg/math.ts', 'export function sum(x: number, y: number) { return x + y; }\n'],
    ['pkg/app.ts', `import { sum } from './math.js';
export const table = { sum };
export function run(res: any) {
  res.json();
  return sum(1, 2);
}
`],
    ['pkg/client.ts', `import { sum } from './math.js';
export const registry = { sum };
export function call(res: any) {
  res.json();
  return sum(3, 4);
}
`],
    ['pkg/other.ts', 'export class Fake { json() {} }\n'],
    ['py/mod.py', 'def compute():\n    return 1\n'],
    ['py/use.py', 'from . import mod\nREGS = [mod.compute]\n'],
  ]);

  const initial = await f.store.index('rev1', files);
  const sumSym = symbol(initial, 'pkg/math.ts', 'sum');
  const runSym = symbol(initial, 'pkg/app.ts', 'run');
  const callSym = symbol(initial, 'pkg/client.ts', 'call');
  const tableSym = symbol(initial, 'pkg/app.ts', 'table');
  const pyCompute = symbol(initial, 'py/mod.py', 'compute');

  // Attach a real SCIP proof on pkg/math.ts and pkg/app.ts (leaving pkg/client.ts AST-only).
  const artifact = join(scipDir, 'proof.scip');
  writeFileSync(artifact, Buffer.concat([
    scipDocument('pkg/math.ts', [[0, 16, 'scip-typescript npm demo 1.0.0 `pkg/math.ts`/sum().', true]]),
    scipDocument('pkg/app.ts', [[4, 9, 'scip-typescript npm demo 1.0.0 `pkg/math.ts`/sum().', false]]),
  ]));
  const withScip = await f.store.index('rev1', new Map(), [scipDir]);
  assert.equal(withScip.nodes.get(sumSym.id)?.evidence, 'scip');
  assert.ok(withScip.edges.some(e => e.source === runSym.id && e.target === sumSym.id && e.kind === 'calls' && e.evidence === 'scip'));

  // Capture all pre-upgrade symbol IDs and Python stored analysis JSON.
  const idsBefore = new Map([...withScip.nodes.values()].map(n => [`${n.path}:${n.kind}:${n.name}`, n.id]));
  const indexedAtBefore = withScip.indexedAt;
  f.store.close();

  // Simulate a real v1 database: user_version=1, TS rows have pre-v2 SDK refs (no js/exports),
  // while Python rows already have v1 analysis (must NOT be touched during v1 -> v2 upgrade).
  const dbPath = join(f.root, 'graph.sqlite');
  const db = new DatabaseSync(dbPath);
  const pyRowBefore = String(db.prepare(`SELECT analysis FROM files WHERE path='py/use.py'`).get()!.analysis);
  const legacyClientUnit = JSON.parse(String(db.prepare(`SELECT analysis FROM files WHERE path='pkg/client.ts'`).get()!.analysis));
  delete legacyClientUnit.exports;
  legacyClientUnit.refs = [
    { fromNodeId: callSym.id, referenceName: 'res.json', referenceKind: 'calls', line: 4, column: 6 },
    { fromNodeId: callSym.id, referenceName: 'sum', referenceKind: 'calls', line: 5, column: 9 },
  ];
  db.prepare(`UPDATE files SET analysis=? WHERE path='pkg/client.ts'`).run(JSON.stringify(legacyClientUnit));
  db.exec('PRAGMA user_version=1');
  db.close();

  // Reopen as v2 store: needsUpgrade must be true.
  const upgraded = f.reopen();
  assert.equal(upgraded.needsUpgrade, true);
  await upgraded.upgrade();
  assert.equal(upgraded.needsUpgrade, false);

  const after = upgraded.current()!;
  assert.equal(after.indexedAt, indexedAtBefore + 1);
  // Every single symbol ID is preserved verbatim.
  for (const [key, id] of idsBefore) {
    assert.ok(after.nodes.has(id), `Symbol ID lost on upgrade: ${key}`);
  }
  // SCIP definition and edge proof survived upgrade intact.
  assert.equal(after.nodes.get(sumSym.id)?.evidence, 'scip');
  assert.ok(after.edges.some(e => e.source === runSym.id && e.target === sumSym.id && e.kind === 'calls' && e.evidence === 'scip'));
  // Uncovered TS file directly repaired: old res.json() noise eliminated, shorthand registry + AST call restored.
  assert.deepEqual(edges(after, 'pkg/client.ts', 'registry'), [
    ['references', 2, 'pkg/math.ts', 'sum', 1, 'ast'],
  ]);
  assert.deepEqual(edges(after, 'pkg/client.ts', 'call'), [
    ['calls', 5, 'pkg/math.ts', 'sum', 1, 'ast'],
  ]);
  assert.equal(after.nodes.get(tableSym.id)?.id, tableSym.id);
  // Python row was NOT rewritten during v1 -> v2 upgrade and still works.
  assert.deepEqual(edges(after, 'py/use.py', 'REGS'), [
    ['references', 2, 'py/mod.py', 'compute', 1, 'ast'],
  ]);

  // Idempotency: second upgrade() is a complete no-op.
  await upgraded.upgrade();
  assert.equal(upgraded.current()!.indexedAt, indexedAtBefore + 1);
  upgraded.close();

  const checkDb = new DatabaseSync(dbPath);
  assert.equal(checkDb.prepare('PRAGMA user_version').get()!.user_version, 2);
  assert.equal(String(checkDb.prepare(`SELECT analysis FROM files WHERE path='py/use.py'`).get()!.analysis), pyRowBefore);

  // Also test v0 -> v2 upgrade repairs BOTH Python and TS rows in one transaction.
  checkDb.exec(`
    PRAGMA user_version=0;
    UPDATE files SET analysis=json_set(analysis, '$.refs', json('[]')) WHERE path IN ('py/use.py', 'pkg/client.ts');
  `);
  checkDb.close();

  const fromV0 = f.reopen();
  assert.equal(fromV0.needsUpgrade, true);
  await fromV0.upgrade();
  assert.equal(fromV0.needsUpgrade, false);
  const repaired = fromV0.current()!;
  assert.equal(repaired.indexedAt, indexedAtBefore + 2);
  assert.deepEqual(edges(repaired, 'py/use.py', 'REGS'), [
    ['references', 2, 'py/mod.py', 'compute', 1, 'ast'],
  ]);
  assert.deepEqual(edges(repaired, 'pkg/client.ts', 'call'), [
    ['calls', 5, 'pkg/math.ts', 'sum', 1, 'ast'],
  ]);
  assert.equal(repaired.nodes.get(pyCompute.id)?.id, pyCompute.id);
  assert.equal(repaired.nodes.get(sumSym.id)?.evidence, 'scip');
});

test('unbound dynamic/unannotated TS call sites still retain syntactic call tokens for SCIP compiler proofs', async t => {
  const f = fixture(t);
  const scipDir = join(f.dir, 'scip');
  mkdirSync(scipDir);
  const base = await f.store.index('a', new Map([
    ['worker.ts', 'export class Worker {\n  open() {}\n}\n'],
    ['use.ts', 'export function invoke(factory: any, item: any) {\n  factory().open();\n  item.open();\n}\n'],
  ]));
  // Without SCIP, neither dynamic factory().open() nor unannotated item.open() guesses Worker.open.
  assert.deepEqual(edges(base, 'use.ts', 'invoke'), []);

  // With SCIP occurrences at lines 2 and 3 (0-indexed 1 and 2), retained bare call tokens bind as `calls [scip]`.
  const openSym = symbol(base, 'worker.ts', 'open');
  const invokeSym = symbol(base, 'use.ts', 'invoke');
  const scipId = 'scip-typescript npm demo 1.0.0 `worker.ts`/Worker#open().';
  writeFileSync(join(scipDir, 'calls.scip'), Buffer.concat([
    scipDocument('worker.ts', [[1, 2, scipId, true]]),
    scipDocument('use.ts', [
      [1, 12, scipId, false],
      [2, 7, scipId, false],
    ]),
  ]));
  const precise = await f.store.index('a', new Map(), [scipDir]);
  const scipCalls = precise.edges.filter(e => e.source === invokeSym.id && e.target === openSym.id);
  assert.deepEqual(scipCalls, [
    { source: invokeSym.id, target: openSym.id, kind: 'calls', line: 2, evidence: 'scip' },
    { source: invokeSym.id, target: openSym.id, kind: 'calls', line: 3, evidence: 'scip' },
  ]);
});

test('barrel depth cap, directory index.tsx/jsx, .jsx->.tsx mapping and mixed Vue/Svelte files work cleanly', async t => {
  const { store } = fixture(t);
  const files = new Map<string, string>([
    ['leaf.ts', 'export function deepFn() {}\n'],
    ['ui/index.tsx', 'export function Nav() { return null; }\n'],
    ['legacy/index.jsx', 'export function Badge() { return null; }\n'],
    ['views/Item.tsx', 'export function Item() { return null; }\n'],
    ['app.ts', `import { Nav } from './ui';
import { Badge } from './legacy';
import { Item } from './views/Item.jsx';
import { deepFn as okDeep } from './b2.js';
import { deepFn as tooDeep } from './b10.js';

export function render() {
  Nav();
  Badge();
  Item();
  okDeep();
  tooDeep();
}
`],
    ['comp.vue', `<script setup lang="ts">\nimport { Nav } from './ui';\nfunction mount() { return Nav(); }\n</script>\n<template><div /></template>\n`],
  ]);
  // Build a 10-hop barrel chain: b1 -> leaf, b2 -> b1, ..., b10 -> b9.
  files.set('b1.ts', `export { deepFn } from './leaf.js';\n`);
  for (let i = 2; i <= 10; i++) files.set(`b${i}.ts`, `export * from './b${i - 1}.js';\n`);

  const graph = await store.index('a', files);
  assert.deepEqual(edges(graph, 'app.ts', 'render'), [
    ['calls', 8, 'ui/index.tsx', 'Nav', 1, 'ast'],
    ['calls', 9, 'legacy/index.jsx', 'Badge', 1, 'ast'],
    ['calls', 10, 'views/Item.tsx', 'Item', 1, 'ast'],
    ['calls', 11, 'leaf.ts', 'deepFn', 1, 'ast'],
  ]);
  // Mixed .vue file extracts without breaking TS/JS grammar loading.
  assert.ok(symbol(graph, 'comp.vue', 'comp.vue'));
});

test('indexer service restart automatically upgrades v1 TS indexes without replacing identities or history', async t => {
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const root = mkdtempSync(join(tmpdir(), 'bw-ts-edition-'));
  const dir = join(root, sha('demo\0tsrepo'), 'graph');
  const key = randomBytes(32).toString('hex');
  const open = () => createIndexer({
    repositories: [{ projectId: 'demo', repositoryId: 'tsrepo', repository: 'TSRepo', provider: 'local' }],
    pollSeconds: 300, workspaceTtlSeconds: 300,
  }, root, key);

  const store = new GraphStore(dir);
  const revA = sha('revA'), revB = sha('revB');
  const first = await store.index(revA, new Map([
    ['src/handlers.ts', 'export function run() { return 42; }\n'],
    ['src/registry.ts', "import { run } from './handlers.js';\nexport const REGISTRY = { run };\n"],
  ]));
  const runId = first.byName.get('run')![0].id;
  const latest = await store.index(revB, new Map([['src/extra.ts', 'export const ok = 1;\n']]));
  store.close();

  // Downgrade to v1 and strip lexical refs/exports from src/registry.ts.
  const db = new DatabaseSync(join(dir, 'graph.sqlite'));
  db.exec(`PRAGMA user_version=1; UPDATE files SET analysis=json_remove(json_set(analysis,'$.refs',json('[]')),'$.exports') WHERE path='src/registry.ts'`);
  db.close();

  let site = open();
  t.after(async () => { await site.close(); rmSync(root, { recursive: true, force: true }); });
  const check = async (revision: string) => {
    await site.whenIdle();
    const res = await site.app.request('/projects/demo/explore', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        actorId: 'reader', repositoryId: 'tsrepo', source: true,
        input: { revision, mode: 'explore', query: 'src/registry.ts:2 -> src/handlers.ts:1', depth: 1 },
      }),
    });
    assert.equal(res.status, 200);
    const answer = await res.json() as CodeAnswer;
    assert.equal(answer.revision, revision);
    assert.equal(answer.outcome, 'hit', answer.text);
    assert.ok(answer.text.includes(`symbol=${runId}`));
    assert.match(answer.text, /:L2 → #2 references \[ast\]/);
  };

  await check(revA);
  await check(revB);
  await site.close();

  const reopened = new GraphStore(dir);
  const edition = reopened.current()!;
  assert.ok(edition.indexedAt > latest.indexedAt);
  assert.deepEqual(reopened.versions().map(v => v.revision), [revB, revA]);
  reopened.close();

  // Second restart must be a complete no-op (indexedAt unchanged).
  site = open();
  await check(revA);
  await site.close();
  const again = new GraphStore(dir);
  assert.equal(again.current()?.indexedAt, edition.indexedAt);
  again.close();
});

test('deeply nested historical TS (2600 parens) indexes and upgrades without stack overflow, and unmigrated v1 preserves edges', async t => {
  const f = fixture(t);
  const deep = `export function deep() {\n  return ${'('.repeat(2600)}1${')'.repeat(2600)};\n}\n`;
  // Rev A includes deeply nested file + normal call; Rev B deletes deeply nested file (retained history interval).
  const revA = await f.store.index('a', new Map([
    ['deep.ts', deep],
    ['mod.ts', 'export function greet() { return 1; }\n'],
    ['app.ts', "import { greet } from './mod.js';\nexport function main() { return greet(); }\n"],
  ]));
  assert.deepEqual(edges(revA, 'app.ts', 'main'), [
    ['calls', 2, 'mod.ts', 'greet', 1, 'ast'],
  ]);
  await f.store.index('b', new Map([['deep.ts', null]]));

  // Simulate a real legacy v1 row on app.ts (no `exports`, legacy `calls` ref without `js`).
  f.store.close();
  const dbPath = join(f.root, 'graph.sqlite');
  const db = new DatabaseSync(dbPath);
  const appRow = db.prepare(`SELECT analysis FROM files WHERE path='app.ts'`).get()!;
  const appUnit = JSON.parse(String(appRow.analysis));
  delete appUnit.exports;
  appUnit.refs = appUnit.refs.map((r: Record<string, unknown>) => {
    const copy = { ...r };
    delete copy.js;
    return copy;
  });
  db.prepare(`UPDATE files SET analysis=? WHERE path='app.ts'`).run(JSON.stringify(appUnit));
  db.exec('PRAGMA user_version=1');
  db.close();

  // Before upgrade (or if read-only / upgrade fails), unmigrated v1 MUST retain legacy edges rather than dropping 1 -> 0.
  const preUpgrade = f.reopen();
  assert.equal(preUpgrade.needsUpgrade, true);
  const v1Head = preUpgrade.current()!;
  assert.ok(
    v1Head.edges.some(e => e.kind === 'calls' && v1Head.nodes.get(e.source)?.name === 'main' && v1Head.nodes.get(e.target)?.name === 'greet'),
    'unmigrated v1 head must not drop call edges',
  );

  // Two pre-opened v1 handles upgrading sequentially must bump indexedAt only ONCE (+1, not +2).
  const secondHandle = new GraphStore(f.root);
  try {
    const indexedAtBefore = v1Head.indexedAt;
    await preUpgrade.upgrade();
    assert.equal(preUpgrade.needsUpgrade, false);
    assert.equal(preUpgrade.current()!.indexedAt, indexedAtBefore + 1);
    assert.deepEqual(edges(preUpgrade.current()!, 'app.ts', 'main'), [
      ['calls', 2, 'mod.ts', 'greet', 1, 'ast'],
    ]);

    await secondHandle.upgrade();
    assert.equal(secondHandle.needsUpgrade, false);
    assert.equal(secondHandle.current()!.indexedAt, indexedAtBefore + 1);
    assert.deepEqual(edges(secondHandle.current()!, 'app.ts', 'main'), [
      ['calls', 2, 'mod.ts', 'greet', 1, 'ast'],
    ]);
  } finally {
    secondHandle.close();
  }
});

test('generic type-param shadowing, hoisted closure reassignment and shared switch scope emit no false AST hits', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['worker.ts', 'export class Worker {\n  run() {}\n}\nexport function open() {}\n'],
    ['caller.ts', `import { Worker, open } from './worker.js';

export function genericShadow<Worker extends { run(): void }>(w: Worker) {
  w.run();
}

export function closureReassign(other: any) {
  function change() {
    w = other;
  }
  let w = new Worker();
  change();
  w.run();
}

export function switchScope(x: number) {
  switch (x) {
    case 1:
      const open = () => 1;
      open();
      break;
    case 2:
      open();
      break;
  }
}
`],
  ]));
  assert.deepEqual(edges(graph, 'caller.ts', 'genericShadow'), []);
  assert.deepEqual(edges(graph, 'caller.ts', 'closureReassign'), [
    ['instantiates', 11, 'worker.ts', 'Worker', 1, 'ast'],
    ['calls', 12, 'caller.ts', 'change', 8, 'ast'],
  ]);
  assert.deepEqual(edges(graph, 'caller.ts', 'switchScope'), []);
});

test('export table separates default/named/type-only exports and blocks explicit re-export fallback to wildcard', async t => {
  const { store } = fixture(t);
  const graph = await store.index('a', new Map([
    ['good.ts', 'export function dispatch() {}\nexport function fallbackFn() {}\n'],
    ['broken.ts', 'export function unrelated() {}\n'],
    ['cmd.ts', 'export function cmd() {}\nexport class Worker {\n  run() {}\n}\n'],
    ['barrel.ts', `export default function dispatch() {}
export * from './good.js';
export { fallbackFn } from './broken.js';
export type { cmd, Worker } from './cmd.js';
`],
    ['local_type.ts', `function secret() {}
export type { secret };
`],
    ['use.ts', `import localDefault, { dispatch, fallbackFn, cmd, Worker } from './barrel.js';
import { secret } from './local_type.js';

export function run(w: Worker) {
  localDefault();
  dispatch();
  fallbackFn();
  cmd();
  secret();
  w.run();
}
`],
  ]));
  assert.deepEqual(edges(graph, 'use.ts', 'run'), [
    ['calls', 5, 'barrel.ts', 'dispatch', 1, 'ast'],
    ['calls', 6, 'good.ts', 'dispatch', 1, 'ast'],
    ['calls', 10, 'cmd.ts', 'run', 3, 'ast'],
  ]);
});

test('TS bundler path precedence prefers .ts over .js with negative reads, supports .d.ts/index.d.ts, and tracks renames', async t => {
  const { store } = fixture(t);
  const base = await store.index('a', new Map([
    ['x.js', 'export function target() { return 1; }\n'],
    ['types.d.ts', 'export declare function typed(): void;\n'],
    ['dir/index.d.ts', 'export declare function dirTyped(): void;\n'],
    ['use.ts', `import { target } from './x.js';
import type { typed } from './types.js';
import type { dirTyped } from './dir';
export function run() {
  return target();
}
`],
  ]));
  assert.deepEqual(edges(base, 'use.ts', 'run'), [
    ['calls', 5, 'x.js', 'target', 1, 'ast'],
  ]);
  const importTargets = base.edges
    .filter(e => e.kind === 'imports' && base.nodes.get(e.source)?.path === 'use.ts')
    .map(e => base.nodes.get(e.target)?.path);
  assert.ok(importTargets.includes('types.d.ts'), 'explicit .js specifier should resolve to .d.ts');
  assert.ok(importTargets.includes('dir/index.d.ts'), 'directory import should resolve to index.d.ts');

  // Incrementally adding x.ts must invalidate use.ts (via negative read p:x.ts) and rebind to x.ts.
  const shadowed = await store.index('b', new Map([
    ['x.ts', 'export function target() { return 2; }\n'],
  ]));
  assert.deepEqual(edges(shadowed, 'use.ts', 'run'), [
    ['calls', 5, 'x.ts', 'target', 1, 'ast'],
  ]);

  // Renaming x.ts -> y.ts falls back cleanly to x.js.
  const renamed = await store.index('c', new Map([
    ['x.ts', null],
    ['y.ts', 'export function target() { return 2; }\n'],
  ]));
  assert.deepEqual(edges(renamed, 'use.ts', 'run'), [
    ['calls', 5, 'x.js', 'target', 1, 'ast'],
  ]);
});

test('diamond wildcard re-export DAG stays bounded and budget truncation never returns partial hit as unique', async t => {
  const { store } = fixture(t);
  const files = new Map<string, string>();
  // 6-layer width-4 diamond DAG (26 files total) with a missing symbol lookup.
  files.set('leaf.ts', 'export function realLeaf() {}\n');
  for (let i = 0; i < 4; i++) files.set(`l5_${i}.ts`, "export * from './leaf.js';\n");
  for (let layer = 4; layer >= 0; layer--) {
    for (let i = 0; i < 4; i++) {
      const exportsList = [0, 1, 2, 3].map(j => `export * from './l${layer + 1}_${j}.js';`).join('\n');
      files.set(`l${layer}_${i}.ts`, exportsList + '\n');
    }
  }
  files.set('entry.ts', [0, 1, 2, 3].map(j => `export * from './l0_${j}.js';`).join('\n') + '\n');
  files.set('caller.ts', `import { missingFn, realLeaf } from './entry.js';
export function go() {
  missingFn();
  realLeaf();
}
`);
  const t0 = performance.now();
  const graph = await store.index('a', files);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 2000, `diamond wildcard resolution should stay fast, took ${elapsed.toFixed(1)}ms`);
  // Memoized diamond resolves realLeaf cleanly while missingFn stays unbound without blowup.
  assert.deepEqual(edges(graph, 'caller.ts', 'go'), [
    ['calls', 4, 'leaf.ts', 'realLeaf', 1, 'ast'],
  ]);

  // Budget-truncated wide barrel (>128 distinct nodes, only branch #0 defines `onlyOne`) must NOT
  // return a partial hit as a unique resolved target once the step budget is exceeded.
  const wide = new Map<string, string>();
  wide.set('b0.ts', 'export function onlyOne() {}\n');
  const lines: string[] = ["export * from './b0.js';"];
  for (let i = 1; i <= 140; i++) {
    wide.set(`b${i}.ts`, `export const v${i} = ${i};\n`);
    lines.push(`export * from './b${i}.js';`);
  }
  wide.set('hub.ts', lines.join('\n') + '\n');
  wide.set('app.ts', "import { onlyOne } from './hub.js';\nexport function run() { onlyOne(); }\n");
  const truncatedGraph = await store.index('b', wide);
  assert.deepEqual(edges(truncatedGraph, 'app.ts', 'run'), []);
});
