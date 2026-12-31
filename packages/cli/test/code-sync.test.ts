import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { codeSync, maxCodeFileBytes, maxJsonBytes, type CodeStatus, type CodeSync } from '@braidwall/shared';
import type { Client } from '../src/client.ts';
import { localDrift, syncCode } from '../src/code-sync.ts';
import { repository } from '../src/repository.ts';

type Plan = Extract<CodeSync, { action: 'plan' }>;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

// Run each caller in its own bound checkout and configuration directory. The
// in-memory peer validates the wire contract and only commits complete plans.
function checkout(t: TestContext) {
  const old = process.cwd();
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'braidwall sync ')));
  const root = join(temp, 'checkout');
  const config = join(temp, 'local');
  const env = { LOCALAPPDATA: config, XDG_CONFIG_HOME: config, TEMP: temp, TMP: temp, TMPDIR: temp };
  const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    process.chdir(old);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });
  Object.assign(process.env, env);
  mkdirSync(root);
  process.chdir(root);
  const binding = { projectId: 'code-project', serverUrl: 'https://sync.invalid' };
  writeFileSync('.braidwall.json', JSON.stringify(binding));
  const repo = repository();
  const status: Pick<CodeStatus, 'repositoryId' | 'provider' | 'revision' | 'permissions' | 'files'> = {
    repositoryId: 'sources', provider: 'local', permissions: ['code.read', 'code.source', 'code.sync'], files: 0,
  };
  const plans: Plan[] = [];
  const requests: string[] = [];
  const uploads: string[][] = [];
  const faults: { paths?: string[]; onPlan?: () => void; onUpload?: () => void; rejectUpload?: boolean } = {};
  let ticket: string, plan: Plan;
  const blobs = new Set<string>();
  const published = new Map<string, string>();
  const workspaces = new Map<string, Map<string, string>>();
  const client: Client = {
    ...binding,
    identity: { role: 'actor', projects: [binding.projectId], actor: {
      id: 'local-actor', origin: 'actor', slug: 'local', name: 'Local', color: '#113355', icon: 'bot', revoked: false,
    } },
    async request<T>(path: string, method = 'GET', body?: object): Promise<T> {
      if (method === 'GET') {
        assert.equal(path, '/projects/code-project/code/status');
        assert.equal(body, undefined);
        requests.push('status');
        return status as T;
      }
      assert.equal(path, '/projects/code-project/code/sync');
      assert.equal(method, 'POST');
      assert.ok(Buffer.byteLength(JSON.stringify(body)) < maxJsonBytes);
      const input = codeSync.parse(body);
      requests.push(input.action);
      if (input.action === 'plan') {
        assert.equal(input.repositoryId, status.repositoryId);
        assert.equal(input.base, status.revision);
        assert.equal(Array.isArray(input.deleted), status.provider !== 'local');
        plans.push(plan = input);
        ticket = randomUUID();
        const needed = input.files.filter(f => !blobs.has(f.hash)).map(f => f.path);
        faults.onPlan?.();
        return { ticket, needed: faults.paths ?? needed } as T;
      }
      if (input.action === 'refresh') throw new Error('Unexpected refresh');
      assert.equal(input.ticket, ticket);
      if (input.action === 'upload') {
        uploads.push(input.files.map(f => f.path));
        for (const f of input.files) {
          const digest = hash(f.content);
          assert.equal(digest, plan.files.find(p => p.path === f.path)?.hash);
          blobs.add(digest);
        }
        faults.onUpload?.();
        return { ok: !faults.rejectUpload } as T;
      }
      for (const f of plan.files) assert.ok(blobs.has(f.hash));
      const next = plan.deleted ? new Map(published) : new Map<string, string>();
      for (const path of plan.deleted ?? []) next.delete(path);
      for (const file of plan.files) next.set(file.path, file.hash);
      const changed = [...new Set([...next.keys(), ...published.keys()])].filter(p => next.get(p) !== published.get(p)).length;
      const digest = createHash('sha256');
      for (const path of [...next.keys()].sort()) digest.update(path).update('\0').update(next.get(path)!);
      const fingerprint = digest.digest('hex');
      if (plan.workspace) {
        workspaces.set(plan.workspace, next);
        return { workspace: plan.workspace, revision: status.revision, workspaceRevision: fingerprint, changed } as T;
      }
      published.clear();
      for (const [p, value] of next) published.set(p, value);
      status.revision = fingerprint;
      status.files = next.size;
      return { revision: status.revision, changed } as T;
    },
  };
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
      env: { ...env, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: temp, USERPROFILE: temp,
        GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  }
  return { client, repo, root, temp, config, binding, status, plans, requests, uploads, published, workspaces, faults, git };
}

