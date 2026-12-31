import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { explore } from '../src/query.ts';
import { GraphStore } from '../src/store.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'braidwall-endpoints-'));
  const store = new GraphStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return store;
}

test('explore keeps every requested position and symbol, including missing endpoints', async t => {
  const store = fixture(t);
  const graph = await store.index('base', new Map([
    ['tools/check.py', [
      'def parse_design(raw):',
      '    return raw',
      '',
      'def compare(raw):',
      '    return parse_design(raw)',
      '',
      'def main():',
      '    return compare("draft")',
    ].join('\n')],
    ['other.py', 'def other():\n    return 1'],
  ]));
  const start = 'tools/check.py:7', middle = 'tools/check.py:4', end = 'tools/check.py:1';
  for (const query of [`${start} ${end}`, `${start} -> ${end}`, `${start} parse_design`, 'main parse_design', '`main` "parse_design"']) {
    const shallow = explore(graph, { query, mode: 'explore', depth: 1 }, false);
    assert.equal(shallow.outcome, 'miss', query);
    assert.doesNotMatch(shallow.text, /calls \[/);
    const path = explore(graph, { query, mode: 'explore', depth: 2 }, false);
    assert.equal(path.outcome, 'hit', query);
    assert.match(path.text, /#1:L8 → #3 calls \[ast\]/);
    assert.match(path.text, /#3:L5 → #2 calls \[ast\]/);
  }
  const direct = explore(graph, { query: `tools/check.py:L4:2 → ${end}`, depth: 1 }, false);
  assert.equal(direct.outcome, 'hit');
  assert.match(direct.text, /#1:L5 → #2 calls \[ast\]/);
  assert.equal(explore(graph, { query: `${end} -> ${middle}` }, false).outcome, 'miss');
  assert.equal(explore(graph, { query: `${end} ${middle}` }, false).outcome, 'hit');
  assert.equal(explore(graph, { query: `parse_design <- ${middle}` }, false).outcome, 'hit');
  assert.equal(explore(graph, { query: `${start} ${middle} parse_design`, depth: 1 }, false).outcome, 'hit');

  for (const query of [
    'parse_design MissingDecoder', 'MissingDecoder parse_design', `${start} MissingDecoder`,
    `${start} missing.py:2`, `${start} other.py:500`, `${start} tools/check.py:500`,
    `${start} -> tools/check.py:500`, `${start} tools/check.py:0`, `${start} tools/check.py:8`,
    `${start} MissingDecoder ${end}`, `${start} -> MissingDecoder -> ${end}`, 'main -> -> parse_design',
    'main -> main', `main -> ${start} -> parse_design`, 'main compare compare parse_design',
  ]) {
    const missing = explore(graph, { query, mode: 'explore' }, false);
    assert.equal(missing.outcome, 'miss', query);
    assert.doesNotMatch(missing.text, / → #/);
  }
  const quick = explore(graph, { query: `${start} ${end}`, mode: 'quick' }, false);
  assert.equal(quick.outcome, 'hit');
  assert.match(quick.text, /#1 main tools\/check\.py:7/);
  assert.match(quick.text, /#2 parse_design tools\/check\.py:1/);
  assert.doesNotMatch(quick.text, / → #/);
  assert.equal(explore(graph, { query: `${start} other.py:500`, mode: 'quick' }, false).outcome, 'miss');
  assert.equal(explore(graph, { query: `main -> ${start}`, mode: 'quick' }, false).outcome, 'miss');
  const precise = explore(graph, { query: `${start} ${end}`, mode: 'precise' }, false);
  assert.equal(precise.outcome, 'unconfirmed');
  assert.doesNotMatch(precise.text, /calls \[/);

  const callers = explore(graph, { query: 'parse_design callers', depth: 1 }, false);
  assert.equal(callers.outcome, 'hit');
  assert.match(callers.text, /上游调用/);
  assert.match(callers.text, /#2:L5 → #1 calls \[ast\]/);
  const location = explore(graph, { query: 'parse_design in tools/check.py' }, false);
  assert.equal(location.outcome, 'hit');
  assert.match(location.text, /quick.*定位/);
});

test('file qualifiers and pins narrow a late homonym before the candidate limit', async t => {
  const paths = Array.from({ length: 12 }, (_, i) => `pkg${10 + i}/${i < 10 ? 'helper' : 'parse'}.py`);
  const target = 'pkg21/parse.py';
  const definition = 'def parse_design(raw):\n    return raw';
  const files = new Map<string, string>();
  for (const path of paths.slice(0, -1).reverse()) files.set(path, definition);
  files.set(target, `${definition}\n\ndef launch():\n    return parse_design("draft")`);
  const graph = await fixture(t).index('base', files);
  const pin = graph.byName.get('parse_design')?.find(({ id }) => graph.nodes.get(id)?.path === target);
  assert.ok(pin);

  const many = explore(graph, { query: 'parse_design', budget: 8192 }, false);
  assert.equal(many.outcome, 'unconfirmed');
  assert.equal(many.truncated, true);
  assert.deepEqual([...many.text.matchAll(/#\d+ parse_design (\S+):1 /g)].map(m => m[1]), paths.slice(0, 8));
  for (const query of ['parse.py:1', 'parse_design parse.py']) {
    const ambiguous = explore(graph, { query }, false);
    assert.equal(ambiguous.outcome, 'unconfirmed', query);
    assert.match(ambiguous.text, /pkg20\/parse\.py:1/);
    assert.match(ambiguous.text, /pkg21\/parse\.py:1/);
    assert.equal(ambiguous.truncated, false);
  }
  const callers = explore(graph, { query: '谁调用了 parse_design？' }, false);
  assert.equal(callers.outcome, 'unconfirmed');
  assert.doesNotMatch(callers.text, / → #/);
  for (const query of [`parse_design in ${target}`, `parse_design ${target}`, `${target}:1`]) {
    const exact = explore(graph, { query }, false);
    assert.equal(exact.outcome, 'hit', query);
    assert.equal(exact.truncated, false);
    assert.match(exact.text, /#1 parse_design pkg21\/parse\.py:1/);
    assert.ok(exact.text.includes(`symbol=${pin.id}`));
  }

  const query = 'launch -> parse_design';
  const unresolved = explore(graph, { query, budget: 8192, source: true }, true);
  assert.equal(unresolved.outcome, 'miss');
  assert.equal(unresolved.truncated, true);
  assert.match(unresolved.text, /launch pkg21\/parse\.py:4/);
  assert.doesNotMatch(unresolved.text, / → #|源码片段/);
  const pinned = explore(graph, { query, symbol: pin.id }, false);
  assert.equal(pinned.outcome, 'hit');
  assert.equal(pinned.truncated, false);
  assert.match(pinned.text, /#2 parse_design pkg21\/parse\.py:1/);
  assert.match(pinned.text, /#1:L5 → #2 calls \[ast\]/);
  for (const query of ['launch -> parse.py:1', 'parse_design -> launch']) {
    assert.equal(explore(graph, { query }, false).outcome, 'miss', query);
  }
  const conflict = explore(graph, { query: 'launch -> pkg20/parse.py:1', symbol: pin.id, mode: 'quick' }, false);
  assert.equal(conflict.outcome, 'miss');
});

test('an ambiguous arrow side is not a list of implicit waypoints, even when every hop exists', async t => {
  const names = ['tray', 'health', 'notify', 'focus', 'restore', 'finish', 'save', 'commit', 'flush'];
  const code = names.map((name, i) =>
    `def ${name}():\n    return ${names[i + 1] ? names[i + 1] + '()' : '1'}`).reverse().join('\n\n');
  const graph = await fixture(t).index('base', new Map([['flow.py', code]]));
  const path = explore(graph, { query: 'tray health notify focus restore', depth: 1 }, false);
  assert.equal(path.outcome, 'hit');
  const ambiguous = explore(graph, { query: 'tray health notify -> focus restore', budget: 8192 }, false);
  assert.equal(ambiguous.outcome, 'miss');
  assert.match(ambiguous.text, /tray flow\.py:/);
  assert.match(ambiguous.text, /restore flow\.py:/);
  assert.doesNotMatch(ambiguous.text, / → #/);
  const overflow = explore(graph, { query: names.join(' '), budget: 8192 }, false);
  assert.equal(overflow.outcome, 'miss');
  assert.equal(overflow.truncated, true);
  assert.doesNotMatch(overflow.text, / → #/);
});

test('two file paths are endpoints, not a file-qualified symbol', async t => {
  const graph = await fixture(t).index('base', new Map([
    ['src/index.ts', `export { value } from './value';`],
    ['src/value.ts', 'export const value = 1;'],
    ['src/调用.ts', `export { value } from './value';`],
    ['src/between.ts', 'export function bar() { return 1; }'],
  ]));
  for (const query of ['src/index.ts src/value.ts', 'src/index.ts -> src/value.ts', 'src/调用.ts -> src/value.ts',
    'src/调用.ts->src/value.ts', 'between src/调用.ts and src/value.ts']) {
    const result = explore(graph, { query }, false);
    assert.equal(result.outcome, 'hit', query);
    assert.match(result.text, /→ #2 imports \[ast\]/);
  }
  assert.equal(explore(graph, { query: 'src/value.ts -> src/index.ts' }, false).outcome, 'miss');
  const focus = explore(graph, { query: 'bar in src/between.ts' }, false);
  assert.equal(focus.outcome, 'hit');
  assert.match(focus.text, /quick.*定位/);
  assert.match(focus.text, /#1 bar src\/between\.ts:1/);
  assert.equal(explore(graph, { query: 'call path from src/调用.ts to src/value.ts' }, false).outcome, 'miss');
});

test('a behavior question returns the corroborating Python call site and guard, not imports or neighboring utilities', async t => {
  const graph = await fixture(t).index('base', new Map([
    ['ledger_shadow/source/_locked.py', [
      'import common.etf.signals',
      '',
      'def verify_locked_history(records):',
      '    if not records[-1].posted:',
      '        raise ValueError("not posted")',
      '',
      'def log_metrics(records):',
      '    print(len(records))',
      '',
      'def settle_new_day(records):',
      '    log_metrics(records)',
      '    prepared = records.copy()',
      '    verify_locked_history(prepared)',
      '    return prepared + [today()]',
    ].join('\n')],
    ['north_etf_feed/revision/helpers.py', 'def _new_path(): pass\n\ndef _held_before(): pass'],
  ]));
  const query = 'How does ledger_shadow verify locked history before settling a new day on north_etf_feed revision?';
  for (const mode of [undefined, 'explore'] as const) {
    const result = explore(graph, { query, mode, source: true, sourceLines: 3 }, true);
    assert.equal(result.outcome, 'hit', result.text);
    assert.match(result.text, /#1 verify_locked_history .*:3 function/);
    assert.match(result.text, /#2 settle_new_day .*:10 function/);
    assert.match(result.text, /#2:L13 → #1 calls \[ast\]/);
    assert.match(result.text, /#1 源码片段（完整）[\s\S]*5 \| .*raise ValueError/);
    assert.match(result.text, /#2 源码片段（局部）[\s\S]*13 \| .*verify_locked_history\(prepared\)\n14 \| .*return prepared/);
    assert.doesNotMatch(result.text, /common\.etf|log_metrics|_new_path|_held_before|最短/);
  }
  const precise = explore(graph, { query, mode: 'precise', source: true }, true);
  assert.equal(precise.outcome, 'unconfirmed');
  assert.match(precise.text, /SCIP/);
  assert.doesNotMatch(precise.text, /源码片段| → #/);
  assert.match(explore(graph, { query: 'verify verify_locked_history' }, false).text, /precise.*SCIP/);
});

test('a source-only selector points to its real Python invocation, not a comment on another call', async t => {
  const graph = await fixture(t).index('base', new Map([
    ['service_layer/dispatch.py', [
      'def open_log():',
      '    return []',
      '',
      'def same(label, slot):',
      '    return slot.label == label',
      '',
      'def apply(slot):',
      '    open_log()  # origin_tag slot',
      '    return same("origin_tag", slot)',
    ].join('\n')],
    ['tests/test_legacy.py', 'def test_log_processing_slot_check(): pass'],
    ['archive/service_layer_old/utils.py', 'def check_log_slot(): pass'],
    ['mirror/verify.py', 'def check_processing_log(): pass'],
    ['extra/batch.py', 'def process_slot_log(): pass'],
    ['another/route.py', 'def processing_slot(): pass'],
  ]));
  const query = 'How does service_layer check log before processing a slot for origin_tag?';
  const result = explore(graph, { query, source: true, sourceLines: 2 }, true);
  assert.equal(result.outcome, 'hit', result.text);
  assert.match(result.text, /#1 apply .*:7 function/);
  assert.match(result.text, /#2 same .*:4 function/);
  assert.match(result.text, /#1:L9 → #2 calls \[ast\]/);
  assert.match(result.text, /9 \| .*same\("origin_tag", slot\)/);
  assert.match(result.text, /5 \| .*slot\.label == label/);
  assert.doesNotMatch(result.text, /test_legacy|service_layer_old/);
  const named = explore(graph, { query: 'How does test_log_processing_slot_check work in service_layer?', mode: 'quick' }, true);
  assert.match(named.text, /#1 test_log_processing_slot_check tests\/test_legacy\.py/);
  const tests = explore(graph, { query: 'How does the service_layer test log processing slot check work?' }, true);
  assert.match(tests.text, /#1 test_log_processing_slot_check tests\/test_legacy\.py/);
  const weak = explore(graph, { query: 'How does service_layer track a log?' }, true);
  assert.equal(weak.outcome, 'unconfirmed');
  assert.doesNotMatch(weak.text, /源码片段/);
});

test('a class matching the whole question outranks a function matching one word and a same-name import', async t => {
  const graph = await fixture(t).index('base', new Map([
    ['client.ts', [
      'export class HttpError extends Error {',
      '  readonly status = 503;',
      '}',
      'export function http() { throw new HttpError(); }',
    ].join('\n')],
    ['consumer.ts', 'import { HttpError } from "./client.ts";'],
  ]));
  for (const mode of ['quick', 'explore'] as const) {
    const input = { query: 'How does the HTTP error class work?', mode, source: true };
    const result = explore(graph, input, true);
    assert.equal(result.outcome, 'hit', result.text);
    assert.match(result.text, /#1 HttpError client\.ts:1 class/);
    assert.match(result.text, /2 \| .*readonly status = 503/);
    assert.doesNotMatch(result.text, /import \{ HttpError \}/);
    assert.doesNotMatch(explore(graph, input, false).text, /源码片段|readonly status/);
  }
});
