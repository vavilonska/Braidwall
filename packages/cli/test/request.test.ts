import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import type { Actor, Board, Identity, ManagedActor, Project } from '@braidwall/shared';
import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { fixture, listenHttp } from '../../server/test/fixture.ts';
import { consumer } from './consumer.ts';

const submit = '/api/v1/auth/requests';
const status = submit + '/status';
const claim = submit + '/claim';
const secret = () => randomBytes(32).toString('base64url');
const args = (origin: string, profile: string, slug = profile.toLowerCase()) =>
  ['request', '--url', origin, '--profile', profile, '--slug', slug, '--name', 'Agent ' + slug];
const inject = (script: string) => ({ NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(script).toString('base64') });

// Do not tear down a shared server or profile directory until every child has exited.
async function together<T>(jobs: Promise<T>[]) {
  try { return await Promise.all(jobs); }
  catch (error) { await Promise.allSettled(jobs); throw error; }
}

async function endpoint(t: TestContext, handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const errors: unknown[] = [];
  const server = createServer((req, res) => {
    handle(req, res).catch(error => { errors.push(error); res.destroy(); });
  });
  const { origin } = await listenHttp(server);
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
    if (errors.length) throw errors[0];
  });
  return origin;
}

interface Ticket { requestId: string; code: string; pollSecret: string; claimSecret: string }
interface Row { slug: string; requestId: string; code: string; version: number; status: string }
interface Receipt { status: string; requestId: string; claimedActorId: string; claimedAt: number; version: number }
interface ToolReply { tools: { name: string; description: string }[]; content: { text: string }[]; isError?: boolean }

async function site(t: TestContext) {
  const f = await fixture({ seed: false });
  t.after(f.close);
  const headers = await f.login();
  async function admin<T>(path: string, body?: object, method?: string) {
    const response = await f.request(path, { body, headers, method });
    assert.ok(response.ok, `${path}: HTTP ${response.status}`);
    return await response.json() as T;
  }
  await admin('/admin/request-window', { expectedVersion: 1, mode: 'open' }, 'PATCH');
  const issue = async () => (await admin<{ token: string }>('/tokens', {
    kind: 'join', maxUses: 1, allProjects: true, projects: [],
  })).token;
  async function pending(slug: string, line: string, origin = f.origin) {
    const row = (await admin<{ requests: Row[] }>('/admin/requests')).requests.find(r => r.slug === slug);
    assert.ok(row && row.status === 'pending');
    for (const field of [origin, row.requestId, row.code]) assert.ok(line.includes(field), 'incomplete terminal challenge');
    assert.ok(!line.includes('Agent '), 'challenge includes applicant-controlled text');
    return row;
  }
  const approve = (row: Row, projects: string[] = []) => admin(`/admin/requests/${row.requestId}/approve`, {
    code: row.code, expectedVersion: row.version, allProjects: !projects.length, projects, canCreateProjects: true,
  });

  // Keep the real service and SQLite commit. Observe machine requests at the HTTP boundary,
  // so a lost reply cannot be mistaken for a claim which never reached the service.
  async function relay(onClaim?: (slug: string, reply: ServerResponse) => void) {
    const tickets = new Map<string, Ticket>();
    const claims: string[] = [];
    const origin = await endpoint(t, async (req, res) => {
      if (req.url === '/api/v1/whoami') {
        const response = await f.request('/whoami', { headers: { Authorization: req.headers.authorization! } });
        res.writeHead(response.status, { 'Content-Type': 'application/json' }).end(await response.text());
        return;
      }
      assert.ok([submit, status, claim].includes(req.url!));
      assert.equal(req.method, 'POST');
      const body = await json(req) as { requestId: string; slug: string };
      const response = await f.request(req.url!.slice('/api/v1'.length), { body });
      const text = await response.text();
      if (req.url === submit && response.ok) tickets.set(body.slug, JSON.parse(text));
      if (req.url === claim) {
        const entry = [...tickets].find(([, ticket]) => ticket.requestId === body.requestId);
        assert.ok(entry);
        claims.push(entry[0]);
        assert.equal(response.status, 200);
        onClaim?.(entry[0], res);
      }
      if (!res.destroyed) res.writeHead(response.status, { 'Content-Type': 'application/json' }).end(text);
    });
    function checkOutput(slug: string, output: string) {
      const ticket = tickets.get(slug)!;
      assert.ok(output.includes(ticket.requestId) && output.includes(ticket.code));
      assert.ok(!output.includes(ticket.pollSecret) && !output.includes(ticket.claimSecret), 'request secret leaked');
    }
    return { origin, claims, checkOutput };
  }
  return { f, admin, issue, pending, approve, relay };
}

