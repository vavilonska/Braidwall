import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { isGitBranch, parseGitRemote, revisionId } from '@braidwall/shared';
import { IndexError, type GitSource } from '../model.ts';

const execute = promisify(execFile);
const mirrorRef = 'refs/braidwall/source';

export function validateGitSource(source: GitSource): void {
  const invalid = () => new IndexError(400, 'Invalid Git source');
  const { remote, branch, username, tokenFile, caFile, sshKeyFile, knownHostsFile } = source;
  const parsed = parseGitRemote(remote);
  if (!parsed || !isGitBranch(branch)) throw invalid();
  for (const file of [tokenFile, caFile, sshKeyFile, knownHostsFile]) {
    if (file !== undefined && (!isAbsolute(file) || /[\x00-\x1f\x7f]/.test(file))) throw invalid();
  }
  if (!parsed.ssh) {
    if (sshKeyFile || knownHostsFile || (tokenFile === undefined) !== (username === undefined) ||
        (username !== undefined && !/^[^:\s\x00-\x1f\x7f]+$/.test(username))) throw invalid();
  } else {
    if (!sshKeyFile || !knownHostsFile || tokenFile || caFile || !/^[a-zA-Z0-9_][\w.-]*$/.test(username ?? 'git')) throw invalid();
    if (parsed.gitUser && username !== undefined && username !== 'git') throw invalid();
    // OpenSSH expands tokens and environment references even inside quotes.
    if ([sshKeyFile, knownHostsFile].some(file => /["%$\\]/.test(file.split(sep).join('/')))) throw invalid();
  }
}

function sshConfig(source: GitSource): string {
  return `Host *
  User ${source.username ?? 'git'}
  BatchMode yes
  PreferredAuthentications publickey
  IdentityAgent none
  IdentitiesOnly yes
  IdentityFile "${source.sshKeyFile!.split(sep).join('/')}"
  StrictHostKeyChecking yes
  CheckHostIP no
  UserKnownHostsFile "${source.knownHostsFile!.split(sep).join('/')}"
  GlobalKnownHostsFile none
  UpdateHostKeys no
  ClearAllForwardings yes
  ConnectTimeout 20
  ServerAliveInterval 15
  ServerAliveCountMax 2
`;
}

export function isolatedEnvironment(root: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
    XDG_CONFIG_HOME: root, TMPDIR: root, TEMP: root, TMP: root,
    GIT_CEILING_DIRECTORIES: dirname(root), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(root, 'no-global-config'), GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
  };
}

// Git starts a shell and ssh. Killing only Git on timeout can leave ssh
// connected, holding the probe directory open after the request has ended.
async function stopProbe(child: ChildProcess, env: NodeJS.ProcessEnv): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      await execute(join(env.SystemRoot!, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { env, windowsHide: true, timeout: 5000 });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    // The process may already have exited before its close event.
    child.kill('SIGKILL');
  }
}

/** Only ls-remote and fetch get network access and the transport credentials.
 * No inherited Git settings, proxies, credential helpers, agents or tracing. */
export class Repository {
  readonly root: string;
  readonly #env: NodeJS.ProcessEnv;

  constructor(root: string) {
    this.root = root;
    this.#env = isolatedEnvironment(root);
  }

  #command(args: string[], transport?: NodeJS.ProcessEnv) {
    return {
      file: process.platform === 'win32' ? 'git.exe' : 'git',
      argv: [
        '-c', `core.hooksPath=${join(this.root, 'no-hooks')}`, '-c', 'credential.helper=',
        '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'http.schannelUseSSLCAInfo=true',
        '-c', 'fetch.fsckObjects=true', ...args,
      ],
      options: { cwd: this.root, env: transport ? { ...this.#env, ...transport } : this.#env, windowsHide: true },
    };
  }

  async git(args: string[], input?: string, transport?: NodeJS.ProcessEnv): Promise<Buffer> {
    const { file, argv, options } = this.#command(args, transport);
    const command = execute(file, argv, {
      ...options, encoding: 'buffer', timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
    });
    const stdin = command.child.stdin;
    stdin?.on('error', () => command.child.kill());
    stdin?.end(input);
    return (await command).stdout;
  }

  async #withTransport<T>(source: GitSource, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
    const protocol = source.remote.startsWith('https://') ? 'https' : 'ssh';
    const env: NodeJS.ProcessEnv = { GIT_ALLOW_PROTOCOL: protocol };
    const config = protocol === 'ssh' ? join(this.root, `ssh-${randomUUID()}.conf`) : undefined;
    try {
      if (config) {
        await writeFile(config, sshConfig(source), { flag: 'wx', mode: 0o600 });
        env.BW_SSH_CONFIG = config.split(sep).join('/');
        env.GIT_SSH_COMMAND = 'ssh -F "$BW_SSH_CONFIG"';
        env.GIT_SSH_VARIANT = 'ssh';
      } else {
        if (source.caFile) env.GIT_SSL_CAINFO = source.caFile;
        if (source.tokenFile) {
          const token = (await readFile(source.tokenFile, 'utf8')).trim();
          if (!token || /[\x00-\x1f\x7f]/.test(token)) throw new IndexError(503, 'Invalid Git credentials');
          env.GIT_CONFIG_COUNT = '1';
          env.GIT_CONFIG_KEY_0 = `http.${source.remote}.extraHeader`;
          env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${Buffer.from(`${source.username}:${token}`).toString('base64')}`;
        }
      }
      return await run(env);
    } finally {
      if (config) await rm(config, { force: true });
    }
  }

  async readHeads(source: GitSource, signal: AbortSignal, onLine: (line: string) => void): Promise<boolean> {
    validateGitSource(source);
    return this.#withTransport(source, async env => {
      if (signal.aborted) return false;
      // Sort HEAD before the heads so even a target beyond the preview limit
      // can be checked in one pass, regardless of remote advertisement order.
      const { file, argv, options } = this.#command([
        'ls-remote', '--symref', '--sort=refname', '--', source.remote, 'HEAD', 'refs/heads/*',
      ], env);
      const child = spawn(file, argv, {
        ...options, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'ignore'],
      });
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      lines.on('line', onLine);
      let stopping: Promise<void> | undefined;
      const abort = () => { stopping ??= stopProbe(child, options.env); };
      lines.once('error', abort);
      signal.addEventListener('abort', abort, { once: true });
      try {
        const [code] = await once(child, 'close');
        return !stopping && code === 0;
      } finally {
        signal.removeEventListener('abort', abort);
        lines.close();
        await stopping;
      }
    });
  }

  async update(source: GitSource, initialized: boolean): Promise<string> {
    await this.#withTransport(source, async env => {
      const ref = `refs/heads/${source.branch}`;
      if (!initialized) {
        const listing = await this.git(['ls-remote', '--exit-code', '--heads', '--', source.remote, ref], undefined, env);
        const [head, name] = listing.toString().trimEnd().split('\t');
        if (name !== ref || !revisionId.safeParse(head).success) throw new IndexError(503, 'Git branch unavailable');
        const format = head.length === 64 ? 'sha256' : 'sha1';
        await this.git(['init', '--bare', '--quiet', '--template=', `--object-format=${format}`, '.']);
      }
      await this.git(['fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
        '--no-write-fetch-head', '--', source.remote, `+${ref}:${mirrorRef}`], undefined, env);
    });
    const head = (await this.git(['rev-parse', '--verify', `${mirrorRef}^{commit}`])).toString().trim();
    return revisionId.parse(head);
  }
}
