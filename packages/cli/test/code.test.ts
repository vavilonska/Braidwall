import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import {
  sshState, type Actor, type Board, type CodeAnswer, type CodeBindingResult, type CodeIndexSettings, type CodeMap, type CodeStatus,
  type Lane, type ManagedActor, type NowItem, type Project, type WallNode,
} from '@braidwall/shared';
import { startSshFixture } from '../../indexer/test/ssh-fixture.ts';
import { listenHttp } from '../../server/test/fixture.ts';
import { indexed } from './indexed.ts';

interface Reply { isError?: boolean; content: { text: string }[] }

test('binding needs explicit project and live full grants; workspace MCP binds only its base', async t => {
  const { f, admin, cli } = await indexed(t);
  const target = await admin<Project>('/projects', { slug: 'target', name: 'Target' });
  const other = await admin<Project>('/projects', { slug: 'other', name: 'Other' });
  const binding = (id: string) => admin<CodeBindingResult>(`/projects/${id}/code/binding`);
  const { token } = await admin<{ token: string }>('/tokens', { kind: 'join', projects: [target.id] });
  const profile = ['--profile', 'binder'];
  const { actor } = await cli.ok<{ actor: Actor }>(['enroll', '--url', f.origin, ...profile, '--slug', 'binder', '--name', 'Binder'], { stdin: token });
  const flags = [...profile, '--project', target.id];
  const local = ['code', 'bind', '--provider', 'local'];
  const ssh = 'ssh://git@forge.example:2222/team/notes.git';
  const scp = 'git@forge.example:team/notes.git';
  const secret = 'ssh://git:private@forge.example:2222/team/notes.git';
  await cli.ok([...flags, 'link']);
  assert.match(await cli.reject([...flags, 'code', 'status']), /HTTP 404.*not bound/i);
  await cli.reject([...flags, ...local]);
  assert.match(await cli.reject([...flags, 'code', 'bind', '--provider', 'git', '--from-origin']), /allProjects.*canCreateProjects/);
  const grant = async (allProjects: boolean, canCreateProjects: boolean) => {
    const current = (await admin<ManagedActor[]>('/actors')).find(item => item.id === actor.id)!;
    await admin(`/actors/${actor.id}`, {
      expectedVersion: current.profileVersion, allProjects, canCreateProjects, projects: allProjects ? [] : [target.id],
    }, 'PATCH');
  };
  await cli.mcp<Reply & { tools: { name: string }[] }>([...flags, '--workspace', 'edit'], async rpc => {
    const listed = async () => (await rpc('tools/list', {})).tools.some(tool => tool.name === 'code_bind');
    const call = (args: object, name = 'code_bind') => rpc('tools/call', { name, arguments: args });
    const source = { provider: 'local' };
    assert.equal(await listed(), false);
    await grant(true, false);
    assert.equal(await listed(), false);
    assert.ok((await call(source)).isError);
    assert.match((await call({ provider: 'git', remote: ssh })).content[0].text, /canCreateProjects/);
    await grant(true, true);
    assert.ok(await listed());
    await grant(false, true);
    assert.ok((await call(source)).isError);
    assert.equal(await listed(), false);
    await grant(true, true);
    for (const extra of [{ projectId: other.id }, { project: other.id }, { workspace: 'edit' }, { path: '..' },
      { repository: '../other' }, { token: 'private' }, { actorId: actor.id }, { remote: 'https://example.invalid/a/b' }]) {
      assert.ok((await call({ ...source, ...extra })).isError);
    }
    for (const remote of ['https://user:private@example.invalid/a/b', secret]) {
      const unsafe = await call({ provider: 'git', remote });
      assert.ok(unsafe.isError);
      assert.doesNotMatch(unsafe.content[0].text, /private|HTTP \d{3}/);
    }
    const injected = await call({ provider: 'git', remote: ssh, fromOrigin: true });
    assert.ok(injected.isError);
    assert.doesNotMatch(injected.content[0].text, /HTTP \d{3}/);
    for (const remote of ['https://example.invalid/a/b', ssh, scp, 'ssh://forge.example/team/notes.git']) {
      const git = await call({ provider: 'gitea', remote });
      assert.ok(git.isError);
      assert.match(git.content[0].text, /HTTP 422.*Git origin/i);
      assert.doesNotMatch(git.content[0].text, /deploy key/i);
    }
    for (const name of ['code_rebind', 'code_unbind', 'code_sync']) assert.ok((await call(source, name)).isError);
    assert.equal((await binding(target.id)).binding, null);
    const created = await call(source);
    assert.ok(!created.isError, created.content[0].text);
    const result = JSON.parse(created.content[0].text) as CodeBindingResult;
    assert.equal(result.binding?.repository, 'local');
    assert.deepEqual(await binding(target.id), result);
    assert.equal((await binding(other.id)).binding, null);
    const conflict = await call({ ...source, repository: 'different' });
    assert.ok(conflict.isError);
    assert.match(conflict.content[0].text, /HTTP 409/);
    assert.deepEqual(await binding(target.id), result);
  });
  const baseStatus = await cli.ok<CodeStatus>([...flags, 'code', 'status']);
  assert.equal(baseStatus.state, 'empty');
  assert.equal(baseStatus.files, 0);
  const second = [...profile, '--project', other.id];
  await cli.reject([...profile, ...local]);
  await cli.reject([...second, ...local]);
  const directory = join(cli.root, 'unlinked');
  mkdirSync(directory);
  const bind = [...second, 'code', 'bind'];
  mkdirSync(join(directory, '.git'));
  const config = join(directory, '.git', 'config');
  const origin = `[remote "origin"]\n  url = "${ssh}"\n  pushurl = ${secret}\n`;
  writeFileSync(config, origin);
  await cli.ok([...second, 'link'], { directory });
  assert.equal((await binding(other.id)).binding, null);
  assert.doesNotMatch(await cli.reject([...bind, '--provider', 'git'], { directory }), /HTTP \d{3}/);
  await cli.reject([...bind, '--provider', 'local', '--path', directory], { directory });
  await cli.reject([...bind, '--provider', 'local', '--project', target.id], { directory });
  assert.match(await cli.reject([...bind, '--provider', 'git', '--remote', 'https://example.invalid/a/b', '--branch', 'feature/test'],
    { directory }), /HTTP 422/);
  const git = [...bind, '--provider', 'gitea'];
  for (const args of [['--remote', ssh], ['--remote', scp], ['--from-origin']]) {
    const error = await cli.reject([...git, ...args], { directory });
    assert.match(error, /HTTP 422.*Git origin/i);
    assert.doesNotMatch(error, /deploy key|private|forge\.example/i);
  }
  for (const args of [[...git, '--remote', secret], [...git, '--remote', ssh, '--from-origin'], [...second, ...local, '--from-origin']]) {
    assert.doesNotMatch(await cli.reject(args, { directory }), /private|HTTP \d{3}/);
  }
  for (const contents of [origin + `  url = ${scp}\n`, `[remote "origin"]\n  url = ${secret}\n`, '[remote "private"\n']) {
    writeFileSync(config, contents);
    assert.doesNotMatch(await cli.reject([...git, '--from-origin'], { directory }), /private|forge\.example|HTTP \d{3}/);
  }
  assert.equal((await binding(other.id)).binding, null);
  const created = await cli.ok<CodeBindingResult>([...second, ...local, '--repository', 'Second'], { directory });
  assert.equal(created.binding?.repository, 'Second');
  assert.deepEqual(await binding(other.id), created);
  assert.notEqual(created.binding?.repositoryId, baseStatus.repositoryId);
  const replay = await cli.ok<CodeBindingResult>(['--admin', '--url', f.origin, '--project', other.id, ...local, '--repository', 'Second'],
    { directory, env: { BRAIDWALL_ADMIN_PASSWORD: f.adminPassword } });
  assert.deepEqual(replay, created);
});

