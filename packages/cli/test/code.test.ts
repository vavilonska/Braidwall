import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { getRequestListener } from '@hono/node-server';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import type { Actor, CodeAnswer, CodeBindingResult, CodeMap, CodeStatus, Lane, ManagedActor, NowItem, Project, WallNode } from '@braidwall/shared';
import { createIndexer } from '../../indexer/src/service.ts';
import { fixture, listenHttp } from '../../server/test/fixture.ts';
import { consumer } from './consumer.ts';

interface Reply { isError?: boolean; content: { text: string }[] }

async function indexed(t: TestContext) {
  const internal = createServer();
  const indexerKey = randomBytes(32).toString('hex');
  const { origin: indexerUrl } = await listenHttp(internal);
  const f = await fixture({ indexerUrl, indexerKey });
  const adminHeaders = await f.login();
  async function admin<T>(path: string, body?: object, method?: string) {
    const res = await f.request(path, { method, body, headers: adminHeaders });
    assert.ok(res.ok, `${path}: ${res.status}`);
    return await res.json() as T;
  }
  const project = await admin<Project>('/projects', {slug:'project', name:'Notes'});
  const base = `/projects/${project.id}`;
  const indexer = createIndexer({ repositories: [{ projectId: project.id, repositoryId:'notes', repository:'Notes', provider:'local' }],
    pollSeconds:300, workspaceTtlSeconds:3600 }, join(f.dir, 'index'), indexerKey);
  internal.on('request', getRequestListener(indexer.app.fetch));
  t.after(async () => {
    const done = once(internal, 'close');
    internal.close(); internal.closeAllConnections();
    await done;
    await indexer.close();
    await f.close();
  });
  return { f, admin, project, base, cli: consumer(t) };
}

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
  await cli.ok([...flags, 'link']);
  assert.match(await cli.reject([...flags, 'code', 'status']), /HTTP 404/);
  await cli.reject([...flags, ...local]);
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
    const unsafe = await call({ provider: 'git', remote: 'https://user:private@example.invalid/a/b' });
    assert.ok(unsafe.isError);
    assert.doesNotMatch(unsafe.content[0].text, /private/);
    const git = await call({ provider: 'gitea', remote: 'https://example.invalid/a/b' });
    assert.ok(git.isError);
    assert.match(git.content[0].text, /HTTP 422/);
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
  writeFileSync(join(directory, '.git', 'config'), '[remote "origin"]\n  url = https://example.invalid/a/b\n');
  await cli.ok([...second, 'link'], { directory });
  assert.equal((await binding(other.id)).binding, null);
  assert.doesNotMatch(await cli.reject([...bind, '--provider', 'git'], { directory }), /HTTP \d{3}/);
  await cli.reject([...bind, '--provider', 'local', '--path', directory], { directory });
  await cli.reject([...bind, '--provider', 'local', '--project', target.id], { directory });
  assert.match(await cli.reject([...bind, '--provider', 'git', '--remote', 'https://example.invalid/a/b', '--branch', 'feature/test'],
    { directory }), /HTTP 422/);
  assert.equal((await binding(other.id)).binding, null);
  const created = await cli.ok<CodeBindingResult>([...second, ...local, '--repository', 'Second'], { directory });
  assert.equal(created.binding?.repository, 'Second');
  assert.deepEqual(await binding(other.id), created);
  assert.notEqual(created.binding?.repositoryId, baseStatus.repositoryId);
  const replay = await cli.ok<CodeBindingResult>(['--admin', '--url', f.origin, '--project', other.id, ...local, '--repository', 'Second'],
    { directory, env: { BRAIDWALL_ADMIN_PASSWORD: f.adminPassword } });
  assert.deepEqual(replay, created);
});

test('standalone CLI → authenticated gateway → real graph → same MCP for discovery, work and handoff', async t => {
  const { f, admin, project, base, cli } = await indexed(t);
  const root = join(cli.root, 'synthetic checkout');
  mkdirSync(join(root, 'src'), { recursive:true });
  const directory = { directory:root };
  const { token } = await admin<{token:string}>('/tokens', {kind:'join', projects:[project.id]});
  const profile = ['--profile','work'];
  const { actor } = await cli.ok<{actor:Actor}>(['enroll','--url',f.origin,...profile,'--slug','worker','--name','Worker'], {stdin:token});
  const flags = [...profile,'--project',project.id];
  await cli.ok([...flags,'link'], directory);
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
    for (const override of [{workspace:'bob'},{projectId:'other'},{projectPath:'..'},{remote:'other'},{actorId:'victim'}]) {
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
    const run = await call<NowItem>('now_start',{slug:'test-change', title:'Test change',laneId:lane.id,
      codeRefs:[{path,revision,symbol:publish.id}]});
    const {node} = await call<{node:WallNode}>('now_finish',{runId:run.runId,expectedVersion:run.version,
      promote:{slug:'result',laneId:lane.id,status:'done'}});
    const summary = await call<{nodes:{id:string}[]}>('board',{target:node.id});
    assert.equal(summary.nodes[0].id,node.id);
    assert.ok(!('actors' in summary));
    const wall = await call<object>('board',{full:true});
    assert.ok('actors' in wall && !JSON.stringify(wall).includes(path));
    const links = await admin<{id:string;refs:{symbol:string}[]}[]>(`${base}/code/links`);
    assert.equal(links.find(link => link.id === node.id)?.refs[0].symbol,publish.id);
    const current = (await admin<ManagedActor[]>('/actors')).find(item => item.id === actor.id);
    assert.ok(current);
    const setProjects = (expectedVersion: number, projects: string[]) => admin<ManagedActor>(`/actors/${actor.id}`,
      {expectedVersion,allProjects:false,projects}, 'PATCH');
    const removed = await setProjects(current.profileVersion,[]);
    assert.match(await cli.reject([...sync,'--allow-upload'],directory),/scope/i);
    assert.ok((await raw('board')).isError);
    assert.ok((await raw('code_status')).isError);
    assert.ok((await raw('code_explore',{query:'publishNote'})).isError);
    const denied = await raw('code_explore',{query:'saveNote',source:true});
    assert.ok(denied.isError);
    assert.doesNotMatch(denied.content[0].text,/private_body_marker/);

    await setProjects(removed.profileVersion,[project.id]);
    assert.ok(!(await raw('board')).isError);
    assert.deepEqual((await call<CodeStatus>('code_status')).permissions,empty.permissions);
    const result = await call<CodeAnswer>('code_explore',{query:'saveNote'});
    assert.ok(!result.text.includes('private_body_marker'));
    const restored = await call<CodeAnswer>('code_explore',{query:'saveNote',source:true,mode:'explore'});
    assert.equal(restored.revision,revision);
    assert.match(restored.text,/private_body_marker/);
  }, root);
});
