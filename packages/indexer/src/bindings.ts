import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  codeBind, codeBindingResult, codeIndexSettings, codeSettingsUpdate, id, parseGitRemote, version, type CodeBind, type CodeIndexSettings,
} from '@braidwall/shared';
import type { IndexerConfig, RepositoryConfig } from './config.ts';
import { validateGitSource } from './git.ts';
import { IndexError } from './model.ts';
import { SshVault } from './ssh-vault.ts';

const defaultOrigins = ['https://github.com', 'https://gitlab.com', 'https://bitbucket.org', 'https://gitea.com'];
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const fingerprint = (repo: RepositoryConfig) =>
  digest(JSON.stringify([repo.provider, repo.repository, repo.git?.remote, repo.git?.branch]));

// The on-disk graph marker remains immutable. Store both sides of an approved
// address change with the new input, never in a separate filesystem write.
const stamp = z.string().regex(/^[0-9a-f]{64}$/);
const migration = z.strictObject({ version, original: stamp, current: stamp });

export interface Binding {
  config: RepositoryConfig;
  input?: CodeBind;
  migration?: z.infer<typeof migration>;
}

export function describe(binding?: Binding) {
  if (!binding) return codeBindingResult.parse({ binding: null });
  const { repositoryId, repository, provider, git } = binding.config;
  return codeBindingResult.parse({ binding: {
    repositoryId, repository, provider, branch: git?.branch ?? 'local', managed: !!binding.input,
    remote: binding.input?.remote,
    ...(binding.migration && { addressVersion: binding.migration.version }),
  } });
}

export function sameSource(current: CodeBind, next: CodeBind) {
  return current.provider === next.provider && current.remote === next.remote &&
    (next.branch === undefined || (current.branch ?? 'main') === next.branch) && (current.repository ?? 'local') === (next.repository ?? 'local');
}

/** The process owning the live repositories also holds the SQLite exclusive
 * lock. Each change is one durable statement, with no await between checking
 * the active generation, committing metadata and exchanging the live handle. */
export class BindingStore {
  private readonly db: DatabaseSync;
  private readonly config: IndexerConfig;
  private readonly operators = new Map<string, string>();
  readonly ssh: SshVault;
  settings: CodeIndexSettings;

  constructor(root: string, config: IndexerConfig) {
    this.config = config;
    for (const repo of config.repositories) this.operators.set(repo.projectId, `${repo.repositoryId}:${fingerprint(repo)}`);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(root, 'bindings.sqlite'));
    try {
      this.db.exec(`
        PRAGMA locking_mode=EXCLUSIVE;
        BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS bindings (
          projectId TEXT PRIMARY KEY, operator TEXT, repositoryId TEXT, input TEXT,
          CHECK ((repositoryId IS NULL) = (input IS NULL))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL) STRICT;
      `);
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('bindings') WHERE name='migration'").get()) {
        this.db.exec('ALTER TABLE bindings ADD COLUMN migration TEXT CHECK (migration IS NULL OR input IS NOT NULL)');
      }
      this.db.exec('COMMIT');
      const saved = this.db.prepare('SELECT value FROM settings WHERE id=1').get();
      this.settings = codeIndexSettings.parse(saved ? JSON.parse(String(saved.value)) : {
        version: 1, pollSeconds: config.pollSeconds, workspaceTtlSeconds: config.workspaceTtlSeconds, gitOrigins: defaultOrigins,
      });
      this.ssh = new SshVault(root, this.db, () => this.settings.gitOrigins,
        ({ projectId, remote }) => !!this.configured(projectId, remote));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  restore(attach: (binding: Binding) => void) {
    const configured = new Map(this.config.repositories.map(repo => [repo.projectId, repo]));
    const superseded: string[] = [];
    for (const row of this.db.prepare('SELECT * FROM bindings').all()) {
      const pid = id.parse(row.projectId);
      // A replacement or tombstone applies to the original static source only.
      // Credential rotation isn't a change of identity. A new operator source is.
      if (configured.has(pid) && row.operator !== this.operators.get(pid)) {
        superseded.push(pid);
        continue;
      }
      configured.delete(pid);
      if (row.input !== null) {
        const restored = this.prepare(pid, codeBind.parse(JSON.parse(String(row.input))), {
          repositoryId: id.parse(row.repositoryId), restoring: true,
        });
        if (row.migration !== null) restored.migration = migration.parse(JSON.parse(String(row.migration)));
        attach(restored);
      }
    }
    for (const config of configured.values()) attach({ config });
    // Don't discard overrides if opening the replacement configuration failed.
    for (const pid of superseded) this.db.prepare('DELETE FROM bindings WHERE projectId=?').run(pid);
  }

