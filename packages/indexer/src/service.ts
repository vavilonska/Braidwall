import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  codeBind, codeExplore, codeMigrate, codeRebind, codeScope, codeSync, id, mapInput, maxJsonBytes, sshAction, sshResult,
  type CodeBind, type CodeMigrate, type CodeStatus, type CodeSync,
} from '@braidwall/shared';
import { BindingStore, describe, digest, fingerprint, sameSource, type Binding } from './bindings.ts';
import type { IndexerConfig, RepositoryConfig } from './config.ts';
import { GitMirror, verifyGitea } from './git.ts';
import { testGitRepository, verifyGitMigration } from './git/ssh.ts';
import { GraphStore } from './store.ts';
import { codeMap, explore } from './query.ts';
import { Uploads } from './sync.ts';
import { IndexError, type GitSource, type GraphView } from './model.ts';

const envelope = z.strictObject({ actorId: id, repositoryId: id.optional(), source: z.boolean(), input: z.object({}).passthrough() });
const management = envelope.omit({ repositoryId: true }).extend({ source: z.literal(true) });
const empty = z.strictObject({});

// One active writer across the NAS. Queries only see the last immutable
// publication; a failed refresh does not make a partial tree visible.
class Writer {
  idle = Promise.resolve();
  stopping = false;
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

async function resolveBranch(git: GitSource, source: CodeBind, signal: AbortSignal) {
  const probe = await testGitRepository(git, signal, source.branch);
  if (!probe) throw new IndexError(422, 'Cannot read Git repository', 'git_remote_unreadable');
  if (!probe.hasBranches) throw new IndexError(422, 'No Git branches', 'git_empty');
  if (source.branch && !probe.requestedFound) throw new IndexError(422, 'Branch not found', 'git_branch_missing');
  const branch = source.branch ?? probe.listing.defaultBranch;
  if (!branch) throw new IndexError(422, 'No default branch', 'git_default_missing');
  source.branch = git.branch = branch;
}

class Repository implements Binding {
  input: Binding['input'];
  config: RepositoryConfig;
  migration: Binding['migration'];
  readonly uploads: Uploads;
  private readonly store: GraphStore;
  private readonly writer: Writer;
  private readonly dir: string;
  private mirror?: GitMirror;
  private readonly stats = { queries: 0, hits: 0, tokens: 0, fallbacks: 0, reportedFallbacks: 0 };
  private readonly receipts = new Map<string, string>();
  private readonly deliveries = new Set<string>();
  private readonly counts = new WeakMap<GraphView, number>();
  private head?: string;
  private error?: string;
  private scipFingerprint?: string;
  private queued = false;
  private syncing = false;
  private writing = false;
  private retired = false;

  constructor({ config, input, migration }: Binding, root: string, writer: Writer, ttl: number) {
    this.migration = migration;
    this.input = input;
    this.config = config;
    this.writer = writer;
    this.dir = join(root, digest(`${config.projectId}\0${config.repositoryId}`));
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const binding = join(this.dir, 'binding');
    const identity = fingerprint(config);
    if (!migration && !existsSync(binding)) writeFileSync(binding, identity, { flag: 'wx', mode: 0o600 });
    else if ((migration && migration.current !== identity) || readFileSync(binding, 'utf8') !== (migration?.original ?? identity)) {
      throw new Error('Use a new repositoryId for a different repository');
    }
    this.store = new GraphStore(join(this.dir, 'graph'));
    this.uploads = new Uploads(this.store, ttl);
    this.head = this.store.current()?.revision;
    if (this.store.needsUpgrade) this.refresh();
  }

  // A slow pull must not block an administrative correction. Queued jobs lose
  // their lease immediately; only the active writer can still own this store.
  close() {
    this.retired = true;
    if (!this.writing) this.store.close();
  }

  private write<T>(job: () => Promise<T>) {
    return this.writer.run(async () => {
      if (this.retired) throw new IndexError(409, 'Repository changed');
      this.writing = true;
      try { return await job(); }
      finally {
        this.writing = false;
        if (this.retired) this.store.close();
      }
    });
  }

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

  private async update() {
    if (this.store.needsUpgrade) await this.store.upgrade();
    const { git } = this.config;
    const previous = this.store.current();
    if (!git && !previous) return;
    const next = git ? await this.pull(this.mirror ??= new GitMirror(join(this.dir, 'mirror'), git))
      : { revision: previous!.revision, changes: new Map<string, string>() };
    if (this.retired || git !== this.config.git) return;
    this.head = next.revision;
    const artifact = scipArtifacts(this.config.scipDirectory, next.revision);
    if (previous?.revision !== next.revision || (artifact && this.scipFingerprint !== artifact.fingerprint)) {
      await this.store.index(next.revision, next.changes, artifact ? [artifact.path] : undefined);
      this.scipFingerprint = artifact?.fingerprint;
      this.uploads.expire();
    }
  }

