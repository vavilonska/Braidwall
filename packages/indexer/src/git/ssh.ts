import { execFile, type ExecFileException } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { codeIndexSettings, revisionId, sshBranches, sshState,
  type SshBranches, type SshHostKey, type SshMaterial } from '@braidwall/shared';
import { IndexError, type GitSource } from '../model.ts';
import { isolatedEnvironment, Repository } from './transport.ts';

const execute = promisify(execFile);

async function openSsh(root: string, tool: 'ssh-keygen' | 'ssh-keyscan', args: string[]): Promise<string> {
  let file: string = tool;
  if (process.platform === 'win32') {
    // Git for Windows puts only git.exe on PATH in a standard installation.
    const gitBin = (await new Repository(root).git(['--exec-path'])).toString().trim();
    const bundled = resolve(gitBin, `../../../usr/bin/${tool}.exe`);
    file = existsSync(bundled) ? bundled : `${tool}.exe`;
  }
  const command = execute(file, args, {
    cwd: root, env: isolatedEnvironment(root), windowsHide: true, timeout: 15_000, encoding: 'utf8',
  });
  command.child.stdin?.end();
  return (await command).stdout;
}

function fingerprint(blob: Buffer): string {
  const hash = createHash('sha256').update(blob).digest('base64');
  return `SHA256:${hash.slice(0, -1)}`;
}

export async function generateDeployKey(file: string): Promise<SshMaterial> {
  const pub = `${file}.pub`;
  try {
    // Never prompt for overwrite or remove a pre-existing key on failure.
    if (!isAbsolute(file) || lstatSync(file, { throwIfNoEntry: false }) || lstatSync(pub, { throwIfNoEntry: false })) {
      throw new IndexError(503, 'Expected a new SSH key file');
    }
    try {
      await openSsh(dirname(file), 'ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', file.split(sep).join('/')]);
      await chmod(file, 0o600);
      const [algorithm, blob] = (await readFile(pub, 'utf8')).split(/\s+/, 2);
      const material = sshState.shape.keys.element.shape.active.parse({
        publicKey: `${algorithm} ${blob}`, fingerprint: fingerprint(Buffer.from(blob, 'base64')),
      });
      await rm(pub);
      return material;
    } catch (error) {
      await Promise.allSettled([rm(file, { force: true }), rm(pub, { force: true })]);
      throw error;
    }
  } catch {
    throw new IndexError(503, 'SSH key generation failed');
  }
}

