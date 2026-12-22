import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import { id } from '@braidwall/shared';
import { validateGitSource } from './git.ts';

const file = z.string().trim().min(1).optional();
const git = z.strictObject({
  remote: z.string().min(1), branch: z.string().min(1), sshKeyFile: file, knownHostsFile: file,
  username: z.string().min(1).optional(), tokenFile: file, caFile: file,
});
const webUrl = z.url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)));
}).transform(value => value.replace(/\/+$/, ''));
const repo = z.strictObject({
  projectId: id, repositoryId: id, repository: z.string().trim().min(1).max(180),
  provider: z.enum(['local', 'git', 'gitea']), git: git.optional(), webUrl: webUrl.optional(),
  webhookSecretFile: file, scipDirectory: file,
});
const config = z.strictObject({
  repositories: z.array(repo).max(512),
  pollSeconds: z.int().min(30).max(86400).default(300),
  workspaceTtlSeconds: z.int().min(60).max(604800).default(86400),
});
export type RepositoryConfig = z.infer<typeof repo>;
export type IndexerConfig = z.infer<typeof config>;

/** The indexer, not a checked-out file or an MCP caller, selects every source. */
export function loadConfig(path: string): IndexerConfig {
  const data = config.parse(JSON.parse(readFileSync(path, 'utf8')));
  const projects = new Set<string>();
  for (const r of data.repositories) {
    if (projects.has(r.projectId)) throw new Error('Duplicate project binding');
    projects.add(r.projectId);
    if ((r.provider === 'local') === Boolean(r.git)) throw new Error('Invalid repository source');
    if (r.provider === 'gitea' && (!r.webUrl || !/^[^/\s]+\/[^/\s]+$/.test(r.repository))) {
      throw new Error('Gitea requires owner/repository and a web URL');
    }
    if (r.webhookSecretFile) {
      if (r.provider !== 'gitea') throw new Error('Only Gitea accepts push notifications');
      r.webhookSecretFile = resolve(dirname(path), r.webhookSecretFile);
    }
    if (r.scipDirectory) r.scipDirectory = resolve(dirname(path), r.scipDirectory);
    if (r.git) {
      for (const key of ['sshKeyFile', 'knownHostsFile', 'tokenFile', 'caFile'] as const) {
        if (r.git[key]) r.git[key] = resolve(dirname(path), r.git[key]);
      }
      validateGitSource(r.git);
    }
  }
  return data;
}