  checkBaseline(expectedRevision: string) {
    const graph = this.store.current();
    if (!this.input?.remote || !this.config.git || !graph) {
      throw new IndexError(422, 'No managed Git index to migrate', 'git_migration_unavailable');
    }
    if (this.syncing || graph.revision !== expectedRevision) throw new IndexError(409, 'Index changed or updating');
    return this.config.git;
  }

  prepareMove(bindings: BindingStore, { expectedRevision, remote }: CodeMigrate) {
    const git = this.checkBaseline(expectedRevision);
    if (git.remote === remote) throw new IndexError(400, 'Repository address is unchanged');
    const { projectId, repositoryId, provider } = this.config;
    const next = bindings.prepare(projectId, { provider, remote, branch: git.branch }, { repositoryId });
    next.migration = {
      version: (this.migration?.version ?? 0) + 1,
      original: this.migration?.original ?? fingerprint(this.config), current: fingerprint(next.config),
    };
    return next;
  }

  // Keep the open graph, its historical views and the upload/workspace owner.
  // Only the transport and the user-visible source have changed.
  move(next: Binding) {
    this.config = next.config;
    this.input = next.input;
    this.migration = next.migration;
    this.mirror = undefined;
    this.refresh();
  }

  // A credential change is not a new repository. Fence an in-flight fetch
  // from the previous transport and retain its last published graph.
  updateCredentials(bindings: BindingStore) {
    const { projectId, repositoryId, git } = this.config;
    if (!git || !this.input || git.remote.startsWith('https://')) return;
    const next = bindings.prepare(projectId, this.input, { repositoryId, restoring: true }).config.git!;
    if (git.sshKeyFile === next.sshKeyFile && git.knownHostsFile === next.knownHostsFile) return;
    this.config.git = next;
    this.mirror = undefined;
    this.refresh();
  }

