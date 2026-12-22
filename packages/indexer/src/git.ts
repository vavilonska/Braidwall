import { isUtf8 } from 'node:buffer';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isCodeFile, maxCodeFileBytes, revisionId } from '@braidwall/shared';
import { Repository, validateGitSource } from './git/transport.ts';
import { IndexError, type Changes, type GitSource } from './model.ts';

export { validateGitSource };

export function verifyGitea(body: Uint8Array, headers: Headers, secret: string, repository: string, branch: string): boolean {
  const signature = headers.get('x-gitea-signature');
  if (!secret || !signature || !/^[a-f\d]{64}$/i.test(signature) ||
      !timingSafeEqual(createHmac('sha256', secret).update(body).digest(), Buffer.from(signature, 'hex'))) {
    throw new IndexError(403, 'Invalid Gitea signature');
  }
  if (headers.get('x-gitea-event') !== 'push') return false;
  let payload: { ref?: string; repository?: { full_name?: string } };
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    throw new IndexError(400, 'Invalid Gitea payload');
  }
  return payload?.repository?.full_name === repository && payload.ref === `refs/heads/${branch}`;
}

// Size-check before inflating blobs. Read each selected object once per batch,
// without checking out a tree or applying Git attributes, filters or textconv.
async function readText(repo: Repository, ids: Set<string>, accept: (id: string, bytes: Buffer) => void) {
  if (!ids.size) return;
  const metadata = await repo.git(['cat-file', '--batch-check'], [...ids].join('\n') + '\n');
  const batch: string[] = [];
  let bytes = 0;
  async function flush() {
    const data = await repo.git(['cat-file', '--batch'], batch.join('\n') + '\n');
    let pos = 0;
    for (const id of batch) {
      const end = data.indexOf(10, pos);
      const [actual, type, size] = data.toString('ascii', pos, end).split(' ');
      if (actual !== id || type !== 'blob') throw new IndexError(503, 'Git blob unavailable');
      const content = data.subarray(end + 1, end + 1 + Number(size));
      if (!content.includes(0) && isUtf8(content)) accept(id, content);
      pos = end + content.length + 2;
    }
    batch.length = 0;
    bytes = 0;
  }
  for (const record of metadata.toString('ascii').trimEnd().split('\n')) {
    const [id, type, size] = record.split(' ');
    if (type !== 'blob') throw new IndexError(503, 'Git blob unavailable');
    if (Number(size) > maxCodeFileBytes) continue;
    batch.push(id);
    bytes += Number(size);
    if (bytes >= 8 * 1024 * 1024) await flush();
  }
  if (batch.length) await flush();
}

async function changesBetween(repo: Repository, from: string, to: string): Promise<Changes> {
  // Compare trees, not history: this also works across force-pushes and shallow
  // fetches. With rename detection disabled each move is a delete plus an add.
  const diff = await repo.git(['diff-tree', '-r', '-z', '--raw', '--no-commit-id', '--no-abbrev', '--no-renames',
    '--no-ext-diff', '--no-textconv', from, to, '--']);
  const files: { path: string; before?: string; after?: string }[] = [];
  const wanted = new Set<string>();
  for (let pos = 0; pos < diff.length;) {
    const separator = diff.indexOf(0, pos);
    const end = diff.indexOf(0, separator + 1);
    const [oldMode, newMode, oldId, newId] = diff.toString('ascii', pos + 1, separator).split(' ');
    const name = diff.subarray(separator + 1, end);
    pos = end + 1;
    const before = oldMode === '100644' || oldMode === '100755' ? oldId : undefined;
    const after = newMode === '100644' || newMode === '100755' ? newId : undefined;
    if (before === after || !isUtf8(name)) continue;
    const path = name.toString();
    if (!isCodeFile(path)) continue;
    files.push({ path, before, after });
    if (after) wanted.add(after);
  }
  const text = new Map<string, string | null>();
  await readText(repo, wanted, (id, content) => text.set(id, content.toString()));
  // A move to a link, binary or oversized file is a deletion only if the old
  // object was indexable. Never turn a filtered file into an apparent deletion.
  wanted.clear();
  for (const { before, after } of files) {
    if (before && !text.has(before) && (!after || !text.has(after))) wanted.add(before);
  }
  await readText(repo, wanted, id => text.set(id, null));
  const changes = new Map<string, string | null>();
  for (const { path, before, after } of files) {
    if (after && text.has(after)) changes.set(path, text.get(after)!);
    else if (before && text.has(before)) changes.set(path, null);
  }
  return changes;
}

export class GitMirror {
  readonly #repo: Repository;
  readonly #source: GitSource;

  constructor(root: string, source: GitSource) {
    validateGitSource(source);
    this.#source = { ...source };
    this.#repo = new Repository(resolve(root));
  }

  async fetch(previous?: string): Promise<{ revision: string; changes: Changes }> {
    const repo = this.#repo;
    try {
      const initialized = existsSync(join(repo.root, 'HEAD'));
      if (previous !== undefined && (!initialized || !revisionId.safeParse(previous).success ||
          (await repo.git(['cat-file', '--batch-check=%(objecttype)'], previous + '\n')).toString().trim() !== 'commit')) {
        // Distinguish an evicted mirror from a network failure: the publisher
        // must replace its manifest, not overlay a full tree onto the old one.
        throw new IndexError(409, 'Git baseline unavailable');
      }
      if (!initialized) await mkdir(repo.root, { recursive: true, mode: 0o700 });
      const revision = await repo.update(this.#source, initialized);
      if (revision === previous) return { revision, changes: new Map() };
      const from = previous ?? (await repo.git(['mktree'])).toString().trim();
      return { revision, changes: await changesBetween(repo, from, revision) };
    } catch (error) {
      // Git diagnostics and filesystem errors can contain remote data, local
      // credential paths or authentication details. None cross this boundary.
      if (error instanceof IndexError) throw error;
      throw new IndexError(503, 'Git mirror unavailable');
    }
  }
}
