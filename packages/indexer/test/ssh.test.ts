import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  codeBindingResult, sshResult, sshState, type CodeAnswer, type CodeIndexSettings, type CodeStatus,
  type SshAction, type SshMaterial, type SshResult, type SshState,
} from '@braidwall/shared';
import { startIndexer } from './binding-client.ts';
import { startSshFixture } from './ssh-fixture.ts';

type Command<T = SshAction> = T extends SshAction ? Omit<T, 'expectedVersion'> : never;

function verifyPublicKey({ publicKey, fingerprint }: SshMaterial) {
  const [algorithm, encoded] = publicKey.split(' ');
  assert.equal(algorithm, 'ssh-ed25519');
  assert.equal(fingerprint, 'SHA256:' + createHash('sha256').update(Buffer.from(encoded, 'base64')).digest('base64').slice(0, -1));
}

test('SSH mappings require pinned hosts and live reads; rotation must work on every mapped repository', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-ssh-'));
  const index = join(root, 'index');
  const config = { repositories: [], pollSeconds: 300, workspaceTtlSeconds: 3600 };
  const fixtures: { close(): Promise<void> }[] = [];
  let site = startIndexer(config, index);
  t.after(async () => {
    try { await site.close(); } finally {
      await Promise.all(fixtures.map(fixture => fixture.close()));
      rmSync(root, { recursive: true, force: true });
    }
  });
  const forge = await startSshFixture(root);
  fixtures.push(forge);
  const second = await startSshFixture(root);
  fixtures.push(second);
  const { origin, remote } = forge;

  function assertPublic(body: string) {
    assert.ok(!body.includes(JSON.stringify(root).slice(1, -1)) && !body.includes(root.replaceAll('\\', '/')) &&
      !/PRIVATE KEY|openssh-key-v1|b3BlbnNzaC1rZXktdjE/.test(body), 'response exposed private material or a server path');
  }
  async function request(input: object, expected = 200, actorId = 'admin') {
    const response = await site.app.request('/ssh', { method: 'POST', headers: site.headers,
      body: JSON.stringify({ actorId, source: true, input }) });
    assert.equal(response.status, expected);
    const body = await response.text();
    assertPublic(body);
    return body;
  }
  async function readState() {
    return sshState.parse(JSON.parse(await request({})));
  }
  assert.equal((await site.app.request('/ssh', { method: 'POST' })).status, 401);
  await request({}, 403, 'operator');
  let state = await readState();
  async function run(command: Command) {
    return sshResult.parse(JSON.parse(await request({ ...command, expectedVersion: state.version })));
  }
  async function change(command: Command) {
    const next = await run(command);
    assert.equal(next.kind, 'state', `${command.action}: ${JSON.stringify(next)}`);
    assert.equal(next.version, state.version + 1);
    state = next;
  }
  async function unchanged(command: Command, expected: Exclude<SshResult, SshState>) {
    const result = await run(command);
    if (result.kind === 'branches') result.branches.sort();
    assert.deepEqual(result, expected, command.action);
    assert.deepEqual(await readState(), state);
  }
  const denied = (command: Command, reason: Extract<SshResult, { kind: 'failure' }>['reason']) =>
    unchanged(command, { kind: 'failure', reason });

  await denied({ action: 'discover', origin }, 'notApproved');
  const { version, pollSeconds, workspaceTtlSeconds } = await site.post<CodeIndexSettings>('settings');
  await site.post('settings', { expectedVersion: version, pollSeconds, workspaceTtlSeconds, gitOrigins: [origin, second.origin] });
  state = await readState();
  assert.deepEqual(new Set(state.origins), new Set([origin, second.origin]));
  const stale = state.version;
  await request({ action: 'generate', expectedVersion: stale, name: 'Reader', sshKeyFile: 'client-supplied' }, 400);
  await change({ action: 'generate', name: 'Reader' });
  assert.equal(state.keys.length, 1);
  const [{ id: keyId, active }] = state.keys;
  verifyPublicKey(active);
  await request({ action: 'deleteKey', keyId, expectedVersion: stale }, 409);
  assert.deepEqual(await readState(), state);

  const target = { projectId: 'demo', remote };
  const mapping = { ...target, keyId };
  const other = { projectId: 'other', remote: second.remote };
  const bindingInput = { provider: 'git', remote, branch: 'main' };
  await denied({ action: 'test', ...mapping }, 'notTrusted');
  await denied({ action: 'map', ...mapping }, 'notTrusted');
  await unchanged({ action: 'discover', origin }, { kind: 'fingerprints', origin,
    fingerprints: [{ algorithm: 'ssh-ed25519', fingerprint: forge.fingerprint }] });
  await denied({ action: 'trust', origin, fingerprint: second.fingerprint }, 'fingerprintChanged');
  await change({ action: 'trust', origin, fingerprint: forge.fingerprint });
  assert.deepEqual(state.hosts, [{ origin, algorithm: 'ssh-ed25519', fingerprint: forge.fingerprint }]);
  await site.post('settings', { expectedVersion: version + 1, pollSeconds, workspaceTtlSeconds, gitOrigins: [second.origin] },
    { expected: 409 });
  await denied({ action: 'test', ...mapping }, 'connection');
  forge.authorize(active.publicKey);
  await unchanged({ action: 'test', ...mapping }, { kind: 'branches', branches: ['main', 'release/next'], truncated: false });
  // A successful preview is not a capability: the remote can revoke access before save.
  forge.revoke(active.publicKey);
  await denied({ action: 'map', ...mapping }, 'connection');
  await site.post('bind', bindingInput, { expected: 422 });
  forge.authorize(active.publicKey);
  await change({ action: 'map', ...mapping });
  assert.deepEqual(state.mappings, [mapping]);
  await denied({ action: 'deleteKey', keyId }, 'inUse');
  await denied({ action: 'forget', origin }, 'inUse');
  await site.post('bind', bindingInput, { projectId: 'other', expected: 422 });
  await site.post('bind', { ...bindingInput, remote: remote.replace('git@', '') }, { expected: 422 });
  await site.post('bind', { ...bindingInput, keyId }, { expected: 400 });

  const { binding } = codeBindingResult.parse(await site.post('bind', bindingInput));
  assert.ok(binding);
  const { repositoryId } = binding;
  assert.equal(binding.remote, remote);
  async function indexed() {
    await site.whenIdle();
    const status = await site.post<CodeStatus>('status');
    const body = JSON.stringify(status);
    assertPublic(body);
    assert.ok(!body.includes(keyId) && !body.includes('ssh-ed25519'));
    assert.equal(status.state, 'ready');
    assert.equal(status.revision, forge.revision);
  }
  async function refresh() {
    forge.advance();
    await site.post('sync', { action: 'refresh' }, { repositoryId });
    await indexed();
  }
  await indexed();
  const answer = await site.post<CodeAnswer>('explore', { query: 'greetOverSsh' }, { repositoryId });
  assert.equal(answer.outcome, 'hit');
  assert.ok(answer.text.includes('src/greeting.ts'));
  await denied({ action: 'unmap', ...target }, 'inUse');
  await site.close();
  assert.doesNotMatch(readFileSync(join(index, 'bindings.sqlite')).toString('latin1'), /PRIVATE KEY|openssh-key-v1|b3BlbnNzaC1rZXktdjE/);
  forge.advance();
  site = startIndexer(config, index);
  assert.deepEqual(await readState(), state);
  assert.deepEqual(await site.post('binding'), { binding });
  await indexed();

  const previousHost = forge.fingerprint;
  const published = forge.revision;
  forge.rotateHost();
  forge.advance();
  await site.post('sync', { action: 'refresh' }, { repositoryId });
  await site.whenIdle();
  const stopped = await site.post<CodeStatus>('status');
  assert.equal(stopped.state, 'error');
  assert.equal(stopped.revision, published);
  await denied({ action: 'trust', origin, fingerprint: previousHost }, 'fingerprintChanged');
  await change({ action: 'trust', origin, fingerprint: forge.fingerprint });
  await indexed();
  assert.equal((await site.post<CodeStatus>('status')).repositoryId, repositoryId);

  // Even a mapping with no current binding must participate in rotation.
  second.authorize(active.publicKey);
  await change({ action: 'trust', origin: second.origin, fingerprint: second.fingerprint });
  await change({ action: 'map', ...other, keyId });
  await change({ action: 'prepareRotation', keyId });
  await change({ action: 'cancelRotation', keyId });
  const cancelled = (await readState()).keys[0];
  assert.equal(cancelled.pending, undefined);
  assert.deepEqual(cancelled.active, active);
  await change({ action: 'prepareRotation', keyId });
  const { pending } = state.keys[0];
  assert.ok(pending);
  verifyPublicKey(pending);
  assert.notEqual(pending.publicKey, active.publicKey);
  assert.deepEqual(state.keys[0].active, active);
  second.authorize(pending.publicKey);
  await denied({ action: 'activateRotation', keyId }, 'connection');
  await refresh(); // Only the old key can fetch the new commit from this forge.
  second.revoke(pending.publicKey);
  forge.authorize(pending.publicKey);
  await denied({ action: 'activateRotation', keyId }, 'connection');
  second.authorize(pending.publicKey);
  await change({ action: 'activateRotation', keyId });
  assert.deepEqual(state.keys[0].active, pending);
  assert.equal(state.keys[0].pending, undefined);
  forge.revoke(active.publicKey);
  second.revoke(active.publicKey);
  await site.whenIdle();
  await refresh();
  await site.close();
  forge.advance();
  site = startIndexer(config, index);
  assert.deepEqual(await readState(), state);
  await indexed();

  await site.post('rebind', { expectedRepositoryId: repositoryId, binding: null });
  await change({ action: 'unmap', ...target });
  await change({ action: 'unmap', ...other });
  await change({ action: 'deleteKey', keyId });
  await change({ action: 'forget', origin });
  await change({ action: 'forget', origin: second.origin });
  assert.deepEqual(state.keys, []);
  assert.deepEqual(state.hosts, []);
  assert.deepEqual(state.mappings, []);
});