test('CLI and MCP bind over SSH with exact project mappings or organization-scoped site defaults', async t => {
  const { f, admin, adminHeaders, cli, whenIdle } = await indexed(t);
  const forge = await startSshFixture(f.dir);
  t.after(() => forge.close());
  const project = await admin<Project>('/projects', { slug: 'ssh-target', name: 'SSH target' });
  const other = await admin<Project>('/projects', { slug: 'ssh-other', name: 'Other' });
  const settingsPath = '/admin/code/settings';
  const { version, pollSeconds, workspaceTtlSeconds } = await admin<CodeIndexSettings>(settingsPath);
  await admin(settingsPath, { expectedVersion: version, pollSeconds, workspaceTtlSeconds, gitOrigins: [forge.origin] }, 'PATCH');
  const path = '/admin/code/ssh';
  let state = sshState.parse(await admin(path));
  const update = async (body: object) => {
    state = sshState.parse(await admin(path, { ...body, expectedVersion: state.version }));
  };
  await update({ action: 'generate', name: 'Deploy' });
  const [{ id: keyId, active }] = state.keys;
  forge.authorize(active.publicKey);
  const untrusted = await f.request(`/projects/${project.id}/code/bind`, {
    headers: adminHeaders, body: { provider: 'gitea', remote: forge.remote },
  });
  assert.equal(untrusted.status, 422);
  assert.equal((await untrusted.json() as { reason: string }).reason, 'ssh_host_untrusted');
  await update({ action: 'trust', origin: forge.origin, fingerprint: forge.fingerprint });
  await update({ action: 'map', projectId: project.id, remote: forge.remote, keyId });
  assert.deepEqual(await admin(`/projects/${project.id}/code/binding`), { binding: null });
  const { token } = await admin<{ token: string }>('/tokens', { kind: 'join', allProjects: true, canCreateProjects: true, projects: [] });
  const profile = ['--profile', 'reader'];
  await cli.ok(['enroll', '--url', f.origin, ...profile, '--slug', 'reader', '--name', 'Reader'], { stdin: token });
  const unmapped = await cli.reject([...profile, '--project', other.id, 'code', 'bind', '--provider', 'gitea',
    '--remote', forge.remote]);
  assert.match(unmapped, /HTTP 422.*SSH/i);
  assert.doesNotMatch(unmapped, /Git origin|verify the SSH host/i);
  const bindMcp = (target: Project, branch: string, revision: string) => cli.mcp<Reply>([...profile, '--project', target.id], async rpc => {
    const bind = (extra: object = {}) => rpc('tools/call', { name: 'code_bind',
      arguments: { provider: 'gitea', remote: forge.remote, ...extra } });
    assert.ok((await bind({ keyId })).isError);
    const missing = await bind({ branch: 'missing' });
    assert.ok(missing.isError);
    assert.match(missing.content[0].text, /HTTP 422.*branch/i);
    const result = await bind();
    assert.ok(!result.isError, result.content[0].text);
    const response = JSON.parse(result.content[0].text) as CodeBindingResult;
    assert.equal(response.binding?.remote, forge.remote);
    assert.equal(response.binding?.branch, branch);
    for (const value of [keyId, active.publicKey, active.fingerprint, forge.fingerprint]) assert.ok(!result.content[0].text.includes(value));
    await whenIdle();
    const status = await rpc('tools/call', { name: 'code_status', arguments: {} });
    assert.equal(JSON.parse(status.content[0].text).revision, revision);
  });
  await bindMcp(project, 'main', forge.revision);

  // Keep the two branches on different commits so status verifies the actual pull.
  const releaseRevision = forge.revision;
  const mainRevision = forge.advance();
  forge.setHead('release/next');
  const site = { action: 'setDefault', origin: forge.origin, keyId };
  await update({ ...site, organizations: ['Team'] });
  mkdirSync(join(cli.cwd, '.git'));
  writeFileSync(join(cli.cwd, '.git', 'config'),
    `[remote "origin"]\n  url = ${forge.remote}\n[branch "main"]\n  remote = origin\n  merge = refs/heads/main\n`);
  const flags = [...profile, '--project', other.id, 'code'];
  const fromOrigin = [...flags, 'bind', '--provider', 'gitea', '--from-origin'];
  const denied = await cli.reject(fromOrigin);
  assert.match(denied, /HTTP 422.*SSH/i);
  assert.doesNotMatch(denied, /Team|127\.0\.0\.1/);
  assert.deepEqual(await admin(`/projects/${other.id}/code/binding`), { binding: null });

  await update({ ...site, organizations: ['team'] });
  const automatic = await cli.ok<CodeBindingResult>(fromOrigin);
  assert.equal(automatic.binding?.remote, forge.remote);
  assert.equal(automatic.binding?.branch, 'release/next');
  await whenIdle();
  assert.equal((await cli.ok<CodeStatus>([...flags, 'status'])).revision, releaseRevision);

  const manual = await admin<Project>('/projects', { slug: 'ssh-manual', name: 'Manual branch' });
  const git = [...profile, '--project', manual.id, 'code'];
  const selected = await cli.ok<CodeBindingResult>([...git, 'bind', '--provider', 'git', '--remote', forge.remote, '--branch', 'main']);
  assert.equal(selected.binding?.branch, 'main');
  await whenIdle();
  assert.equal((await cli.ok<CodeStatus>([...git, 'status'])).revision, mainRevision);

  const target = await admin<Project>('/projects', { slug: 'ssh-auto', name: 'Automatic branch' });
  await bindMcp(target, 'release/next', releaseRevision);
  assert.deepEqual(sshState.parse(await admin(path)).mappings, state.mappings);
});

