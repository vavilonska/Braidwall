import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { id, revisionId } from '@braidwall/shared';
import type { Client } from '../client.ts';
import { writeAtomic } from '../config-store.ts';
import { repository, saveLinkPath, type Repository } from '../repository.ts';
import { metadata, outside, sha256 } from './files.ts';

// The caller requires explicit --project; neither the discovered parent nor a
// remembered receipt can authorize a new upload. Recheck the live binding too.
export function boundRoot(repo: Repository, client: Client) {
  const { identity } = client;
  if (!repo.projectId || !repo.serverUrl || repo.projectId !== client.projectId || repo.serverUrl !== client.serverUrl ||
      (identity.role !== 'admin' && (identity.role !== 'actor' || !identity.actor?.id || identity.actor.revoked))) {
    throw new Error('Code sync requires a matching project, server and identity.');
  }
  const cwd = realpathSync(process.cwd());
  if (dirname(cwd) === cwd || !isAbsolute(repo.root) || relative(cwd, repo.root) ||
      !lstatSync(saveLinkPath(repo), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Run code sync from the bound repository root.');
  }
  const current = repository();
  if (current.root !== cwd || current.projectId !== client.projectId || current.serverUrl !== client.serverUrl) {
    throw new Error('The local project binding changed.');
  }
  return cwd;
}

// Only an opaque manifest fingerprint and its published revision are persisted;
// no source, local paths, credentials or reusable upload permission.
const receipt = z.strictObject({
  repositoryId: id, revision: revisionId, workspaceRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  head: revisionId.optional(), mirror: z.boolean().optional(), stamp: z.string().length(64),
});

function location(repo: Repository, client: Client, workspace: string | undefined, create: boolean) {
  const windows = process.platform === 'win32';
  const config = windows ? process.env.LOCALAPPDATA : process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!config || !isAbsolute(config) || (windows && !/^[a-z]:[\\/]/i.test(config))) {
    throw new Error('A local configuration directory is required.');
  }
  const directory = resolve(config, 'braidwall', 'code-sync');
  if (!outside(repo.root, directory)) throw new Error('Code sync receipts must be outside the repository.');
  for (let here = directory; here !== dirname(here); here = dirname(here)) {
    const stat = lstatSync(here, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('Unsafe code sync configuration directory.');
  }
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const key = sha256(JSON.stringify([client.serverUrl, client.identity.role, client.identity.actor?.id,
    client.projectId, repo.root, workspace]));
  return join(directory, key + '.json');
}

export async function previous(repo: Repository, client: Client, workspace?: string) {
  const path = location(repo, client, workspace, false);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  return receipt.parse(JSON.parse(await metadata(path, 2048)));
}

export function prepareReceipt(repo: Repository, client: Client, workspace?: string) {
  const path = location(repo, client, workspace, true);
  return (value: z.input<typeof receipt>) => {
    if (location(repo, client, workspace, false) !== path) throw new Error('Code sync configuration changed.');
    writeAtomic(path, JSON.stringify(value));
  };
}
