import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import ssh2, { type ParsedKey, type Server } from 'ssh2';
import { generateDeployKey } from '../src/git/ssh.ts';

export async function startSshFixture(root: string) {
  const authorized = new Map<string, ParsedKey>();
  let path = '/team/project.git';
  const cwd = mkdtempSync(join(root, 'ssh-forge-'));
  const upstream = join(cwd, 'upstream.git');
  const binary = process.platform === 'win32' ? 'git.exe' : 'git';
  const options = {
    cwd, windowsHide: true, timeout: 15_000, stdio: 'pipe' as const,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: cwd, TMP: cwd, TMPDIR: cwd,
      HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd, GIT_CEILING_DIRECTORIES: root,
      GIT_CONFIG_GLOBAL: join(cwd, 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file',
    },
  };
  const git = (args: string[], input?: string) => execFileSync(binary, args, { ...options, input, encoding: 'utf8' });
  let revision = '';
  let serial = 0;
  function advance() {
    const source = `export function greetOverSsh() { return ${++serial}; }\n`;
    git(['-C', upstream, 'fast-import', '--quiet'],
      'commit refs/heads/main\ncommitter Fixture <git@example.invalid> 1700000000 +0000\ndata 4\ntest\n' +
      (revision ? `from ${revision}\n` : '') + `M 100644 inline src/greeting.ts\ndata ${Buffer.byteLength(source)}\n${source}\n\ndone\n`);
    revision = git(['-C', upstream, 'rev-parse', 'main']).trim();
    return revision;
  }

  const uploads = new Set<ChildProcess>();
  let nextRead: (() => void) | undefined;
  const serve = (key: Buffer) => new ssh2.Server({ hostKeys: [key] }, client => {
    // ssh-keyscan opens short-lived sessions, including probes for other host-key algorithms.
    client.on('error', () => client.end());
    client.on('authentication', ctx => {
      if (ctx.username !== 'git' || ctx.method !== 'publickey') return ctx.reject(['publickey']);
      const key = authorized.get(`${ctx.key.algo} ${ctx.key.data.toString('base64')}`);
      if (!key || (ctx.signature && (!ctx.blob || key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true))) {
        return ctx.reject(['publickey']);
      }
      ctx.accept(); // Unsigned probes only request permission to send a signed challenge.
    });
    client.on('ready', () => client.on('session', acceptSession => {
      acceptSession().on('exec', (accept, reject, info) => {
        if (info.command !== `git-upload-pack '${path}'`) return reject();
        const channel = accept();
        const upload = spawn(binary, ['upload-pack', upstream], options);
        uploads.add(upload);
        const notify = nextRead;
        nextRead = undefined;
        notify?.();
        channel.once('close', () => { if (uploads.has(upload)) upload.kill(); });
        channel.on('error', () => client.end());
        upload.once('error', () => channel.close());
        upload.stdin.on('error', () => channel.close());
        channel.pipe(upload.stdin);
        upload.stdout.pipe(channel, { end: false });
        upload.stderr.pipe(channel.stderr, { end: false });
        upload.once('close', code => {
          uploads.delete(upload);
          if (channel.writable) {
            channel.exit(code ?? 1);
            channel.end();
          }
        });
      });
    }));
  });
  let ssh: Server;
  let fingerprint: string;
  async function rotateHost() {
    // ssh2's Ed25519 encoder can drop leading zero bytes. Give the test
    // server a real OpenSSH key for both initial trust and host rotation.
    const file = join(cwd, 'host');
    const material = await generateDeployKey(file);
    try {
      ssh = serve(readFileSync(file));
      fingerprint = material.fingerprint;
    } finally { rmSync(file, { force: true }); }
  }
  // Track sockets before the SSH header arrives, so even an incomplete probe cannot delay close().
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    ssh.injectSocket(socket);
  });
  try {
    await rotateHost();
    git(['init', '--bare', '--quiet', '--template=', '--initial-branch=main', upstream]);
    advance();
    git(['-C', upstream, 'branch', 'release/next']);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    rmSync(cwd, { recursive: true, force: true });
    throw error;
  }
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {
    origin: `ssh://127.0.0.1:${address.port}`,
    get remote() { return `ssh://git@127.0.0.1:${address.port}${path}`; },
    move(owner: string): string {
      path = `/${owner}/project.git`;
      return this.remote;
    },
    get fingerprint() { return fingerprint; },
    rotateHost,
    get revision() { return revision; }, advance,
    setHead(branch: string) {
      git(['-C', upstream, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    },
    clearBranches(...branches: string[]) {
      const names = branches.length ? branches : ['main', 'release/next'];
      git(['-C', upstream, 'update-ref', '--stdin'], names.map(name => `delete refs/heads/${name}\n`).join(''));
      if (names.includes('main')) revision = '';
    },
    onNextRead(callback: () => void) { nextRead = callback; },
    authorize(publicKey: string) {
      const key = ssh2.utils.parseKey(publicKey);
      if (key instanceof Error) throw key;
      assert.ok(!key.isPrivateKey() && publicKey === `ssh-ed25519 ${key.getPublicSSH().toString('base64')}`);
      authorized.set(publicKey, key);
    },
    revoke(publicKey: string) { authorized.delete(publicKey); },
    async close() {
      const closed = once(server, 'close');
      server.close();
      for (const socket of sockets) socket.destroy();
      await closed;
      await Promise.all(Array.from(uploads, upload => once(upload, 'close')));
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}
