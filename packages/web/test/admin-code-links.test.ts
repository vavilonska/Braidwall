import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CodeLink } from '@braidwall/shared';
import { codeFields, savedLinks } from '../src/admin/codeLinks.ts';

const node = { path: 'src/model.ts', revision: 'a'.repeat(40) };
const run = { path: 'src/view.ts', revision: 'b'.repeat(64), symbol: 'view' };

test('promotion previews NOW references and retains the target alternative, even when entity IDs coincide', () => {
  const links: CodeLink[] = [
    { target: 'node', id: 'same', refs: [node] },
    { target: 'run', id: 'same', refs: [run] },
  ];
  assert.deepEqual(savedLinks(links, 'same', 'same'), { initial: [run], replaced: [node] });
  assert.deepEqual(savedLinks(links, 'other', 'same').initial, [node]);
  assert.deepEqual(savedLinks(links, undefined, 'same').initial, [node]);
  assert.deepEqual(savedLinks(links, 'same').initial, [run]);
  assert.deepEqual(savedLinks(links).initial, []);
});

test('untouched links are omitted, while explicit changes pin the repository including when clearing', () => {
  const data = new FormData();
  data.set('summary', 'public');
  assert.deepEqual(codeFields(data), {});
  for (const ref of [node, run]) {
    data.append('codePath', ref.path);
    data.append('codeRevision', ref.revision);
    data.append('codeSymbol', 'symbol' in ref ? String(ref.symbol) : '');
  }
  assert.deepEqual(codeFields(data), {});
  data.set('codeRepositoryId', 'repo');
  assert.deepEqual(codeFields(data), { codeRepositoryId: 'repo', codeRefs: [node, run] });
  data.delete('codePath');
  data.delete('codeRevision');
  data.delete('codeSymbol');
  assert.deepEqual(codeFields(data), { codeRepositoryId: 'repo', codeRefs: [] });
});
