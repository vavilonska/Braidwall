import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  codeExplore, codeScope, codeSync, id, mapInput, maxJsonBytes, type CodeStatus, type CodeSync,
} from '@braidwall/shared';
import type { IndexerConfig, RepositoryConfig } from './config.ts';
import { GitMirror, verifyGitea } from './git.ts';
import { GraphStore } from './store.ts';
import { codeMap, explore } from './query.ts';
import { Uploads } from './sync.ts';
import { IndexError, type GraphView } from './model.ts';

const envelope = z.strictObject({ actorId: id, repositoryId: id.optional(), source: z.boolean(), input: z.object({}).passthrough() });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

// One active writer across the NAS. Queries only see the last immutable
// publication; a failed refresh does not make a partial tree visible.
class Writer {
  idle = Promise.resolve();
  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.idle.then(job);
    this.idle = result.then(() => {}, () => {});
    return result;
  }
}

function scipArtifacts(dir: string | undefined, revision: string) {
  if (!dir) return;
  for (const path of [join(dir, `${revision}.scip`), join(dir, revision)]) {
    const info = statSync(path, { throwIfNoEntry: false });
    if (info) return { path, fingerprint: `${revision}:${info.size}:${info.mtimeMs}` };
  }
}

class Repository {
  readonly config: RepositoryConfig;
  readonly uploads: Uploads;
  private readonly store: GraphStore;
  private readonly writer: Writer;
  private readonly mirror?: GitMirror;
  private readonly stats = { queries: 0, hits: 0, tokens: 0, fallbacks: 0, reportedFallbacks: 0 };
  private readonly receipts = new Map<string, string>();
  private readonly deliveries = new Set<string>();
  private readonly counts = new WeakMap<GraphView, number>();
  private head?: string;
  private error?: string;
  private scipFingerprint?: string;
  private queued = false;
  private syncing = false;

  constructor(config: RepositoryConfig, root: string, writer: Writer, ttl: number) {
    this.config = config;
    this.writer = writer;
    const dir = join(root, digest(`${config.projectId}\0${config.repositoryId}`));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const binding = join(dir, 'binding');
    const fingerprint = digest(JSON.stringify([config.provider, config.repository, config.git?.remote, config.git?.branch]));
    if (!existsSync(binding)) writeFileSync(binding, fingerprint, { flag: 'wx', mode: 0o600 });
    else if (readFileSync(binding, 'utf8') !== fingerprint) throw new Error('Use a new repositoryId for a different repository');
    this.store = new GraphStore(join(dir, 'graph'));
    this.uploads = new Uploads(this.store, ttl);
    if (config.git) this.mirror = new GitMirror(join(dir, 'mirror'), config.git);
    this.head = this.store.current()?.revision;
  }

  close() { this.store.close(); }

  private async pull(mirror: GitMirror) {
    const previous = this.store.current();
    try { return await mirror.fetch(previous?.revision); }
    catch (error) {
      if (!(error instanceof IndexError) || error.status !== 409 || !previous) throw error;
      // A pruned/rewritten branch no longer has the previous commit object.
      const full = await mirror.fetch();
      const changes = new Map(full.changes);
      for (const path of previous.files.keys()) if (!changes.has(path)) changes.set(path, null);
      return { revision: full.revision, changes };
    }
  }

  private async update(mirror?: GitMirror) {
    const previous = this.store.current();
    if (!mirror && !previous) return;
    const next = mirror ? await this.pull(mirror) : { revision: previous!.revision, changes: new Map<string, string>() };
    this.head = next.revision;
    const artifact = scipArtifacts(this.config.scipDirectory, next.revision);
    if (previous?.revision !== next.revision || (artifact && this.scipFingerprint !== artifact.fingerprint)) {
      await this.store.index(next.revision, next.changes, artifact ? [artifact.path] : undefined);
      this.scipFingerprint = artifact?.fingerprint;
      this.uploads.expire();
    }
  }

  refresh() {
    const mirror = this.mirror;
    if (!mirror && !this.config.scipDirectory) throw new IndexError(409, 'Publish this local repository with code sync');
    if (this.queued) return;
    this.queued = true;
    void this.writer.run(async () => {
      this.queued = false;
      this.syncing = true;
      try {
        await this.update(mirror);
        this.error = undefined;
      } catch (error) {
        this.error = error instanceof IndexError ? error.message : 'Index refresh failed. Check the repository and SCIP configuration.';
      } finally { this.syncing = false; }
    });
  }

  hook(body: Uint8Array, headers: Headers) {
    const { webhookSecretFile, git, repository } = this.config;
    if (!webhookSecretFile || !git) throw new IndexError(404, 'No hook configured');
    const secret = readFileSync(webhookSecretFile, 'utf8').trim();
    if (!verifyGitea(body, headers, secret, repository, git.branch)) return { queued: false };
    const delivery = z.uuid().parse(headers.get('x-gitea-delivery'));
    if (this.deliveries.has(delivery)) return { queued: false };
    this.deliveries.add(delivery);
    if (this.deliveries.size > 512) this.deliveries.delete(this.deliveries.values().next().value!);
    this.refresh();
    return { queued: true };
  }

  private status(actor: string, workspace?: string): CodeStatus {
    const overlay = workspace ? this.uploads.workspace(actor, workspace) : undefined;
    const graph = overlay?.graph ?? this.store.current();
    if (graph && !this.counts.has(graph)) {
      let count = 0;
      for (const e of graph.edges) if (e.evidence === 'scip') count++;
      this.counts.set(graph, count);
    }
    const { repositoryId, repository, provider, webUrl, git } = this.config;
    return {
      repositoryId, repository, provider, branch: git?.branch ?? 'local', webUrl, workspace,
      workspaceRevision: overlay?.workspaceRevision,
      state: this.syncing || this.queued ? 'syncing' : this.error ? 'error' : !graph ? 'empty'
        : graph.revision !== this.head ? 'stale' : 'ready',
      error: this.error, head: this.head, revision: graph?.revision, indexedAt: graph?.indexedAt,
      files: graph?.files.size ?? 0, symbols: graph?.nodes.size ?? 0, edges: graph?.edges.length ?? 0,
      scip: graph ? this.counts.get(graph)! : 0, versions: this.store.versions(), stats: { ...this.stats }, permissions: [],
    };
  }

