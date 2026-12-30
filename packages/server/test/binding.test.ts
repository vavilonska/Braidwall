import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { getRequestListener } from '@hono/node-server';
import {
  sshState, type Actor, type Board, type CodeAnswer, type CodeBindingResult, type CodeIndexSettings, type CodeLink,
  type CodeStatus, type Lane, type NowItem, type Project, type WallNode,
} from '@braidwall/shared';
import { consumer } from '../../cli/test/consumer.ts';
import { createIndexer } from '../../indexer/src/service.ts';
import { startSshFixture } from '../../indexer/test/ssh-fixture.ts';
import { fixture, listenHttp } from './fixture.ts';

type Headers = Record<string, string>;
const settings = '/admin/code/settings';
const sshPath = '/admin/code/ssh';
const local = { provider: 'local', repository: 'notes' };

async function ok<T>(request: Promise<Response>): Promise<T> {
  const response = await request;
  assert.equal(response.status, 200, response.url);
  return await response.json() as T;
}

async function denied(request: Promise<Response>, expected = 403) {
  const response = await request;
  assert.equal(response.status, expected, response.url);
  assert.doesNotMatch(await response.text(), /private-file|greeting\.ts|greetOverSsh|example\.invalid|tokenFile|codeRefs|PRIVATE KEY|diagnostic-secret/);
}

async function setup(t: TestContext, intercept?: (response: Response) => Response | Promise<Response>) {
  const peer = createServer();
  const { origin: indexerUrl } = await listenHttp(peer);
  const indexerKey = randomUUID();
  const f = await fixture({ open: true, indexerUrl, indexerKey });
  const indexer = createIndexer({ repositories: [], pollSeconds: 300, workspaceTtlSeconds: 600 }, join(f.dir, 'index'), indexerKey);
  peer.on('request', getRequestListener(intercept ? async request => intercept(await indexer.app.fetch(request)) : indexer.app.fetch));
  t.after(async () => {
    const closed = once(peer, 'close');
    peer.close(); peer.closeAllConnections();
    await closed;
    await indexer.close();
    await f.close();
  });
  const admin = await f.login();
  const get = (path: string, headers: Headers = admin) => f.request(path, { headers });
  const write = (path: string, body: object, headers: Headers = admin, method = 'POST') => f.request(path, { headers, method, body });
  const project = await ok<Project>(write('/projects', { slug: 'notes', name: 'Notes' }));
  const base = `/projects/${project.id}`;
  const code = base + '/code';
  async function enroll(slug: string, allProjects: boolean, canCreateProjects: boolean) {
    const grant = await ok<{ token: string }>(write('/tokens', {
      kind: 'join', projects: allProjects ? [] : [project.id], allProjects, canCreateProjects,
    }));
    const actor = await ok<{ token: string; actor: Actor }>(write('/auth/enroll', {
      token: grant.token, slug, name: slug, supportsAllProjects: true,
    }, {}));
    return { headers: { Authorization: `Bearer ${actor.token}` }, id: actor.actor.id, token: actor.token };
  }
  return { ...f, admin, project, base, code, get, write, enroll, whenIdle: indexer.whenIdle };
}

