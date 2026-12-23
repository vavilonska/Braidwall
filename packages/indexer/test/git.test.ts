import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import test from 'node:test';
import { createGunzip } from 'node:zlib';
import { maxCodeFileBytes, type CodeAnswer, type CodeBindingResult, type CodeIndexSettings, type CodeStatus } from '@braidwall/shared';
import { loadConfig } from '../src/config.ts';
import { GitMirror, validateGitSource, verifyGitea } from '../src/git.ts';
import { testGitRepository, verifyGitMigration } from '../src/git/ssh.ts';
import { IndexError, type GitSource } from '../src/model.ts';
import { startIndexer } from './binding-client.ts';

const branch = 'release/next';
const repository = 'team/project';

test('Gitea authenticates original bytes before filtering push events and target refs', () => {
  const secret = randomBytes(32).toString('hex');
  const body = Buffer.from(`{ "ref": "refs/heads/${branch}", "repository": {"full_name":"${repository}"}, "note":"提交" }\n`);
  const headers = new Headers({ 'X-Gitea-Signature': createHmac('sha256', secret).update(body).digest('hex'), 'X-Gitea-Event': 'push' });
  assert.equal(verifyGitea(body, headers, secret, repository, branch), true);
  assert.equal(verifyGitea(body, headers, secret, 'other/project', branch), false);
  assert.equal(verifyGitea(body, headers, secret, repository, 'release'), false);
  headers.set('X-Gitea-Event', 'pull_request');
  assert.equal(verifyGitea(body, headers, secret, repository, branch), false);
  const denied = (error: unknown) => error instanceof IndexError && error.status === 403 && !error.message.includes(secret);
  assert.throws(() => verifyGitea(body.subarray(0, -1), headers, secret, repository, branch), denied);
  headers.set('X-Gitea-Event', 'push');
  for (const value of ['', 'f'.repeat(64), 'z'.repeat(64), '00', 'sha256=' + '1'.repeat(64)]) {
    headers.set('X-Gitea-Signature', value);
    assert.throws(() => verifyGitea(body, headers, secret, repository, branch), denied);
  }
  assert.throws(() => verifyGitea(body, new Headers(), secret, repository, branch), denied);
  const malformed = Buffer.from('{not json');
  headers.set('X-Gitea-Signature', createHmac('sha256', secret).update(malformed).digest('hex'));
  assert.throws(() => verifyGitea(malformed, headers, secret, repository, branch), { status: 400 });
});

test('only credential-free HTTPS or pinned SSH URLs and literal branch names are accepted', () => {
  const https = { remote: 'https://git.example:8443/forge/team/project.git', branch };
  const ssh = { remote: 'ssh://[::1]:2222/forge/team/project.git', branch, username: 'git',
    sshKeyFile: join(tmpdir(), 'key file'), knownHostsFile: join(tmpdir(), 'known hosts') };
  validateGitSource(ssh);
  validateGitSource({ ...ssh, remote: 'ssh://git@forge:2222/team/project.git' });
  validateGitSource({ ...ssh, remote: 'git@forge:team/project.git' });
  for (const remote of ['ext::helper command', 'file:///tmp/repo.git', '/some/path', 'git@example:repo',
    'http://127.0.0.1/repo', 'git://example/repo', 'https://user:pass@example/repo', 'https://@example/repo',
    'https://example/repo?token=abc', 'https://example/../repo', 'https://example/%2e%2e/repo',
    'https://example\\@other/repo', 'https:///repo', 'https://host:70000/repo']) {
    assert.throws(() => validateGitSource({ ...https, remote }), { status: 400 });
  }
  for (const branch of ['--upload-pack=command', 'a..b', 'a:refs/heads/other', '*', 'main\nnext', 'a/.b', 'a.lock', 'a//b']) {
    assert.throws(() => validateGitSource({ ...https, branch }), { status: 400 });
  }
  for (const source of [
    { ...ssh, remote: 'ssh://git:password@example/repo' }, { ...ssh, remote: 'ssh://-oProxyCommand/repo' },
    { ...ssh, remote: 'git@forge:team/project.git', username: 'other' },
    { ...ssh, remote: 'ssh://git@forge:2222/team/project.git', username: 'other' },
    { ...ssh, knownHostsFile: undefined }, { ...ssh, sshKeyFile: 'relative/key' },
    { ...ssh, sshKeyFile: ssh.sshKeyFile + '\nProxyCommand command' }, { ...ssh, username: '-F' },
    { ...ssh, tokenFile: ssh.sshKeyFile }, { ...https, username: 'reader' }, { ...https, tokenFile: ssh.sshKeyFile },
  ]) assert.throws(() => new GitMirror(tmpdir(), source), { status: 400 });
});

