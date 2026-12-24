import { createHash, randomUUID } from 'node:crypto';
import {
  isCodeFile, maxCodeFileBytes, type CodeSync, type SyncPlan, type SyncResult,
} from '@braidwall/shared';
import type { GraphStore } from './store.ts';
import { IndexError, type GraphView } from './model.ts';

type Plan = Extract<CodeSync, { action: 'plan' }>;
interface Workspace { graph: GraphView; workspaceRevision: string; expires: number }
interface Ticket {
  actor: string; workspace?: string; base?: string; previous?: Workspace; deleted?: string[];
  expires: number; files: Map<string, string>; missing: Set<string>; contents: Map<string, string>; bytes: number;
}
const ticketLifetime = 10 * 60_000;
const maxStagedBytes = 128 * 1024 * 1024;
const workspaceKey = (actor: string, workspace: string) => `${actor}/${workspace}`;

// A local source has no trusted Git SHA. Identify its entire tree, not the
// upload batch, so equal contents in a different iteration order deduplicate.
export function treeDigest(files: ReadonlyMap<string, string>) {
  const digest = createHash('sha256');
  for (const path of [...files.keys()].sort()) digest.update(path).update('\0').update(files.get(path)!);
  return digest.digest('hex');
}

/** Tickets and uncommitted workspace contents are deliberately volatile. */
export class Uploads {
  private readonly tickets = new Map<string, Ticket>();
  private readonly workspaces = new Map<string, Workspace>();
  private ttl: number;
  private readonly store: GraphStore;
  constructor(store: GraphStore, ttl: number) {
    this.ttl = ttl;
    this.store = store;
  }

  setTtl(ttl: number) {
    const now = Date.now();
    const delta = ttl - this.ttl;
    for (const [key, ws] of this.workspaces) {
      // Apply the new lifetime from publication, never revive an expired overlay.
      if (ws.expires <= now || ws.expires + delta <= now) this.workspaces.delete(key);
      else ws.expires += delta;
    }
    this.ttl = ttl;
  }

  expire(now = Date.now()) {
    for (const [key, ws] of this.workspaces) {
      if (ws.expires <= now || ws.graph.revision !== this.store.current()?.revision) this.workspaces.delete(key);
    }
    for (const [id, t] of this.tickets) {
      if (t.expires <= now || t.base !== this.store.current()?.revision) this.tickets.delete(id);
    }
  }

  workspace(actor: string, name: string): Workspace {
    this.expire();
    const ws = this.workspaces.get(workspaceKey(actor, name));
    if (!ws) throw new IndexError(409, 'Workspace unavailable or expired. Sync against the current base.');
    return ws;
  }

  plan(actor: string, input: Plan): SyncPlan {
    this.expire();
    const base = this.store.current();
    if (input.base !== base?.revision || (input.workspace && !base)) throw new IndexError(409, 'Index base changed. Review status before syncing.');
    if (this.tickets.size >= 8) throw new IndexError(503, 'Too many pending uploads');
    const previous = input.workspace ? this.workspaces.get(workspaceKey(actor, input.workspace)) : undefined;
    if (input.workspace && !previous && this.workspaces.size >= 32) throw new IndexError(409, 'Workspace capacity reached');
    const files = new Map<string, string>();
    const needed = new Set<string>();
    const paths = new Set<string>();
    for (const { path, hash } of input.files) {
      const key = path.normalize('NFC').toLowerCase();
      if (!isCodeFile(path) || paths.has(key)) throw new IndexError(400, 'Unsupported or duplicate path');
      paths.add(key);
      files.set(path, hash);
      if (base?.files.get(path) !== hash && previous?.graph.files.get(path) !== hash) needed.add(path);
    }
    if (input.deleted && (!input.workspace || input.deleted.some(path => !isCodeFile(path) || files.has(path)))) {
      throw new IndexError(400, 'Invalid workspace deletion list');
    }
    const ticket = randomUUID();
    this.tickets.set(ticket, { actor, workspace: input.workspace, base: input.base, previous, deleted: input.deleted,
      expires: Date.now() + ticketLifetime, files, missing: needed, contents: new Map(), bytes: 0 });
    return { ticket, needed: [...needed] };
  }

  private ticket(actor: string, id: string) {
    this.expire();
    const t = this.tickets.get(id);
    if (!t || t.actor !== actor) throw new IndexError(409, 'Upload not active for this identity and revision');
    return t;
  }

  upload(actor: string, input: Extract<CodeSync, { action: 'upload' }>) {
    const t = this.ticket(actor, input.ticket);
    let bytes = 0;
    const received = new Set<string>();
    for (const { path, content } of input.files) {
      if (!t.missing.has(path) || received.has(path) || content.includes('\0') || !content.isWellFormed()
        || createHash('sha256').update(content).digest('hex') !== t.files.get(path)) {
        throw new IndexError(400, 'Unexpected file or content does not match the manifest');
      }
      const size = Buffer.byteLength(content);
      if (size > maxCodeFileBytes) throw new IndexError(413, 'File too large');
      bytes += size;
      received.add(path);
    }
    let total = bytes;
    for (const item of this.tickets.values()) total += item.bytes;
    if (total > maxStagedBytes) throw new IndexError(413, 'Staging capacity exceeded');
    for (const { path, content } of input.files) {
      t.missing.delete(path);
      t.contents.set(path, content);
    }
    t.bytes += bytes;
    return { ok: true };
  }

  /** Called under the same writer queue as the Git mirror. A competing
   * publication invalidates the ticket, including concurrent overlay edits. */
  async finish(actor: string, id: string): Promise<SyncResult> {
    const t = this.ticket(actor, id);
    if (t.missing.size) throw new IndexError(409, 'Upload incomplete');
    this.tickets.delete(id);
    const base = this.store.current();
    const key = t.workspace && workspaceKey(actor, t.workspace);
    if (key && this.workspaces.get(key) !== t.previous) throw new IndexError(409, 'Workspace changed during upload');
    if (key && !t.previous && this.workspaces.size >= 32) throw new IndexError(409, 'Workspace capacity reached');
    const changes = new Map<string, string | null>();
    for (const [path, hash] of t.files) {
      if (base?.files.get(path) === hash) continue;
      const content = t.contents.get(path) ?? t.previous?.graph.source(path);
      if (content === undefined) throw new IndexError(409, 'Source changed during upload');
      changes.set(path, content);
    }
    // The client's Git filters can omit tracked files that are present in the
    // mirror. Only a deletion observed against HEAD is a tombstone there.
    if (base) {
      if (t.deleted) {
        for (const path of t.deleted) if (base.files.has(path)) changes.set(path, null);
      } else {
        for (const path of base.files.keys()) if (!t.files.has(path)) changes.set(path, null);
      }
    }
    if (key) {
      const graph = await this.store.overlay(base!, changes);
      const workspaceRevision = treeDigest(graph.files);
      this.workspaces.set(key, { graph, workspaceRevision, expires: Date.now() + this.ttl });
      return { revision: graph.revision, workspaceRevision, workspace: t.workspace, changed: changes.size };
    }
    const revision = treeDigest(t.files);
    if (base?.revision !== revision) {
      await this.store.index(revision, changes);
      this.expire();
    }
    return { revision, changed: changes.size };
  }
}
