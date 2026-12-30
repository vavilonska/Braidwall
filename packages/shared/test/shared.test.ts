import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activityReportSchema, actorColor, artifactUrl, codeBind, color, duration, icon, isLiveActivityPhase, isStale,
  localDate, matchSshDefault, nowSchema, profileName, sshDefault, sshState, status,
} from '../src/index.ts';
import { randomUUID } from 'node:crypto';

test('only web links become anchors; untrusted styles, icon names and reserved profiles fail closed', () => {
  for (const value of ['javascript:alert(1)', 'file:///tmp/readme', 'data:text/html,<script>', 'notes/entry.md', '//example.org', '<b>markup</b>']) {
    assert.equal(artifactUrl(value), null);
  }
  assert.equal(artifactUrl('https://example.org/a b'), 'https://example.org/a%20b');
  assert.equal(artifactUrl('http://localhost:8080'), 'http://localhost:8080/');
  for (const value of ['#000', '#12345678', 'red', '#000000;background:url(x)']) assert.ok(!color.safeParse(value).success);
  assert.ok(!icon.safeParse('<svg onload=alert(1)>').success);
  for (const key of ['A', 'B', '维护组']) assert.ok(color.safeParse(actorColor(key)).success);
  for (const value of ['CON', 'Prn', 'COM1', 'aux', 'LPT9', 'NUL', '..', 'a/b', 'A\\B', 'q:', 'key.']) assert.ok(!profileName.safeParse(value).success);
  assert.equal(status.parse('forward'), 'running');
});

test('binding accepts named branches but never caller paths, embedded credentials or cross-provider fields', () => {
  const remote = { provider: 'git', remote: 'https://github.com/studio/notes.git', branch: 'feature/ui' };
  assert.deepEqual(codeBind.parse(remote), remote);
  assert.equal(codeBind.parse({ provider: 'local', repository: '设计项目' }).repository, '设计项目');
  for (const branch of ['/etc/project', '../other', 'HEAD', 'feat/.hidden', '\\\\server\\folder', 'https://user:pass@host/x']) {
    assert.equal(codeBind.safeParse({ ...remote, branch }).success, false);
  }
  for (const value of [
    { provider: 'local', repository: '../root' }, { provider: 'local', remote: remote.remote },
    { ...remote, repository: 'arbitrary' }, { ...remote, tokenFile: 'token' }, { ...remote, projectId: 'other' },
    { ...remote, remote: 'https://user@example.org/studio/notes.git' },
    { ...remote, remote: 'https://git.example/studio/notes.git?token=abc' },
    { ...remote, remote: 'https://git.example/studio/bw_act_example' },
  ]) assert.equal(codeBind.safeParse(value).success, false);
});

test('Git and Gitea accept SSH clone addresses, not shell options, credentials or host files', () => {
  for (const provider of ['git', 'gitea']) {
    for (const remote of ['ssh://git@192.0.2.24:2222/team/notes.git', 'git@forge.example:team/notes.git',
      'ssh://forge.example/team/notes', 'ssh://git@[::1]:2222/org/示例.git']) {
      const input = { provider, remote, branch: 'release/next' };
      assert.deepEqual(codeBind.parse(input), input);
    }
  }
  const ssh = { provider: 'git', remote: 'git@forge.example:team/notes.git' };
  for (const remote of ['ssh://reader:password@forge/org/repo', 'ssh://reader@forge/org/repo',
    'ssh://git@forge:65536/org/repo', 'ssh://git@forge:0/org/repo', 'ssh://git@-F/org/repo',
    'ssh://git@forge/org/%2e%2e/repo', 'ssh://git@forge/org//repo', 'ssh://git@forge/org/repo#ref',
    'git@forge:../repo', 'git@forge:org/repo?token=123', 'git@forge:-option/repo', 'git@forge:org/repo;id',
    'git@forge:org/bw_act_example', 'git@forge:/srv/repo', 'http://forge/org/repo']) {
    assert.equal(codeBind.safeParse({ ...ssh, remote }).success, false, remote);
  }
  for (const field of ['sshKeyFile', 'knownHostsFile', 'username', 'sshCommand']) {
    assert.equal(codeBind.safeParse({ ...ssh, [field]: 'private' }).success, false);
  }
});