test('binding and live server capabilities precede scanning; dry runs transmit no local manifest or content', async t => {
  const { client, repo, status, requests, config, root } = checkout(t);
  writeFileSync('demo.ts', 'export const label = "本地";');
  await assert.rejects(syncCode({ ...client, projectId: 'elsewhere' }, repo, { allowUpload: true }));
  await assert.rejects(syncCode({ ...client, serverUrl: 'https://other.invalid' }, repo, { allowUpload: true }));
  await assert.rejects(syncCode(client, { ...repo, serverUrl: undefined }, { allowUpload: true }));
  await assert.rejects(syncCode(client, repo, { workspace: '../escape', allowUpload: true }));
  mkdirSync('child');
  process.chdir('child');
  await assert.rejects(syncCode(client, repo, { allowUpload: true }));
  assert.match((await localDrift(repo, client, 'b'.repeat(40)))!, /cannot verify/i);
  process.chdir(root);
  assert.deepEqual(requests, []);
  status.permissions = ['code.read'];
  await assert.rejects(syncCode(client, repo, { allowUpload: true }), /project scope/i);
  status.permissions = ['code.sync'];
  await assert.rejects(syncCode(client, repo, {}), /project scope/i);
  status.permissions = ['code.read', 'code.sync'];
  for (const options of [{}, { dryRun: false }, { allowUpload: true, dryRun: true }]) {
    const summary = await syncCode(client, repo, options);
    assert.equal(summary.dryRun, true);
    assert.equal(summary.files, 1);
    assert.equal(summary.bytes, Buffer.byteLength('export const label = "本地";'));
  }
  assert.ok(requests.length && requests.every(r => r === 'status'));
  assert.equal(existsSync(config), false);
});

test('untrusted local metadata cannot expose details or establish a checkout match', async t => {
  const { client, repo, requests, root } = checkout(t);
  const revision = 'a'.repeat(40);
  const mismatch = await localDrift(repo, { ...client, projectId: 'private-project' }, revision);
  assert.match(mismatch!, /cannot verify.*local root/i);
  assert.ok(!mismatch!.includes('private-project'));
  writeFileSync('.braidwall.json', 'private-token: malformed');
  const unreadable = await localDrift(repo, client, revision);
  assert.equal(unreadable, mismatch);
  assert.ok(!unreadable!.includes(root));
  assert.doesNotMatch(unreadable!, /braidwall\.json|private-token|malformed|JSON\.parse/i);
  assert.deepEqual(requests, []);
});