test('real pushes over a private fixture produce filtered tree deltas through a pinned TLS mirror', async t => {
  const root = mkdtempSync(join(tmpdir(), 'bw-git-'));
  let server: Server | undefined;
  t.after(async () => {
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const options = {
    cwd: root, windowsHide: true, timeout: 15_000, stdio: 'pipe' as const, maxBuffer: 8 * 1024 * 1024,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root, TMPDIR: root,
      HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, GIT_CEILING_DIRECTORIES: dirname(root),
      GIT_CONFIG_GLOBAL: join(root, 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
    },
  };
  const git = (args: string[], input?: Buffer) => execFileSync(process.platform === 'win32' ? 'git.exe' : 'git', args, { ...options, input });
  const upstream = join(root, 'upstream.git');
  const author = join(root, 'author.git');
  for (const repo of [upstream, author]) git(['init', '--bare', '--quiet', '--template=', '--initial-branch=main', repo]);

  const caFile = join(root, 'ca.pem');
  const tokenFile = join(root, 'token');
  const token = randomBytes(32).toString('hex');
  writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  const authorization = 'Basic ' + Buffer.from(`reader:${token}`).toString('base64');
  const gitBin = git(['--exec-path']).toString().trim();
  const openssl = process.platform === 'win32' ? [resolve(gitBin, '../../bin/openssl.exe'),
    resolve(gitBin, '../../../usr/bin/openssl.exe')].find(existsSync) ?? 'openssl.exe' : 'openssl';
  writeFileSync(join(root, 'cert.cnf'), `[req]
prompt = no
distinguished_name = dn
x509_extensions = extensions
[dn]
CN = 127.0.0.1
[extensions]
subjectAltName = IP:127.0.0.1
basicConstraints = critical,CA:TRUE
`);
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'cert.cnf',
    '-keyout', 'key.pem', '-out', caFile], options);

  // Smart HTTP v0: Git itself advertises the bare refs, negotiates and packs.
  // The test endpoint exposes only upload-pack on one authenticated URL.
  let redirect = false;
  let followed = false;
  let served = upstream;
  let afterAdvertise: (() => void) | undefined;
  let uploads: Buffer[] | undefined;
  let cancelFetch: AbortController | undefined;
  const path = `/self/hosted/${repository}.git`;
  server = createServer({ cert: readFileSync(caFile), key: readFileSync(join(root, 'key.pem')) }, async (req, res) => {
    if (req.url?.startsWith('/elsewhere')) { followed = true; res.writeHead(403).end(); return; }
    if (req.headers.authorization !== authorization) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' }).end(); return; }
    if (redirect) { res.writeHead(302, { Location: '/elsewhere/info/refs?service=git-upload-pack' }).end(); return; }
    const upload = ['-C', served, 'upload-pack', '--stateless-rpc'];
    if (req.method === 'GET' && req.url === `${path}/info/refs?service=git-upload-pack`) {
      res.setHeader('Content-Type', 'application/x-git-upload-pack-advertisement');
      res.write('001e# service=git-upload-pack\n0000');
      res.end(git([...upload, '--advertise-refs', '.']));
      afterAdvertise?.();
    } else if (req.method === 'POST' && req.url === `${path}/git-upload-pack`) {
      const request = await buffer(req.headers['content-encoding'] === 'gzip' ? req.pipe(createGunzip()) : req);
      uploads?.push(request);
      if (cancelFetch) { cancelFetch.abort(); return; }
      res.setHeader('Content-Type', 'application/x-git-upload-pack-result');
      res.end(git([...upload, '.'], request));
    } else res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const source: GitSource = { remote: `https://127.0.0.1:${address.port}${path}`, branch, caFile, username: 'reader', tokenFile };
  const mirror = new GitMirror(join(root, 'mirror'), source);
  const ref = `refs/heads/${branch}`;
  let serial = 0;
  function push(files: Record<string, string | Buffer>, parent?: string, extra = '') {
    const local = `refs/heads/commit-${++serial}`;
    const chunks: Buffer[] = [Buffer.from(`commit ${local}\ncommitter Sample <test@example.invalid> 1700000000 +0000\ndata 4\ntest\n` +
      (parent ? `from ${parent}\n` : '') + 'deleteall\n')];
    for (const [path, content] of Object.entries(files)) {
      const data = typeof content === 'string' ? Buffer.from(content) : content;
      chunks.push(Buffer.from(`M 100644 inline ${path}\ndata ${data.length}\n`), data, Buffer.from('\n'));
    }
    chunks.push(Buffer.from(extra + '\ndone\n'));
    // Create a Unix tree (including the newline path) only in this bare fixture.
    git(['-C', author, '-c', 'core.protectNTFS=false', 'fast-import', '--quiet'], Buffer.concat(chunks));
    git(['-C', author, 'push', '--quiet', '--force', upstream, `${local}:${ref}`]);
    return git(['-C', author, 'rev-parse', local]).toString().trim();
  }

  const verify = (revision: string, target = source, signal = AbortSignal.timeout(20_000)) =>
    verifyGitMigration(target, revision, signal);
  const rejected = (reason: string) => (error: unknown) => error instanceof IndexError && error.status === 422 &&
    error.reason === reason && !error.message.includes(token) && !error.message.includes(authorization) &&
    !error.message.includes(root) && !error.message.includes(source.remote);
  await assert.rejects(verify('1'.repeat(40)), rejected('git_empty'));
  await assert.rejects(mirror.fetch(), { status: 503 }); // unborn branch, no fabricated revision
  const empty = push({});
  assert.deepEqual(await mirror.fetch(), { revision: empty, changes: new Map() });
  const oversized = Buffer.alloc(maxCodeFileBytes + 1, 97);
  const initial = { 'src/示例.ts': 'one\n', 'keep.ts': '', 'move.ts': 'moved', 'gone.py': 'pass',
    'grow.ts': 'small', 'binary.ts': 'text', 'link.ts': 'regular' };
  const a = push({ ...initial, 'bad.ts': Buffer.from([0xff]), 'embedded-zero.ts': 'x\0y', 'big.ts': oversized,
    'README.md': 'docs', 'node_modules/mod.ts': 'vendor', 'secrets.ts': 'excluded', '"bad\\nname.ts"': 'unsafe' }, empty,
    `M 120000 inline symlink.ts\ndata 7\nkeep.ts\nM 160000 ${empty} nested.ts\n`);
  assert.deepEqual(await mirror.fetch(), { revision: a, changes: new Map(Object.entries(initial)) });
  assert.deepEqual(await mirror.fetch(a), { revision: a, changes: new Map() });
  await assert.rejects(mirror.fetch('0'.repeat(40)), { status: 409 });
  const b = push({ 'src/示例.ts': 'two\n', 'keep.ts': '', 'renamed.ts': 'moved', 'grow.ts': oversized,
    'binary.ts': 'x\0y', 'symlink.ts': 'now regular' }, a, 'M 120000 inline link.ts\ndata 7\nkeep.ts\n');
  assert.deepEqual(await mirror.fetch(a), { revision: b, changes: new Map([
    ['src/示例.ts', 'two\n'], ['move.ts', null], ['renamed.ts', 'moved'], ['gone.py', null],
    ['grow.ts', null], ['binary.ts', null], ['link.ts', null], ['symlink.ts', 'now regular'],
  ]) });
  const forced = push({ 'fresh.ts': 'independent root' });
  assert.deepEqual(await mirror.fetch(b), { revision: forced, changes: new Map([
    ['fresh.ts', 'independent root'], ['src/示例.ts', null], ['keep.ts', null], ['renamed.ts', null], ['symlink.ts', null],
  ]) });

  await t.test('migration proves ancestry of the pinned branch, not HEAD, another ref or an identical tree', async t => {
    const other = 'refs/heads/main';
    git(['-C', upstream, 'update-ref', other, forced]);
    const tip = push({ 'fresh.ts': 'independent root' }, b);
    t.after(() => {
      uploads = undefined;
      afterAdvertise = undefined;
      cancelFetch = undefined;
      git(['-C', upstream, 'update-ref', ref, forced]);
      git(['-C', upstream, 'update-ref', '-d', other]);
      git(['-C', upstream, 'config', '--unset', 'uploadpack.allowFilter']);
    });
    git(['-C', upstream, 'config', 'uploadpack.allowFilter', 'true']);
    uploads = [];
    await assert.rejects(verify(tip, { ...source, branch: 'missing' }), rejected('git_branch_missing'));
    await verify(tip);
    assert.equal(uploads.length, 0);
    await verify(a);
    assert.ok(uploads.some(body => body.includes(`want ${tip}`)));
    assert.ok(uploads.some(body => body.includes('filter tree:0')));
    assert.ok(uploads.every(body => !body.includes(a) && !body.includes(forced)));
    await assert.rejects(verify(forced), rejected('git_history_mismatch'));
    assert.ok(uploads.every(body => !body.includes(forced)));

    cancelFetch = new AbortController();
    await assert.rejects(verify(b, source, cancelFetch.signal), rejected('git_remote_unreadable'));
    assert.ok(cancelFetch.signal.aborted);
    cancelFetch = undefined;

    // Both tips contain a, but the branch moved after ls-remote.
    afterAdvertise = () => {
      afterAdvertise = undefined;
      git(['-C', upstream, 'update-ref', ref, b]);
    };
    await assert.rejects(verify(a), rejected('git_remote_unreadable'));
    await assert.rejects(verify(tip), rejected('git_history_mismatch'));
  });

  await t.test('migration deepens SHA-256 history without treating a SHA-1 as an abbreviation', async t => {
    served = join(root, 'sha256.git');
    t.after(() => { served = upstream; });
    git(['init', '--bare', '--quiet', '--template=', '--object-format=sha256', served]);
    const commit = `commit ${ref}\ncommitter Sample <test@example.invalid> 1700000000 +0000\ndata 4\ntest\n\n`;
    git(['-C', served, 'fast-import', '--quiet'], Buffer.from(commit.repeat(40) + 'done\n'));
    const base = git(['-C', served, 'rev-parse', `${ref}~39`]).toString().trim();
    await verify(base);
    await assert.rejects(verify(base.slice(0, 40)), rejected('git_history_mismatch'));
  });

  await t.test('migration distinguishes invalid ref bytes from a literal UTF-8 replacement character', async t => {
    served = join(root, 'byte-refs.git');
    t.after(() => { served = upstream; });
    git(['init', '--bare', '--quiet', '--template=', served]);
    git(['-C', served, 'fetch', '--quiet', '--no-tags', upstream, ref]);
    // Packed refs preserve arbitrary bytes even on filesystems with Unicode names.
    const packed = join(served, 'packed-refs');
    const refs = Buffer.concat([Buffer.from(`${forced} refs/heads/release-`), Buffer.from([0xff]),
      Buffer.from(`\n${forced} ${ref}\n`)]);
    writeFileSync(packed, refs);
    assert.ok(git(['ls-remote', '--heads', served]).includes(0xff));
    const target = { ...source, branch: 'release-\ufffd' };
    await assert.rejects(verify(forced, target), rejected('git_branch_missing'));
    await verify(forced);

    writeFileSync(packed, Buffer.concat([Buffer.from(`${forced} refs/heads/${target.branch}\n`), refs]));
    await verify(forced, target);
  });

  redirect = true;
  assert.equal(await testGitRepository(source, AbortSignal.timeout(20_000)), undefined);
  await assert.rejects(verify(forced), rejected('git_remote_unreadable'));
  await assert.rejects(mirror.fetch(forced), error => error instanceof IndexError && error.status === 503 &&
    !error.message.includes(token) && !error.message.includes(authorization) && !error.message.includes(root));
  assert.equal(followed, false);
  redirect = false;

  await t.test('managed Gitea uses the exact TLS mapping, indexes on bind, polls and reopens without persisting credentials', async t => {
    const index = join(root, 'index');
    const config = join(root, 'repositories.json');
    const origin = new URL(source.remote).origin;
    const mapping = { projectId: 'demo', remote: source.remote, username: 'reader', tokenFile: 'token', caFile: 'ca.pem' };
    for (const entries of [[mapping, mapping], [{ ...mapping, remote: 'ssh://forge/team/repo' }], [{ ...mapping, tokenFile: undefined }]]) {
      writeFileSync(config, JSON.stringify({ repositories: [], bindingCredentials: entries }));
      assert.throws(() => loadConfig(config));
    }
    writeFileSync(config, JSON.stringify({ repositories: [], bindingCredentials: [
      mapping, { ...mapping, projectId: 'other', remote: `${origin}/different/project.git` },
    ] }));
    const current = push({ 'src/app.ts': 'export function fromTlsFixture() { return 1; }' });
    t.mock.timers.enable({ apis: ['setInterval'] });
    let site = startIndexer(loadConfig(config), index);
    t.after(() => site.close());
    async function settled(projectId = 'demo') {
      await site.whenIdle();
      return site.post<CodeStatus>('status', {}, { projectId });
    }
    const input = { provider: 'gitea', remote: source.remote };
    async function rejected(binding: object, reason: string, projectId = 'demo') {
      const denied = await site.post<{ reason: string }>('bind', binding, { projectId, expected: 422 });
      assert.equal(denied.reason, reason);
      assert.deepEqual(await site.post('binding', {}, { projectId }), { binding: null });
      const body = JSON.stringify(denied);
      assert.ok(!body.includes(token) && !body.includes(authorization) &&
        !body.includes(JSON.stringify(root).slice(1, -1)) && !body.includes(root.replaceAll('\\', '/')));
    }
    await rejected(input, 'git_origin_denied');
    const { version, workspaceTtlSeconds } = await site.post<CodeIndexSettings>('settings');
    const settings = { expectedVersion: version, gitOrigins: [origin], pollSeconds: 30, workspaceTtlSeconds };
    const updated = await site.post<CodeIndexSettings>('settings', settings);
    // Only release/next exists. An unborn HEAD is not permission to guess it.
    await rejected(input, 'git_default_missing');
    git(['-C', upstream, 'symbolic-ref', 'HEAD', ref]);
    await rejected({ ...input, branch: 'missing' }, 'git_branch_missing');
    const { binding } = await site.post<CodeBindingResult>('bind', input);
    assert.ok(binding);
    const { repositoryId } = binding;
    assert.deepEqual(binding, { ...input, branch, repositoryId, repository, managed: true });
    const state = await settled();
    assert.equal(state.state, 'ready');
    assert.equal(state.revision, current);
    assert.equal(state.webUrl, source.remote.slice(0, -4));
    const answer = await site.post<CodeAnswer>('explore', { query: 'fromTlsFixture' }, { repositoryId });
    assert.equal(answer.outcome, 'hit');
    assert.ok(answer.text.includes('src/app.ts'));
    // Matching just the project or just the remote would disclose this private tree.
    await rejected({ ...input, branch }, 'git_remote_unreadable', 'other');
    await site.post('bind', { provider: 'local' }, { projectId: 'other' });
    assert.equal((await settled('other')).state, 'empty');
    const remove = { ...settings, expectedVersion: updated.version, gitOrigins: [] };
    await site.post('settings', remove, { expected: 409 });
    // The resolved branch must survive a change of HEAD, including on restart.
    git(['-C', upstream, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
    const next = push({ 'src/app.ts': 'export const arrivedViaPoll = true;' }, current);
    t.mock.timers.tick(30_000);
    assert.equal((await settled()).revision, next);
    await site.close();
    const stored = readFileSync(join(index, 'bindings.sqlite'));
    for (const privateValue of [token, 'reader', 'ca.pem', 'tokenFile', 'caFile']) assert.ok(!stored.includes(privateValue));
    const latest = push({ 'src/app.ts': 'export const pulledOnRestart = true;' }, next);
    site = startIndexer(loadConfig(config), index);
    assert.deepEqual(await site.post('binding'), { binding });
    assert.equal((await settled()).revision, latest);
    // Retiring a busy mirror must not leave work targeting the new repository.
    await site.post('sync', { action: 'refresh' }, { repositoryId });
    assert.equal((await site.post<CodeStatus>('status')).state, 'syncing');
    await site.post('rebind', { expectedRepositoryId: repositoryId, binding: { provider: 'local' } });
    await site.post('settings', remove);
    await site.close();
    site = startIndexer(loadConfig(config), index);
    assert.equal((await site.post<CodeStatus>('status')).state, 'empty');
  });

  await t.test('only safe symbolic heads resolve, including branches outside the preview', async () => {
    const oid = git(['-C', upstream, 'rev-parse', ref]).toString().trim();
    const probe = (requested?: string) => testGitRepository(source, AbortSignal.timeout(20_000), requested);
    git(['-C', upstream, 'update-ref', '--no-deref', 'HEAD', oid]);
    const detached = await probe();
    assert.ok(detached?.hasBranches);
    assert.equal(detached.listing.defaultBranch, undefined);

    const unsafe = 'bw_act_not-a-credential';
    git(['-C', upstream, 'update-ref', `refs/heads/${unsafe}`, oid]);
    git(['-C', upstream, 'symbolic-ref', 'HEAD', `refs/heads/${unsafe}`]);
    const filtered = await probe(unsafe);
    assert.ok(filtered);
    assert.equal(filtered.requestedFound, false);
    assert.equal(filtered.listing.defaultBranch, undefined);
    assert.deepEqual(filtered.listing.branches, [branch]);

    const refs = Array.from({ length: 2048 }, (_, i) => `create refs/heads/feature/${i} ${oid}\n`);
    refs.push(`create refs/heads/trunk ${oid}\n`);
    git(['-C', upstream, 'update-ref', '--stdin'], Buffer.from(refs.join('')));
    git(['-C', upstream, 'symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    const large = await probe(branch);
    assert.ok(large?.requestedFound);
    assert.equal(large.listing.defaultBranch, 'trunk');
    assert.equal(large.listing.truncated, true);
    assert.equal(large.listing.branches.length, 2048);
    assert.ok(!large.listing.branches.includes(branch) && !large.listing.branches.includes('trunk'));
  });
  git(['-C', author, 'push', '--quiet', upstream, `:${ref}`]);
  await assert.rejects(mirror.fetch(forced), { status: 503 });
});
