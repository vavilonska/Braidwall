import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Hono } from 'hono';
import type { CodeAnswer, CodeBindingResult, CodeIndexSettings, CodeStatus, SyncPlan, SyncResult } from '@braidwall/shared';
import { loadConfig } from '../src/config.ts';
import { startIndexer } from './binding-client.ts';

const config = { repositories: [], pollSeconds: 300, workspaceTtlSeconds: 3600 };
const local = { provider: 'local' };

// Stop after the handler has started consuming the body, not before dispatch.
async function delayed(site: { app: Hono; headers: Record<string, string> }, action: string, input: object, repositoryId?: string) {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const bytes = Buffer.from(JSON.stringify({ actorId: 'operator', source: true, repositoryId, input }));
  const body = new ReadableStream({ async pull(controller) {
    reading.resolve();
    await release.promise;
    controller.enqueue(bytes);
    controller.close();
  } }, { highWaterMark: 0 });
  const response = site.app.request(new Request(`http://localhost/projects/demo/${action}`, {
    method: 'POST', body, duplex: 'half', headers: { ...site.headers, 'Content-Length': String(bytes.length) },
  } as RequestInit));
  await reading.promise;
  return () => { release.resolve(); return response; };
}

test('managed local bindings survive restart without staged uploads; CAS replaces the entire revision namespace', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-managed-'));
  let site = startIndexer(config, root);
  t.after(async () => { await site.close(); rmSync(root, { recursive: true, force: true }); });
  assert.throws(() => startIndexer(config, root), { code: 'ERR_SQLITE_ERROR' });
  assert.equal((await site.app.request('/settings', { method: 'POST' })).status, 401);
  await site.post('bind', local, { source: false, expected: 400 });
  await site.post('binding', { actorId: 'other' }, { expected: 400 });
  await site.post('status', {}, { expected: 404 });
  assert.deepEqual(await site.post('binding'), { binding: null });
  for (const input of [
    { ...local, repository: '/home/operator/source' }, { ...local, path: 'repo' },
    { provider: 'git', remote: 'ssh://forge/org/project' },
    { provider: 'git', remote: 'https://me:password@github.com/team/repo' },
    { provider: 'git', remote: 'https://github.com/team/project', tokenFile: 'token' },
    { provider: 'git', remote: 'https://github.com/team/project', branch: '../private' },
  ]) await site.post('bind', input, { expected: 400 });
  for (const host of ['github.com.evil.test', 'github.com:8443', '127.0.0.1']) {
    await site.post('bind', { provider: 'git', remote: `https://${host}/org/project` }, { expected: 422 });
  }
  const [created, replay] = await Promise.all([
    site.post<CodeBindingResult>('bind', local), site.post('bind', { ...local, repository: 'local' }),
  ]);
  assert.deepEqual(replay, created);
  assert.equal(created.binding?.managed, true);
  const { repositoryId } = created.binding!;
  await site.post('bind', { ...local, repository: 'different' }, { expected: 409 });
  const path = 'src/source.ts';
  async function stage(content: string, base?: string, workspace?: string) {
    const hash = createHash('sha256').update(content).digest('hex');
    const { ticket } = await site.post<SyncPlan>('sync', { action: 'plan', repositoryId,
      files: [{ path, hash }], base, workspace }, { repositoryId });
    await site.post('sync', { action: 'upload', ticket, files: [{ path, content }] }, { repositoryId });
    return { action: 'finish', ticket };
  }
  const published = await stage('export function durableBase() { return 42; }');
  const { revision } = await site.post<SyncResult>('sync', published, { repositoryId });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const overlay = await stage('export const temporaryOverlay = 1;', revision, 'dev');
  await site.post('sync', overlay, { repositoryId });
  t.mock.timers.tick(61_000);
  assert.ok((await site.post<CodeStatus>('status', { workspace: 'dev' })).workspaceRevision);
  const { version, gitOrigins } = await site.post<CodeIndexSettings>('settings');
  const update = { expectedVersion: version, pollSeconds: 45, workspaceTtlSeconds: 60, gitOrigins };
  const settings = await site.post<CodeIndexSettings>('settings', update);
  assert.equal(settings.version, version + 1);
  await site.post('settings', { ...update, pollSeconds: 90 }, { expected: 409 });
  await site.post('status', { workspace: 'dev' }, { expected: 409 });
  const staged = await stage('export const notPublished = 1;', revision);
  const lateBind = await delayed(site, 'rebind', { expectedRepositoryId: repositoryId, binding: null });
  await Promise.all([site.close(), site.close()]);
  assert.equal((await lateBind()).status, 503);

  site = startIndexer(config, root);
  assert.deepEqual(await site.post('settings'), settings);
  assert.equal(settings.pollSeconds, 45);
  assert.deepEqual(await site.post('bind', local), created);
  await site.post('sync', staged, { repositoryId, expected: 409 });
  const query = { query: 'durableBase', revision };
  assert.equal((await site.post<CodeAnswer>('explore', query, { repositoryId })).outcome, 'hit');
  const lateRead = await delayed(site, 'explore', query, repositoryId);
  const change = { expectedRepositoryId: repositoryId, binding: local };
  const { binding } = await site.post<CodeBindingResult>('rebind', change);
  assert.ok(binding && binding.repositoryId !== repositoryId);
  assert.equal((await lateRead()).status, 409);
  await site.post('rebind', change, { expected: 409 });
  await site.post('explore', query, { repositoryId: binding.repositoryId, expected: 404 });
  assert.equal((await site.post<CodeStatus>('status')).state, 'empty');
  await site.close();
  site = startIndexer(config, root);
  assert.deepEqual(await site.post('binding'), { binding });
  assert.deepEqual(await site.post('rebind', { expectedRepositoryId: binding.repositoryId, binding: null }), { binding: null });
  await site.close();
  site = startIndexer(config, root);
  await site.post('status', {}, { expected: 404 });
  const fresh = await site.post<CodeBindingResult>('bind', local);
  assert.ok(fresh.binding && ![repositoryId, binding.repositoryId].includes(fresh.binding.repositoryId));
  assert.equal((await site.post<CodeStatus>('status')).files, 0);
});

