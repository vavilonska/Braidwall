import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import type { CodeEdge, CodeSymbol } from '@braidwall/shared';
import type { GraphView } from '../src/model.ts';
import { codeMap, explore } from '../src/query.ts';

function repository(additional: CodeSymbol[] = [], bodies = new Map<string, string>()): GraphView {
  const source = new Map([
    ['test/check.ts', 'import { parseItem } from "../src/model/parse";\nexport const inspect = parseItem;'],
    ['src2/preview.ts', 'export function experimentalPreview(x: typeof inspect) { return x; }'],
    ['src/store/write.ts', 'export function write(x: string) { return x; }'],
    ['src/model/parse.ts', [
      'import { write } from "../store/write";',
      '/** 解析订单条目。 */',
      'export function parseItem(raw: string) {',
      '  const privateValue = "body-only";',
      '  return write(raw + privateValue);',
      '}',
      'const unrelatedSecret = "outside-range";',
    ].join('\n')],
    ['src/model/other.ts', 'export function other() { return write("other"); }'],
    ['src/cli/run.ts', 'import { parseItem } from "../model/parse";\nexport function run() {\n  other();\n  return parseItem("one");\n}'],
    ['main.ts', 'import { run } from "./src/cli/run";\nexport function launch() { return run(); }'],
  ]);
  for (const node of additional) source.set(node.path, bodies.get(node.path) ?? `def ${node.name}(): pass`);
  const nodes = new Map<string, CodeSymbol>();
  const edges: CodeEdge[] = [];
  for (const [path, text] of source) {
    const id = `file:${path}`;
    nodes.set(id, { id, path, name: path.split('/').at(-1)!, kind: 'file', evidence: 'ast', line: 1, end: text.split('\n').length });
  }
  const definitions: CodeSymbol[] = [
    { id: 's:launch', name: 'launch', kind: 'function', path: 'main.ts', line: 2, end: 2, evidence: 'ast' },
    { id: 's:run', name: 'run', kind: 'function', path: 'src/cli/run.ts', line: 2, end: 5, evidence: 'ast' },
    { id: 's:parse', name: 'parseItem', kind: 'function', path: 'src/model/parse.ts', line: 3, end: 6,
      evidence: 'scip', signature: 'parseItem(raw: string)', doc: '解析订单条目。' },
    { id: 's:write', name: 'write', kind: 'function', path: 'src/store/write.ts', line: 1, end: 1, evidence: 'ast' },
    { id: 's:other', name: 'other', kind: 'function', path: 'src/model/other.ts', line: 1, end: 1, evidence: 'ast' },
    { id: 's:inspect', name: 'inspect', kind: 'variable', path: 'test/check.ts', line: 2, end: 2, evidence: 'ast' },
    { id: 's:preview', name: 'experimentalPreview', kind: 'function', path: 'src2/preview.ts', line: 1, end: 1, evidence: 'ast' },
  ];
  definitions.push(...additional);
  for (const node of definitions) {
    nodes.set(node.id, node);
    edges.push({ source: `file:${node.path}`, target: node.id, kind: 'contains', evidence: 'ast' });
  }
  edges.push(
    { source: 'file:main.ts', target: 'file:src/cli/run.ts', kind: 'imports', evidence: 'ast' },
    { source: 'file:src/cli/run.ts', target: 's:parse', kind: 'imports', evidence: 'ast' },
    { source: 's:launch', target: 's:run', kind: 'calls', line: 2, evidence: 'scip' },
    { source: 's:run', target: 's:parse', kind: 'calls', line: 4, evidence: 'ast' },
    { source: 's:parse', target: 's:write', kind: 'calls', line: 5, evidence: 'name' },
    { source: 's:run', target: 's:other', kind: 'calls', line: 3, evidence: 'ast' },
    { source: 's:other', target: 's:write', kind: 'calls', line: 1, evidence: 'ast' },
    { source: 's:inspect', target: 's:parse', kind: 'references', line: 2, evidence: 'scip' },
    { source: 's:preview', target: 's:inspect', kind: 'type_of', line: 1, evidence: 'ast' },
  );
  const buckets = Map.groupBy(nodes.values(), node => node.path);
  return {
    revision: 'a'.repeat(40), indexedAt: 1, nodes, edges,
    byName: Map.groupBy(nodes.values(), node => node.name),
    fileNodes: path => buckets.get(path) ?? [],
    files: new Map([...source].map(([path, text]) => [path, createHash('sha256').update(text).digest('hex')])),
    source(path) { return source.get(path); },
  };
}

test('file pages are path ordered and subtree boundaries do not match sibling prefixes', () => {
  const graph = repository();
  const first = codeMap(graph, { view: 'files', path: 'src', limit: 2 }, false);
  assert.deepEqual(first.nodes.map(node => node.path), ['src/cli/run.ts', 'src/model/other.ts']);
  assert.equal(first.truncated, true);
  const next = codeMap(graph, { view: 'files', path: 'src', offset: first.nextOffset, limit: 2 }, false);
  assert.deepEqual(next.nodes.map(node => node.path), ['src/model/parse.ts', 'src/store/write.ts']);
  assert.equal(next.nextOffset, undefined);
  assert.equal(next.truncated, false);
  assert.deepEqual(codeMap(graph, { view: 'files', query: 'PREVIEW' }, false).nodes.map(node => node.path), ['src2/preview.ts']);
  assert.deepEqual(codeMap(graph, { view: 'files', path: 'absent' }, false).nodes, []);
});

