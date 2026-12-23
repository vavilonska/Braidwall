import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { encode } from 'gpt-tokenizer/encoding/o200k_base';
import type { CodeEdge, CodeSymbol } from '@braidwall/shared';
import type { GraphView } from '../src/model.ts';
import { codeMap, explore } from '../src/query.ts';

function repository(): GraphView {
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
  return {
    revision: 'a'.repeat(40), indexedAt: 1, nodes, edges,
    byName: Map.groupBy(nodes.values(), node => node.name),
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
  for (const budget of [128, 512]) {
    const result = explore({ ...graph, nodes }, { query: 'parseItem', budget, source: true }, true);
    assert.equal(result.truncated, true);
    assert.match(result.text, /symbol=s:parse/);
    assert.match(result.text, /已截断/);
    if (budget === 512) assert.match(result.text, /<\|endoftext\|>/);
    assert.equal(result.tokens, encode(result.text, { disallowedSpecial: new Set() }).length);
    assert.ok(result.tokens <= budget);
  }
});