test('a fixed project needs both live actor privileges for first binding, not merely board or sync access', async t => {
  const f = await setup(t);
  const { admin, base, code, enroll, get, write } = f;
  const bind = (headers: Headers) => write(code + '/bind', local, headers);
  const member = await enroll('member', false, false);
  const global = await enroll('global', true, false);
  const creator = await enroll('creator', false, true);
  const full = await enroll('full', true, true);
  const alias = await ok<{ token: string }>(write('/tokens', { kind: 'write_key', projects: [f.project.id] }));
  const tv = await ok<{ token: string }>(write('/tokens', { kind: 'tv', projects: [f.project.id] }));
  const paired = await write('/auth/tv/redeem', { ticket: tv.token }, { Origin: f.origin });
  const tvHeaders = { Cookie: paired.headers.get('set-cookie')!.split(';')[0], Origin: f.origin,
    'X-Braidwall-CSRF': (await paired.json() as { csrf: string }).csrf };
  const key = { Authorization: `Bearer ${alias.token}`, 'X-Braidwall-Actor': 'full' };
  const restricted = [{}, await f.login('viewer'), tvHeaders, key, member.headers, global.headers, creator.headers];
  for (const [actor, missing, granted] of [[global, 'canCreateProjects', 'allProjects'], [creator, 'allProjects', 'canCreateProjects']] as const) {
    const response = await bind(actor.headers);
    assert.equal(response.status, 403);
    const { error } = await response.json() as { error: string };
    assert.ok(error.includes(missing) && !error.includes(granted));
  }
  for (const auth of restricted) {
    await denied(bind(auth));
    await denied(get(code + '/binding', auth));
  }
  const setDefault = { action: 'setDefault', expectedVersion: 1, origin: 'ssh://forge', keyId: randomUUID() };
  for (const auth of [...restricted, full.headers]) {
    await denied(get(sshPath, auth));
    await denied(write(sshPath, { action: 'generate', expectedVersion: 1, name: 'deploy' }, auth));
    await denied(write(sshPath, { ...setDefault, organizations: ['team'] }, auth));
    await denied(write(sshPath, { ...setDefault, scope: 'machine' }, auth));
    await denied(write(sshPath, { action: 'removeDefault', expectedVersion: 1, origin: 'ssh://forge' }, auth));
  }
  await denied(bind({ Cookie: admin.Cookie }));
  await denied(get(code + '/binding', full.headers));
  await denied(get(settings, full.headers));
  await denied(write(settings, {}, full.headers, 'PATCH'));
  await denied(write(code + '/binding', {}, full.headers, 'PATCH'));
  await denied(write(code + '/bind', { ...local, projectId: 'other' }, full.headers), 400);
  await denied(write(code + '/bind', { ...local, repositoryId: 'old' }, full.headers), 400);
  await denied(write(code + '/bind', { provider: 'git', remote: 'https://example.invalid/a/b.git' }, full.headers), 422);
  const ssh = { provider: 'gitea', remote: 'ssh://git@forge.example.invalid:2222/team/notes.git' };
  await denied(write(code + '/bind', ssh, global.headers));
  await denied(write(code + '/bind', { ...ssh, knownHostsFile: 'private-file' }, full.headers), 400);
  await denied(write(code + '/bind', { ...ssh, keyId: randomUUID() }, full.headers), 400);
  const blocked = await write(code + '/bind', ssh, full.headers);
  assert.equal(blocked.status, 422);
  const failure = await blocked.json() as { reason: string; error: string };
  assert.equal(failure.reason, 'git_origin_denied');
  assert.doesNotMatch(failure.error, /forge\.example|deploy key|trust/i);
  assert.deepEqual(await ok(get(code + '/binding')), { binding: null });
  const profile = (version: number, change: object) => ok(write('/actors/' + full.id, { expectedVersion: version, ...change }, admin, 'PATCH'));
  await profile(1, { canCreateProjects: false });
  await denied(bind(full.headers));
  await profile(2, { canCreateProjects: true });
  const { binding } = await ok<CodeBindingResult>(bind(full.headers));
  assert.equal(binding?.repository, 'notes');
  assert.ok(binding?.managed);
  assert.deepEqual(await ok(bind(full.headers)), { binding });
  assert.equal((await ok<CodeStatus>(get(code + '/status', member.headers))).repositoryId, binding.repositoryId);
  await denied(write(code + '/bind', { ...local, repository: 'different' }, full.headers), 409);
  await denied(write(code + '/binding', { expectedRepositoryId: binding.repositoryId, binding: null }, full.headers, 'PATCH'));
  await profile(3, { revoked: true });
  await denied(bind(full.headers), 401);
  await ok(write(base, { expectedVersion: 1 }, admin, 'DELETE'));
  await denied(bind(admin), 404);
  await denied(get(code + '/binding'), 404);
});