test('local sync honors nested ignore rules and excludes unsafe sources; changes, additions and removals reconcile', async t => {
  const { client, repo, temp, config, status, uploads, published, requests, plans } = checkout(t);
  mkdirSync('src');
  mkdirSync('.hidden');
  mkdirSync('node_modules');
  mkdirSync('nested');
  writeFileSync('nested/.braidwall.json', '{}');
  writeFileSync('.gitignore', '*.tmp.ts\n/src/ignored.ts\n');
  writeFileSync('src/.gitignore', '!keep.tmp.ts\nblocked.py\n');
  for (const file of ['.hidden/token.ts', 'node_modules/lib.ts', 'nested/sibling.ts', 'credentials.ts', 'src/ignored.ts',
    'src/blocked.py', 'other.tmp.ts', 'example.min.js', '.env.ts', 'braidwall.mjs', 'api.g.cs', 'app.json']) writeFileSync(file, 'ignored');
  writeFileSync('tooLarge.go', Buffer.alloc(maxCodeFileBytes + 1, 97));
  writeFileSync('sdk.ts', '// Code generated by test. DO NOT EDIT.');
  writeFileSync('binary.ts', Buffer.of(0xff, 0xfe));
  writeFileSync('has-null.js', Buffer.of(97, 0, 98));
  writeFileSync('config.ts', 'const password = "test-only"');
  writeFileSync('leak.ts', 'const value = "bw_act_fixture"');
  const outside = join(temp, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'outside.ts'), 'outside the checkout');
  linkSync(join(outside, 'outside.ts'), 'copy.ts');
  symlinkSync(outside, 'escape', process.platform === 'win32' ? 'junction' : 'dir');
  const original = '\ufeffexport const v = "本地";\r\n';
  writeFileSync('src/keep.tmp.ts', original);
  writeFileSync('entry.py', 'print(1)');
  const result = await syncCode(client, repo, { allowUpload: true });
  assert.deepEqual([...published], [['entry.py', hash('print(1)')], ['src/keep.tmp.ts', hash(original)]]);
  assert.equal(result.uploaded, 2);
  assert.equal(result.revision, status.revision);
  const receiptDir = join(config, 'braidwall', 'code-sync');
  const saved = readFileSync(join(receiptDir, readdirSync(receiptDir)[0]), 'utf8');
  assert.ok(!saved.includes('entry.py') && !saved.includes(original) && !saved.includes(repo.root));
  const priorCalls = requests.length;
  assert.equal(await localDrift(repo, client, result.revision!), undefined);
  assert.match((await localDrift(repo, client, 'f'.repeat(64)))!, /sync and index revisions differ.*affected ranges/i);
  assert.match((await localDrift(repo, client, result.revision!, 'other'))!, /cannot verify.*workspace/i);
  assert.match((await localDrift(repo, client, result.revision!, undefined, 'a'.repeat(64)))!, /cannot verify.*workspace/i);
  assert.ok(await localDrift(repo, { ...client, identity: { ...client.identity, actor: { ...client.identity.actor!, id: 'another' } } }, result.revision!));
  assert.equal(requests.length, priorCalls);
  writeFileSync('entry.py', 'print(2222)');
  const warning = await localDrift(repo, client, result.revision!);
  assert.match(warning!, /local file.*changed.*affected ranges/i);
  assert.doesNotMatch(warning!, /entry\.py|stale/i);
  const update = await syncCode(client, repo, { allowUpload: true });
  assert.deepEqual(uploads.at(-1), ['entry.py']);
  assert.equal(plans.at(-1)?.base, result.revision);
  assert.equal(update.changed, 1);
  unlinkSync('entry.py');
  assert.ok(await localDrift(repo, client, update.revision!));
  const removed = await syncCode(client, repo, { allowUpload: true });
  assert.equal(removed.uploaded, 0);
  assert.equal(removed.changed, 1);
  assert.deepEqual([...published.keys()], ['src/keep.tmp.ts']);
  writeFileSync('new.go', 'package example');
  assert.ok(await localDrift(repo, client, removed.revision!));
  const overlay = await syncCode(client, repo, { allowUpload: true, workspace: 'preview' });
  assert.equal(overlay.revision, removed.revision);
  assert.equal(await localDrift(repo, client, removed.revision!, 'preview', overlay.workspaceRevision), undefined);
  assert.ok(await localDrift(repo, client, removed.revision!));
});

test('a hostile plan, transfer failure, or mid-flight edit cannot publish partial state', async t => {
  const { client, repo, faults, requests, uploads, published } = checkout(t);
  const sync = () => syncCode(client, repo, { allowUpload: true });
  writeFileSync('one.ts', 'initial');
  faults.paths = ['one.ts', '../sibling.ts'];
  await assert.rejects(sync(), /manifest/i);
  assert.deepEqual(uploads, []);
  faults.paths = undefined;
  faults.onPlan = () => writeFileSync('one.ts', 'different');
  await assert.rejects(sync(), /changed/i);
  assert.deepEqual(uploads, []);
  faults.onPlan = undefined;
  faults.rejectUpload = true;
  await assert.rejects(sync(), /acknowledged/i);
  faults.rejectUpload = false;
  faults.onPlan = () => unlinkSync('one.ts');
  await assert.rejects(sync(), /changed/i);
  assert.equal(requests.includes('finish'), false);
  assert.equal(published.size, 0);
  faults.onPlan = undefined;
  writeFileSync('one.ts', 'replacement');
  const result = await sync();
  writeFileSync('two.js', 'addition');
  faults.onUpload = () => unlinkSync('one.ts');
  await assert.rejects(sync(), /changed/i);
  assert.deepEqual([...published.keys()], ['one.ts']);
  assert.ok(await localDrift(repo, client, result.revision!));
});

