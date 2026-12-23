import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  codeBindingResult, sshState, type CodeAnswer, type CodeIndexSettings, type CodeMigrate, type CodeStatus,
  type SyncPlan, type SyncResult,
} from '@braidwall/shared';
import type { IndexerConfig } from '../src/config.ts';
import { discoverHostKeys, generateDeployKey } from '../src/git/ssh.ts';
import { startIndexer } from './binding-client.ts';
import { startSshFixture } from './ssh-fixture.ts';

const admin = { actorId: 'admin' };
const config = { repositories: [], pollSeconds: 300, workspaceTtlSeconds: 3600 };

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bw-migrate-'));
  const forge = await startSshFixture(root);
  let active: { close(): Promise<void> } | undefined;
  t.after(async () => {
    try { await active?.close(); } finally { await forge.close(); rmSync(root, { recursive: true, force: true }); }
  });
  function open(options: IndexerConfig = config) {
    const site = startIndexer(options, join(root, 'index'));
    active = site;
    return site;
  }
  async function approved(options?: IndexerConfig) {
    const site = open(options);
    const { version, pollSeconds, workspaceTtlSeconds } = await site.post<CodeIndexSettings>('settings');
    await site.post('settings', { expectedVersion: version, pollSeconds, workspaceTtlSeconds, gitOrigins: [forge.origin] });
    return site;
  }
  return { root, forge, open, approved };
}

test('admin moves a published SSH branch across organizations without losing its identity or history', async t => {
  const { forge, open, approved } = await fixture(t);
  const { origin, remote, revision } = forge;
  let site = await approved();
  let state = sshState.parse(await site.post('ssh', {}, admin));
  async function change(command: object) {
    state = sshState.parse(await site.post('ssh', { ...command, expectedVersion: state.version }, admin));
  }
  await change({ action: 'trust', origin, fingerprint: forge.fingerprint });
  await change({ action: 'generate', name: 'Original' });
  const [original] = state.keys;
  forge.authorize(original.active.publicKey);
  await change({ action: 'map', projectId: 'demo', remote, keyId: original.id });
  const { binding } = codeBindingResult.parse(await site.post('bind', { provider: 'gitea', remote, branch: 'main' }));
  assert.ok(binding);
  const { repositoryId } = binding;
  await site.whenIdle();
  assert.equal((await site.post<CodeStatus>('status')).revision, revision);

  const move = { expectedRepositoryId: repositoryId, expectedRevision: revision, remote: forge.move('Workspace') };
  const rejected = async (input: CodeMigrate, reason: string) => {
    const result = await site.post<{ reason: string }>('migrate', input, { ...admin, expected: 422 });
    assert.equal(result.reason, reason);
  };
  await site.post('migrate', move, { expected: 403 });
  for (const extra of [{ remote }, { branch: 'release/next' }, { provider: 'git' }, { sshKeyFile: 'key' }]) {
    await site.post('migrate', { ...move, ...extra }, { ...admin, expected: 400 });
  }
  await rejected({ ...move, remote: move.remote.replace('127.0.0.1', 'localhost') }, 'git_origin_denied');
  // The forge still accepts the original key, but the exact mapping belongs to the old address only.
  await rejected(move, 'ssh_mapping_missing');
  await change({ action: 'generate', name: 'Organization' });
  const bot = state.keys.find(key => key.id !== original.id)!;
  const rule = { action: 'setDefault', origin, keyId: bot.id, organizations: ['Workspace', 'Archive', 'Other'] };
  await change(rule);
  await rejected(move, 'git_remote_unreadable');
  forge.authorize(bot.active.publicKey);
  forge.setHead('release/next');
  const latest = forge.advance();
  await site.post('sync', { action: 'refresh' }, { repositoryId });
  await site.whenIdle();
  assert.equal((await site.post<CodeStatus>('status')).state, 'error');

  const started = Promise.withResolvers<void>();
  forge.onNextRead(started.resolve);
  const pending = site.post('migrate', move, { ...admin, expected: 409 });
  await Promise.race([started.promise, pending.then(() => assert.fail('migration never read the target'))]);
  await change({ action: 'removeDefault', origin });
  await pending;
  assert.deepEqual(await site.post('binding'), { binding });
  await change(rule);
  const migrated = codeBindingResult.parse(await site.post('migrate', move, admin));
  assert.deepEqual(migrated.binding, { ...binding, remote: move.remote, repository: 'Workspace/project', addressVersion: 1 });
  await site.whenIdle();
  assert.equal((await site.post<CodeStatus>('status')).revision, latest);
  await site.close();

  site = open();
  await site.whenIdle();
  assert.deepEqual(await site.post('binding'), migrated);
  assert.deepEqual(sshState.parse(await site.post('ssh', {}, admin)).mappings, state.mappings);
  const status = await site.post<CodeStatus>('status');
  assert.equal(status.state, 'ready');
  assert.equal(status.repositoryId, repositoryId);
  assert.equal(status.revision, latest);
  const query = { query: 'greetOverSsh', revision, source: true };
  const historical = await site.post<CodeAnswer>('explore', query, { repositoryId });
  assert.equal(historical.revision, revision);
  assert.match(historical.text, /return 1;/);

  const next = { ...move, remote: forge.move('Archive'), expectedRevision: latest, expectedAddressVersion: 1 };
  const conflict = { ...admin, expected: 409 };
  for (const stale of [{ expectedAddressVersion: undefined }, { expectedRevision: revision }, { expectedRepositoryId: 'former' }]) {
    await site.post('migrate', { ...next, ...stale }, conflict);
  }
  const unbind = { expectedRepositoryId: repositoryId, binding: null };
  await site.post('rebind', unbind, conflict);
  const again = codeBindingResult.parse(await site.post('migrate', next, admin));
  assert.deepEqual(again.binding, { ...binding, remote: next.remote, repository: 'Archive/project', addressVersion: 2 });
  await site.whenIdle();
  const other = { ...next, remote: forge.move('Other') };
  await site.post('migrate', other, conflict);
  await site.post('rebind', { ...unbind, expectedAddressVersion: 1 }, conflict);
  forge.clearBranches('main');
  const current = { ...other, expectedAddressVersion: 2 };
  await rejected(current, 'git_branch_missing');
  forge.advance(); // Same branch, file and symbol, but a new root commit.
  await rejected(current, 'git_history_mismatch');
  assert.deepEqual(await site.post('binding'), again);
  assert.equal((await site.post<CodeStatus>('status')).revision, latest);
  const replacement = codeBindingResult.parse(await site.post('rebind', {
    expectedRepositoryId: repositoryId, expectedAddressVersion: 2, binding: { provider: 'local' },
  }, admin));
  assert.ok(replacement.binding && replacement.binding.repositoryId !== repositoryId);
  await site.post('explore', query, { repositoryId: replacement.binding.repositoryId, expected: 404 });
});