test('HTTP Agent Kit: both release digests, standalone approval, old profile reuse and project-only MCP', async t => {
  const { f, admin, issue, pending, approve, relay } = await site(t);
  async function download(file: string) {
    const response = await fetch(`${f.origin}/agent-kit/${file}`, { redirect: 'error' });
    assert.equal(response.status, 200);
    return Buffer.from(await response.arrayBuffer());
  }
  const [bundle, skill, manifest] = await Promise.all(['braidwall.mjs', 'SKILL.md', 'SHA256SUMS'].map(download));
  const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
  const checks = [
    [bundle, 'braidwall.mjs', '../dist/braidwall.mjs'], [skill, 'SKILL.md', '../../../skills/braidwall/SKILL.md'],
  ] as const;
  for (const [bytes, , path] of checks) assert.equal(sha(bytes), sha(readFileSync(new URL(path, import.meta.url))));
  assert.deepEqual(manifest.toString().trim().split('\n').sort(), checks.map(([bytes, file]) => `${sha(bytes)}  ${file}`).sort());
  const skillTokens = countTokens(skill.toString('utf8'));
  assert.ok(skillTokens > 0 && skillTokens <= 500, `published Skill: ${skillTokens} tokens`);
  const app = consumer(t, bundle);
  const directory = join(app.root, 'offline help');
  mkdirSync(directory);
  const hint = join(directory, '.braidwall.json');
  writeFileSync(hint, '{broken');
  const pages: [string[], RegExp[]][] = [
    [[], [/SHA256SUMS/, /braidwall\.mjs/, /SKILL\.md/, /request --help/, /BRAIDWALL_TOKEN/]],
    [['request'], [/request window/, /claims once/]],
    [['enroll'], [/Join Token/, /hidden input/]],
    [['project'], [/allProjects/, /canCreateProjects/, /--idempotency-key/]],
    [['link'], [/hints/, /project board --summary/, /separate approval/]],
    [['code'], [/agentKit\.sha256/, /reconnect MCP/, /repository_unbound/, /indexer_disabled/, /503/, /syncing/]],
    [['code', 'bind'], [/allProjects/, /canCreateProjects/, /raw fetch URL/, /host fingerprint/, /422/]],
    [['code', 'sync'], [/--dry-run/, /deletions/, /separate approval/, /--workspace/, /workspaceRevision/]],
    [['now'], [/board --summary/, /codeRefs/, /staleAfterSec/, /--promote/, /--expected-version/, /--idempotency-key/]],
    [['snapshot'], [/sensitive/, /--admin --url/, /snapshot preview/, /--board-version/, /--confirmation/]],
  ];
  for (const [command, prerequisites] of pages) {
    const help = await app.run([...command, '--help'], { directory });
    assert.equal(help.code, 0, help.stderr);
    for (const prerequisite of prerequisites) assert.match(help.stdout, prerequisite);
  }
  assert.equal(existsSync(app.profiles), false);
  assert.deepEqual(readdirSync(directory), ['.braidwall.json']);
  assert.equal(readFileSync(hint, 'utf8'), '{broken');
  const old = ['--profile', 'agy-gemini'];
  const enrolled = await app.ok<{ actor: Actor }>(['enroll', '--url', f.origin, ...old, '--slug', 'agy-gemini', '--name', 'Synthetic'],
    { stdin: await issue() });
  const legacy = join(app.profiles, 'agy-gemini.json');
  const original = readFileSync(legacy);
  const project = await admin<Project>('/projects', { slug: 'allowed', name: 'Allowed' });
  const other = await admin<Project>('/projects', { slug: 'other', name: 'Other' });
  const profile = ['--profile', 'Worker'];
  const proxy = await relay();
  const submissions = [['worker', f.origin], ['denied', proxy.origin], ['cancelled', proxy.origin]];
  const [result, rejected, interrupted] = await together(submissions.map(([slug, origin]) => app.run(
    args(origin, slug === 'worker' ? 'Worker' : slug, slug), {
      // Windows child.kill('SIGINT') terminates the process instead of delivering the console event.
      env: slug === 'cancelled' && process.platform === 'win32' ? inject(`
        const write = process.stderr.write.bind(process.stderr);
        process.stderr.write = (...args) => {
          if (String(args[0]).includes('BW-')) setImmediate(() => process.emit('SIGINT'));
          return write(...args);
        };`) : undefined,
      async onPrompt(line, child) {
        const row = await pending(slug, line, origin);
        assert.ok(!existsSync(join(app.profiles, slug + '.json.lock')));
        if (slug === 'worker') await approve(row, [project.id]);
        else if (slug === 'denied') await admin(`/admin/requests/${row.requestId}/reject`, { expectedVersion: row.version });
        else if (process.platform !== 'win32') assert.ok(child.kill('SIGINT'));
      },
    })));
  assert.deepEqual(proxy.claims, []);
  proxy.checkOutput('denied', rejected.stderr);
  proxy.checkOutput('cancelled', interrupted.stderr);
  for (const failure of [rejected, interrupted]) {
    assert.notEqual(failure.code, 0);
    assert.equal(failure.stdout, '');
  }
  assert.equal(result.code, 0, result.stderr);
  const success = JSON.parse(result.stdout);
  assert.ok(result.stderr.includes(success.requestId));
  assert.deepEqual(success, {
    requestId: success.requestId, profile: 'Worker', serverUrl: f.origin, actor: success.actor,
    allProjects: false, projects: [project.id], canCreateProjects: true,
  });
  const path = join(app.profiles, 'worker.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['actorId', 'name', 'projects', 'serverUrl', 'token']);
  assert.equal(saved.name, 'Worker');
  assert.equal(saved.serverUrl, f.origin);
  assert.equal(saved.actorId, success.actor.id);
  assert.deepEqual(saved.projects, [project.id]);
  assert.ok(/^bw_act_[\w-]{43}$/.test(saved.token));
  app.verifyProfiles();
  type KitIdentity = Identity & { agentKit: { version: string; sha256: string; warning?: string } };
  const identity = await app.ok<KitIdentity>([...profile, 'whoami']);
  assert.equal(identity.agentKit.sha256, sha(bundle));
  assert.equal(identity.agentKit.warning, undefined);
  assert.equal((await app.run(['--version'])).stdout.trim(), identity.agentKit.version);
  assert.deepEqual(identity.actor, success.actor);
  assert.equal(identity.actor?.slug, 'worker');
  assert.equal(identity.canCreateProjects, true);
  assert.deepEqual((await app.ok<Project[]>([...profile, 'project', 'list'])).map(p => p.id), [project.id]);
  await app.reject([...profile, '--project', other.id, 'mcp']);
  await app.mcp<ToolReply>([...profile, '--project', project.id], async (rpc, instructions) => {
    const { tools } = await rpc('tools/list', {});
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'board', 'code_explore', 'code_status', 'lane_create', 'lane_delete', 'lane_update',
      'node_create', 'node_delete', 'node_update', 'now_dismiss', 'now_finish', 'now_heartbeat',
      'now_start', 'now_update', 'whoami',
    ]);
    const description = tools.find(tool => tool.name === 'code_explore')?.description;
    assert.ok(instructions && instructions.trim() && description && description.trim());
    const mcpTokens = countTokens(instructions) + countTokens(description);
    assert.ok(mcpTokens <= 200, `MCP instructions and code_explore: ${mcpTokens} tokens`);
    t.diagnostic(`o200k_base: published Skill ${skillTokens}, MCP instructions + code_explore ${mcpTokens}`);
    const call = (name: string, fields = {}) => rpc('tools/call', { name, arguments: fields });
    const denied = await call('code_bind', { provider: 'local' });
    assert.ok(denied.isError);
    assert.doesNotMatch(denied.content[0].text, /HTTP 404/);
    for (const name of ['request', 'enroll', 'approve', 'claim', 'project_create']) {
      assert.equal((await call(name)).isError, true);
    }
    assert.equal((await call('board', { projectId: other.id })).isError, true);
    const board: Board = JSON.parse((await call('board')).content[0].text);
    assert.equal(board.project.id, project.id);
    const whoami = async () => JSON.parse((await call('whoami')).content[0].text) as KitIdentity;
    const current = await whoami();
    assert.equal(current.actor?.id, saved.actorId);
    assert.deepEqual(current.agentKit, identity.agentKit);
    writeFileSync(join(app.cwd, 'braidwall.mjs'), '\n// new distribution\n', { flag:'a' });
    const previous = await whoami();
    assert.equal(previous.agentKit.sha256, sha(bundle));
    assert.match(previous.agentKit.warning!, /reconnect MCP/);
  });
  const replaced = await app.ok<KitIdentity>([...profile, 'whoami']);
  assert.notEqual(replaced.agentKit.sha256, sha(bundle));
  assert.match(replaced.agentKit.warning!, /SHA256SUMS.*reconnect MCP/);
  const actors = await admin<ManagedActor[]>('/actors');
  assert.ok(!actors.some(a => ['denied', 'cancelled'].includes(a.slug)));
  assert.deepEqual((await app.ok<Identity>([...old, 'whoami'])).actor, enrolled.actor);
  assert.ok(readFileSync(legacy).equals(original));
});

