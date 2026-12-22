import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { promisify } from 'node:util';
import { revisionId } from '@braidwall/shared';
import { IndexError, type GitSource } from '../model.ts';

const execute = promisify(execFile);
const remotePattern = /^(https|ssh):\/\/(\[[\da-fA-F:.]+\]|[a-zA-Z0-9][a-zA-Z0-9._-]*)(?::[1-9]\d{0,4})?\/([\p{L}\p{M}\p{N}._/-]+?)\/?$/u;
const mirrorRef = 'refs/braidwall/source';

export function validateGitSource(source: GitSource): void {
  const invalid = () => new IndexError(400, 'Invalid Git source');
  const { remote, branch, username, tokenFile, caFile, sshKeyFile, knownHostsFile } = source;
  // Check the original spelling, not just URL's normalized interpretation. Git
  // and SSH must not see userinfo, escapes, options or a different path/host.
  const parsed = remotePattern.exec(remote);
  if (!parsed || !URL.parse(remote) || parsed[3].split('/').some(p => !p || p === '.' || p === '..')) throw invalid();
  if (!branch || branch === '@' || branch === 'HEAD' || branch.startsWith('-') || branch.endsWith('.') ||
      /[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{/.test(branch) || branch.split('/').some(p => !p || p.startsWith('.') || p.endsWith('.lock'))) throw invalid();
  for (const file of [tokenFile, caFile, sshKeyFile, knownHostsFile]) {
    if (file !== undefined && (!isAbsolute(file) || /[\x00-\x1f\x7f]/.test(file))) throw invalid();
  }
  if (parsed[1] === 'https') {
    if (sshKeyFile || knownHostsFile || (tokenFile === undefined) !== (username === undefined) ||
        (username !== undefined && !/^[^:\s\x00-\x1f\x7f]+$/.test(username))) throw invalid();
  } else {
    if (!sshKeyFile || !knownHostsFile || tokenFile || caFile || !/^[a-zA-Z0-9_][\w.-]*$/.test(username ?? 'git')) throw invalid();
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

/** Only ls-remote and fetch get network access and the transport credentials.
 * No inherited Git settings, proxies, credential helpers, agents or tracing. */
export class Repository {
  readonly root: string;
  readonly #env: NodeJS.ProcessEnv;

  constructor(root: string) {
    this.root = root;
    this.#env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: root, USERPROFILE: root,
      XDG_CONFIG_HOME: root, TMPDIR: root, TEMP: root, TMP: root,
      GIT_CEILING_DIRECTORIES: dirname(root), GIT_CONFIG_NOSYSTEM: '1', GIT_ATTR_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(root, 'no-global-config'), GIT_ALLOW_PROTOCOL: '', GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1',
    };
  }

  async git(args: string[], input?: string, transport?: NodeJS.ProcessEnv): Promise<Buffer> {
    const command = execute(process.platform === 'win32' ? 'git.exe' : 'git', [
      '-c', `core.hooksPath=${join(this.root, 'no-hooks')}`, '-c', 'credential.helper=',
      '-c', 'http.followRedirects=false', '-c', 'http.sslVerify=true', '-c', 'http.schannelUseSSLCAInfo=true',
      '-c', 'fetch.fsckObjects=true', ...args,
    ], {
      cwd: this.root, env: transport ? { ...this.#env, ...transport } : this.#env,
      encoding: 'buffer', windowsHide: true, timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
    });
    const stdin = command.child.stdin;
    stdin?.on('error', () => command.child.kill());
    stdin?.end(input);
    return (await command).stdout;
  }

  async update(source: GitSource, initialized: boolean): Promise<string> {
    const protocol = source.remote.startsWith('ssh:') ? 'ssh' : 'https';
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
    } finally {
      if (config) await rm(config, { force: true });
    }
    const head = (await this.git(['rev-parse', '--verify', `${mirrorRef}^{commit}`])).toString().trim();
    return revisionId.parse(head);
  }
}