test('operator sources are read-only; explicit takeovers and tombstones respect changes of static identity', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-operator-'));
  const file = join(dir, 'repositories.json');
  const root = join(dir, 'index');
  const project = { projectId: 'demo', repositoryId: 'static', repository: 'Notes', provider: 'local' };
  const original = JSON.stringify({ repositories: [project] });
  writeFileSync(file, original);
  let site = startIndexer(loadConfig(file), root);
  t.after(async () => { await site.close(); rmSync(dir, { recursive: true, force: true }); });
  const initial = await site.post<CodeBindingResult>('binding');
  assert.equal(initial.binding?.managed, false);
  await site.post('bind', { ...local, repository: 'Notes' }, { expected: 409 });
  const takeover = await site.post<CodeBindingResult>('rebind', { expectedRepositoryId: 'static', binding: local });
  await site.close();
  site = startIndexer(loadConfig(file), root);
  assert.deepEqual(await site.post('binding'), takeover);
  await site.post('rebind', { expectedRepositoryId: takeover.binding!.repositoryId, binding: null });
  await site.close();
  site = startIndexer(loadConfig(file), root);
  assert.deepEqual(await site.post('binding'), { binding: null });
  await site.post('status', {}, { expected: 404 });
  assert.equal(readFileSync(file, 'utf8'), original);
  await site.close();
  writeFileSync(file, JSON.stringify({ repositories: [{ ...project, repositoryId: 'new-operator' }] }));
  site = startIndexer(loadConfig(file), root);
  assert.equal((await site.post<CodeStatus>('status')).repositoryId, 'new-operator');
  await site.close();
  writeFileSync(file, original);
  site = startIndexer(loadConfig(file), root);
  assert.deepEqual(await site.post('binding'), initial);
});