test('legacy 43-character profile and public IDs remain usable in packaged CLI and MCP', async t => {
  const { f, admin } = await site(t);
  const app = consumer(t);
  const name = 'worker-00000000-0000-4000-8000-00000000000f';
  // Also cover a slug that happens to be a canonical Base64URL encoding.
  const slug = 'worker-00000000-0000-4000-8000-000000000000';
  const project = await admin<Project>('/projects', { slug, name });
  const joinToken = await admin<{ token: string }>('/tokens', { kind: 'join', projects: [project.id] });
  const response = await f.request('/auth/enroll', { body: { token: joinToken.token, slug, name } });
  assert.equal(response.status, 200);
  const { actor, token } = await response.json() as { actor: Actor; token: string };
  const path = join(app.profiles, `${name}.json`);
  const original = JSON.stringify({ name, serverUrl: f.origin, actorId: actor.id, token, projects: [project.id] });
  mkdirSync(app.profiles, { recursive: true });
  writeFileSync(path, original, { flag: 'wx', mode: 0o600 });
  const profile = ['--profile', name];
  const scope = [...profile, '--project', project.id];
  assert.equal((await app.ok<Identity>([...profile, 'whoami'])).actor?.slug, slug);
  assert.equal((await app.ok<Board>([...scope, 'project', 'board'])).project.name, name);
  await app.mcp<ToolReply>(scope, async rpc => {
    const call = async (name: string) => {
      const reply = await rpc('tools/call', { name, arguments: {} });
      assert.ok(!reply.isError);
      return JSON.parse(reply.content[0].text);
    };
    assert.equal((await call('whoami')).actor.slug, slug);
    assert.equal((await call('board')).project.slug, slug);
  });
  assert.ok(readFileSync(path, 'utf8') === original);
});