test('batch limits apply to encoded JSON, not just unescaped source size', async t => {
  const { client, repo, uploads, published } = checkout(t);
  for (let n = 0; n < 4; n++) writeFileSync(`part${n}.js`, '\\'.repeat(maxCodeFileBytes));
  const result = await syncCode(client, repo, { allowUpload: true });
  assert.ok(uploads.length > 1);
  assert.equal(result.uploaded, 4);
  assert.equal(published.size, 4);
});

test('Git workspace pins HEAD, trusts only indexed files, and never invokes checkout filters or monitors', async t => {
  const { client, repo, root, git, status, workspaces, published, requests, binding, plans } = checkout(t);
  git('init', '-q', '-b', 'main');
  writeFileSync('modify.ts', 'version one');
  writeFileSync('delete.go', 'package main');
  writeFileSync('ignore.ts', 'not for sharing');
  git('add', 'modify.ts', 'delete.go', 'ignore.ts');
  for (const path of ['modify.ts', 'delete.go', 'ignore.ts']) published.set(path, hash(readFileSync(path, 'utf8')));
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'initial');
  const revision = git('rev-parse', 'HEAD');
  git('pack-refs', '--all');
  status.provider = 'gitea';
  status.revision = 'f'.repeat(40);
  const sync = () => syncCode(client, repo, { allowUpload: true, workspace: 'local' });
  await assert.rejects(sync(), /HEAD/);
  status.revision = revision;
  await assert.rejects(syncCode(client, repo, { allowUpload: true }), /workspace/);
  mkdirSync('child');
  writeFileSync('child/.braidwall.json', JSON.stringify(binding));
  process.chdir('child');
  await assert.rejects(syncCode(client, repository(), { allowUpload: true, workspace: 'local' }), /root/);
  process.chdir(root);
  assert.equal(requests.includes('plan'), false);
  unlinkSync('.braidwall.json');
  const unlinked = repository();
  const warning = await localDrift(unlinked, client, revision);
  assert.match(warning!, /local project link missing.*unverified.*compare revisions/i);
  assert.doesNotMatch(warning!, /braidwall\.json|upload|bind|stale/i);
  assert.equal(existsSync('.braidwall.json'), false);
  await assert.rejects(syncCode(client, unlinked, { workspace: 'local', allowUpload: true }), /matching project/);
  writeFileSync('.braidwall.json', JSON.stringify(binding));
  assert.equal(await localDrift(repo, client, revision), undefined);
  writeFileSync('.gitignore', 'ignore.ts\n');
  writeFileSync('new.ts', 'explicitly selected');
  writeFileSync('untracked.ts', 'not selected');
  git('add', '-N', 'new.ts');
  writeFileSync('.gitattributes', '*.ts filter=example\n');
  git('config', 'filter.example.clean', 'echo filter > ran-filter');
  git('config', 'core.fsmonitor', 'echo monitor > ran-monitor');
  writeFileSync('modify.ts', 'version two, uncommitted');
  unlinkSync('delete.go');
  assert.match((await localDrift(repo, client, revision))!, /uncommitted.*affected ranges/i);
  assert.match((await localDrift(repo, client, 'a'.repeat(40)))!, /HEAD differs.*affected ranges/i);
  const result = await sync();
  assert.equal(result.workspace, 'local');
  assert.deepEqual(plans.at(-1)?.deleted, ['delete.go']);
  assert.deepEqual(workspaces.get('local'), new Map([
    ['modify.ts', hash('version two, uncommitted')], ['new.ts', hash('explicitly selected')], ['ignore.ts', hash('not for sharing')],
  ]));
  assert.equal(await localDrift(repo, client, revision, 'local', result.workspaceRevision), undefined);
  writeFileSync('modify.ts', 'after the sync');
  assert.ok(await localDrift(repo, client, revision, 'local', result.workspaceRevision));
  assert.equal(existsSync('ran-monitor'), false);
  assert.equal(existsSync('ran-filter'), false);
});

