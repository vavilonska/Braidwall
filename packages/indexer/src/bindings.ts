import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  codeBind, codeBindingResult, codeIndexSettings, codeSettingsUpdate, id, type CodeBind, type CodeIndexSettings,
} from '@braidwall/shared';
import type { IndexerConfig, RepositoryConfig } from './config.ts';
import { validateGitSource } from './git.ts';
import { IndexError } from './model.ts';

const defaultOrigins = ['https://github.com', 'https://gitlab.com', 'https://bitbucket.org', 'https://gitea.com'];
export const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const fingerprint = (repo: RepositoryConfig) =>
  digest(JSON.stringify([repo.provider, repo.repository, repo.git?.remote, repo.git?.branch]));

// Only the validated client input, never the resolved transport, can be saved.
export interface Binding {
  config: RepositoryConfig;
  input?: CodeBind;
}

export function describe(binding?: Binding) {
  if (!binding) return codeBindingResult.parse({ binding: null });
  const { repositoryId, repository, provider, git } = binding.config;
  return codeBindingResult.parse({ binding: {
    repositoryId, repository, provider, branch: git?.branch ?? 'local', managed: !!binding.input,
    remote: binding.input?.remote,
  } });
}

export function sameSource(current: CodeBind, next: CodeBind) {
  return current.provider === next.provider && current.remote === next.remote &&
    (current.branch ?? 'main') === (next.branch ?? 'main') && (current.repository ?? 'local') === (next.repository ?? 'local');
}

// The slash is part of the comparison: no subdomains, extra ports or host aliases.
function trusted(remote: string, settings: CodeIndexSettings) {
  return settings.gitOrigins.some(origin => remote.startsWith(`${origin}/`));
}

/** The process owning the live repositories also holds the SQLite exclusive
 * lock. Each change is one durable statement, with no await between checking
 * the active generation, committing metadata and exchanging the live handle. */
export class BindingStore {
  private readonly db: DatabaseSync;
  private readonly config: IndexerConfig;
  private readonly operators = new Map<string, string>();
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
        COMMIT;
      `);
      const saved = this.db.prepare('SELECT value FROM settings WHERE id=1').get();
      this.settings = codeIndexSettings.parse(saved ? JSON.parse(String(saved.value)) : {
        version: 1, pollSeconds: config.pollSeconds, workspaceTtlSeconds: config.workspaceTtlSeconds, gitOrigins: defaultOrigins,
      });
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
      if (row.input !== null) attach(this.prepare(pid, codeBind.parse(JSON.parse(String(row.input))), id.parse(row.repositoryId)));
    }
    for (const config of configured.values()) attach({ config });
    // Don't discard overrides if opening the replacement configuration failed.
    for (const pid of superseded) this.db.prepare('DELETE FROM bindings WHERE projectId=?').run(pid);
  }

  prepare(projectId: string, input: CodeBind, repositoryId: string = randomUUID()): Binding {
    const { provider } = input;
    if (provider === 'local') {
      return { input, config: { projectId, repositoryId, provider, repository: input.repository ?? 'local' } };
    }
    const remote = input.remote!;
    if (!trusted(remote, this.settings)) throw new IndexError(422, 'Git origin not allowed');
    const credentials = this.config.bindingCredentials?.find(c => c.projectId === projectId && c.remote === remote);
    const git = {
      remote, branch: input.branch ?? 'main', username: credentials?.username,
      tokenFile: credentials?.tokenFile, caFile: credentials?.caFile,
    };
    validateGitSource(git);
    const webUrl = remote.replace(/\.git$/, '');
    const parts = webUrl.split('/');
    if (['', '.', '..'].includes(parts.at(-1)!)) throw new IndexError(400, 'Invalid repository name');
    const repository = parts.slice(provider === 'gitea' ? -2 : 3).join('/');
    return { input, config: { projectId, repositoryId, provider, repository, git, webUrl } };
  }

  save(projectId: string, next?: Binding) {
    this.db.prepare('INSERT OR REPLACE INTO bindings(projectId,operator,repositoryId,input) VALUES(?,?,?,?)')
      .run(projectId, this.operators.get(projectId) ?? null, next?.config.repositoryId ?? null,
        next ? JSON.stringify(next.input) : null);
  }

  update(input: unknown, active: Iterable<Binding>) {
    const { expectedVersion, ...values } = codeSettingsUpdate.parse(input);
    if (expectedVersion !== this.settings.version) throw new IndexError(409, 'Index settings changed');
    const next = codeIndexSettings.parse({ ...values, version: expectedVersion + 1 });
    for (const { input } of active) {
      if (input?.remote && !trusted(input.remote, next)) throw new IndexError(409, 'Git origin in use');
    }
    this.db.prepare('INSERT OR REPLACE INTO settings(id,value) VALUES(1,?)').run(JSON.stringify(next));
    this.settings = next;
    return next;
  }

  close() { this.db.close(); }
}