test('after a real claim: lost HTTP reply, failed fsync and interrupted success output never cause a second claim', async t => {
  const { admin, pending, approve, relay } = await site(t);
  const app = consumer(t);
  const proxy = await relay((slug, res) => {
    assert.ok(existsSync(join(app.profiles, slug + '.json.lock')), 'claim without exclusive profile lock');
    if (slug === 'lost') res.destroy();
  });
  const scenarios = [
    { slug: 'lost', env: undefined },
    { slug: 'full', env: inject(`
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      const sync = fs.fsyncSync;
      fs.fsyncSync = fd => {
        if (fs.fstatSync(fd).size > 0) {
          fs.writeFileSync(process.env.TMPDIR + '/disk-fault', '');
          throw Object.assign(new Error('unsafe disk diagnostic'), {code:'ENOSPC'});
        }
        return sync(fd);
      };
      syncBuiltinESMExports();`) },
    { slug: 'published', env: inject('process.stdout.write = () => process.exit(73);') },
  ];
  await together(scenarios.map(async ({ slug, env }) => {
    let id = '';
    const result = await app.run(args(proxy.origin, slug), {
      env,
      async onPrompt(line) {
        const row = await pending(slug, line, proxy.origin);
        id = row.requestId;
        await approve(row);
      },
    });
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, '');
    proxy.checkOutput(slug, result.stderr);
    assert.ok(!result.stderr.includes('unsafe disk diagnostic'));
    const receipt = await admin<Receipt>(`/admin/requests/${id}`);
    assert.equal(receipt.status, 'claimed');
    assert.equal(receipt.requestId, id);
    assert.equal(receipt.version, 3);
    assert.ok(receipt.claimedAt > 0);
    const actor = (await admin<ManagedActor[]>('/actors')).find(a => a.id === receipt.claimedActorId);
    assert.equal(actor?.slug, slug);
    const path = join(app.profiles, slug + '.json');
    if (slug === 'published') {
      assert.equal(result.code, 73);
      assert.equal(JSON.parse(readFileSync(path, 'utf8')).projects, null);
      const live = await app.ok<Identity>(['--profile', slug, 'whoami']);
      assert.equal(live.actor?.id, receipt.claimedActorId);
      assert.equal(live.allProjects, true);
    } else {
      assert.ok(!existsSync(path));
      const revoked = await admin<ManagedActor>(`/actors/${receipt.claimedActorId}`,
        { expectedVersion: actor!.profileVersion, revoked: true }, 'PATCH');
      assert.ok(revoked.revoked);
    }
  }));
  assert.ok(existsSync(join(app.root, 'disk-fault')));
  assert.deepEqual(proxy.claims.sort(), ['full', 'lost', 'published']);
  assert.deepEqual(readdirSync(app.profiles), ['published.json']);
  app.verifyProfiles(1);
});