  refresh() {
    if (!this.config.git && !this.config.scipDirectory && !this.store.needsUpgrade) {
      throw new IndexError(409, 'Publish this local repository with code sync');
    }
    if (this.queued || this.retired || this.writer.stopping) return;
    this.queued = true;
    void this.write(async () => {
      this.queued = false;
      this.syncing = true;
      try {
        await this.update();
        this.error = undefined;
      } finally { this.syncing = false; }
    }).catch(error => {
      this.error = error instanceof IndexError ? error.message : 'Index refresh failed. Check the repository and SCIP configuration.';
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
        if (!input.workspace && this.config.git) throw new IndexError(403, 'Git mirrors only accept workspace changes');
        if (Boolean(this.config.git) !== (input.deleted !== undefined)) throw new IndexError(400, 'Invalid repository deletion policy');
        return this.uploads.plan(actor, input);
      case 'upload': return this.uploads.upload(actor, input);
      case 'finish': return this.write(async () => {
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
  const bindings = new BindingStore(root, config);
  const open = (binding: Binding) => new Repository(binding, root, writer, bindings.settings.workspaceTtlSeconds * 1000);
  const dispose = () => {
    for (const repo of projects.values()) repo.close();
    bindings.close();
  };
  try {
    bindings.restore(binding => projects.set(binding.config.projectId, open(binding)));
  } catch (error) {
    dispose();
    throw error;
  }
  function repository(pid: string) {
    const repo = projects.get(pid);
    if (!repo) throw new IndexError(404, 'Project is not bound to a repository', 'repository_unbound');
    return repo;
  }
  function* activeSshTargets() {
    for (const { input, config } of projects.values()) {
      if (input && config.git && !config.git.remote.startsWith('https://')) {
        yield { projectId: config.projectId, remote: config.git.remote, branch: config.git.branch };
      }
    }
  }
  const probes = new Map<string, { controller: AbortController; result: Promise<void> }>();
  async function manage(pid: string, action: 'bind' | 'binding' | 'rebind' | 'migrate', input: unknown) {
    const current = projects.get(pid);
    if (action === 'binding') {
      empty.parse(input);
      return describe(current);
    }
    let next: Binding | undefined;
    let move: { repository: Repository; revision: string } | undefined;
    if (action === 'bind') {
      const source = codeBind.parse(input);
      if (current) {
        if (current.input && sameSource(current.input, source)) return describe(current);
        throw new IndexError(409, 'Project already bound');
      }
      next = bindings.prepare(pid, source);
    } else {
      const change = action === 'migrate' ? codeMigrate.parse(input) : codeRebind.parse(input);
      if (current?.config.repositoryId !== change.expectedRepositoryId ||
          current.migration?.version !== change.expectedAddressVersion) throw new IndexError(409, 'Repository changed');
      if ('remote' in change) {
        next = current.prepareMove(bindings, change);
        move = { repository: current, revision: change.expectedRevision };
      } else if (change.binding) next = bindings.prepare(pid, change.binding);
    }
    if (next?.config.git) {
      const git = next.config.git;
      const settings = bindings.settings;
      const vault = git.sshKeyFile || move?.repository.config.git?.sshKeyFile ? bindings.ssh : undefined;
      const version = vault?.version;
      if (probes.has(pid) || vault?.busy) throw new IndexError(409, 'Binding or SSH change in progress');
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(move ? 20_000 : 15_000)]);
      const result = move ? verifyGitMigration(git, move.revision, signal) : resolveBranch(git, next.input!, signal);
      probes.set(pid, { controller, result });
      const check = () => {
        running();
        if (controller.signal.aborted || projects.get(pid) !== current || bindings.settings !== settings ||
            vault?.busy || vault?.version !== version) throw new IndexError(409, 'Binding or policy changed');
        if (signal.aborted) throw new IndexError(422, 'Cannot verify Git repository', 'git_remote_unreadable');
      };
      try {
        await result;
      } catch (error) {
        check();
        throw error;
      } finally {
        probes.delete(pid);
      }
      // No yield after the live policy, address and published baseline check.
      check();
    }
    const result = describe(next);
    if (move && next) {
      move.repository.checkBaseline(move.revision);
      bindings.save(pid, next);
      move.repository.move(next);
      return result;
    }
    const replacement = next && open(next);
    try { bindings.save(pid, next); }
    catch (error) {
      replacement?.close();
      throw error;
    }
    if (replacement) projects.set(pid, replacement);
    else projects.delete(pid);
    probes.get(pid)?.controller.abort();
    current?.close();
    if (replacement?.config.git) replacement.refresh();
    return result;
  }
  const pull = () => {
    for (const repo of projects.values()) if (repo.config.git || repo.config.scipDirectory) repo.refresh();
  };
  const schedule = () => setInterval(pull, bindings.settings.pollSeconds * 1000).unref();
  let timer = schedule();
  const gc = setInterval(() => { for (const repo of projects.values()) repo.uploads.expire(); }, 60_000).unref();
  function running() {
    if (writer.stopping) throw new IndexError(503, 'Indexer shutting down');
  }
  const app = new Hono();
  app.onError((error, c) => {
    if (error instanceof IndexError) return c.json({ error: error.message, reason: error.reason }, error.status);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return c.json({ error: 'Invalid index request' }, 400);
    return c.json({ error: 'Index operation failed' }, 503);
  });
  app.use('*', async (c, next) => {
    const token = Buffer.from(c.req.header('authorization') ?? '');
    if (token.length !== expected.length || !timingSafeEqual(token, expected)) return c.json({ error: 'Unauthorized' }, 401);
    running();
    await next();
  });
  app.post('/settings', bodyLimit({ maxSize: 64 * 1024 }), async c => {
    const { input } = management.parse(await c.req.json());
    running();
    const previous = bindings.settings;
    if (!Object.keys(input).length) return c.json(previous);
    const settings = bindings.update(input, projects.values());
    if (previous.pollSeconds !== settings.pollSeconds) {
      clearInterval(timer);
      timer = schedule();
    }
    if (previous.workspaceTtlSeconds !== settings.workspaceTtlSeconds) {
      for (const repo of projects.values()) repo.uploads.setTtl(settings.workspaceTtlSeconds * 1000);
    }
    return c.json(settings);
  });
  app.post('/ssh', bodyLimit({ maxSize: 64 * 1024 }), async c => {
    const { actorId, input } = management.parse(await c.req.json());
    running();
    if (actorId !== 'admin') throw new IndexError(403, 'Administrator required');
    if (!Object.keys(input).length) return c.json(bindings.ssh.state);
    const action = sshAction.parse(input);
    const result = await bindings.ssh.run(action, activeSshTargets);
    if (result.kind === 'state' && ['map', 'unmap', 'trust', 'activateRotation', 'setDefault', 'removeDefault'].includes(action.action)) {
      for (const repo of projects.values()) repo.updateCredentials(bindings);
    }
    return c.json(sshResult.parse(result));
  });
  app.post('/projects/:pid/:action', bodyLimit({ maxSize: maxJsonBytes + 1024 }), async c => {
    const { action } = c.req.param();
    const pid = id.parse(c.req.param('pid'));
    // Reading the request body yields to rebind, unbind and shutdown.
    if (action === 'hook') {
      const body = await c.req.arrayBuffer();
      running();
      return c.json(repository(pid).hook(new Uint8Array(body), c.req.raw.headers));
    }
    const payload = await c.req.json();
    running();
    if (action === 'bind' || action === 'binding' || action === 'rebind' || action === 'migrate') {
      const { actorId, input } = management.parse(payload);
      if (action === 'migrate' && actorId !== 'admin') throw new IndexError(403, 'Administrator required');
      return c.json(await manage(pid, action, input));
    }
    const repo = repository(pid);
    const result = await repo.request(action, envelope.parse(payload));
    if (projects.get(pid) !== repo) throw new IndexError(409, 'Repository changed');
    return c.json(result);
  });
  pull();
  let closing: Promise<void> | undefined;
  async function shutdown() {
    writer.stopping = true;
    clearInterval(timer);
    clearInterval(gc);
    for (const { controller } of probes.values()) controller.abort();
    const reads = Promise.allSettled(Array.from(probes.values(), probe => probe.result));
    await Promise.all([writer.idle, bindings.ssh.idle(), reads]);
    dispose();
  }
  return { app, whenIdle: () => writer.idle, close: () => closing ??= shutdown() };
}
