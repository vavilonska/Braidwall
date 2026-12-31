import { join } from 'node:path';
import { z } from 'zod';
import {
  codePermission, id, maxJsonBytes, revisionId, workspaceId, type CodeStatus, type CodeSync, type SyncPlan, type SyncResult,
} from '@braidwall/shared';
import type { Client } from './client.ts';
import type { Repository } from './repository.ts';
import { inventory, readText, sha256, source, type SourceFile } from './code-sync/files.ts';
import { changedPaths, gitRoot, head, trackedFiles } from './code-sync/git.ts';
import { boundRoot, prepareReceipt, previous } from './code-sync/state.ts';

interface Options { workspace?: string; allowUpload?: boolean; dryRun?: boolean }
interface Report {
  dryRun: boolean; files: number; bytes: number; sample?: string[];
  uploaded?: number; revision?: string; workspace?: string; workspaceRevision?: string; changed?: number;
}

const statusSchema = z.object({
  repositoryId: id, provider: z.enum(['local', 'git', 'gitea']), revision: revisionId.optional(),
  permissions: z.array(codePermission), files: z.int().nonnegative(),
});
const planSchema = z.object({ ticket: z.uuid(), needed: z.array(z.string()).max(50_000) });
const resultSchema = z.object({
  revision: revisionId, workspace: workspaceId.optional(), workspaceRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  changed: z.int().nonnegative(),
});
const changed = 'Local code changed during sync; review the files and try again.';

async function snapshot(root: string, gitHead?: string, mirror = false) {
  if (!gitHead) return inventory(root);
  const tracked = await trackedFiles(root, gitHead);
  return inventory(root, tracked, mirror ? await changedPaths(root, gitHead, true) : undefined);
}

interface Planned { file: SourceFile; hash: string }
async function manifest(root: string, candidates: SourceFile[], dryRun: boolean) {
  const files = new Map<string, Planned>();
  const sample: string[] = [];
  let bytes = 0, count = 0;
  // Keep memory bounded by a few source files, never the size of the project.
  for (let i = 0; i < candidates.length; i += 8) {
    const group = candidates.slice(i, i + 8);
    const contents = await Promise.all(group.map(file => readText(join(root, file.path), file)));
    for (const [index, file] of group.entries()) {
      const text = contents[index];
      if (text === undefined || !source(text)) continue;
      if (++count > 50_000) throw new Error('Code sync manifest exceeds 50,000 files.');
      if (!dryRun) files.set(file.path, { file, hash: sha256(text) });
      else if (sample.length < 8) sample.push(file.path);
      bytes += file.size;
    }
  }
  return { files, count, sample, bytes };
}

async function upload(client: Client, url: string, root: string, files: Map<string, Planned>, { ticket, needed }: SyncPlan) {
  // A server ticket is not read authority. Check the entire request before
  // opening even the first path and always use the locally planned entry.
  if (new Set(needed).size !== needed.length || needed.some(path => !files.has(path))) {
    throw new Error('Invalid upload plan: files outside the manifest or duplicate paths.');
  }
  let batch: Extract<CodeSync, { action: 'upload' }> = { action: 'upload', ticket, files: [] };
  const overhead = Buffer.byteLength(JSON.stringify(batch));
  let bytes = overhead;
  async function send() {
    const ack = await client.request<{ ok: boolean }>(url, 'POST', batch);
    if (ack?.ok !== true) throw new Error('Code upload was not acknowledged.');
    batch = { action: 'upload', ticket, files: [] };
    bytes = overhead;
  }
  for (const path of needed) {
    const { file, hash } = files.get(path)!;
    const content = await readText(join(root, file.path), file);
    if (content === undefined || sha256(content) !== hash) throw new Error(changed);
    const entry = { path, content };
    const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
    if (batch.files.length === 256 || bytes + size >= maxJsonBytes) await send();
    batch.files.push(entry);
    bytes += size;
  }
  if (batch.files.length) await send();
}