test('same profile competes with case aliases and Join; only the profile winner can attempt claim', async t => {
  const { f, pending, approve, issue, relay } = await site(t);
  const app = consumer(t);
  const proxy = await relay();
  const joinToken = await issue();
  const [a, b, loser] = await together([['Twin', 'first'], ['twin', 'second'], ['shared', 'third']].map(([name, slug]) =>
    app.run(args(proxy.origin, name, slug), {
      async onPrompt(line) {
        const row = await pending(slug, line, proxy.origin);
        if (slug === 'third') {
          await app.ok(['enroll', '--url', f.origin, '--profile', name, '--slug', 'join-winner', '--name', 'Winner'], { stdin: joinToken });
        }
        await approve(row);
      },
    })));
  assert.equal([a, b].filter(result => result.code === 0).length, 1);
  const [winner, alias] = a.code === 0 ? [a, b] : [b, a];
  for (const failure of [loser, alias]) {
    assert.notEqual(failure.code, 0);
    assert.equal(failure.stdout, '');
  }
  const result = JSON.parse(winner.stdout);
  assert.deepEqual(proxy.claims, [result.actor.slug]);
  assert.equal(JSON.parse(readFileSync(join(app.profiles, 'twin.json'), 'utf8')).actorId, result.actor.id);
  assert.equal((await app.ok<Identity>(['--profile', 'shared', 'whoami'])).actor?.slug, 'join-winner');
  app.verifyProfiles();
});

