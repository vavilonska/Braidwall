import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaults, parseAppearance } from '../src/theme/preferences.ts';
import { patterns, projectPattern, variationFor } from '../src/theme/pattern.ts';

test('paper preferences default to white porcelain and tolerate inaccessible or malformed storage', () => {
  for (const raw of [null, 'null', '{', 'false', '[]', '{"grain":"100","dark":"false"}']) {
    assert.deepEqual(parseAppearance(raw), defaults);
  }
  assert.deepEqual(parseAppearance('{"dark":true,"ink":126,"grain":-13}'), { dark:true, ink:100, grain:0 });
  assert.deepEqual(parseAppearance('{"ink":7.7}'), { ...defaults, ink:8 });
  assert.deepEqual(parseAppearance(JSON.stringify(defaults)), defaults);
});

test('automatic project art stays stable, with all eight choices available for each project ID', () => {
  assert.equal(projectPattern('atlas').motif, '归帆');
  assert.equal(projectPattern('beacon').motif, '梅雀');
  assert.equal(new Set(patterns).size, 8);
  for (const id of ['atlas', 'beacon', 'a:new-id_1', 'X'.repeat(160)]) {
    const automatic = projectPattern(id);
    for (const motif of patterns) {
      const variation = variationFor(id, motif);
      assert.equal(projectPattern(id, variation).motif, motif);
      assert.ok(variation >= 0 && variation < patterns.length);
    }
    assert.deepEqual(projectPattern(id, variationFor(id, null)), automatic);
    assert.deepEqual(projectPattern(id, variationFor(id, automatic.motif)), automatic);
  }
});