test('Git overlays retain omitted sources and only remove absent, eligible paths', async t => {
  const { client, repo, status, git, plans, workspaces, published } = checkout(t);
  git('init', '-q', '-b', 'main');
  mkdirSync('old');
  const math = '// Basic arithmetic\nexport const add = (a, b) => a + b;';
  for (const path of ['math.ts', 'auth.ts', 'skip.ts', 'index-only.ts', 'old/drop.ts', 'old/keep.ts']) {
    const content = path === 'math.ts' ? math : 'export const allowed = true;';
    writeFileSync(path, content);
    published.set(path, hash(content));
  }
  git('add', ...published.keys());
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline');
  status.provider = 'git';
  status.revision = git('rev-parse', 'HEAD');
  const sync = () => syncCode(client, repo, { allowUpload: true, workspace: 'review' });
  writeFileSync('auth.ts', 'const header = "Authorization: Basic dGVzdDphYmNk";');
  writeFileSync('.gitignore', '/skip.ts\nold/keep.ts\n');
  git('rm', '--cached', '-q', 'index-only.ts');
  await sync();
  assert.deepEqual(plans.at(-1)?.deleted, []);
  assert.deepEqual(workspaces.get('review'), published);
  const sent = plans.at(-1)!.files.map(f => f.path);
  assert.ok(sent.includes('math.ts') && !sent.includes('auth.ts') && !sent.includes('skip.ts') && !sent.includes('index-only.ts'));
  git('rm', '-qr', 'old');
  unlinkSync('skip.ts');
  await sync();
  assert.deepEqual(plans.at(-1)?.deleted, ['old/drop.ts']);
  const overlay = workspaces.get('review')!;
  assert.ok(!overlay.has('old/drop.ts') && overlay.has('old/keep.ts') && overlay.has('skip.ts'));
});

test('case-only file or directory changes cannot silently remove tracked sources', async t => {
  const { client, repo, status, git, plans } = checkout(t);
  git('init', '-q', '-b', 'main');
  mkdirSync('Src');
  writeFileSync('Src/Foo.ts', 'export const foo = 1;');
  git('add', 'Src/Foo.ts');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'baseline');
  status.provider = 'git';
  status.revision = git('rev-parse', 'HEAD');
  const sync = () => syncCode(client, repo, { allowUpload: true, workspace: 'dev' });
  renameSync('Src/Foo.ts', 'Src/tmp.ts');
  renameSync('Src/tmp.ts', 'Src/foo.ts');
  await assert.rejects(sync(), /case mismatch/);
  renameSync('Src', 'temp');
  renameSync('temp', 'src');
  await assert.rejects(sync(), /case mismatch/);
  assert.deepEqual(plans, []);
});

test('an empty first workspace leaves the local base intact; another checkout replacing it warns', async t => {
  const { client, repo, status, root, binding, temp, published, workspaces } = checkout(t);
  writeFileSync('only.ts', 'base');
  const base = await syncCode(client, repo, { allowUpload: true });
  unlinkSync('only.ts');
  const options = { workspace: 'edit', allowUpload: true };
  const first = await syncCode(client, repo, options);
  assert.equal(workspaces.get('edit')?.size, 0);
  assert.equal(published.get('only.ts'), hash('base'));
  assert.equal(status.revision, base.revision);
  assert.equal(await localDrift(repo, client, base.revision!, 'edit', first.workspaceRevision), undefined);
  assert.match((await localDrift(repo, client, base.revision!, 'edit'))!, /cannot verify.*workspace/i);
  const other = join(temp, 'other');
  mkdirSync(other);
  process.chdir(other);
  writeFileSync('.braidwall.json', JSON.stringify(binding));
  await assert.rejects(syncCode(client, repository(), { allowUpload: true }), /empty manifest/);
  writeFileSync('only.ts', 'other checkout');
  const second = await syncCode(client, repository(), options);
  assert.equal(second.revision, first.revision);
  assert.notEqual(second.workspaceRevision, first.workspaceRevision);
  assert.equal(await localDrift(repository(), client, base.revision!, 'edit', second.workspaceRevision), undefined);
  process.chdir(root);
  assert.match((await localDrift(repo, client, base.revision!, 'edit', second.workspaceRevision))!, /workspace changed/i);
});