test('request preflight rejects mismatched sites, ambiguous credentials and unsafe paths before any HTTP', async t => {
  const app = consumer(t);
  let hits = 0;
  const trap = async (_req: IncomingMessage, res: ServerResponse) => { hits++; res.writeHead(403).end(); };
  const [origin, other] = await Promise.all([endpoint(t, trap), endpoint(t, trap)]);
  const hints = join(app.cwd, '.braidwall.json');
  writeFileSync(hints, JSON.stringify({ serverUrl: other }));
  await app.reject(args(origin, 'wrong-site'));
  writeFileSync(hints, JSON.stringify({ serverUrl: origin }));
  const base = args(origin, 'guarded');
  const value = secret();
  for (const [method, file] of [['readFileSync', '.braidwall.json'], ['lstatSync', 'guarded.json']]) {
    const env = inject(`
      import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module';
      import {basename} from 'node:path';
      const original = fs.${method};
      fs.${method} = (path, ...rest) => {
        if (typeof path === 'string' && basename(path) === '${file}') {
          fs.writeFileSync('fault-${method}', 'observed');
          throw new Error('EACCES private-read-error: ' + path);
        }
        return original(path, ...rest);
      };
      syncBuiltinESMExports();`);
    const error = await app.reject(base, { env });
    assert.ok(existsSync(join(app.cwd, `fault-${method}`)));
    assert.ok(!error.includes(app.root) && !error.includes(file));
    assert.doesNotMatch(error, /EACCES|private-read-error/);
  }
  const invalid = [
    [...base, '--admin'], [...base, '--display-name', 'alias'], args(origin, '../escape', 'unsafe'),
    args(origin, 'CON'), args(origin + '/unsafe/..', 'path'),
    [...base.slice(0, -1), value], [...base, `--poll-secret=${value}`], [...base, `--claim-secret=${value}`],
    [...base.slice(0, -1), 'bw_join_' + value],
  ];
  for (const command of invalid) {
    const error = await app.reject(command);
    assert.ok(!error.includes(value), 'credential echoed via argv diagnostics');
  }
  await Promise.all(['JOIN_TOKEN', 'URL', 'TOKEN', 'ADMIN_PASSWORD', 'ACTOR'].map(async key => {
    const error = await app.reject(base, { env: { ['BRAIDWALL_' + key]: key === 'URL' ? origin : value } });
    assert.ok(!error.includes(value));
  }));
  const outside = join(app.root, 'untrusted');
  mkdirSync(outside);
  mkdirSync(join(app.profiles, '..'), { recursive: true });
  symlinkSync(outside, app.profiles, process.platform === 'win32' ? 'junction' : 'dir');
  await app.reject(base);
  assert.deepEqual(readdirSync(outside), []);
  const old = consumer(t);
  mkdirSync(old.profiles, { recursive: true });
  const path = join(old.profiles, 'agy-gemini.json');
  const original = JSON.stringify({
    name: 'agy-gemini', serverUrl: origin, actorId: randomUUID(), token: 'bw_act_' + secret(), projects: null,
  });
  writeFileSync(path, original, { mode: 0o600 });
  await Promise.all(['agy-gemini', 'AGY-Gemini'].map(profile => old.reject(args(origin, profile))));
  assert.ok(readFileSync(path, 'utf8') === original);
  assert.equal(hits, 0);
});