test('full boards work without a binding and never reuse links after a repository change', async t => {
  const { f, admin, cli } = await indexed(t);
  const project = await admin<Project>('/projects', { slug: 'changes', name: 'Changes' });
  const base = `/projects/${project.id}`;
  const run = await admin<NowItem>(`${base}/now/start`, { slug: 'active', title: 'Active' });
  const flags = ['--project', project.id];
  const adminArgs = ['--admin', '--url', f.origin, ...flags, 'project', 'board'];
  const credentials = { env: { BRAIDWALL_ADMIN_PASSWORD: f.adminPassword } };
  assert.deepEqual((await cli.ok<Board>(adminArgs, credentials)).now, [run]);

  const { token } = await admin<{ token: string }>('/tokens', { kind: 'join', projects: [project.id] });
  const profile = ['--profile', 'reader'];
  await cli.ok(['enroll', '--url', f.origin, ...profile, '--slug', 'reader', '--name', 'Reader'], { stdin: token });
  await cli.mcp<Reply>([...profile, ...flags, '--workspace', 'edit'], async rpc => {
    const current = async () => {
      const reply = await rpc('tools/call', { name: 'board', arguments: { full: true } });
      assert.ok(!reply.isError, reply.content[0].text);
      return JSON.parse(reply.content[0].text) as Board;
    };
    assert.deepEqual((await current()).now, [run]);
    const { binding } = await admin<CodeBindingResult>(`${base}/code/bind`, { provider: 'local' });
    assert.ok(binding);
    const codeRefs = [{ path: 'private.ts', revision: 'a'.repeat(64) }];
    const other = await admin<NowItem>(`${base}/now/start`, { slug: 'other', title: 'Other', codeRefs });
    for (const board of [await cli.ok<Board>(adminArgs, credentials), await current()]) {
      assert.deepEqual(board.now.find(item => item.runId === run.runId), run);
      assert.deepEqual(board.now.find(item => item.runId === other.runId), { ...other, codeRefs });
    }
    await admin(`${base}/code/binding`, {
      expectedRepositoryId: binding.repositoryId, binding: { provider: 'local', repository: 'replacement' },
    }, 'PATCH');
    assert.deepEqual((await current()).now.find(item => item.runId === other.runId), other);
  });
});