test('module drill-down groups dependencies by immediate child and preserves leaf ids', () => {
  const graph = repository();
  const root = codeMap(graph, { view: 'modules' }, false);
  assert.deepEqual(root.nodes.map(node => [node.kind, node.path]), [
    ['file', 'main.ts'], ['module', 'src'], ['module', 'src2'], ['module', 'test'],
  ]);
  const src = root.nodes.find(node => node.path === 'src')!;
  assert.deepEqual(root.edges.filter(edge => edge.source === 'file:main.ts').map(edge => edge.target), [src.id]);
  const level = codeMap(graph, { view: 'modules', path: src.path }, false);
  const paths = new Map(level.nodes.map(node => [node.id, node.path]));
  assert.deepEqual(level.edges.map(edge => `${paths.get(edge.source)} -> ${paths.get(edge.target)}`).sort(), [
    'src/cli -> src/model', 'src/model -> src/store',
  ]);
  const leaf = codeMap(graph, { view: 'modules', path: 'src/model' }, false);
  assert.deepEqual(leaf.nodes.map(node => node.id), ['file:src/model/other.ts', 'file:src/model/parse.ts']);
});

test('symbol filtering and map redaction leave the immutable graph usable by an authorized query', () => {
  const graph = repository();
  const match = codeMap(graph, { view: 'symbols', query: 'PaRsE' }, false);
  assert.deepEqual(match.nodes.map(node => node.id), ['s:parse']);
  assert.ok(!('signature' in match.nodes[0]) && !('doc' in match.nodes[0]));
  assert.deepEqual(codeMap(graph, { view: 'symbols', path: 'src/model/other.ts', query: 'parse' }, true).nodes, []);
  const exact = codeMap(graph, { view: 'symbols', symbol: 's:parse' }, true);
  assert.equal(exact.nodes[0].signature, 'parseItem(raw: string)');
  assert.equal(exact.nodes[0].doc, '解析订单条目。');
  assert.deepEqual(codeMap(graph, { view: 'calls', symbol: 'deleted' }, true).nodes, []);
});

test('directed expansion excludes siblings and impact follows reverse uses, not containment or callees', () => {
  const graph = repository();
  const calls = codeMap(graph, { view: 'calls', symbol: 's:parse', depth: 2 }, false);
  assert.equal(calls.root, 's:parse');
  assert.deepEqual(calls.nodes.map(node => node.id).sort(), ['s:launch', 's:parse', 's:run', 's:write']);
  const references = codeMap(graph, { view: 'references', symbol: 's:parse', depth: 1 }, false);
  assert.ok(references.edges.some(edge => edge.kind === 'references' && edge.source === 's:inspect' && edge.target === 's:parse'));
  assert.ok(!references.nodes.some(node => node.id === 's:launch'));
  const impact = codeMap(graph, { view: 'impact', symbol: 's:parse', depth: 2 }, false);
  assert.deepEqual(impact.nodes.map(node => node.id).sort(),
    ['file:main.ts', 'file:src/cli/run.ts', 's:inspect', 's:launch', 's:parse', 's:preview', 's:run']);
});

test('later graph pages reconnect to the root; parallel call sites cannot bypass the response limit', () => {
  const graph = repository();
  const input = { view: 'calls' as const, symbol: 's:parse', depth: 2, limit: 2 };
  const first = codeMap(graph, input, false);
  const second = codeMap(graph, { ...input, offset: first.nextOffset }, false);
  assert.deepEqual(second.edges.map(edge => [edge.source, edge.target]), [['s:run', 's:parse'], ['s:launch', 's:run']]);
  assert.deepEqual(second.nodes.map(node => node.id).sort(), ['s:launch', 's:parse', 's:run']);
  assert.equal(second.nextOffset, undefined);
  const manySites = Array.from({ length: 500 }, (_, i): CodeEdge =>
    ({ source: 's:run', target: 's:parse', line: i + 1, kind: 'calls', evidence: 'ast' }));
  const dense = codeMap({ ...graph, edges: manySites }, input, false);
  assert.ok(dense.truncated && dense.edges.length > 0 && dense.edges.length < manySites.length);
  assert.equal(dense.nextOffset, undefined);
});

test('quick accepts a filename, a declaration and a file position, not a missing identifier prefix', () => {
  const graph = repository();
  const file = explore(graph, { query: 'parse.ts' }, false);
  assert.match(file.text, /quick.*覆盖/);
  assert.match(file.text, /src\/model\/parse\.ts:1/);
  for (const query of ['parseItem(raw: string)', 'src/model/parse.ts:4', 'parseItem 的签名是什么？']) {
    const result = explore(graph, { query, mode: 'quick' }, true);
    assert.match(result.text, /src\/model\/parse\.ts:3.*symbol=s:parse/);
    assert.match(result.text, /parseItem\(raw: string\)/);
    assert.doesNotMatch(result.text, /s:run|s:write|body-only/);
  }
  const absent = explore(graph, { query: 'experimental', mode: 'quick' }, true);
  assert.equal(absent.outcome, 'miss');
  assert.match(absent.text, /本地 LSP/);
  assert.doesNotMatch(absent.text, /experimentalPreview/);
});