test('machine protocol: redirects, hostile replies, retry timing, abandoned locks and no-replace publication', async t => {
  const app = consumer(t);
  const race = consumer(t);
  let followed = 0;
  const destination = await endpoint(t, async (_req, res) => { followed++; res.writeHead(403).end(); });
  const marker = 'untrusted-free-text-' + randomUUID();
  const actorToken = 'bw_act_' + secret();
  const external = join(race.profiles, 'external.json');
  const foreign = join(app.profiles, 'replaced.json.lock');
  const stale = join(app.profiles, 'stale.json.lock');
  const forged = [
    { actor: { origin: 'key' } }, { actor: { slug: 'another' } }, { actor: { revoked: true } },
    { actor: { id: 'invalid' } }, { token: 'bw_act_short' }, { allProjects: true }, { projects: null },
    { projects: [] }, { projects: ['p', 'p'] }, { canCreateProjects: 'true' },
  ];
  const cases = [
    'retry', 'pending', 'timeout', 'redirect-submit', 'redirect-status', 'redirect-claim', 'replaced',
    'error-submit', 'error-status', 'error-claim', 'expired', 'external', 'stale', 'echo', 'scope-echo',
    ...forged.map((_, i) => `forged-${i}`),
  ];
  // Each independent server observes just one CLI. Record arrival times at the transport
  // boundary, not from CLI log output. Do not change the CLI clock or poll interval.
  async function exercise(slug: string) {
    const client = slug === 'external' ? race : app;
    const ticket = { requestId: randomUUID(), code: 'BW-ACDEF2', pollSecret: secret(), claimSecret: secret() };
    const requests: string[] = [];
    const times: number[] = [];
    const origin = await endpoint(t, async (req, res) => {
      const path = req.url!;
      requests.push(path);
      times.push(performance.now());
      assert.equal(req.method, 'POST');
      assert.match(req.headers['content-type']!, /^application\/json/);
      for (const name of ['origin', 'authorization', 'cookie', 'x-braidwall-actor', 'x-braidwall-csrf']) {
        assert.equal(req.headers[name], undefined);
      }
      const name = 'Agent ' + slug;
      const body = await json(req);
      if (path === submit) assert.deepEqual(body, { slug, name, supportsAllProjects: true });
      else if (path === status) assert.deepEqual(body, { requestId: ticket.requestId, pollSecret: ticket.pollSecret });
      else {
        assert.equal(path, claim);
        assert.deepEqual(body, { requestId: ticket.requestId, claimSecret: ticket.claimSecret });
        assert.ok(existsSync(join(client.profiles, slug + '.json.lock')));
      }
      const stage = path === submit ? 'submit' : path === status ? 'status' : 'claim';
      if (slug === `redirect-${stage}`) {
        res.writeHead(307, { Location: destination }).end();
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      if (slug === `error-${stage}` || (slug === 'retry' && path === status && requests.length === 2)) {
        const error = [marker, ticket.pollSecret, ticket.claimSecret, actorToken, '\u001b[2J'].join(' ');
        const code = slug === 'retry' ? 429 : path === claim ? 503 : 401;
        res.writeHead(code, { 'Retry-After': slug === 'retry' ? '6' : '1' }).end(JSON.stringify({ error, conflicts: [error] }));
        return;
      }
      if (path === submit) {
        const serverTime = Date.now() - 3_600_000;
        res.writeHead(201).end(JSON.stringify({ ...ticket, serverTime, expiresAt: serverTime + (slug === 'timeout' ? 1000 : 600_000) }));
      } else if (path === status) {
        if (slug === 'stale') {
          mkdirSync(app.profiles, { recursive: true });
          writeFileSync(stale, 'unrelated lock', { flag: 'wx', mode: 0o600 });
          utimesSync(stale, 1, 1);
        }
        const waiting = slug === 'pending' && requests.length === 2;
        if (waiting) res.setHeader('Retry-After', '6');
        const terminal = slug === 'retry' || slug === 'pending' ? 'rejected' : slug === 'expired' ? 'expired' : 'approved';
        res.end(JSON.stringify({ status: waiting ? 'pending' : terminal }));
      } else {
        if (slug === 'external') {
          race.verifyProfiles(1);
          writeFileSync(external, 'external contents', { flag: 'wx', mode: 0o600 });
        }
        if (slug === 'replaced') {
          renameSync(foreign, join(app.root, 'displaced.lock'));
          writeFileSync(foreign, 'new lock owner', { flag: 'wx', mode: 0o600 });
        }
        const override = forged[Number(slug.split('-')[1])];
        const actor = {
          id: randomUUID(), origin: 'actor', slug, name: slug === 'echo' ? ticket.pollSecret : name,
          color: '#55ddaa', icon: 'bot', revoked: false, ...override?.actor,
        };
        const projects = [slug === 'scope-echo' ? `p${ticket.claimSecret}` : 'p'];
        res.end(JSON.stringify({ token: actorToken, allProjects: false, projects, canCreateProjects: false, ...override, actor }));
      }
    });
    const diagnostics = await client.reject(args(origin, slug));
    for (const value of [ticket.pollSecret, ticket.claimSecret, actorToken, marker, '\u001b']) {
      assert.ok(!diagnostics.includes(value), `${slug}: reflected hostile response`);
    }
    if (slug === 'retry' || slug === 'pending') {
      assert.deepEqual(requests, [submit, status, status]);
      assert.ok(times[1] - times[0] >= 4900, 'status was polled early');
      assert.ok(times[2] - times[1] >= 5900, 'Retry-After was ignored');
    } else if (slug.endsWith('-submit') || slug === 'timeout') {
      assert.deepEqual(requests, [submit]);
      if (slug === 'timeout') assert.ok(diagnostics.includes(ticket.requestId));
    } else if (slug.endsWith('-status') || ['expired', 'stale'].includes(slug)) {
      assert.deepEqual(requests, [submit, status]);
    } else {
      assert.deepEqual(requests, [submit, status, claim], `${slug}: claim must not be retried`);
    }
  }
  // Bound concurrent process and ACL work, including on Windows CI.
  await together(Array.from({ length: 6 }, async () => {
    for (let slug; (slug = cases.shift());) await exercise(slug);
  }));
  assert.equal(followed, 0);
  assert.deepEqual(readdirSync(race.profiles), ['external.json']);
  assert.deepEqual(readdirSync(app.profiles).sort(), ['replaced.json.lock', 'stale.json.lock']);
  assert.equal(readFileSync(foreign, 'utf8'), 'new lock owner');
  assert.equal(readFileSync(external, 'utf8'), 'external contents');
  assert.equal(readFileSync(stale, 'utf8'), 'unrelated lock');
});