async function checkout(t: TestContext) {
  const site = await indexed(t);
  const { f, admin, project, cli } = site;
  const root = join(cli.root, 'synthetic checkout');
  mkdirSync(join(root, 'src'), { recursive:true });
  const directory = { directory:root };
  const { token } = await admin<{token:string}>('/tokens', {kind:'join', projects:[project.id]});
  const profile = ['--profile','work'];
  const { actor } = await cli.ok<{actor:Actor}>(['enroll','--url',f.origin,...profile,'--slug','worker','--name','Worker'], {stdin:token});
  const flags = [...profile,'--project',project.id];
  await cli.ok([...flags,'link'], directory);
  return { ...site, root, directory, actor, flags };
}

test('one actual local fallback is reported once; line display preserves the indexed answer despite local drift', async t => {
  const { cli, root, directory, flags, actor, project } = await checkout(t);
  const file = join(root, 'src', 'notes.ts');
  // Put an escaped quote and a supplementary character at the display boundary.
  const wide = '界'.repeat(237) + '"𠀀';
  const source = [
    'export function saveNote() {',
    '  const detail = `',
    wide + 'long tail',
    '`;',
    '  return "private_body_marker" + detail;',
    '}',
  ].join('\n');
  writeFileSync(file, source);
  const sync = [...flags, 'code', 'sync'];
  await cli.ok([...sync, '--dry-run'], directory);
  const { revision } = await cli.ok<{ revision: string }>([...sync, '--allow-upload'], directory);
  const reports = async () => (await cli.ok<CodeStatus>([...flags, 'code', 'status'], directory)).stats.reportedFallbacks;
  const explore = [...flags, 'code', 'explore', '--revision', revision, '--query'];
  const caller = 'export function publishNote() { return saveNote(); }\n';
  writeFileSync(file, caller + source);
  const miss = await cli.ok<CodeAnswer>([...explore, '谁调用了 saveNote？'], directory);
  assert.equal(miss.outcome, 'miss');
  assert.ok(miss.receipt);
  assert.doesNotMatch(miss.text, /private_body_marker/);
  assert.equal(await reports(), 0);

  const site = await text(createReadStream(file, { end: Buffer.byteLength(caller) - 1 }));
  assert.match(site, /publishNote\(\) \{ return saveNote\(\)/);
  const args = [...explore, 'saveNote', '--mode', 'quick', '--source', '--source-lines', '6', '--fallback-for', miss.receipt];
  const regular = await cli.run(args, directory);
  assert.equal(regular.code, 0, regular.stderr);
  assert.doesNotMatch(regular.stdout.trimEnd(), /[\r\n]/);
  const { text: original, receipt, ...metadata } = JSON.parse(regular.stdout) as CodeAnswer & { localWarning?: string };
  assert.ok(receipt && metadata.localWarning);
  assert.equal(metadata.revision, revision);
  assert.equal(metadata.outcome, 'hit');
  assert.equal(metadata.truncated, true);
  assert.equal(metadata.tokens, countTokens(original));
  assert.match(original, /private_body_marker/);
  assert.doesNotMatch(original, /publishNote/);
  assert.ok(original.split('\n').some(line => line.includes(wide) && Buffer.byteLength(JSON.stringify(line)) > 720));
  assert.equal(await reports(), 1);

  const lines = await cli.run([...args, '--lines'], directory);
  assert.equal(lines.code, 0, lines.stderr);
  for (const line of lines.stdout.split('\n')) assert.ok(Buffer.byteLength(line) < 768);
  const { textChunks, receipt: nextReceipt, ...rest } = JSON.parse(lines.stdout);
  assert.ok(nextReceipt);
  assert.deepEqual(rest, metadata);
  assert.ok(Array.isArray(textChunks));
  for (const chunk of textChunks) {
    assert.ok(typeof chunk === 'string' && chunk.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(chunk)) <= 720);
    assert.doesNotMatch(chunk, /\n[\s\S]/);
  }
  assert.equal(textChunks.join(''), original);
  await cli.mcp<Reply>(flags, async rpc => {
    const query = { query: 'saveNote', mode: 'quick', revision, lines: true };
    const request = (args: object) => rpc('tools/call', { name: 'code_explore', arguments: args });
    const reply = await request({ ...query, source: true, sourceLines: 6 });
    assert.ok(!reply.isError, reply.content[0].text);
    const formatted = reply.content[0].text;
    assert.ok(formatted.split('\n').every(line => Buffer.byteLength(line) < 768));
    const { textChunks: chunks, receipt: mcpReceipt, ...mcpMetadata } = JSON.parse(formatted);
    assert.ok(mcpReceipt);
    assert.deepEqual(mcpMetadata, metadata);
    assert.deepEqual(chunks, textChunks);
    const location = await request(query);
    assert.ok(!location.isError);
    assert.doesNotMatch(JSON.parse(location.content[0].text).textChunks.join(''), /private_body_marker/);
  }, root);
  assert.equal(await reports(), 1);

  await t.test('line display rejects malformed answers and credentials spanning chunks before writing anything', async t => {
    // The real upload policy excludes credentials; only an isolated HTTP peer sends these replies.
    const identity = { role: 'actor', actor, projects: [project.id] };
    let answer: object = { ...metadata, text: 'x'.repeat(714) + 'bw_claim_forbidden' };
    const endpoint = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url === '/api/v1/whoami' ? identity : answer));
    });
    const { origin } = await listenHttp(endpoint);
    t.after(() => { endpoint.close(); });
    const env = { BRAIDWALL_URL: origin, BRAIDWALL_TOKEN: `bw_act_${randomUUID()}` };
    const command = ['--project', project.id, 'code', 'explore', '--query', 'saveNote', '--lines'];
    assert.match(await cli.reject(command, { env }), /credential/);
    answer = metadata;
    assert.match(await cli.reject(command, { env }), /Invalid code answer\./);
  });
});