test('administrator can bind, change and clear without leaking pinned links across repositories', async t => {
  const { base, code, get, write, admin } = await setup(t);
  const { binding } = await ok<CodeBindingResult>(write(code + '/bind', local));
  assert.ok(binding);
  const change = (expectedRepositoryId: string, binding: object | null) =>
    write(code + '/binding', { expectedRepositoryId, binding }, admin, 'PATCH');
  const links = (id: string) => get(code + '/links?repositoryId=' + id);
  const codeRefs = [{ path: 'private-file.ts', revision: 'a'.repeat(64) }];
  const item = await ok<NowItem>(write(base + '/now/start', {
    slug: 'task', title: 'Task', codeRefs, codeRepositoryId: binding.repositoryId,
  }));
  assert.deepEqual(await ok<CodeLink[]>(links(binding.repositoryId)), [{ target: 'run', id: item.runId, refs: codeRefs }]);
  const { binding: replacement } = await ok<CodeBindingResult>(change(binding.repositoryId, { ...local, repository: 'new' }));
  assert.ok(replacement);
  assert.notEqual(replacement.repositoryId, binding.repositoryId);
  await denied(change(binding.repositoryId, null), 409);
  await denied(links(binding.repositoryId), 409);
  await denied(write(base + '/now/' + item.runId, {
    expectedVersion: item.version, codeRefs, codeRepositoryId: binding.repositoryId,
  }, admin, 'PATCH'), 409);
  assert.deepEqual(await ok(links(replacement.repositoryId)), []);
  assert.deepEqual(await ok(change(replacement.repositoryId, null)), { binding: null });
  const unbound = await get(code + '/status');
  assert.equal(unbound.status, 404);
  assert.equal((await unbound.json() as { reason: string }).reason, 'repository_unbound');
  assert.deepEqual(await ok(get(code + '/binding')), { binding: null });
});

