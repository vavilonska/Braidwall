import {
  codeSync, id, isCodeFile, maxJsonBytes, revisionId,
  type CodeMap, type CodeStatus, type CodeSync, type SyncPlan, type SyncResult,
} from '@braidwall/shared';
import { api, readAdmin } from '../api.ts';
import {
  decodeSource, jsonBytes, LocalUploadError, maxFiles, maxStagedBytes, scanLocal, verifiedBytes,
  type LocalTarget, type Progress,
} from './localSource.ts';

const stale = '绑定、权限或共享索引已变化，请刷新状态后重新选择目录。';
const incomplete = '未能核对当前版本的完整文件清单，请刷新状态后重试。';
const invalidPlan = '服务端上传计划与确认的文件范围不符，已停止发布。';

export function canPublish(status: CodeStatus) {
  return status?.provider === 'local' && status.workspace === undefined && status.workspaceRevision === undefined
    && Array.isArray(status.permissions) && status.permissions.includes('code.read') && status.permissions.includes('code.sync');
}

export interface Review {
  root: string;
  total: number;
  files: Map<string, File>;
  metadata: { file: File; hash: string }[];
  plan: Extract<CodeSync, { action:'plan' }>;
  bytes: number;
  revision: string;
  base: string;
  existing: Set<string>;
  deleted: string[];
  indexedAt?: number;
}

export async function reviewLocal(selection: Iterable<File>, target: LocalTarget, signal: AbortSignal, progress?: Progress): Promise<Review> {
  const { status, projectId } = target;
  if (!canPublish(status) || status.state === 'syncing' || !id.safeParse(projectId).success || !id.safeParse(status.repositoryId).success
      || !Number.isSafeInteger(status.files) || status.files < 0 || status.files > maxFiles
      || (status.revision === undefined ? status.files !== 0 : !revisionId.safeParse(status.revision).success)) {
    throw new LocalUploadError(stale);
  }
  const base = `/projects/${projectId}/code`;
  const local = await scanLocal(selection, target, signal, progress);
  const existing = new Set<string>();
  const deleted: string[] = [];
  const { revision, indexedAt } = status;
  // The only pre-confirmation requests read the published snapshot. No local
  // path, hash, directory name or content is used in a map query.
  if (revision) {
    let offset = 0, last = '';
    for (;;) {
      progress?.(`正在核对共享索引… ${offset} / ${status.files}`);
      const page: CodeMap = await readAdmin(base + '/map', signal, { view:'files', revision, offset, limit:200 });
      if (page?.revision !== revision || page.indexedAt !== indexedAt || page.workspace !== undefined
          || !Array.isArray(page.nodes) || page.nodes.length > 200 || page.truncated !== (page.nextOffset !== undefined)) {
        throw new LocalUploadError(incomplete);
      }
      for (const node of page.nodes) {
        if (node?.kind !== 'file' || typeof node.path !== 'string' || !isCodeFile(node.path) || node.path <= last) {
          throw new LocalUploadError(incomplete);
        }
        last = node.path;
        if (local.files.has(last)) existing.add(last);
        else deleted.push(last);
      }
      const count = offset + page.nodes.length;
      if (page.nextOffset === undefined) {
        if (count !== status.files) throw new LocalUploadError(incomplete);
        break;
      }
      if (page.nextOffset !== count || count <= offset || count >= status.files) throw new LocalUploadError(incomplete);
      offset = page.nextOffset;
    }
  }
  return { ...local, base, existing, deleted, indexedAt };
}

async function checkBase(review: Review, signal: AbortSignal) {
  for (const { file, hash } of review.metadata) await verifiedBytes(file, hash, signal);
  const status = await readAdmin<CodeStatus>(review.base + '/status', signal);
  if (!canPublish(status) || status.state === 'syncing' || status.repositoryId !== review.plan.repositoryId
      || status.revision !== review.plan.base || status.indexedAt !== review.indexedAt
      || status.files !== review.existing.size + review.deleted.length) throw new LocalUploadError(stale);
}

function requiredFiles(review: Review, response: SyncPlan) {
  if (!codeSync.safeParse({ action:'finish', ticket:response?.ticket }).success
      || !Array.isArray(response.needed) || response.needed.length > review.files.size) throw new LocalUploadError(invalidPlan);
  const needed = new Set<string>();
  let bytes = 0;
  for (const path of response.needed) {
    const file = review.files.get(path);
    if (!file || needed.has(path)) throw new LocalUploadError(invalidPlan);
    needed.add(path);
    bytes += file.size;
  }
  for (const path of review.files.keys()) {
    if (!review.existing.has(path) && !needed.has(path)) throw new LocalUploadError(invalidPlan);
  }
  if (bytes > maxStagedBytes) throw new LocalUploadError('本次需要上传的源码超过了 128 MiB 暂存上限。');
  return needed;
}

// Called only by the explicit confirmation action, never by a selection effect.
export async function publishLocal(review: Review, signal: AbortSignal, progress?: Progress) {
  const url = review.base + '/sync';
  await checkBase(review, signal);
  const transfer = await api<SyncPlan>(url, 'POST', review.plan, signal);
  const needed = requiredFiles(review, transfer);
  const { ticket } = transfer;
  const batch: Extract<CodeSync, { action:'upload' }> = { action:'upload', ticket, files:[] };
  const overhead = jsonBytes(batch);
  let size = overhead, uploaded = 0;
  async function send() {
    progress?.(`正在上传源码… ${uploaded} / ${needed.size}`);
    const ack = await api<{ ok: boolean }>(url, 'POST', batch, signal);
    if (ack?.ok !== true) throw new LocalUploadError('未收到文件上传确认，已停止发布。');
    uploaded += batch.files.length;
    batch.files.length = 0;
    size = overhead;
  }

  // Re-read the approved File objects, including blobs the server already has.
  // The ticket cannot authorize a new path or a newer version of a file.
  progress?.('正在核对本地文件…');
  for (const { path, hash } of review.plan.files) {
    const data = await verifiedBytes(review.files.get(path)!, hash, signal);
    if (!needed.has(path)) continue;
    const item = { path, content:decodeSource(data) };
    const bytes = jsonBytes(item);
    if (batch.files.length === 256 || size + bytes + 1 >= maxJsonBytes) await send();
    size += bytes + (batch.files.length ? 1 : 0);
    batch.files.push(item);
  }
  if (batch.files.length) await send();
  await checkBase(review, signal);
  progress?.('正在生成共享索引。关闭后请刷新状态，确认发布结果。');
  const result = await api<SyncResult>(url, 'POST', { action:'finish', ticket }, signal);
  if (result?.revision !== review.revision || result.workspace !== undefined || result.workspaceRevision !== undefined
      || result.changed !== needed.size + review.deleted.length) {
    throw new LocalUploadError('无法确认发布的版本和变更数，请刷新索引状态后核对。');
  }
  return result;
}
