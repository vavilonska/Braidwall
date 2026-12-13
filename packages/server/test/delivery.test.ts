import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fixture } from './fixture.ts';
import { boardSchema, type Project } from '@braidwall/shared';
import { seed } from '../src/seed.ts';
import { transaction } from '../src/core.ts';

test('public agent kit checksums match served artifacts and TV is a local no-store page', async t => {
  const f = await fixture();
  t.after(f.close);
  const get = (path: string) => fetch(f.origin + path);
  const checks = await get('/agent-kit/SHA256SUMS');
  const entries = (await checks.text()).trim().split('\n').map(line => line.split('  '));
  assert.deepEqual(entries.map(([, file]) => file).sort(), ['SKILL.md', 'braidwall.mjs']);
  for (const [hash, file] of entries) {
    const response = await get('/agent-kit/' + file);
    assert.ok(response.ok);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'), hash);
    const source = file === 'SKILL.md' ? 'skills/braidwall/SKILL.md' : 'packages/cli/dist/braidwall.mjs';
    assert.ok(readFileSync(source).equals(bytes), `${file} download differs from release`);
  }
  assert.equal((await get('/agent-kit/index.mjs')).status, 404);
  const page = await get('/tv');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  const scripts = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)];
  assert.ok(scripts.length > 0);
  for (const [, src] of scripts) {
    assert.match(src, /^\/assets\//);
    assert.ok((await get(src)).ok);
  }
});

test('repeated opt-in seed preserves identities and run generations on both boards', async t => {
  const f = await fixture({ seed: true, open: true });
  t.after(f.close);
  const projects = await (await f.request('/projects')).json() as Project[];
  assert.equal(projects.length, 2);
  async function readBoards() {
    return Promise.all(projects.map(async p => {
      const { serverTime, ...board } = boardSchema.parse(await (await f.request(`/projects/${p.id}/board`)).json());
      assert.ok(board.nodes.some(n => n.parents.length));
      assert.ok(board.now.some(n => n.actors.length > 1));
      return board;
    }));
  }
  const before = await readBoards();
  transaction(f.db, () => seed(f.db));
  assert.deepEqual(await readBoards(), before);
});