test('standalone CLI → authenticated gateway → real graph → same MCP for discovery, work and handoff', async t => {
  const { f, admin, project, base, cli, root, directory, actor, flags } = await checkout(t);
  const lane = await admin<Lane>(`${base}/lanes`, {slug:'work',name:'Work'});
  const source = [
    'export function saveNote() { return "private_body_marker"; }',
    'export function publishNote() { return saveNote(); }',
    'export function submitDraft() { return publishNote(); }',
  ].join('\n');
  const path = 'src/notes.ts';
  writeFileSync(join(root,path), source);
  writeFileSync(join(root,'.env'), 'never publish this file');
  const sync = [...flags,'code','sync'];
  const preview = await cli.ok<{dryRun:boolean}>([...sync,'--dry-run'],directory);
  assert.ok(preview.dryRun);
  const empty = await cli.ok<CodeStatus>([...flags,'code','status'],directory);
  assert.equal(empty.state,'empty');
  assert.deepEqual(empty.permissions,['code.read','code.source','code.sync']);
  const {revision} = await cli.ok<{revision:string}>([...sync,'--allow-upload'],directory);
  const status = await cli.ok<CodeStatus>([...flags,'code','status'],directory);
  assert.equal(status.files,1);
  assert.equal(status.revision,revision);
  const symbols = await admin<CodeMap>(`${base}/code/map`,{view:'symbols',query:'publishNote'});
  const publish = symbols.nodes.find(n => n.name === 'publishNote');
  assert.ok(publish);
  const graph = await admin<CodeMap>(`${base}/code/map`,{view:'calls',symbol:publish.id});
  assert.ok(graph.edges.some(e => e.source === publish.id && graph.nodes.find(n => n.id === e.target)?.name === 'saveNote'));
  assert.ok(graph.edges.some(e => e.target === publish.id && graph.nodes.find(n => n.id === e.source)?.name === 'submitDraft'));
  const extra = '\nexport function privateEdit() { return publishNote(); }';
  writeFileSync(join(root,path), source + extra);
  const overlay = await cli.ok<{uploaded:number}>([...sync,'--workspace','edit','--allow-upload'],directory);
  assert.equal(overlay.uploaded,1);
  const repeated = await cli.ok<{uploaded:number}>([...sync,'--workspace','edit','--allow-upload'],directory);
  assert.equal(repeated.uploaded,0);
  await cli.mcp<Reply>([...flags,'--workspace','edit'], async rpc => {
    const found = await rpc('tools/call',{name:'code_explore',arguments:{query:'privateEdit',mode:'quick'}});
    assert.ok(!found.isError, found.content[0].text);
    const match = JSON.parse(found.content[0].text) as CodeAnswer;
    assert.equal(match.workspace,'edit');
    assert.match(match.text,/privateEdit/);
  },root);
  const published = await cli.ok<CodeAnswer & {localWarning?:string}>([...flags,'code','explore','--query','privateEdit','--mode','quick'],directory);
  assert.equal(published.outcome,'miss');
  assert.ok(published.localWarning);
  writeFileSync(join(root,path), source);
  await cli.mcp<Reply>(flags, async rpc => {
    const raw = (name: string, args: object = {}) => rpc('tools/call', {name,arguments:args});
    const call = async <T>(name:string, args:object = {}) => {
      const reply = await raw(name,args);
      assert.ok(!reply.isError, reply.content[0].text);
      return JSON.parse(reply.content[0].text) as T;
    };
    for (const override of [{workspace:'bob'},{projectId:'other'},{projectPath:'..'},{remote:'other'},{actorId:'victim'},{lines:'true'}]) {
      assert.equal((await raw('code_explore',{query:'saveNote',...override})).isError,true);
    }
    assert.equal((await raw('code_sync')).isError,true);
    const quick = await call<CodeAnswer>('code_explore',{query:'publishNote',mode:'quick',budget:160});
    assert.equal(quick.outcome,'hit');
    assert.equal(quick.revision,revision);
    assert.match(quick.text,/publishNote/);
    assert.ok(countTokens(quick.text) <= 160);
    assert.doesNotMatch(quick.text,/private_body_marker/);
    const flow = await call<CodeAnswer>('code_explore',{query:'submitDraft saveNote',mode:'explore',budget:900});
    for (const name of ['submitDraft','publishNote','saveNote']) assert.ok(flow.text.includes(name));
    const precise = await call<CodeAnswer>('code_explore',{query:'saveNote',mode:'precise'});
    assert.equal(precise.outcome,'unconfirmed');
    const full = await call<CodeAnswer>('code_explore',{query:'saveNote',source:true,mode:'explore',fallbackFor:precise.receipt});
    assert.match(full.text,/private_body_marker/);
    await call('code_explore',{query:'saveNote',mode:'quick',fallbackFor:precise.receipt});
    const {stats} = await call<CodeStatus>('code_status');
    assert.equal(stats.reportedFallbacks,1);
    assert.ok(stats.tokens >= full.tokens + flow.tokens + quick.tokens);
    const codeRefs = [{path,revision,symbol:publish.id}];
    const run = await call<NowItem>('now_start',{slug:'test-change', title:'Test change',laneId:lane.id,codeRefs});
    assert.deepEqual((await call<Board>('board',{full:true})).now, [{...run,codeRefs}]);
    assert.ok(!JSON.stringify(await call('board')).includes(path));
    const {node} = await call<{node:WallNode}>('now_finish',{runId:run.runId,expectedVersion:run.version,
      promote:{slug:'result',laneId:lane.id,status:'done'}});
    const summary = await call<{nodes:WallNode[]}>('board',{target:node.id});
    assert.deepEqual(summary.nodes.map(({ id, date, status, submittedBy }) => ({ id, date, status, submittedBy })),
      [{ id:node.id, date:node.date, status:'done', submittedBy:actor.id }]);
    assert.ok(!('actors' in summary));
    assert.ok(!JSON.stringify(summary).includes(path));
    assert.ok((await raw('board',{full:true,target:node.id})).isError);
    const wall = await call<Board>('board',{full:true});
    assert.deepEqual(wall.nodes,[{...node,codeRefs}]);
    assert.deepEqual(wall.now,[]);
    const command = [...flags,'project','board'];
    const read = await cli.run(command,directory);
    assert.equal(read.code,0,read.stderr);
    assert.ok(!read.stderr.includes(path));
    assert.deepEqual(JSON.parse(read.stdout).nodes,wall.nodes);
    const key = await admin<{token:string}>('/tokens',{kind:'write_key',projects:[project.id]});
    const alias = await cli.ok<Board>(['--project',project.id,'project','board'],{
      env:{BRAIDWALL_URL:f.origin,BRAIDWALL_TOKEN:key.token,BRAIDWALL_ACTOR:'worker'},
    });
    assert.deepEqual(alias.nodes,[node]);
    const filtered = await cli.ok<{nodes:WallNode[]}>([...command,'--slug',node.slug],directory);
    assert.deepEqual(filtered.nodes, summary.nodes);
    const publicViews = [alias,filtered,await admin(`${base}/board`),await admin(`${base}/snapshot`)];
    assert.ok(!JSON.stringify(publicViews).includes(path));
    const links = await admin<{id:string;refs:{symbol:string}[]}[]>(`${base}/code/links`);
    assert.equal(links.find(link => link.id === node.id)?.refs[0].symbol,publish.id);
    const current = (await admin<ManagedActor[]>('/actors')).find(item => item.id === actor.id);
    assert.ok(current);
    const setProjects = (expectedVersion: number, projects: string[]) => admin<ManagedActor>(`/actors/${actor.id}`,
      {expectedVersion,allProjects:false,projects}, 'PATCH');
    const removed = await setProjects(current.profileVersion,[]);
    assert.match(await cli.reject([...sync,'--allow-upload'],directory),/scope/i);
    assert.ok((await raw('board')).isError);
    const deniedBoard = await raw('board',{full:true});
    assert.ok(deniedBoard.isError);
    assert.ok(!deniedBoard.content[0].text.includes(path));
    assert.ok((await raw('code_status')).isError);
    assert.ok((await raw('code_explore',{query:'publishNote'})).isError);
    const denied = await raw('code_explore',{query:'saveNote',source:true});
    assert.ok(denied.isError);
    assert.doesNotMatch(denied.content[0].text,/private_body_marker/);
    const deniedLines = await cli.reject([...flags,'code','explore','--query','saveNote','--source','--lines'],directory);
    assert.match(deniedLines,/scope/i);
    assert.doesNotMatch(deniedLines,/private_body_marker/);

    await setProjects(removed.profileVersion,[project.id]);
    assert.ok(!(await raw('board')).isError);
    assert.deepEqual((await call<Board>('board',{full:true})).nodes,wall.nodes);
    assert.deepEqual((await call<CodeStatus>('code_status')).permissions,empty.permissions);
    const result = await call<CodeAnswer>('code_explore',{query:'saveNote'});
    assert.ok(!result.text.includes('private_body_marker'));
    const restored = await call<CodeAnswer>('code_explore',{query:'saveNote',source:true,mode:'explore'});
    assert.equal(restored.revision,revision);
    assert.match(restored.text,/private_body_marker/);
  }, root);
});