async function probe<T>(run: (root: string) => Promise<T>): Promise<T> {
  try {
    const root = await mkdtemp(join(tmpdir(), 'bw-ssh-'));
    try {
      return await run(root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } catch (error) {
    if (error instanceof IndexError) throw error;
    throw new IndexError(503, 'SSH probe unavailable');
  }
}

export async function discoverHostKeys(origin: string): Promise<(SshHostKey & { line: string })[]> {
  // Only a single literal host is allowed: keyscan also understands CIDR,
  // comma-separated host lists and aliases, none of which are origins.
  const parsed = codeIndexSettings.shape.gitOrigins.element.safeParse(origin);
  if (!parsed.success || !parsed.data.startsWith('ssh://')) throw new IndexError(400, 'Invalid SSH origin');
  const { port } = new URL(parsed.data);
  // Keep the approved IPv6 spelling for OpenSSH's literal known_hosts lookup.
  const address = parsed.data.slice('ssh://'.length, port ? -port.length - 1 : undefined);
  const host = address.startsWith('[') ? address.slice(1, -1) : address;
  const entry = port ? `[${host}]:${port}` : host;
  const output = await probe(root => openSsh(root, 'ssh-keyscan', [
    '-T', '5', '-t', 'ed25519,ecdsa,rsa', '-p', port || '22', host,
  ]).catch((error: ExecFileException) => {
    if (error.code === 1 || error.killed) return '';
    throw error;
  }));
  const keys: (SshHostKey & { line: string })[] = [];
  for (const row of output.split(/\r?\n/)) {
    if (!row || row.startsWith('#')) continue;
    const [, algorithm, blob] = row.split(/\s+/, 3);
    if (algorithm !== 'ssh-ed25519' && algorithm !== 'ecdsa-sha2-nistp256' && algorithm !== 'ssh-rsa') continue;
    if (!blob) continue;
    const keyBytes = Buffer.from(blob, 'base64');
    if (keyBytes.toString('base64') !== blob) continue;
    const id = fingerprint(keyBytes);
    if (keys.some(key => key.fingerprint === id)) continue;
    keys.push({ algorithm, fingerprint: id, line: `${entry} ${algorithm} ${blob}` });
    if (keys.length === 12) break;
  }
  return keys;
}

async function inspectBranches(repo: Repository, source: GitSource, signal: AbortSignal, requested?: string, listing?: SshBranches) {
  let requestedTip: string | undefined;
  let hasBranches = false;
  let target: string | undefined;
  let head: string | undefined;
  const ok = await repo.readHeads(source, signal, line => {
    const symbolic = /^ref: refs\/heads\/(.+)\tHEAD$/s.exec(line);
    if (symbolic) {
      target = symbolic[1];
      return;
    }
    const ref = /^([a-f0-9]+)\t(?:HEAD|refs\/heads\/(.+))$/s.exec(line);
    if (!ref) return;
    const [, oid, name] = ref;
    if (listing?.truncated && name !== requested && name !== target) return;
    if (!revisionId.safeParse(oid).success || /^0+$/.test(oid)) return;
    if (!name) {
      head = oid;
      return;
    }
    hasBranches = true;
    if (!listing && name !== requested) return;
    if (!sshBranches.shape.branches.element.safeParse(name).success) return;
    if (name === requested) requestedTip = oid;
    if (!listing) return;
    // A detached HEAD can share its commit with any number of branches.
    if (name === target && oid === head) listing.defaultBranch = name;
    if (listing.branches.length === 2048) listing.truncated = true;
    else listing.branches.push(name);
  });
  if (ok && !signal.aborted) return { requestedTip, hasBranches };
}

export async function testGitRepository(source: GitSource, signal: AbortSignal, requested?: string):
    Promise<{ listing: SshBranches; requestedFound: boolean; hasBranches: boolean } | undefined> {
  if (signal.aborted) return;
  const listing: SshBranches = { kind: 'branches', branches: [], truncated: false };
  const result = await probe(root => inspectBranches(new Repository(root), source, signal, requested, listing));
  if (result && !signal.aborted) return { listing, requestedFound: !!result.requestedTip, hasBranches: result.hasBranches };
}

export async function verifyGitMigration(source: GitSource, expectedRevision: string, signal: AbortSignal): Promise<void> {
  const unreadable = () => new IndexError(422, 'Cannot read Git repository', 'git_remote_unreadable');
  if (signal.aborted) throw unreadable();
  const verified = await probe(async root => {
    const repo = new Repository(root);
    const result = await inspectBranches(repo, source, signal, source.branch);
    if (!result) return;
    if (!result.hasBranches) throw new IndexError(422, 'No Git branches', 'git_empty');
    const tip = result.requestedTip;
    if (!tip) throw new IndexError(422, 'Branch not found', 'git_branch_missing');
    if (tip === expectedRevision) return true;
    // A SHA-1 must never be interpreted as an abbreviated SHA-256.
    if (tip.length !== expectedRevision.length || !revisionId.safeParse(expectedRevision).success) return false;
    return repo.probeAncestry(source, tip, expectedRevision, signal);
  }).catch((error: IndexError) => {
    if (error.status === 503) throw unreadable();
    throw error;
  });
  if (signal.aborted || verified === undefined) throw unreadable();
  if (!verified) throw new IndexError(422, 'Git branch does not contain the indexed revision', 'git_history_mismatch');
}
