import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { explore } from '../src/query.ts';
import { GraphStore } from '../src/store.ts';

test('explore keeps every requested position and symbol, including missing endpoints', async t => {
  const root = mkdtempSync(join(tmpdir(), 'braidwall-endpoints-'));
  const store = new GraphStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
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
  for (const query of [`${start} ${end}`, `${start} -> ${end}`, `${start} parse_design`, 'main parse_design']) {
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
