import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { Hono } from 'hono';
import type { CodeAnswer, CodeBindingResult, CodeIndexSettings, CodeStatus, SyncPlan, SyncResult } from '@braidwall/shared';
import { BindingStore, describe } from '../src/bindings.ts';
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
    { provider: 'git', remote: 'ssh://git@forge/org/project', sshKeyFile: 'key' },
    { provider: 'git', remote: 'https://me:password@github.com/team/repo' },
    { provider: 'git', remote: 'https://github.com/team/project', tokenFile: 'token' },
    { provider: 'git', remote: 'https://github.com/team/project', branch: '../private' },
  ]) await site.post('bind', input, { expected: 400 });
  for (const host of ['github.com.evil.test', 'github.com:8443', '127.0.0.1']) {
    await site.post('bind', { provider: 'git', remote: `https://${host}/org/project` }, { expected: 422 });
  }
  await site.post('bind', { provider: 'git', remote: 'ssh://forge/org/project' }, { expected: 422 });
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

test('upgrading a pre-migration registry preserves the graph identity guard and ordinary replacements', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-legacy-bindings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'bindings.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec('CREATE TABLE bindings (projectId TEXT PRIMARY KEY, operator TEXT, repositoryId TEXT, input TEXT) STRICT');
  const source = { ...local, repository: 'Prior' };
  legacy.prepare('INSERT INTO bindings VALUES(?,NULL,?,?)').run('demo', 'original', JSON.stringify(source));
  legacy.close();
  const site = startIndexer(config, root);
  try {
    const { binding } = await site.post<CodeBindingResult>('binding');
    assert.equal(binding?.repositoryId, 'original');
    assert.equal(binding?.repository, 'Prior');
    assert.equal(binding?.addressVersion, undefined);
  } finally { await site.close(); }
  function replaceInput(input: object) {
    const db = new DatabaseSync(file);
    try { db.prepare('UPDATE bindings SET input=? WHERE projectId=?').run(JSON.stringify(input), 'demo'); }
    finally { db.close(); }
  }
  replaceInput({ ...local, repository: 'Other' });
  assert.throws(() => startIndexer(config, root), /new repositoryId/);
  replaceInput(source);
  const restored = startIndexer(config, root);
  try {
    const replacement = await restored.post<CodeBindingResult>('rebind', { expectedRepositoryId: 'original', binding: local });
    assert.notEqual(replacement.binding?.repositoryId, 'original');
    assert.equal((await restored.post<CodeStatus>('status')).repository, 'local');
  } finally { await restored.close(); }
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

test('SSH binding requires a separate approved origin and the exact project and repository, even after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-ssh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'repositories.json');
  const root = join(dir, 'index');
  const remote = 'ssh://git@forge.example:2222/group/team/notes.git';
  const scp = 'git@forge.example:team/notes.git';
  const mapping = { projectId: 'demo', remote, sshKeyFile: 'notes.key', knownHostsFile: 'known_hosts' };
  for (const invalid of [{ knownHostsFile: undefined }, { sshKeyFile: undefined }, { tokenFile: 'token' },
    { caFile: 'cert' }, { username: 'another' }, { remote: 'https://forge.example/team/notes.git' }]) {
    writeFileSync(file, JSON.stringify({ repositories: [], bindingCredentials: [{ ...mapping, ...invalid }] }));
    assert.throws(() => loadConfig(file));
  }
  const { projectId, ...transport } = mapping;
  writeFileSync(file, JSON.stringify({
    repositories: [{ projectId: 'static', repositoryId: 'notes', provider: 'gitea', repository: 'team/notes',
      git: { ...transport, branch: 'main' } }],
    bindingCredentials: [mapping, { ...mapping, remote: scp }],
  }));
  const loaded = loadConfig(file);
  assert.equal(loaded.repositories[0].git?.sshKeyFile, join(dir, 'notes.key'));
  const store = new BindingStore(root, loaded);
  const input = { provider: 'gitea', remote, branch: 'release/next' } as const;
  let repositoryId: string;
  try {
    const settings = { pollSeconds: 300, workspaceTtlSeconds: 600 };
    const approve = (gitOrigins: string[]) => store.update({ ...settings, expectedVersion: store.settings.version, gitOrigins }, []);
    approve(['https://forge.example:2222', 'ssh://forge.example:2223']);
    assert.throws(() => store.prepare(projectId, input), { status: 422 });
    approve(['ssh://forge.example:2222']);
    assert.throws(() => store.prepare('another', input), { status: 422 });
    assert.throws(() => store.prepare(projectId, { ...input, remote: remote.replace('notes', 'other') }), { status: 422 });
    assert.throws(() => store.prepare(projectId, { ...input, remote: scp }), { status: 422 });
    approve(['ssh://forge.example:2222', 'ssh://forge.example:22']);
    const relative = store.prepare(projectId, { provider: 'git', remote: scp });
    assert.equal(relative.config.git?.remote, scp);
    assert.equal(relative.config.repository, 'team/notes');
    const binding = store.prepare(projectId, input);
    repositoryId = binding.config.repositoryId;
    assert.equal(binding.config.git?.knownHostsFile, join(dir, 'known_hosts'));
    assert.equal(binding.config.git?.sshKeyFile, join(dir, 'notes.key'));
    assert.equal(binding.config.webUrl, undefined);
    assert.deepEqual(describe(binding).binding, { ...input, repositoryId, repository: 'team/notes', managed: true });
    assert.throws(() => store.update({ ...settings, expectedVersion: store.settings.version,
      gitOrigins: ['ssh://forge.example'] }, [binding]), { status: 409 });
    store.save(projectId, binding);
  } finally { store.close(); }
  const stored = readFileSync(join(root, 'bindings.sqlite'));
  for (const privateValue of ['notes.key', 'known_hosts', 'sshKeyFile', 'knownHostsFile']) assert.ok(!stored.includes(privateValue));
  // Losing the mapping must not fall back to ambient keys, accept local base
  // uploads or leave the administrator unable to repair the binding.
  const site = startIndexer(config, root);
  try {
    await site.whenIdle();
    const status = await site.post<CodeStatus>('status');
    assert.equal(status.repositoryId, repositoryId);
    assert.equal(status.state, 'error');
    assert.equal(status.branch, input.branch);
    await site.post('sync', { action: 'plan', repositoryId, files: [] }, { repositoryId, expected: 403 });
    await site.post('rebind', { expectedRepositoryId: repositoryId, binding: null });
    await site.post('bind', input, { expected: 422 });
    assert.deepEqual(await site.post('binding'), { binding: null });
  } finally { await site.close(); }
});
