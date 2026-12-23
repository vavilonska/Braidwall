import { isUtf8 } from 'node:buffer';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { isGitBranch, parseGitRemote, revisionId } from '@braidwall/shared';
import { IndexError, type GitSource } from '../model.ts';

const execute = promisify(execFile);
const mirrorRef = 'refs/braidwall/source';

function initBare(tip: string) {
  return ['init', '--bare', '--quiet', '--template=', `--object-format=${tip.length === 64 ? 'sha256' : 'sha1'}`, '.'];
}

function fetchBranch(source: GitSource, ...options: string[]) {
  return ['fetch', '--quiet', ...options, '--no-tags', '--no-recurse-submodules', '--no-auto-maintenance',
    '--no-write-fetch-head', '--', source.remote, `+refs/heads/${source.branch}:${mirrorRef}`];
}

// Servers can ignore partial-clone filters. With --keep even small fetches
// go into objects/pack, including the in-progress pack while Git receives it.
function withinProbeBudget(directory: string): boolean {
  let bytes = 0;
  for (const file of readdirSync(directory)) {
    // index-pack can rename a temporary file between enumeration and stat.
    bytes += statSync(join(directory, file), { throwIfNoEntry: false })?.size ?? 0;
    if (bytes > 64 * 1024 * 1024) return false;
  }
  return true;
}

// Git refnames are bytes. Keep split lines intact and never let an invalid
// sequence decoded as U+FFFD match a branch containing that literal character.
function gitLines(onLine: (line: string) => void) {
  let parts: Buffer[] | undefined;
  const emit = (bytes: Buffer, start = 0, end = bytes.length) => {
    if (end > start && bytes[end - 1] === 13) end--;
    const line = bytes.toString('utf8', start, end);
    // Only a line containing a replacement character needs the original bytes checked.
    if (!line.includes('\ufffd') || isUtf8(bytes.subarray(start, end))) onLine(line);
  };
  return (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      if (end === -1) {
        (parts ??= []).push(chunk.subarray(start));
        return;
      }
      if (parts) {
        if (end > start) parts.push(chunk.subarray(start, end));
        emit(parts.length === 1 ? parts[0] : Buffer.concat(parts));
        parts = undefined;
      } else emit(chunk, start, end);
      start = end + 1;
    }
  };
}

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

  async #probe(args: string[], signal: AbortSignal, env?: NodeJS.ProcessEnv, onLine?: (line: string) => void) {
    if (signal.aborted) return false;
    const { file, argv, options } = this.#command(args, env);
    const child = spawn(file, argv, {
      ...options, detached: process.platform !== 'win32', stdio: ['ignore', onLine ? 'pipe' : 'ignore', 'ignore'],
    });
    let stopping: Promise<void> | undefined;
    const abort = () => { stopping ??= stopProbe(child, options.env); };
    child.stdout?.once('error', abort);
    if (onLine) child.stdout?.on('data', gitLines(onLine));
    signal.addEventListener('abort', abort, { once: true });
    try {
      const [code] = await once(child, 'close');
      return !stopping && code === 0;
    } finally {
      signal.removeEventListener('abort', abort);
      await stopping;
    }
  }

  async readHeads(source: GitSource, signal: AbortSignal, onLine: (line: string) => void): Promise<boolean> {
    validateGitSource(source);
    // Sort HEAD before the heads so even a target beyond the preview limit
    // can be checked in one pass, regardless of remote advertisement order.
    return this.#withTransport(source, env => this.#probe([
      'ls-remote', '--symref', '--sort=refname', '--', source.remote, 'HEAD', 'refs/heads/*',
    ], signal, env, onLine));
  }

  /** Only for an empty probe directory, never the project's mirror. A missing
   * result means we couldn't complete the proof, not that history diverged. */
  async probeAncestry(source: GitSource, tip: string, expected: string, signal: AbortSignal): Promise<boolean | undefined> {
    if (!await this.#probe(initBare(tip), signal)) return;
    const packs = join(this.root, 'objects', 'pack');
    const limit = new AbortController();
    const bounded = AbortSignal.any([signal, limit.signal]);
    const monitor = setInterval(() => {
      try {
        if (!withinProbeBudget(packs)) limit.abort();
      } catch {
        limit.abort();
      }
    }, 100);
    try {
      return await this.#withTransport(source, async env => {
        // Deepen only this branch, usually just once. No local objects or
        // expected revision participate in negotiation with the new address.
        for (let depth = 16; depth <= 1_048_576; depth *= 16) {
          const fetch = fetchBranch(source, '--keep', '--filter=tree:0', `--depth=${depth}`);
          if (!await this.#probe(fetch, bounded, env) || !withinProbeBudget(packs)) return;
          let fetched: string | undefined;
          if (!await this.#probe(['rev-parse', '--verify', `${mirrorRef}^{commit}`], bounded, undefined,
            line => { fetched = line; }) || fetched !== tip) return;
          // Both commands run offline, with lazy fetching and replace refs disabled.
          if (await this.#probe(['merge-base', '--is-ancestor', expected, mirrorRef], bounded)) return true;
          if (bounded.aborted) return;
          if (!existsSync(join(this.root, 'shallow'))) return false;
        }
      });
    } finally {
      clearInterval(monitor);
    }
  }

  async update(source: GitSource, initialized: boolean): Promise<string> {
    await this.#withTransport(source, async env => {
      const ref = `refs/heads/${source.branch}`;
      if (!initialized) {
        const listing = await this.git(['ls-remote', '--exit-code', '--heads', '--', source.remote, ref], undefined, env);
        const [head, name] = listing.toString().trimEnd().split('\t');
        if (name !== ref || !revisionId.safeParse(head).success) throw new IndexError(503, 'Git branch unavailable');
        await this.git(initBare(head));
      }
      await this.git(fetchBranch(source, '--depth=1'), undefined, env);
    });
    const head = (await this.git(['rev-parse', '--verify', `${mirrorRef}^{commit}`])).toString().trim();
    return revisionId.parse(head);
  }
}