  private view(actor: string, { revision, workspace }: z.infer<typeof codeScope>) {
    const overlay = workspace ? this.uploads.workspace(actor, workspace) : undefined;
    const graph = overlay?.graph ?? (revision ? this.store.at(revision) : this.store.current());
    if (!graph) throw new IndexError(404, revision ? 'Revision not retained' : 'No published index');
    if (revision && graph.revision !== revision) throw new IndexError(409, 'Workspace revision mismatch');
    return { graph, workspaceRevision: overlay?.workspaceRevision };
  }

  private async sync(actor: string, input: CodeSync) {
    switch (input.action) {
      case 'refresh': this.refresh(); return { queued: true };
      case 'plan':
        if (input.repositoryId !== this.config.repositoryId) throw new IndexError(409, 'Repository changed');
        if (!input.workspace && this.mirror) throw new IndexError(403, 'Git mirrors only accept workspace changes');
        if (Boolean(this.mirror) !== (input.deleted !== undefined)) throw new IndexError(400, 'Invalid repository deletion policy');
        return this.uploads.plan(actor, input);
      case 'upload': return this.uploads.upload(actor, input);
      case 'finish': return this.writer.run(async () => {
        const result = await this.uploads.finish(actor, input.ticket);
        if (!result.workspace) {
          this.head = result.revision;
          if (this.config.scipDirectory) this.refresh();
        }
        return result;
      });
    }
  }

  async request(action: string, { actorId, repositoryId, source, input }: z.infer<typeof envelope>) {
    if (action === 'status') return this.status(actorId, codeScope.parse(input).workspace);
    if (repositoryId !== this.config.repositoryId) throw new IndexError(409, 'Repository changed');
    if (action === 'sync') return this.sync(actorId, codeSync.parse(input));
    if (action === 'map') {
      const query = mapInput.parse(input);
      const { graph } = this.view(actorId, query);
      return { ...codeMap(graph, query, source), workspace: query.workspace };
    }
    if (action !== 'explore') throw new IndexError(404, 'Unknown index action');
    const query = codeExplore.parse(input);
    if (query.source && !source) throw new IndexError(403, 'Source permission required');
    const { graph, workspaceRevision } = this.view(actorId, query);
    const answer = explore(graph, query, source);
    const stale = Boolean(this.error || this.syncing || this.queued || graph.revision !== this.head);
    this.stats.queries++;
    this.stats.tokens += answer.tokens;
    if (answer.outcome === 'hit') this.stats.hits++;
    if (stale || answer.outcome !== 'hit') this.stats.fallbacks++;
    // A suggestion to fall back is not evidence of local search. Count only
    // explicit, same-actor, single-use feedback; never retain the query text.
    if (query.fallbackFor && this.receipts.get(query.fallbackFor) === actorId) {
      this.receipts.delete(query.fallbackFor);
      this.stats.reportedFallbacks++;
    }
    const receipt = randomBytes(12).toString('base64url');
    this.receipts.set(receipt, actorId);
    if (this.receipts.size > 2048) this.receipts.delete(this.receipts.keys().next().value!);
    return { ...answer, workspace: query.workspace, workspaceRevision, stale, receipt };
  }
}

/** The private service is not a browser endpoint. Its sole caller is the
 * Braidwall gateway, which rechecks live identity and project scope. */
export function createIndexer(config: IndexerConfig, root: string, key: string) {
  if (!/^[\x21-\x7e]{32,256}$/.test(key)) throw new Error('Invalid indexer key');
  const expected = Buffer.from(`Bearer ${key}`);
  const writer = new Writer();
  const projects = new Map<string, Repository>();
  for (const repo of config.repositories) {
    projects.set(repo.projectId, new Repository(repo, root, writer, config.workspaceTtlSeconds * 1000));
  }
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof IndexError) return c.json({ error: error.message }, error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: 'Invalid index request' }, 400);
    return c.json({ error: 'Index operation failed' }, 503);
  });
  app.use('*', async (c, next) => {
    const token = Buffer.from(c.req.header('authorization') ?? '');
    if (token.length !== expected.length || !timingSafeEqual(token, expected)) return c.json({ error: 'Unauthorized' }, 401);
    await next();
  });
  app.post('/projects/:pid/:action', bodyLimit({ maxSize: maxJsonBytes + 1024 }), async c => {
    const { pid, action } = c.req.param();
    const repo = projects.get(pid);
    if (!repo) return c.json({ error: 'No code index configured for this project' }, 404);
    if (action === 'hook') return c.json(repo.hook(new Uint8Array(await c.req.arrayBuffer()), c.req.raw.headers));
    return c.json(await repo.request(action, envelope.parse(await c.req.json())));
  });
  const pull = () => {
    for (const repo of projects.values()) if (repo.config.git || repo.config.scipDirectory) repo.refresh();
  };
  pull();
  const timer = setInterval(pull, config.pollSeconds * 1000).unref();
  const gc = setInterval(() => { for (const repo of projects.values()) repo.uploads.expire(); }, 60_000).unref();
  return { app, async close() {
    clearInterval(timer);
    clearInterval(gc);
    await writer.idle;
    for (const repo of projects.values()) repo.close();
  } };
}