export async function syncCode(client: Client, repo: Repository, options: Options): Promise<Report> {
  const root = boundRoot(repo, client);
  const workspace = workspaceId.optional().parse(options.workspace);
  const baseUrl = `/projects/${client.projectId}/code`;
  // Always query the published base, not a possibly stale workspace view.
  const status = statusSchema.parse(await client.request<CodeStatus>(`${baseUrl}/status`, 'GET'));
  if (!status.permissions.includes('code.read') || !status.permissions.includes('code.sync')) {
    throw new Error('Code sync is unavailable. Check your project scope and the server’s reported capabilities.');
  }
  if (status.provider !== 'local' && !workspace) throw new Error('Git mirrors require --workspace.');
  if (workspace && !status.revision) throw new Error('A workspace requires an indexed base revision.');
  const gitHead = gitRoot(root) ? await head(root) : undefined;
  if (status.provider !== 'local' && gitHead !== status.revision) {
    throw new Error('Check out the indexed Git HEAD at the repository root before syncing a workspace.');
  }
  const dryRun = options.allowUpload !== true || options.dryRun === true;
  const mirror = status.provider !== 'local';
  const before = await snapshot(root, gitHead, mirror);
  const { files, bytes, sample, count } = await manifest(root, before.files, dryRun);
  const report = { dryRun, files: count, bytes, workspace };
  if (dryRun) return { ...report, sample };

  if (!workspace && !files.size && status.provider === 'local' && status.files && status.revision) {
    const last = await previous(repo, client, workspace);
    if (last?.repositoryId !== status.repositoryId || last.revision !== status.revision) {
      throw new Error('Refusing to replace an existing project with an unverified empty manifest.');
    }
  }
  const plan: CodeSync = {
    action: 'plan', repositoryId: status.repositoryId, base: status.revision, workspace,
    files: Array.from(files, ([path, { hash }]) => ({ path, hash })),
    ...(mirror && { deleted: before.deleted }),
  };
  if (Buffer.byteLength(JSON.stringify(plan)) >= maxJsonBytes) throw new Error('Code sync manifest exceeds 8 MiB.');
  const save = prepareReceipt(repo, client, workspace);
  const url = `${baseUrl}/sync`;
  const transfer = planSchema.parse(await client.request<SyncPlan>(url, 'POST', plan));
  await upload(client, url, root, files, transfer);
  // Recheck the whole selection, including confirmed Git deletions, even if
  // the server already had every blob.
  boundRoot(repo, client);
  const current = gitRoot(root) ? await head(root) : undefined;
  if (current !== gitHead || (await snapshot(root, current, mirror)).stamp !== before.stamp) throw new Error(changed);
  const result = resultSchema.parse(await client.request<SyncResult>(url, 'POST', { action: 'finish', ticket: transfer.ticket }));
  if (result.workspace !== workspace || !!workspace !== !!result.workspaceRevision || (workspace && result.revision !== status.revision)) {
    throw new Error('Unexpected code sync revision or workspace.');
  }
  save({ repositoryId: status.repositoryId, revision: result.revision, workspaceRevision: result.workspaceRevision,
    head: gitHead, mirror, stamp: before.stamp });
  return { ...report, ...result, uploaded: transfer.needed.length };
}

const unavailable = 'Cannot verify this checkout. Check the local root, revision and relevant edits.';
const checkRanges = 'Verify affected ranges locally.';
export async function localDrift(repo: Repository, client: Client, revision: string, workspace?: string,
  workspaceRevision?: string): Promise<string | undefined> {
  if (!repo.projectId || !repo.serverUrl) {
    return 'Local project link missing or incomplete. Checkout unverified; compare revisions and relevant edits.';
  }
  try {
    const root = boundRoot(repo, client);
    workspaceId.optional().parse(workspace);
    const last = await previous(repo, client, workspace);
    if (last && last.revision !== revision) return `Last local sync and index revisions differ. ${checkRanges}`;
    if (workspace || workspaceRevision !== undefined || last?.workspaceRevision !== undefined) {
      if (!workspace || !last?.workspaceRevision || !workspaceRevision) {
        return 'Cannot verify the indexed workspace against this checkout. Compare relevant ranges locally.';
      }
      if (last.workspaceRevision !== workspaceRevision) return `Indexed workspace changed since the last local sync. ${checkRanges}`;
    }
    const gitHead = gitRoot(root) ? await head(root) : undefined;
    if (!last) {
      if (!gitHead) return unavailable;
      if (gitHead !== revision) return `Local Git HEAD differs from the indexed revision. ${checkRanges}`;
      if ((await changedPaths(root, gitHead)).size) return `Uncommitted local changes detected. ${checkRanges}`;
    } else if (last.head !== gitHead) {
      return `Local Git HEAD changed since the last sync. ${checkRanges}`;
    } else if ((await snapshot(root, gitHead, last.mirror)).stamp !== last.stamp) {
      return `Local file set or metadata changed since the last sync. ${checkRanges}`;
    }
  } catch {
    // A read-only query can still return remote evidence when local metadata
    // is absent, unreadable or untrusted. Never disclose paths in diagnostics.
    return unavailable;
  }
}