test('organization defaults require a literal organization and one approved site, never a path prefix', () => {
  const keyId = randomUUID();
  const rule = sshDefault.parse({ origin: 'ssh://forge.example:22', keyId, organizations: ['Studio', 'data-lab.tools'] });
  const legacy = { kind: 'state', version: 1, origins: [], hosts: [], keys: [], mappings: [] };
  assert.deepEqual(sshState.parse(legacy).defaults, []);
  assert.equal(sshState.safeParse({ ...legacy, defaults: [rule, { ...rule, origin: 'ssh://forge.example:22' }] }).success, false);
  for (const organizations of [[], [''], ['*'], ['Studio', 'Studio'], ['a/b'], ['a..b'], ['.org'], ['org.'], ['org '],
    ['a'.repeat(65)], Array.from({ length: 65 }, (_, i) => `org-${i}`)]) {
    assert.equal(sshDefault.safeParse({ ...rule, organizations }).success, false);
  }
  for (const remote of ['git@FORGE.example:Studio/app.git', 'ssh://git@forge.example:22/data-lab.tools/app', 'ssh://forge.example/Studio/示例.git']) {
    assert.equal(matchSshDefault([rule], remote), rule);
  }
  for (const remote of ['https://forge.example/Studio/app', 'ssh://forge.example:2222/Studio/app', 'git@other:Studio/app',
    'git@forge.example:studio/app', 'git@forge.example:Studio2/app', 'git@forge.example:Studio/group/app',
    'git@forge.example:Studio/../app', 'git@forge.example:Studio%2fother/app', 'git@forge.example:Studio/.git',
    'git@forge.example:Studio/app/', 'ssh://forge.example/Studio//app']) {
    assert.equal(matchSshDefault([rule], remote), undefined, remote);
  }
});

test('machine defaults require explicit selection and cover only repositories on the same SSH origin', () => {
  const site = { origin: 'ssh://forge.example', keyId: randomUUID() };
  const machine = sshDefault.parse({ ...site, scope: 'machine' });
  for (const invalid of [{}, { scope: 'other' }, { scope: 'organizations' }, { scope: 'machine', organizations: ['team'] }]) {
    assert.equal(sshDefault.safeParse({ ...site, ...invalid }).success, false);
  }
  const team = sshDefault.parse({ ...site, organizations: ['team'] });
  assert.equal(sshState.safeParse({ kind: 'state', version: 1, origins: [], hosts: [], keys: [], mappings: [],
    defaults: [team, machine] }).success, false);
  for (const remote of ['git@FORGE.example:alice/private.git', 'ssh://git@forge.example:22/team/app',
    'ssh://forge.example/group/subgroup/示例.git']) {
    assert.equal(matchSshDefault([machine], remote), machine, remote);
  }
  for (const remote of ['https://forge.example/alice/app', 'ssh://forge.example:2222/alice/app', 'git@other:alice/app',
    'git@forge.example:app', 'git@forge.example:alice/../app', 'git@forge.example:team/nested/.git', 'git@forge.example:alice/app/']) {
    assert.equal(matchSshDefault([machine], remote), undefined, remote);
  }
});

test('elapsed and stale transitions use server instants; date changes at local midnight', () => {
  const run = nowSchema.parse({
    runId: randomUUID(), laneId: null, slug: 'live', title: 'Run', submittedBy: 'one', actors: ['one'],
    summary: '', version: 1, startedAt: 123, lastHeartbeatAt: 456, staleAfterSec: 12,
  });
  assert.equal(isStale(run, 12455), false);
  assert.equal(isStale(run, 12456), true);
  assert.equal(duration(90061000), '1天1小时');
  const midnight = new Date(2028, 2, 1).getTime();
  assert.equal(localDate(midnight - 1), '2028-02-29');
  assert.equal(localDate(midnight), '2028-03-01');
});

test('activity report schema validates live fleet batches and rejects malformed or duplicate instances', () => {
  const now = Date.now();
  const valid = activityReportSchema.parse({
    collector: {
      collectorId: 'host:dev-pc',
      label: 'Dev PC',
      staleAfterSec: 45,
      sources: [{ client: 'OMP', ok: true, detail: '2 active' }],
    },
    reportedAt: now,
    instances: [{
      instanceId: 'omp:sess-1',
      client: 'OMP',
      title: '发布校验',
      host: 'Tern',
      mode: '冲刺',
      projectId: null,
      workspaceLabel: 'local',
      parentId: 'agy:conv-1',
      unlinked: false,
      nodeIds: [],
      phase: 'running',
      startedAt: now - 30_000,
      lastSeenAt: now,
      spend: { kind: 'actual', value: 1.42, note: 'OMP 实付' },
      segments: [{ from: now - 30_000, to: null, phase: 'running' }],
      events: [{ at: now - 30_000, label: '开始执行' }],
      actions: [],
      staleAfterSec: 60,
    }],
  });
  assert.equal(valid.replaceCollector, true);
  assert.equal(isLiveActivityPhase(valid.instances[0].phase), true);
  assert.equal(isLiveActivityPhase('done'), false);
  assert.equal(activityReportSchema.safeParse({
    ...valid,
    instances: [valid.instances[0], valid.instances[0]],
  }).success, false);
  assert.equal(activityReportSchema.safeParse({
    ...valid,
    instances: [{ ...valid.instances[0], startedAt: now, lastSeenAt: now - 60_000 }],
  }).success, false);
});