test('an admin can move an SSH repository without losing its indexed history or private milestone links', async t => {
  const f = await setup(t);
  const { admin, base, project, code, get, write, whenIdle } = f;
  const forge = await startSshFixture(f.dir);
  t.after(() => forge.close());
  const { origin, remote: oldRemote } = forge;
  const { version, pollSeconds, workspaceTtlSeconds } = await ok<CodeIndexSettings>(get(settings));
  await ok(write(settings, { expectedVersion: version, pollSeconds, workspaceTtlSeconds, gitOrigins: [origin] }, admin, 'PATCH'));
  let state = sshState.parse(await ok(get(sshPath)));
  const update = async (body: object) => {
    state = sshState.parse(await ok(write(sshPath, { ...body, expectedVersion: state.version })));
  };
  await update({ action: 'trust', origin, fingerprint: forge.fingerprint });
  await update({ action: 'generate', name: 'Project' });
  const [exact] = state.keys;
  forge.authorize(exact.active.publicKey);
  const mapping = { projectId: project.id, remote: oldRemote, keyId: exact.id };
  await update({ action: 'map', ...mapping });
  const { binding } = await ok<CodeBindingResult>(write(code + '/bind', { provider: 'gitea', remote: oldRemote }));
  assert.ok(binding?.managed);
  assert.equal(binding.branch, 'main');
  assert.equal(binding.addressVersion, undefined);
  const { repositoryId } = binding;
  async function indexed() {
    await whenIdle();
    const status = await ok<CodeStatus>(get(code + '/status'));
    assert.equal(status.state, 'ready');
    assert.equal(status.repositoryId, repositoryId);
    assert.equal(status.branch, 'main');
    assert.equal(status.revision, forge.revision);
    return status;
  }
  async function refresh() {
    forge.advance();
    await ok(write(code + '/sync', { action: 'refresh' }));
    return indexed();
  }
  await indexed();
  const revision = forge.revision;
  const codeRefs = [{ path: 'src/greeting.ts', revision }];
  const { id: laneId } = await ok<Lane>(write(base + '/lanes', { slug: 'main', name: 'Main' }));
  const node = await ok<WallNode>(write(base + '/nodes', {
    slug: 'release', title: 'Release', laneId, codeRefs, codeRepositoryId: repositoryId,
  }));
  const before = await refresh();
  assert.deepEqual(before.versions.map(v => v.revision), [forge.revision, revision]);

  // The old URL and deploy key no longer work. HEAD now points at the first commit, not the tracked branch.
  const remote = forge.move('Workspace');
  forge.revoke(exact.active.publicKey);
  forge.setHead('release/next');
  const actor = await f.enroll('reader', true, true);
  const migration = { expectedRepositoryId: repositoryId, expectedRevision: forge.revision, remote };
  const migrate = code + '/migrate';
  await denied(write(migrate, migration, {}));
  await denied(write(migrate, migration, actor.headers));
  await denied(write(migrate, { ...migration, privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----' }), 400);
  const missing = await write(migrate, migration);
  assert.equal(missing.status, 422);
  assert.equal((await missing.json() as { reason: string }).reason, 'ssh_mapping_missing');
  await update({ action: 'generate', name: 'Organization' });
  const organization = state.keys.find(key => key.id !== exact.id)!;
  forge.authorize(organization.active.publicKey);
  await update({ action: 'setDefault', origin, keyId: organization.id, organizations: ['Workspace'] });
  await denied(write(migrate, { ...migration, expectedRevision: revision }), 409);
  const { binding: moved } = await ok<CodeBindingResult>(write(migrate, migration));
  assert.ok(moved);
  assert.deepEqual(moved, { ...binding, repository: 'Workspace/project', remote, addressVersion: 1 });
  assert.deepEqual(await ok(get(code + '/binding')), { binding: moved });
  assert.deepEqual((await indexed()).versions, before.versions);
  assert.deepEqual(sshState.parse(await ok(get(sshPath))).mappings, [mapping]);

  const explore = { query: 'greetOverSsh', revision, source: true };
  const historical = await ok<CodeAnswer>(write(code + '/explore', explore, actor.headers));
  assert.equal(historical.revision, revision);
  assert.match(historical.text, /return 1;/);
  const links = code + '/links?repositoryId=' + repositoryId;
  assert.deepEqual(await ok<CodeLink[]>(get(links, actor.headers)), [{ target: 'node', id: node.id, refs: codeRefs }]);
  const cli = consumer(t);
  const fullBoard = () => cli.ok<Board>(['--project', project.id, 'project', 'board'], {
    env: { BRAIDWALL_URL: f.origin, BRAIDWALL_TOKEN: actor.token },
  });
  assert.deepEqual((await fullBoard()).nodes, [{ ...node, codeRefs }]);
  const publicBoard = await ok<Board>(get(base + '/board', {}));
  assert.deepEqual(publicBoard.nodes, [node]);
  assert.doesNotMatch(JSON.stringify(publicBoard), /codeRefs|greeting\.ts|greetOverSsh/);
  await denied(get(links, {}));
  await denied(write(code + '/explore', explore, {}));

  const change = (binding: object | null, expectedAddressVersion?: number) =>
    write(code + '/binding', { expectedRepositoryId: repositoryId, expectedAddressVersion, binding }, admin, 'PATCH');
  await denied(write(migrate, { ...migration, remote: oldRemote }), 409);
  await denied(change(null), 409);
  await denied(change(local), 409);
  await refresh();
  const { binding: replacement } = await ok<CodeBindingResult>(change(local, moved.addressVersion));
  assert.ok(replacement);
  assert.notEqual(replacement.repositoryId, repositoryId);
  await denied(get(links), 409);
  await denied(write(code + '/explore', explore), 404);
  assert.deepEqual(await ok(get(code + '/links')), []);
  assert.deepEqual((await fullBoard()).nodes, [node]);
});

test('index settings are versioned and a site origin is not a repository URL or credential', async t => {
  const { admin, get, write, code } = await setup(t);
  const current = await ok<CodeIndexSettings>(get(settings));
  const update = { expectedVersion: current.version, pollSeconds: 90, workspaceTtlSeconds: 3600,
    gitOrigins: ['https://git.example.invalid', 'ssh://git.example.invalid:2222'] };
  const save = (body: object) => write(settings, body, admin, 'PATCH');
  for (const bad of ['http://example.invalid', 'https://user@example.invalid', 'https://example.invalid/path',
    'ssh://git@example.invalid:2222', 'ssh://example.invalid:65536', 'ssh://example.invalid/org/repo', 'git@example.invalid:org/repo']) {
    await denied(save({ ...update, gitOrigins: [bad] }), 400);
  }
  await denied(save({ ...update, gitOrigins: ['ssh://example.invalid', 'ssh://example.invalid:22'] }), 400);
  await denied(save({ ...update, pollSeconds: 29 }), 400);
  const saved = await ok<CodeIndexSettings>(save(update));
  assert.equal(saved.pollSeconds, 90);
  assert.deepEqual(saved.gitOrigins, update.gitOrigins);
  await denied(save({ ...update, gitOrigins: [] }), 409);
  assert.deepEqual(await ok(get(settings)), saved);
  const bind = await write(code + '/bind', { provider: 'git', remote: 'ssh://git@git.example.invalid:2222/a/b.git' });
  assert.equal(bind.status, 422);
  assert.equal((await bind.json() as { reason: string }).reason, 'ssh_host_untrusted');
});

test('SSH administration exposes only public keys and checks live projects before probing', async t => {
  const { get, write, admin, project, base } = await setup(t);
  const initial = sshState.parse(await ok(get(sshPath)));
  const generate = { action: 'generate', name: 'deploy', expectedVersion: initial.version };
  await denied(write(sshPath, generate, { Cookie: admin.Cookie, Origin: admin.Origin }));
  await denied(get(sshPath + '?keyId=other'), 400);
  await denied(write(sshPath, { ...generate, privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----' }), 400);
  await denied(write(sshPath, { ...generate, keyFile: 'private-file' }), 400);
  await denied(write(sshPath, { ...generate, name: 'x'.repeat(64 * 1024) }), 413);
  const saved = sshState.parse(await ok(write(sshPath, generate)));
  assert.equal(saved.keys[0].name, generate.name);
  assert.match(saved.keys[0].active.publicKey, /^ssh-ed25519 /);
  assert.deepEqual(await ok(get(sshPath)), saved);
  await denied(write(sshPath, generate), 409);
  const target = { projectId: project.id, remote: 'ssh://git@forge.example.invalid:2222/team/notes.git' };
  const probe = { ...target, expectedVersion: saved.version, keyId: saved.keys[0].id };
  const common = { action: 'setDefault', origin: 'ssh://forge.example.invalid:2222',
    expectedVersion: saved.version, keyId: saved.keys[0].id };
  const rule = { ...common, organizations: ['team'] };
  await denied(write(sshPath, { ...rule, scope: 'machine' }), 400);
  await denied(write(sshPath, { ...rule, organizations: ['*'] }), 400);
  await denied(write(sshPath, { ...rule, projectId: project.id }), 400);
  assert.deepEqual(await ok(write(sshPath, rule)), { kind: 'failure', reason: 'notApproved' });
  assert.deepEqual(await ok(write(sshPath, { ...common, scope: 'machine' })), { kind: 'failure', reason: 'notApproved' });
  assert.deepEqual(await ok(write(sshPath, { ...probe, action: 'test' })), { kind: 'failure', reason: 'notApproved' });
  await ok(write(base, { expectedVersion: project.version }, admin, 'DELETE'));
  for (const action of ['test', 'map']) {
    await denied(write(sshPath, { ...probe, action }), 404);
    await denied(write(sshPath, { ...probe, action, projectId: randomUUID() }), 404);
  }
  // A stale version reaches the indexer even when the project is no longer active.
  await denied(write(sshPath, { ...target, action: 'unmap', expectedVersion: initial.version }), 409);
});

test('SSH gateway rejects upstream diagnostics, mismatched results and access lost during a request', async t => {
  let reply: (response: Response) => Response | Promise<Response> = response => response;
  const { get, write, admin, project, base } = await setup(t, response => reply(response));
  const state = sshState.parse(await ok(get(sshPath)));
  const remote = 'ssh://git@forge.example.invalid:2222/team/notes.git';
  const probe = { action: 'test', expectedVersion: state.version, projectId: project.id, keyId: randomUUID(), remote };
  reply = () => Response.json({ ...state, privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----' });
  await denied(get(sshPath), 503);
  reply = () => Response.json({ kind: 'failure', reason: 'connection', detail: 'diagnostic-secret' });
  await denied(write(sshPath, probe), 503);
  reply = () => Response.json({ kind: 'failure', reason: 'connection' });
  await denied(get(sshPath), 503);
  reply = () => Response.json(state);
  await denied(write(sshPath, probe), 503);
  reply = () => Response.json({ kind: 'fingerprints', origin: 'ssh://other.example.invalid',
    fingerprints: [{ algorithm: 'ssh-ed25519', fingerprint: 'SHA256:' + 'A'.repeat(43) }] });
  await denied(write(sshPath, { action: 'discover', origin: 'ssh://forge.example.invalid', expectedVersion: state.version }), 503);
  reply = () => new Response('diagnostic-secret', { status: 500 });
  await denied(get(sshPath), 503);
  reply = async () => {
    await ok(write(base, { expectedVersion: project.version }, admin, 'DELETE'));
    return Response.json({ kind: 'branches', branches: ['main'], truncated: false });
  };
  await denied(write(sshPath, probe), 404);
  reply = async response => {
    await ok(write('/auth/logout', {}));
    return response;
  };
  await denied(get(sshPath), 401);
});

test('only recognized indexer reasons for the current operation reach a still-authorized caller', async t => {
  let reason = 'ssh_mapping_missing';
  let status = 422;
  let revoke: (() => Promise<unknown>) | undefined;
  const { get, write, code, admin, enroll } = await setup(t, async () => {
    await revoke?.();
    return Response.json({ reason, error: 'diagnostic-secret' }, { status });
  });
  const actor = await enroll('test-binder', true, true);
  const bind = () => write(code + '/bind', { provider: 'git', remote: 'git@forge.example.invalid:org/repo.git' }, actor.headers);
  const missing = await bind();
  assert.equal(missing.status, 422);
  const body = await missing.json() as { reason: string; error: string };
  assert.equal(body.reason, reason);
  assert.doesNotMatch(body.error, /diagnostic-secret|forge\.example|Git origin|verify the host/i);
  for (reason of ['git_remote_unreadable', 'git_branch_missing', 'git_default_missing', 'git_empty']) {
    const response = await bind();
    assert.equal(response.status, 422);
    const diagnostic = await response.json() as { reason: string; error: string };
    assert.equal(diagnostic.reason, reason);
    assert.doesNotMatch(diagnostic.error, /diagnostic-secret|forge\.example|private-file/);
  }
  const migrate = () => write(code + '/migrate', {
    expectedRepositoryId: 'repo-a', expectedRevision: 'a'.repeat(40), remote: 'git@forge.example.invalid:Workspace/repo.git',
  });
  const migrationReasons = ['git_history_mismatch', 'git_migration_unavailable'];
  for (reason of migrationReasons) {
    const response = await migrate();
    assert.equal(response.status, 422);
    const diagnostic = await response.json() as { reason: string; error: string };
    assert.equal(diagnostic.reason, reason);
    assert.doesNotMatch(JSON.stringify(diagnostic), /diagnostic-secret|forge\.example|private-file/);
  }
  reason = 'diagnostic-secret';
  const unrecognized = await migrate();
  assert.equal(unrecognized.status, 422);
  assert.deepEqual(await unrecognized.json(), { error: 'Code request rejected' });
  for (reason of ['repository_unbound', '__proto__', 'diagnostic-secret', ...migrationReasons]) {
    const response = await bind();
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), { error: 'Code request rejected' });
  }
  status = 404;
  reason = 'ssh_mapping_missing';
  const unknown = await get(code + '/status', actor.headers);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: 'Code resource not found' });
  status = 422;
  revoke = () => ok(write('/actors/' + actor.id, { expectedVersion: 1, canCreateProjects: false }, admin, 'PATCH'));
  await denied(bind(), 403);
});

test('SSH administration is unavailable without an indexer', async t => {
  const f = await fixture();
  t.after(f.close);
  const headers = await f.login();
  await denied(f.request(sshPath, { headers }), 404);
  await denied(f.request(sshPath, { headers, body: { action: 'generate', name: 'deploy', expectedVersion: 1 } }), 404);
});