  private configured(projectId: string, remote: string) {
    return this.config.bindingCredentials?.find(entry => entry.projectId === projectId && entry.remote === remote);
  }

  prepare(projectId: string, input: CodeBind, existing?: { repositoryId: string; restoring?: boolean }): Binding {
    const repositoryId = existing?.repositoryId ?? randomUUID();
    const { provider } = input;
    if (provider === 'local') {
      return { input, config: { projectId, repositoryId, provider, repository: input.repository ?? 'local' } };
    }
    const remote = input.remote!;
    const { origin, path, ssh } = parseGitRemote(remote)!;
    if (!this.settings.gitOrigins.includes(origin)) throw new IndexError(422, 'Git origin not allowed', 'git_origin_denied');
    const credentials = this.configured(projectId, remote) ?? (ssh ? this.ssh.credentials({ projectId, remote }) : undefined);
    // Older records without a branch tracked main. New candidates are not
    // committed until the probe resolves and pins their actual branch.
    const git = {
      remote, branch: input.branch ?? 'main', username: credentials?.username,
      tokenFile: credentials?.tokenFile, caFile: credentials?.caFile,
      sshKeyFile: credentials?.sshKeyFile, knownHostsFile: credentials?.knownHostsFile,
    };
    // A removed mapping must not block other projects at startup. The existing
    // binding stays a Git source and fails closed when its mirror opens.
    if (ssh && !credentials) {
      if (!existing?.restoring) {
        if (!this.ssh.state.hosts.some(host => host.origin === origin)) {
          throw new IndexError(422, 'SSH host not trusted', 'ssh_host_untrusted');
        }
        throw new IndexError(422, 'SSH deployment key mapping missing', 'ssh_mapping_missing');
      }
    } else validateGitSource(git);
    const webUrl = ssh ? undefined : remote.replace(/\.git$/, '');
    const parts = path.replace(/\.git$/, '').split('/');
    if (['', '.', '..'].includes(parts.at(-1)!)) throw new IndexError(400, 'Invalid repository name');
    const repository = (provider === 'gitea' ? parts.slice(-2) : parts).join('/');
    return { input, config: { projectId, repositoryId, provider, repository, git, webUrl } };
  }

  save(projectId: string, next?: Binding) {
    this.db.prepare('INSERT OR REPLACE INTO bindings(projectId,operator,repositoryId,input,migration) VALUES(?,?,?,?,?)')
      .run(projectId, this.operators.get(projectId) ?? null, next?.config.repositoryId ?? null,
        next ? JSON.stringify(next.input) : null, next?.migration ? JSON.stringify(next.migration) : null);
  }

  update(input: unknown, active: Iterable<Binding>) {
    const { expectedVersion, ...values } = codeSettingsUpdate.parse(input);
    if (expectedVersion !== this.settings.version) throw new IndexError(409, 'Index settings changed');
    const next = codeIndexSettings.parse({ ...values, version: expectedVersion + 1 });
    this.ssh.checkOrigins(next.gitOrigins);
    for (const { input } of active) {
      if (input?.remote && !next.gitOrigins.includes(parseGitRemote(input.remote)!.origin)) {
        throw new IndexError(409, 'Git origin in use');
      }
    }
    this.db.prepare('INSERT OR REPLACE INTO settings(id,value) VALUES(1,?)').run(JSON.stringify(next));
    this.settings = next;
    return next;
  }

  close() { this.db.close(); }
}
