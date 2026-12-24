import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CodeAnswer, CodeStatus, SyncPlan, SyncResult } from '@braidwall/shared';
import { loadConfig } from '../src/config.ts';
import { createIndexer } from '../src/service.ts';
import { GraphStore } from '../src/store.ts';
import { Uploads } from '../src/sync.ts';

const hash = (content: string) => createHash('sha256').update(content).digest('hex');
const main = 'export function localOnly() { return 12; }';
const other = 'export function experimental() { return 42; }';
const path = 'src/a.ts';

test('an explicit empty repository list starts without granting access or inventing a binding', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-unbound-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, 'repositories.json');
  writeFileSync(config, '{}');
  assert.throws(() => loadConfig(config));
  writeFileSync(config, '{"repositories":[]}');
  const key = randomBytes(32).toString('hex');
  const indexer = createIndexer(loadConfig(config), root, key);
  try {
    const url = '/projects/unbound/status';
    assert.equal((await indexer.app.request(url, { method: 'POST' })).status, 401);
    const response = await indexer.app.request(url, {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ actorId:'reader', source:false, input:{} }),
    });
    assert.equal(response.status, 404);
  } finally {
    await indexer.close();
  }
});

test('restart repairs cached Python references on unchanged local revisions without replacing identities or history', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-python-edition-'));
  const dir = join(root, hash('demo\0notes'), 'graph');
  const key = randomBytes(32).toString('hex');
  const open = () => createIndexer({ repositories: [{ projectId:'demo', repositoryId:'notes', repository:'Notes', provider:'local' }],
    pollSeconds:300, workspaceTtlSeconds:300 }, root, key);
  const store = new GraphStore(dir);
  const a = hash('a'), b = hash('b');
  const first = await store.index(a, new Map([
    ['pkg/entry.py', 'from . import methods\nhandlers = [methods.run]\n'],
    ['pkg/methods.py', 'def run():\n    return 42\n'],
  ]));
  const symbol = first.byName.get('run')![0].id;
  const latest = await store.index(b, new Map([['tick.ts', main]]));
  store.close();
  // Emulate the old extraction that had no Python function-object sites.
  const db = new DatabaseSync(join(dir, 'graph.sqlite'));
  db.exec(`PRAGMA user_version=0; UPDATE files SET analysis=json_set(analysis,'$.refs',json('[]')) WHERE path='pkg/entry.py'`);
  db.close();
  let site = open();
  t.after(async () => { await site.close(); rmSync(root, { recursive:true, force:true }); });
  const explore = async (revision: string) => {
    await site.whenIdle();
    const response = await site.app.request('/projects/demo/explore', {
      method:'POST', headers:{ Authorization:`Bearer ${key}`, 'Content-Type':'application/json' },
      body:JSON.stringify({ actorId:'reader', repositoryId:'notes', source:true,
        input:{ revision, mode:'explore', query:'pkg/entry.py:2 -> pkg/methods.py:1', depth:1 } }),
    });
    assert.equal(response.status, 200);
    const answer = await response.json() as CodeAnswer;
    assert.equal(answer.revision, revision);
    assert.equal(answer.outcome, 'hit', answer.text);
    assert.ok(answer.text.includes(`symbol=${symbol}`));
    assert.match(answer.text, /:L2 → #2 references \[ast\]/);
  };
  await explore(a);
  await explore(b);
  await site.close();
  const reopened = new GraphStore(dir);
  const edition = reopened.current()!;
  assert.ok(edition.indexedAt > latest.indexedAt);
  assert.equal(edition.source('tick.ts'), main);
  assert.deepEqual(reopened.versions().map(v => v.revision), [b, a]);
  reopened.close();
  site = open();
  await explore(a);
  await site.close();
  const again = new GraphStore(dir);
  assert.equal(again.current()?.indexedAt, edition.indexedAt);
  again.close();
});