test('static, local and never-published Git bindings cannot migrate', async t => {
  const { root, forge, approved } = await fixture(t);
  const { origin, remote, revision } = forge;
  const sshKeyFile = join(root, 'reader.key');
  const knownHostsFile = join(root, 'known_hosts');
  const { publicKey } = await generateDeployKey(sshKeyFile);
  forge.authorize(publicKey);
  const [host] = await discoverHostKeys(origin);
  assert.equal(host.fingerprint, forge.fingerprint);
  writeFileSync(knownHostsFile, host.line + '\n');
  const git = { remote, branch: 'main', sshKeyFile, knownHostsFile };
  const site = await approved({ ...config, bindingCredentials: [{ projectId: 'demo', remote, sshKeyFile, knownHostsFile }],
    repositories: [{ projectId: 'demo', repositoryId: 'static', repository: 'team/project', provider: 'git', git }],
  });
  async function unavailable(expectedRepositoryId: string, expectedRevision: string) {
    const input = { expectedRepositoryId, expectedRevision, remote: remote.replace('/team/', '/Workspace/') };
    const result = await site.post<{ reason: string }>('migrate', input, { ...admin, expected: 422 });
    assert.equal(result.reason, 'git_migration_unavailable');
  }
  await site.whenIdle();
  assert.equal((await site.post<CodeStatus>('status')).revision, revision);
  await unavailable('static', revision);
  const local = codeBindingResult.parse(await site.post('rebind', { expectedRepositoryId: 'static', binding: { provider: 'local' } }));
  const { repositoryId } = local.binding!;
  const { ticket } = await site.post<SyncPlan>('sync', { action: 'plan', repositoryId, files: [] }, { repositoryId });
  const published = await site.post<SyncResult>('sync', { action: 'finish', ticket }, { repositoryId });
  await unavailable(repositoryId, published.revision);

  // The authenticated branch preview succeeds, but the initial fetch loses access.
  forge.onNextRead(() => forge.revoke(publicKey));
  const managed = codeBindingResult.parse(await site.post('rebind', {
    expectedRepositoryId: repositoryId, binding: { provider: 'git', remote, branch: 'main' },
  }));
  await site.whenIdle();
  assert.equal((await site.post<CodeStatus>('status')).revision, undefined);
  await unavailable(managed.binding!.repositoryId, revision);
});