test('source permission gates metadata search as well as output, and excerpts require explicit opt-in', () => {
  const graph = repository();
  const denied = explore(graph, { query: 'parseItem', source: true }, false);
  assert.doesNotMatch(denied.text, /raw: string|订单|privateValue|body-only/);
  assert.equal(explore(graph, { query: '订单条目' }, false).outcome, 'miss');
  assert.match(explore(graph, { query: '订单条目' }, true).text, /s:parse/);
  const info = explore(graph, { query: 'parseItem' }, true);
  assert.match(info.text, /解析订单条目/);
  assert.doesNotMatch(info.text, /body-only/);
  const excerpt = explore(graph, { query: 'parseItem', source: true }, true);
  assert.match(excerpt.text, /4 \| .*body-only/);
  assert.doesNotMatch(excerpt.text, /6 \| \}/);
  const expanded = { query: 'parseItem', source: true, sourceLines: 40 };
  const body = explore(graph, expanded, true);
  assert.match(body.text, /6 \| \}/);
  assert.doesNotMatch(body.text, /outside-range/);
  assert.doesNotMatch(explore(graph, expanded, false).text, /源码片段|body-only/);
  assert.doesNotMatch(excerpt.text, /outside-range/);
});

test('Chinese and English questions give directed call sites, focus ids and evidence', () => {
  const graph = repository();
  const upstream = explore(graph, { query: '谁调用了 parseItem？', depth: 1 }, false);
  assert.match(upstream.text, /explore.*上游调用/);
  assert.match(upstream.text, /#1 parseItem .*symbol=s:parse/);
  assert.match(upstream.text, /#2 run src\/cli\/run\.ts:2 .*\n#2:L4 → #1 calls \[ast\]/);
  assert.doesNotMatch(upstream.text, /src\/store\/write\.ts|main\.ts|test\/check\.ts/);
  const downstream = explore(graph, { query: 'What does parseItem call?' }, false);
  assert.equal(downstream.outcome, 'hit');
  assert.match(downstream.text, /calls \[name\]/);
  assert.match(downstream.text, /write src\/store\/write\.ts:1/);
  assert.doesNotMatch(downstream.text, /src\/cli\/run\.ts/);
  const impact = explore(graph, { query: '修改这个函数影响哪些地方？', symbol: 's:parse' }, false);
  assert.match(impact.text, /experimentalPreview src2\/preview\.ts/);
  assert.doesNotMatch(impact.text, /src\/store\/write\.ts/);
});

test('chain queries obey the requested order, each waypoint, and the depth bound', () => {
  const graph = repository();
  const chain = explore(graph, { query: '从 launch 到 parseItem 的最短调用链' }, false);
  assert.equal(chain.outcome, 'hit');
  assert.match(chain.text, /最短调用链/);
  assert.match(chain.text, /run src\/cli\/run\.ts:2/);
  assert.doesNotMatch(chain.text, /other\.ts|write\.ts/);
  assert.equal(explore(graph, { query: 'parseItem -> launch' }, false).outcome, 'miss');
  assert.equal(explore(graph, { query: 'launch -> parseItem', depth: 1 }, false).outcome, 'miss');
  assert.equal(explore(graph, { query: 'launch -> missing -> parseItem' }, false).outcome, 'miss');
  const via = explore(graph, { query: 'launch -> other -> write', mode: 'explore' }, false);
  assert.match(via.text, /s:other/);
  assert.match(via.text, /s:write/);
  assert.doesNotMatch(via.text, /src\/model\/parse\.ts/);
});

test('an endpoint pin narrows the query without reordering or supplying a missing destination', () => {
  const graph = repository();
  const pinned = { symbol: 's:parse', query: 'launch -> parseItem' };
  assert.equal(explore(graph, pinned, false).outcome, 'hit');
  assert.equal(explore(graph, { ...pinned, query: 'launch -> missing' }, false).outcome, 'miss');
  const scoped = explore(graph, { query: 'parseItem parse.ts' }, false);
  assert.equal(scoped.outcome, 'hit');
  assert.match(scoped.text, /#1 parseItem .*symbol=s:parse/);
});

test('name-only paths remain navigation candidates, not confirmed chains', () => {
  const graph = repository();
  const candidate = explore(graph, { query: 'parseItem write', mode: 'explore' }, false);
  assert.equal(candidate.outcome, 'unconfirmed');
  assert.match(candidate.text, /候选.*未确认/);
  assert.match(candidate.text, /calls \[name\]/);
  const supported = explore(graph, { query: 'run write', depth: 2 }, false);
  assert.equal(supported.outcome, 'hit');
  assert.match(supported.text, /symbol=s:write/);
  assert.match(supported.text, /other src\/model\/other\.ts/);
  assert.doesNotMatch(supported.text, /calls \[name\]/);
});

test('precise requires matching SCIP edges, not just a SCIP definition or a shorter name-based route', () => {
  const graph = repository();
  const input = { query: 'who calls parseItem?', mode: 'precise' as const };
  assert.equal(explore(graph, { query: 'parseItem', mode: 'precise' }, false).outcome, 'hit');
  const uncertain = explore(graph, input, false);
  assert.equal(uncertain.outcome, 'unconfirmed');
  assert.match(uncertain.text, /未确认.*本地 LSP/);
  assert.doesNotMatch(uncertain.text, /s:run/);
  const compiled: GraphView = { ...graph, edges: [...graph.edges,
    { source: 's:run', target: 's:parse', kind: 'calls', line: 4, evidence: 'scip' },
    { source: 's:launch', target: 's:parse', kind: 'calls', line: 2, evidence: 'name' },
  ] };
  const preferred = explore(compiled, { query: 'launch -> parseItem' }, false);
  assert.equal(preferred.outcome, 'hit');
  assert.match(preferred.text, /src\/cli\/run\.ts/);
  assert.doesNotMatch(preferred.text, /calls \[name\]/);
  const verified = explore(compiled, { query: 'launch -> parseItem', mode: 'precise', workspace: 'w' }, false);
  assert.equal(verified.outcome, 'hit');
  assert.equal(verified.workspace, 'w');
  assert.match(verified.text, /s:run/);
  assert.doesNotMatch(verified.text, /calls \[(name|ast)\]/);
  const stale = explore(compiled, { ...input, revision: 'b'.repeat(40), source: true }, true);
  assert.equal(stale.outcome, 'unconfirmed');
  assert.doesNotMatch(stale.text, /body-only|s:run/);
});

test('the o200k budget includes the omission notice and treats repository tokenizer sentinels literally', () => {
  const graph = repository();
  const nodes = new Map(graph.nodes);
  nodes.set('s:parse', { ...nodes.get('s:parse')!, doc: '<|endoftext|> ' + '超长注释中混排函数名 parseItem。'.repeat(256) });
  const buckets = Map.groupBy(nodes.values(), node => node.path);
  for (const budget of [128, 512, 8192]) {
    const result = explore({ ...graph, nodes, fileNodes: path => buckets.get(path) ?? [] },
      { query: 'parseItem', budget, source: true }, true);
    assert.equal(result.truncated, true);
    assert.match(result.text, /symbol=s:parse/);
    assert.match(result.text, /已截断/);
    if (budget === 512) assert.match(result.text, /<\|endoftext\|>/);
    assert.equal(result.tokens, encode(result.text, { disallowedSpecial: new Set() }).length);
    assert.ok(result.tokens <= budget);
  }
});

function definition(path: string, name: string, line = 1, end = line): CodeSymbol {
  return { id: `def:${path}:${line}`, path, name, kind: 'function', line, end, evidence: 'ast' };
}

test('a feature question ranks joint context by file rather than connecting unrelated word matches', () => {
  const entry = definition('gui/tray_controller.py', 'notify_tray_health');
  const graph = repository([entry, definition('tests/test_tray.py', 'tray'), definition('tests/test_sandbox.py', 'health'),
    definition('jobs/worker.py', 'notify')]);
  for (const query of ['通达信 托盘健康度 tray health notify keepalive', 'how does tray health notification work?',
    'how does tray health notify work']) {
    const result = explore(graph, { query, mode: 'explore', source: true, sourceLines: 8 }, true);
    assert.equal(result.outcome, 'hit', query);
    assert.match(result.text, /主题定位/);
    assert.match(result.text, /#1 notify_tray_health gui\/tray_controller\.py:1/);
    assert.match(result.text, /1 \| def notify_tray_health/);
    assert.doesNotMatch(result.text, /最短| → #|1 \| def (?:tray|health|notify)\(/);
  }
  const weak = explore(graph, { query: 'how does notification trayless healthiness work?' }, true);
  assert.notEqual(weak.outcome, 'hit');
  const single = explore(graph, { query: 'how does unrelated controller work?', source: true }, true);
  assert.equal(single.outcome, 'unconfirmed');
  assert.match(single.text, /候选入口/);
  assert.doesNotMatch(single.text, /源码片段/);
  assert.equal(explore(graph, { query: 'tray health notify' }, true).outcome, 'miss');
  assert.equal(explore(graph, { query: 'how does tray health notify work?', mode: 'precise' }, true).outcome, 'unconfirmed');
});

test('topic corroboration requires independent implementation evidence, not fragments, paths or repeated words', () => {
  const handler = definition('revision/snapshot.py', 'check');
  const imported = { ...definition('data/broker.py', 'audit.archive.snapshot'), kind: 'import' };
  const graph = repository([handler, imported, definition('history/analysis.py', 'audit_archive'),
    definition('orders/view.py', 'order_id_display'), definition('job/time.py', 'updateInvoice')]);
  for (const query of ['how does revision snapshot check work?', 'how does audit.snapshot.history work?',
    'how does order_id id work?', 'how does date voice work?', 'how does audit_feed archive_job work?',
    'how does data broker snapshot archive work?']) {
    const result = explore(graph, { query, source: true }, true);
    assert.notEqual(result.outcome, 'hit', query);
    assert.doesNotMatch(result.text, /源码片段| → #/);
  }
  for (const query of [imported.name, 'check', 'how does updateInvoice during billing work?']) {
    const result = explore(graph, { query, source: true }, true);
    assert.equal(result.outcome, 'hit', query);
    assert.match(result.text, /源码片段/);
  }
});

test('only a relevant, located, supported call joins two weak implementation matches', () => {
  const caller = definition('service.ts', 'submit', 1, 3), callee = definition('packet.ts', 'packet');
  const base = repository([caller, callee], new Map([
    [caller.path, 'function submit() {\n  return packet();\n}'], [callee.path, 'function packet() { return 42; }'],
  ]));
  const input = { query: 'how does submit packet work?', source: true, sourceLines: 3 };
  const call: CodeEdge = { source: caller.id, target: callee.id, kind: 'calls', line: 2, evidence: 'ast' };
  const noise: CodeEdge = { ...call, target: 's:write', evidence: 'scip' };
  for (const edge of [{ ...call, kind: 'references' }, { ...call, line: 4 }, { ...call, line: undefined },
    { ...call, evidence: 'name' as const }]) {
    const result = explore({ ...base, edges: [noise, edge] }, input, true);
    assert.equal(result.outcome, 'unconfirmed', result.text);
    assert.doesNotMatch(result.text, / → #|源码片段/);
  }
  const graph = { ...base, edges: [noise, call] };
  const result = explore(graph, input, true);
  assert.equal(result.outcome, 'hit', result.text);
  assert.match(result.text, /#1:L2 → #2 calls \[ast\]/);
  assert.match(result.text, /2 \| .*return packet/);
  assert.match(result.text, /1 \| .*return 42/);
  assert.doesNotMatch(result.text, /write|最短/);
  assert.doesNotMatch(explore(graph, { ...input, mode: 'quick' }, true).text, / → #/);
  const denied = explore({ ...graph, source() { throw new Error('unauthorized source read'); } }, input, false);
  assert.match(denied.text, /#1:L2 → #2 calls \[ast\]/);
  assert.doesNotMatch(denied.text, /源码片段|return 42/);
  for (const budget of [128, 256]) {
    const tight = explore(graph, { ...input, budget }, true);
    assert.ok(tight.tokens <= budget);
    assert.equal(tight.tokens, encode(tight.text).length);
    if (tight.outcome === 'hit') assert.match(tight.text, /#1:L2 → #2 calls \[ast\]/);
  }
});

test('a compound argument and independent concept can locate one caller beyond a weak topic seed', () => {
  const seed = definition('billing_ops/policy.ts', 'reviewLog');
  const entry = definition('billing_ops/process.ts', 'dispatch', 1, 5);
  const target = definition('billing_ops/check.ts', 'unchanged');
  const check: CodeEdge = { source: entry.id, target: seed.id, kind: 'calls', line: 2, evidence: 'ast' };
  const proof: CodeEdge = { ...check, target: target.id, line: 4 };
  function fixture(line: string, edges = [check, proof]) {
    const base = repository([seed, entry, target], new Map([
      [seed.path, 'function reviewLog() {}'], [target.path, 'function unchanged(x, batch) { return x === batch; }'],
      [entry.path, `function dispatch(batch) {\n  reviewLog();\n  const x = 0;\n  ${line}\n}`],
    ]));
    const opened = new Set<string>();
    const graph = { ...base, edges, source(path: string) {
      assert.ok(!opened.has(path), `reopened ${path}`);
      opened.add(path);
      return base.source(path);
    } };
    return { graph, opened };
  }
  const query = (name: string) => `How does billing_ops verify log before processing a batch for ${name}?`;
  const input = { query: query('tax_ledger'), source: true, sourceLines: 3 };
  for (const name of ['tax_ledger', 'taxLedger']) {
    const { graph, opened } = fixture(`return unchanged(${name}, batch);`);
    const result = explore(graph, { ...input, query: query(name) }, true);
    assert.equal(result.outcome, 'hit', result.text);
    assert.match(result.text, /标识符.*调用点.*不代表已确认行为/);
    assert.match(result.text, /#1 dispatch .*:1 function/);
    assert.match(result.text, /#1:L4 → #2 calls \[ast\]/);
    assert.ok(result.text.includes(`4 |   return unchanged(${name}, batch);`));
    assert.match(result.text, /return x === batch/);
    assert.deepEqual(opened, new Set([entry.path, target.path]));
  }
  const line = 'return unchanged(tax_ledger, batch);';
  for (const [request, permitted] of [[input, false], [{ ...input, source: false }, true],
    [{ ...input, mode: 'quick' }, true], [{ ...input, mode: 'precise' }, true],
    [{ ...input, query: 'How does log processing handle a batch?' }, true]] as const) {
    const { graph, opened } = fixture(line);
    assert.notEqual(explore(graph, request, permitted).outcome, 'hit');
    assert.equal(opened.size, 0);
  }
  for (const { graph } of [
    fixture('return unchanged(tax_ledger_extra, batch);'),
    fixture('return unchanged(tax, ledger, batch);'),
    fixture('return unchanged(tax_ledger, x);'),
    fixture('return unchanged(x, batch); // tax_ledger'),
    fixture('return unchanged(x, batch); /* tax_ledger */'),
    fixture(line, [{ ...check, evidence: 'name' }, proof]),
    fixture(line, [check, { ...proof, evidence: 'name' }]),
    fixture(line, [check, proof, { ...proof, target: seed.id }]),
  ]) {
    const result = explore(graph, input, true);
    assert.equal(result.outcome, 'unconfirmed', result.text);
    assert.doesNotMatch(result.text, /源码片段| → #/);
  }
});

test('ranking ties, path preference, metadata permissions and bounded topic results', () => {
  const candidates = ['src/route.py', 'tests/route.py', 'job/route.spec.ts', 'sandbox/test_route.py']
    .map(path => definition(path, 'sendAlarmMessage'));
  const graph = repository(candidates);
  const business = explore(graph, { query: 'how does alarm message work?' }, false);
  assert.equal(business.outcome, 'hit');
  assert.match(business.text, /#1 sendAlarmMessage src\/route\.py/);
  assert.equal(business.truncated, true);
  assert.equal(business.text.match(/#\d+ sendAlarmMessage/g)?.length, 3);
  const source = explore(graph, { query: 'how does alarm message work?', source: true }, true);
  assert.match(source.text, /#1 源码片段（完整）/);
  assert.match(source.text, /候选.*已截断/);
  assert.doesNotMatch(source.text, /#[23] 源码片段/);
  for (const query of ['how does alarm message test work?', '测试 alarm message']) {
    const result = explore(graph, { query, source: true }, true);
    assert.match(result.text, /#1 sendAlarmMessage (?:tests|sandbox|job)\//);
  }
  for (const other of [definition('src/route.py', 'sendAlarmMessageAgain', 2), definition('src/also.py', 'sendAlarmMessage')]) {
    const tied = explore(repository([candidates[0], other]), { query: 'how does alarm message work?', source: true }, true);
    assert.equal(tied.outcome, 'unconfirmed');
    assert.match(tied.text, /候选入口/);
    assert.doesNotMatch(tied.text, /源码片段/);
  }
  const hidden = repository([{ ...definition('src/hidden.py', 'hidden'),
    get doc(): string { throw new Error('unauthorized doc read'); },
    get signature(): string { throw new Error('unauthorized signature read'); } }]);
  assert.equal(explore(hidden, { query: '订单条目' }, false).outcome, 'miss');
  const metadata = explore(repository(), { query: '订单条目', source: true }, true);
  assert.equal(metadata.outcome, 'unconfirmed');
  assert.doesNotMatch(metadata.text, /body-only/);
  const path = explore(graph, { query: 'how does sandbox route work?' }, false);
  assert.match(path.text, /#1 test_route\.py sandbox\/test_route\.py:1 file/);
});

test('literal relationship names and scoped positions do not generate accidental edges', () => {
  const graph = repository([definition('src/call.ts', 'call'), definition('src/impact.ts', 'impact')]);
  for (const query of ['call', 'impact', '`call`', '"impact"', './src/model/parse.ts:L4:2', 's:parse']) {
    const result = explore(graph, { query }, false);
    assert.equal(result.outcome, 'hit', query);
    assert.match(result.text, /quick.*定位/);
    assert.doesNotMatch(result.text, / → #/);
  }
  assert.equal(explore(graph, { query: 'parseItem', symbol: 'missing' }, false).outcome, 'miss');
  for (const query of ['between launch and parseItem', 'launch 和 parseItem 之间', 'from launch to parseItem', '`launch` \"parseItem\"']) {
    assert.match(explore(graph, { query }, false).text, /最短引用链/);
  }
  for (const query of ['launch -> -> parseItem', '-> parseItem', 'launch ->', 'launch -> run -> launch',
    'launch other -> parseItem', 'launch -> run -> missing', 'launch -> other write']) {
    const result = explore(graph, { query, source: true }, true);
    assert.equal(result.outcome, 'miss', query);
    assert.match(result.text, /端点/);
    assert.doesNotMatch(result.text, /最短| → #|源码片段/);
  }
  const failed = explore(graph, { query: 'launch -> run -> inspect' }, true);
  assert.equal(failed.outcome, 'miss');
  assert.match(failed.text, /2 至 3 .*未找到链路/);
  assert.doesNotMatch(failed.text, /最短| → #/);
});

test('a direct name, id or file position uses its own index without flattening the graph', () => {
  const graph = repository();
  const nodes = new Map(graph.nodes);
  nodes.values = () => { throw new Error('unexpected node scan'); };
  for (const query of ['s:parse', 'parseItem', 'parse.ts', 'src/model/parse.ts:4', 'parseItem in src/model/parse.ts', 'launch -> s:parse']) {
    assert.equal(explore({ ...graph, nodes }, { query }, false).outcome, 'hit', query);
  }
  const files = new Map(graph.files);
  let traversals = 0;
  files.keys = () => { traversals++; return graph.files.keys(); };
  explore({ ...graph, nodes, files }, { query: 'how does order parsing work?' }, true);
  assert.equal(traversals, 1);
});

test('source windows follow call sites, stay in definitions, merge overlaps and never open an unauthorized file', () => {
  const path = 'src/long.ts', caller = definition(path, 'send', 1, 31), target = definition(path, 'deliver', 28, 31);
  const body = ['function send() {', ...Array.from({ length: 26 }, (_, i) => `  // ${i + 2}`),
    '  function deliver() {', '    return 1;', '  } deliver();', '}', 'outside-range'].join('\n');
  const base = repository([caller, target], new Map([[path, body]]));
  let opens = 0;
  const graph: GraphView = {
    ...base, source(name) { opens++; return base.source(name); },
    edges: [{ source: caller.id, target: target.id, line: 30, kind: 'calls', evidence: 'ast' }],
  };
  for (const input of [
    { query: 'send', sourceLines: 40 }, { query: 'missing', source: true },
    { query: 'send -> nonexistent', source: true }, { query: 'send', revision: 'b'.repeat(40), source: true },
    { query: 'send -> deliver', mode: 'precise' as const, source: true },
  ]) assert.doesNotMatch(explore(graph, input, true).text, /源码片段/);
  assert.doesNotMatch(explore(graph, { query: 'send', source: true }, false).text, /源码片段/);
  assert.equal(opens, 0);
  const query = { query: 'send', source: true, sourceLines: 3 };
  const quick = explore(graph, { ...query, mode: 'quick', symbol: caller.id }, true);
  assert.match(quick.text, /1 \| function send/);
  assert.doesNotMatch(quick.text, /30 \|/);
  assert.equal(opens, 1);
  for (const name of ['send', 'send -> deliver', '谁调用了 deliver？']) {
    opens = 0;
    const result = explore(graph, { ...query, query: name, mode: 'explore' }, true);
    assert.equal(result.outcome, 'hit', name);
    assert.equal(opens, 1);
    assert.match(result.text, /#1、#2 源码片段/);
    assert.equal(result.text.match(/30 \|   } deliver\(\);/g)?.length, 1);
    assert.match(result.text, /28 \|   function deliver/);
    assert.match(result.text, /31 \| }/);
    assert.doesNotMatch(result.text, /outside-range|^1 \|/m);
  }
  const incoming: CodeEdge = { source: 's:launch', target: caller.id, line: 2, kind: 'calls', evidence: 'ast' };
  const tight = explore({ ...graph, edges: [incoming, ...graph.edges] },
    { ...query, mode: 'explore', depth: 1, sourceLines: 30, budget: 128 }, true);
  assert.match(tight.text, /#2:L2 → #1 calls/);
  assert.doesNotMatch(tight.text, /#1:L30 →/);
  assert.match(tight.text, /^1 \| function send/m);
  opens = 0;
  const wide = explore({ ...graph, edges: [incoming, ...graph.edges] },
    { ...query, mode: 'explore', depth: 1, budget: 512 }, true);
  assert.equal(opens, 2); // both windows in long.ts share one read; main.ts is the other
  assert.match(wide.text, /#1:L30 → #3 calls/);
  assert.match(wide.text, /30 \|   } deliver\(\);/);
  assert.doesNotMatch(wide.text, /^1 \| function send/m);
  const file = explore(graph, { query: `${path}:32`, source: true }, true);
  assert.match(file.text, /32 \| outside-range/);
  assert.doesNotMatch(file.text, /31 \|/);
  assert.match(explore({ ...graph, source: () => undefined }, query, true).text, /源码片段不可用/);
  const isolated = explore({ ...graph, edges: [] }, { ...query, mode: 'explore' }, true);
  assert.equal(isolated.outcome, 'miss');
  assert.match(isolated.text, /1 \| function send/);
});

test('budgets never present a partial chain as proof or reference an omitted location', () => {
  const long = '目录中很长的路径'.repeat(26);
  const nodes = Array.from({ length: 5 }, (_, i) => ({
    ...definition(`${long}/${i}.ts`, `stage${i}`), id: `node${i}${'副本用于展示很长的标识符'.repeat(6)}`,
    doc: '长注释'.repeat(1000),
  }));
  const graph = repository(nodes);
  const chain = { ...graph, edges: nodes.slice(1).map((node, i): CodeEdge =>
    ({ source: nodes[i].id, target: node.id, line: 1, kind: 'calls', evidence: 'ast' })) };
  for (const budget of [128, 512, 8192]) {
    const result = explore(chain, { query: 'stage0 -> stage4', source: true, budget }, true);
    assert.equal(result.tokens, encode(result.text, { disallowedSpecial: new Set() }).length);
    assert.ok(result.tokens <= budget);
    assert.ok(result.text.isWellFormed());
    assert.equal(result.truncated, true);
    assert.match(result.text, /已截断/);
    const locations = new Set([...result.text.matchAll(/^#(\d+) (?!→|源码|签名|注释)/gm)].map(m => m[1]));
    for (const [, id] of result.text.matchAll(/#(\d+)/g)) assert.ok(locations.has(id), result.text);
    for (const [, id] of result.text.matchAll(/symbol=(\S+)/g)) assert.ok(chain.nodes.has(id));
    if (budget === 128) assert.equal(result.outcome, 'unconfirmed');
    if (budget === 8192) assert.equal(result.outcome, 'hit');
    if (result.outcome === 'hit') {
      assert.match(result.text, /最短引用链/);
      assert.equal(result.text.match(/calls \[ast\]/g)?.length, 4);
    } else assert.doesNotMatch(result.text, /最短| → #/);
  }
  const neighbor = explore(chain, { query: 'stage0', mode: 'explore', budget: 128 }, false);
  assert.equal(neighbor.outcome, 'unconfirmed');
  assert.doesNotMatch(neighbor.text, / → #/);
  const impossible = repository([{ ...nodes[0], id: '无法放入'.repeat(60) }]);
  const answer = explore(impossible, { query: 'stage0', budget: 128 }, false);
  assert.equal(answer.outcome, 'unconfirmed');
  assert.doesNotMatch(answer.text, /symbol=/);
  assert.match(answer.text, /已截断/);
});

test('authorized excerpts outrank redundant signatures and oversized optional records', () => {
  const graph = repository();
  const focus = explore(graph, { query: 'parseItem', mode: 'precise', source: true, budget: 128 }, true);
  assert.equal(focus.outcome, 'hit');
  assert.match(focus.text, /3 \| export function parseItem/);
  assert.doesNotMatch(focus.text, /签名/);
  const path = 'src/mixed.ts';
  const body = ['function startHere() {', '  ' + '噪声'.repeat(200), '  finishHere();', '}', 'function finishHere() {}'].join('\n');
  const first = definition(path, 'startHere', 1, 4), last = definition(path, 'finishHere', 5);
  const sources = repository([first, last], new Map([[path, body]]));
  let reads = 0;
  const result = explore({ ...sources, source(name) { reads++; return sources.source(name); },
    edges: [{ source: first.id, target: last.id, kind: 'calls', line: 3, evidence: 'ast' }] },
  { query: 'startHere -> finishHere', source: true, sourceLines: 3, budget: 128 }, true);
  assert.equal(reads, 1);
  assert.equal(result.truncated, true);
  assert.equal(result.outcome, 'hit');
  assert.match(result.text, /3 \|   finishHere\(\);/);
  assert.match(result.text, /5 \| function finishHere/);
  assert.doesNotMatch(result.text, /噪声/);
});

test('natural questions honor complete IDs, coordinate constraints and empty directional slots', () => {
  const graph = repository();
  for (const query of ['where is parseItem in src/model/other.ts:500?', 'where is parseItem in src/model/other.ts:1?',
    'where is parseItem in src/model/parse.ts:1?', 'where is parseItem in src/model/parse.ts:500?']) {
    const result = explore(graph, { query, source: true }, true);
    assert.equal(result.outcome, 'miss', query);
    assert.doesNotMatch(result.text, /主题定位|源码片段/);
  }
  const valid = explore(graph, { query: 'where is parseItem in src/model/parse.ts:4?' }, false);
  assert.equal(valid.outcome, 'hit');
  assert.match(valid.text, /#1 parseItem src\/model\/parse\.ts:3 /);
  for (const [query, id] of [['how does src/cli/run.ts work?', 'file:src/cli/run.ts'], ['explain s:parse', 's:parse']]) {
    const result = explore(graph, { query, source: true }, true);
    assert.equal(result.outcome, 'hit', query);
    assert.ok(result.text.includes(`symbol=${id}`));
    assert.match(result.text, /源码片段/);
    assert.doesNotMatch(result.text, /主题定位/);
  }
  for (const query of ['from launch to to parseItem', 'between launch and and parseItem']) {
    const result = explore(graph, { query }, false);
    assert.equal(result.outcome, 'miss', query);
    assert.match(result.text, /第 2 个端点/);
    assert.doesNotMatch(result.text, / → #/);
  }
  const exact = explore(graph, { query: 'launch -> run -> inspect', mode: 'precise' }, false);
  assert.equal(exact.outcome, 'unconfirmed');
  assert.match(exact.text, /2 至 3 .*未找到链路.*SCIP.*本地 LSP/);
});

test('missing indexed paths are distinct from failed line and symbol constraints', () => {
  const graph = repository();
  for (const query of ['lab/runs/A/events.inc:735', 'pack.py', 'launch -> missing.py:5']) {
    const result = explore(graph, { query, source: true }, true);
    assert.equal(result.outcome, 'miss', query);
    assert.match(result.text, /所选版本未覆盖.*路径.*本地.*无需重试/);
    assert.doesNotMatch(result.text, /gitignore|上传|源码片段| → #/i);
  }
  for (const query of ['parse.ts:900', 'where is run in src/model/parse.ts?', 'launch -> src/cli/run.ts:999']) {
    const result = explore(graph, { query, source: true }, true);
    assert.equal(result.outcome, 'miss', query);
    assert.match(result.text, /路径已收录.*符号或行号.*本地/);
    assert.doesNotMatch(result.text, /未覆盖|源码片段| → #/);
  }
  assert.equal(explore(graph, { query: 'Controller.parseItem' }, false).outcome, 'hit');
  for (const query of ['Controller.nonexistent', 'local.sh']) {
    const result = explore(graph, { query }, false);
    assert.equal(result.outcome, 'miss');
    assert.match(result.text, /限定名.*裸符号.*若指文件.*本地按路径/);
    assert.doesNotMatch(result.text, /无需重试/);
  }
});

test('a keyword inside the focus cannot turn a precise caller request into a reference query', () => {
  const focus: CodeSymbol = { ...definition('src/impact.ts', 'impact'), evidence: 'scip' };
  const graph = repository([focus]);
  const reference: CodeEdge = { source: 's:inspect', target: focus.id, kind: 'references', evidence: 'scip' };
  for (const query of ["Who calls 'impact'?", '谁调用了 `impact`？', 'Who calls src/impact.ts:1?']) {
    const request = { query, mode: 'precise' as const };
    const result = explore({ ...graph, edges: [reference] }, request, false);
    assert.equal(result.outcome, 'unconfirmed', query);
    assert.doesNotMatch(result.text, /references \[scip\]/);
    const confirmed = explore({ ...graph, edges: [{ ...reference, kind: 'calls' }] }, request, false);
    assert.equal(confirmed.outcome, 'hit', query);
    assert.match(confirmed.text, /calls \[scip\]/);
  }
});

test('path components do not set relationship filters, direction or compiler mode', () => {
  const focus = definition('packages/indexer/src/store/scip.ts', 'compileEvidence');
  const other = definition('src/impact/calls.ts', 'bar');
  const named = definition('src/之间.ts', 'between');
  const graph: GraphView = { ...repository([focus, other, named]), edges: [
    { source: focus.id, target: other.id, kind: 'references', evidence: 'ast' },
    { source: other.id, target: named.id, kind: 'calls', evidence: 'ast' },
  ] };
  const query = `${focus.name} in ${focus.path}`;
  const location = explore(graph, { query }, false);
  assert.equal(location.outcome, 'hit');
  assert.match(location.text, /quick.*定位/);
  const path = explore(graph, { query: `${focus.path}:1 -> ${other.path}:1` }, false);
  assert.equal(path.outcome, 'hit');
  assert.match(path.text, /explore.*最短引用链/);
  assert.match(path.text, /references \[ast\]/);
  const callers = explore(graph, { query: "Who calls 'between'?" }, false);
  assert.equal(callers.outcome, 'hit');
  assert.match(callers.text, /上游调用/);
  assert.match(callers.text, /#1 between src\/之间\.ts:1/);
  const exact = explore(graph, { query: `exact definition of ${query}` }, false);
  assert.equal(exact.outcome, 'unconfirmed');
  assert.match(exact.text, /precise.*SCIP/);
});
