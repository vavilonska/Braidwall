import { lstatSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { maxJsonBytes, snapshotSchema, snapshotText, version, type Board } from '@braidwall/shared';
import { connect, project, type Options } from '../client.ts';
import { writeAtomic } from '../config-store.ts';
import { idempotencyKey } from '../operations.ts';
import { snapshotFile, type Repository } from '../repository.ts';

interface SnapshotOptions {
  file?: string; mode?: string; boardVersion?: number; confirmation?: string;
}

function readSnapshot(file: string) {
  const info = lstatSync(file);
  if (info.size > maxJsonBytes) throw new Error('Snapshot exceeds 8 MiB.');
  return snapshotSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

export async function snapshot(action: 'export' | 'preview' | 'import', repo: Repository, opts: Options, args: SnapshotOptions) {
  const file = snapshotFile(repo, args.file);
  if (action !== 'export' && !opts.admin) throw new Error('Snapshot preview and import require --admin --url.');
  const data = action === 'export' ? undefined : readSnapshot(file);
  const mode = z.enum(['merge', 'replace']).default('merge').parse(args.mode);
  const authorization = action === 'import' ? {
    boardVersion: version.parse(args.boardVersion), confirmation: z.string().min(1).parse(args.confirmation),
  } : undefined;
  const client = await connect(repo, opts, { target: 'read', admin: 'allowed' });
  try {
    const base = `/projects/${project(client)}/snapshot`;
    if (action === 'export') {
      const exported = snapshotSchema.parse(await client.request(base));
      // Do not overwrite other project data, package manifests or repository configuration.
      const path = snapshotFile(repo, args.file);
      if (lstatSync(path, { throwIfNoEntry: false }) && readSnapshot(path).project.id !== exported.project.id) {
        throw new Error('Refusing to overwrite a snapshot from another project.');
      }
      writeAtomic(path, snapshotText(exported));
      console.error('Free text and artifacts may contain sensitive information. Review the snapshot before committing it.');
      return { file: path, projectId: exported.project.id, boardVersion: exported.project.boardVersion };
    }
    if (action === 'preview') return await client.request(`${base}/preview`, 'POST', { snapshot: data, mode });
    const imported = await client.request<Board>(`${base}/import`, 'POST', { snapshot: data, mode, ...authorization },
      idempotencyKey.parse(opts.idempotencyKey));
    return imported.project;
  } finally { await client.logout?.(); }
}