test('only a complete owner-bound upload advances the tree; overlays cannot overwrite each other or survive a new base', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-uploads-'));
  const key = randomBytes(32).toString('hex');
  const indexer = createIndexer({ repositories: [{projectId: 'alpha', repositoryId: 'notes', repository: 'Notes', provider: 'local'}],
    pollSeconds: 300, workspaceTtlSeconds: 300 }, root, key);
  t.after(async () => { await indexer.close(); rmSync(root, { recursive: true, force: true }); });
  async function call<T>(action: string, input: object, actorId = 'alice', expected = 200) {
    const res = await indexer.app.request(`/projects/alpha/${action}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ actorId, repositoryId: 'notes', source: false, input }),
    });
    assert.equal(res.status, expected, `${action} ${res.status}`);
    return await res.json() as T;
  }
  const status = () => call<CodeStatus>('status', {});
  const plan = (content: string, base?: string, workspace?: string) => call<SyncPlan>('sync', {
    action: 'plan', repositoryId: 'notes', base, workspace, files: [{ path, hash: hash(content) }],
  });
  const send = (ticket: string, content: string, expected = 200) => call('sync', { action: 'upload', ticket, files: [{ path, content }] }, 'alice', expected);
  const finish = (ticket: string, expected = 200, actor = 'alice') => call<SyncResult>('sync', { action: 'finish', ticket }, actor, expected);
  assert.equal((await indexer.app.request('/projects/alpha/status', { method: 'POST' })).status, 401);
  assert.equal((await status()).state, 'empty');
  for (const name of ['../a.ts', 'd/../../a.ts', '.env.ts', '.git/config.ts', 'nested\\other.ts', 'secrets.ts', 'id_ed25519']) {
    await call('sync', {action:'plan', repositoryId:'notes', files:[{path:name, hash:hash(main)}]}, 'alice', 400);
  }
  const initial = await plan(main);
  await finish(initial.ticket, 409);
  await send(initial.ticket, other, 400);
  assert.equal((await status()).state, 'empty');
  await send(initial.ticket, main);
  await finish(initial.ticket, 409, 'bob');
  const { revision } = await finish(initial.ticket);
  assert.equal((await status()).files, 1);
  const noCaller = await call<CodeAnswer>('explore', { query:'谁调用了 localOnly？' });
  assert.equal(noCaller.outcome, 'miss');
  assert.match(noCaller.text, /索引内无匹配关系.*本地 LSP/);
  assert.match(noCaller.text, /localOnly src\/a\.ts:1/);
  let { stats } = await status();
  assert.equal(stats.fallbacks, 1);
  assert.equal(stats.reportedFallbacks, 0);
  assert.ok(noCaller.receipt);
  const followUp = { query:'localOnly', fallbackFor:noCaller.receipt };
  assert.equal((await call<CodeAnswer>('explore', followUp, 'bob')).outcome, 'hit');
  assert.equal((await status()).stats.reportedFallbacks, 0);
  await call('explore', { ...followUp, source:true }, 'alice', 403);
  assert.equal((await status()).stats.reportedFallbacks, 0);
  assert.equal((await call<CodeAnswer>('explore', followUp)).outcome, 'hit');
  assert.equal((await status()).stats.reportedFallbacks, 1);
  await call('explore', followUp);
  stats = (await status()).stats;
  assert.equal(stats.fallbacks, 1);
  assert.equal(stats.reportedFallbacks, 1);
  assert.equal(stats.hits, 3);
  const unchanged = await plan(main, revision);
  assert.deepEqual(unchanged.needed, []);
  assert.equal((await finish(unchanged.ticket)).revision, revision);
  const branch = await plan(other, revision, 'edit');
  const concurrent = await plan(other, revision, 'edit');
  await send(branch.ticket, other);
  await send(concurrent.ticket, other);
  await finish(branch.ticket);
  await finish(concurrent.ticket, 409);
  const again = await plan(other, revision, 'edit');
  assert.deepEqual(again.needed, []);
  await finish(again.ticket);
  assert.equal((await call<CodeAnswer>('explore', {query: 'experimental', workspace:'edit'})).outcome, 'hit');
  assert.equal((await call<CodeAnswer>('explore', {query: 'experimental'})).outcome, 'miss');
  await call('explore', {query: 'experimental', workspace:'edit'}, 'bob', 409);
  const pending = await plan(main, revision, 'next');
  const change = await plan(other, revision);
  await send(change.ticket, other);
  const second = await finish(change.ticket);
  assert.notEqual(second.revision, revision);
  await finish(pending.ticket, 409);
  await call('status', {workspace:'edit'}, 'alice', 409);
  const beforeHistory = (await status()).stats;
  const historical = await call<CodeAnswer>('explore', { query:'localOnly', revision });
  assert.equal(historical.revision, revision);
  assert.equal(historical.outcome, 'hit');
  assert.equal(historical.stale, true);
  const afterHistory = (await status()).stats;
  assert.equal(afterHistory.fallbacks, beforeHistory.fallbacks + 1);
  assert.equal(afterHistory.reportedFallbacks, beforeHistory.reportedFallbacks);
  const empty = await call<SyncPlan>('sync', { action:'plan', repositoryId:'notes', base:second.revision, files:[] });
  await finish(empty.ticket);
  assert.equal((await status()).files, 0);
});

test('workspace TTL evicts both uncommitted symbols and pending source, not the shared index', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-expiry-'));
  const store = new GraphStore(root);
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const base = hash(main);
  await store.index(base, new Map([[path, main]]));
  const sessions = new Uploads(store, 60_000);
  const proposal = { action: 'plan' as const, repositoryId: 'demo', base, workspace: 'dev', files: [{path, hash:hash(other)}] };
  const published = sessions.plan('actor', proposal);
  sessions.upload('actor', {action:'upload',ticket:published.ticket,files:[{path,content:other}]});
  await sessions.finish('actor', published.ticket);
  const pending = sessions.plan('actor', proposal);
  assert.equal(sessions.workspace('actor', 'dev').graph.source(path), other);
  const mirror = { ...proposal, workspace: 'git', files: [], deleted: [] as string[] };
  const omitted = await sessions.finish('actor', sessions.plan('actor', mirror).ticket);
  assert.equal(sessions.workspace('actor', 'git').graph.source(path), main);
  const removed = await sessions.finish('actor', sessions.plan('actor', { ...mirror, deleted: [path] }).ticket);
  assert.equal(sessions.workspace('actor', 'git').graph.source(path), undefined);
  assert.notEqual(removed.workspaceRevision, omitted.workspaceRevision);
  assert.equal(store.current()?.source(path), main);
  sessions.expire(Date.now() + 11 * 60_000);
  assert.throws(() => sessions.workspace('actor', 'dev'), /expired/);
  await assert.rejects(sessions.finish('actor', pending.ticket), /not active/);
  assert.equal(store.current()?.source(path), main);
});
