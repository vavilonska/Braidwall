import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  snapshotSchema, version, type Actor, type Lane, type NowItem, type Preview, type Project, type Snapshot, type WallNode,
} from '@braidwall/shared';
import { fail } from '../core.ts';
import type { Write } from './mutations.ts';
import {
  actorBudget, actorFrom, board, checkCapacity, conflict, nextVersion, rememberActors, saveEntities, saveHistorical,
  saveProject, saveRuns, snapshot, snapshotBudget,
} from './store.ts';

const previewInput = z.strictObject({ mode: z.enum(['merge', 'replace']), snapshot: snapshotSchema });
const importInput = previewInput.extend({ boardVersion: version, confirmation: z.string().min(1).max(256) });
type Request = z.infer<typeof previewInput>;

// A preview is a capability for exactly one source, target, mode and target
// revision. It is not tied to one cookie: the CLI can log out after preview.
const previewKey = randomBytes(32);
function confirmation(project: Project, request: Request) {
  const input = JSON.stringify([project.id, project.boardVersion, request.mode, request.snapshot]);
  return createHmac('sha256', previewKey).update(input).digest('hex');
}

// Kahn's algorithm from leaves to roots: no recursion even on a 5,000-node chain.
function hasCycle(nodes: WallNode[]) {
  const records = new Map(nodes.map(n => [n.id, n]));
  const children = new Map<string, number>();
  for (const node of nodes) {
    for (const id of node.parents) children.set(id, (children.get(id) ?? 0) + 1);
  }
  const ready = nodes.filter(node => !children.has(node.id));
  let removed = 0;
  while (ready.length) {
    const node = ready.pop()!;
    removed++;
    for (const id of node.parents) {
      const count = children.get(id)! - 1;
      children.set(id, count);
      const parent = records.get(id);
      if (!count && parent) ready.push(parent);
    }
  }
  return removed !== nodes.length;
}

function validateSource(input: Snapshot) {
  const ids = (kind: string, items: (Actor | Lane | WallNode | NowItem)[]) => {
    const seen = new Set<string>();
    const slugs = new Set<string>();
    for (const record of items) {
      const key = 'runId' in record ? record.runId : record.id;
      if (seen.has(key)) conflict(`Duplicate ${kind} id: ${key}`);
      if (slugs.has(record.slug)) conflict(`Duplicate ${kind} slug: ${record.slug}`);
      seen.add(key);
      slugs.add(record.slug);
    }
    return seen;
  };
  const actors = ids('actor', input.actors);
  const lanes = ids('lane', input.lanes);
  const nodes = ids('node', input.nodes);
  ids('run', input.now);
  for (const item of [...input.lanes, ...input.nodes, ...input.now]) {
    if (!actors.has(item.submittedBy)) conflict(`Missing submitter: ${item.submittedBy}`);
    if ('actors' in item) {
      if (item.laneId !== null && !lanes.has(item.laneId)) conflict(`Missing lane: ${item.laneId}`);
      for (const id of item.actors) if (!actors.has(id)) conflict(`Missing actor: ${id}`);
    }
    if ('parents' in item) {
      for (const id of item.parents) if (!nodes.has(id)) conflict(`Missing parent: ${id}`);
    }
  }
  if (hasCycle(input.nodes)) conflict('Node cycle in snapshot');
}

type Kind = 'actor' | 'lane' | 'node' | 'run';
type Binding = { kind: Kind; source: string; local: string };
type Entity = Lane | WallNode | NowItem;

// The source may use the same slug as a completely unrelated record in the
// destination. Bind once by immutable identity, never by name or slug.
function mapSource(db: DatabaseSync, local: Snapshot, request: Request, conflicts: string[]) {
  const { snapshot: input, mode } = request;
  const pid = local.project.id;
  const sameProject = pid === input.project.id;
  const prior = new Map<string, string>();
  const runAliases = new Map<string, string>();
  for (const row of db.prepare(`SELECT kind, source_id, local_id FROM import_ids WHERE project_id=?
    AND (source_project=? OR kind='run')`).iterate(pid, input.project.id)) {
    if (row.kind === 'run') runAliases.set(String(row.source_id), String(row.local_id));
    else prior.set(`${row.kind}:${row.source_id}`, String(row.local_id));
  }
  const bindings: Binding[] = [];
  const bound = new Set<string>();
  function bind(kind: Kind, source: string, target: string) {
    const key = `${kind}:${target}`;
    if (bound.has(key)) conflict(`Ambiguous ${kind} mapping: ${source}`);
    bound.add(key);
    return target;
  }
  function allocate(kind: 'actor' | 'lane' | 'node', source: string) {
    const target = randomUUID();
    bindings.push({ kind, source, local: target });
    prior.set(`${kind}:${source}`, target);
    return target;
  }

  const actors = new Map(local.actors.map(a => [a.id, a]));
  // Resolve native credit before consulting any historical alias. A project
  // may have both the original actor and its uncredentialed import on file.
  // A prior credit is not evidence of ownership of an arbitrary record.
  if (sameProject) {
    const previous = db.prepare(`SELECT a.id,a.slug,a.name,a.color,a.icon,a.origin,a.revoked
      FROM retired_records r JOIN actors a ON a.id=r.actor_id
      WHERE r.project_id=? AND r.kind='actor' AND r.record_id=?`);
    for (const { id } of input.actors) {
      if (actors.has(id)) continue;
      const row = previous.get(pid, id);
      if (row) actors.set(id, actorFrom(row));
    }
  }
  const runOwners = new Map(local.now.map(r => [r.runId, r.submittedBy]));
  const closed = db.prepare(`SELECT a.id,a.slug,a.name,a.color,a.icon,a.origin,a.revoked
    FROM now_items n JOIN actors a ON a.id=n.submitted_by_actor_id WHERE n.project_id=? AND n.run_id=?`);
  for (const { runId } of input.now) {
    const id = bind('run', runId, runAliases.get(runId) ?? runId);
    runAliases.set(runId, id);
    if (runOwners.has(id)) continue;
    // A replace can clear the roster, but a closed generation retains its owner.
    const row = closed.get(pid, id);
    if (!row) continue;
    if (mode === 'merge') conflicts.push(`Run already closed: ${runId}`);
    const owner = actorFrom(row);
    actors.set(owner.id, owner);
    runOwners.set(id, owner.id);
  }

  const actorIds = new Map<string, string>();
  const created: Actor[] = [];
  function historical(actor: Actor) {
    const mapped = prior.get(`actor:${actor.id}`);
    if (mapped) return mapped;
    const id = allocate('actor', actor.id);
    created.push({ ...actor, id, slug: `snapshot:${id}`, origin: 'snapshot' });
    return id;
  }
  for (const actor of input.actors) {
    const direct = sameProject ? actors.get(actor.id) : undefined;
    const id = direct && direct.slug === actor.slug && direct.origin === actor.origin
      ? direct.id : historical(actor);
    actorIds.set(actor.id, bind('actor', actor.id, id));
  }
  const roster = new Set(actorIds.values());

  // A matching profile permits display credit, never a new ownership grant.
  // One source actor may have both native records and historical imports.
  function submitter(kind: Kind, record: Entity, owner: string | undefined) {
    const source = record.submittedBy;
    const credit = actorIds.get(source)!;
    if (owner && owner !== credit && owner !== prior.get(`actor:${source}`)) {
      conflicts.push(`${kind} submitter conflict: ${record.slug}`);
    }
    const direct = actors.get(credit);
    const id = owner ?? (direct && direct.origin !== 'snapshot' ? historical(direct) : credit);
    roster.add(id);
    return id;
  }

  const retired = db.prepare(`SELECT actor_id,version FROM retired_records
    WHERE project_id=? AND kind=? AND record_id=?`);
  function mapEntities(kind: 'lane' | 'node', records: (Lane | WallNode)[], incoming: (Lane | WallNode)[]) {
    const existing = new Map(records.map(r => [r.id, r.submittedBy]));
    const ids = new Map<string, { id: string; submittedBy: string; version: number }>();
    for (const record of incoming) {
      const mapped = prior.get(`${kind}:${record.id}`);
      const former = sameProject && !existing.has(record.id) ? retired.get(pid, kind, record.id) : undefined;
      let target: string;
      let version = record.version;
      if (former) {
        target = record.id;
        if (mode === 'merge') conflicts.push(`${kind} deleted locally: ${record.slug}`);
        // A restored ID must fence every outstanding pre-deletion edit.
        version = Math.max(version, nextVersion(Number(former.version)));
      } else if (sameProject && existing.has(record.id)) {
        target = record.id;
      } else if (mapped && existing.has(mapped)) {
        target = mapped;
      } else {
        if (mapped && mode === 'merge') conflicts.push(`${kind} deleted locally: ${record.slug}`);
        target = allocate(kind, record.id);
      }
      ids.set(record.id, {
        id: bind(kind, record.id, target), version,
        submittedBy: submitter(kind, record, former ? String(former.actor_id) : existing.get(target)),
      });
    }
    return ids;
  }
  const laneIds = mapEntities('lane', local.lanes, input.lanes);
  const nodeIds = mapEntities('node', local.nodes, input.nodes);
  const lanes = input.lanes.map(lane => ({ ...lane, ...laneIds.get(lane.id)! }));
  const nodes = input.nodes.map(node => ({
    ...node, ...nodeIds.get(node.id)!, laneId: laneIds.get(node.laneId)!.id,
    actors: node.actors.map(id => actorIds.get(id)!), parents: node.parents.map(id => nodeIds.get(id)!.id),
  }));
  // Compare against the current generation first; only accepted changes rotate.
  const now = input.now.map(run => {
    const runId = runAliases.get(run.runId)!;
    return {
      ...run, runId, laneId: run.laneId === null ? null : laneIds.get(run.laneId)!.id,
      submittedBy: submitter('run', run, runOwners.get(runId)), actors: run.actors.map(id => actorIds.get(id)!),
    };
  });
  return { bindings, created, roster: Array.from(roster), lanes, nodes, now, runAliases };
}

function reconcile<T extends Entity>(kind: Kind, current: T[], incoming: T[], mode: Request['mode'], conflicts: string[]) {
  if (mode === 'replace' && kind === 'run') return { changed: incoming, final: incoming };
  const key = (item: Entity) => 'runId' in item ? item.runId : item.id;
  const byId = new Map(current.map(r => [key(r), r]));
  if (mode === 'replace') {
    for (const entity of incoming) {
      const old = byId.get(key(entity));
      if (old && entity.version <= old.version) {
        entity.version = old.version;
        if (!isDeepStrictEqual(entity, old)) entity.version = nextVersion(old.version);
      }
    }
    return { changed: incoming, final: incoming };
  }
  const bySlug = new Map(current.map(r => [r.slug, key(r)]));
  const changed: T[] = [];
  for (const entity of incoming) {
    const id = key(entity);
    const old = byId.get(id);
    if (bySlug.has(entity.slug) && bySlug.get(entity.slug) !== id) {
      conflicts.push(`${kind} slug conflict: ${entity.slug}`);
      continue;
    }
    if (old) {
      if (isDeepStrictEqual(entity, old)) continue;
      if (entity.version <= old.version) {
        conflicts.push(`${kind} version conflict: ${entity.slug} (local ${old.version}, source ${entity.version})`);
        continue;
      }
      if ('runId' in entity && 'runId' in old &&
          (entity.startedAt !== old.startedAt || entity.lastHeartbeatAt < old.lastHeartbeatAt)) {
        conflicts.push(`Run generation conflict: ${entity.slug}`);
        continue;
      }
    }
    changed.push(entity);
    byId.set(id, entity);
  }
  return { changed, final: Array.from(byId.values()) };
}

function plan(db: DatabaseSync, project: Project, request: Request) {
  const { mode, snapshot: source } = request;
  validateSource(source);
  const local = snapshot(db, project);
  const conflicts: string[] = [];
  const mapped = mapSource(db, local, request, conflicts);
  const lanes = reconcile('lane', local.lanes, mapped.lanes, mode, conflicts);
  const nodes = reconcile('node', local.nodes, mapped.nodes, mode, conflicts);
  const now = reconcile('run', local.now, mapped.now, mode, conflicts);
  const renewed = new Map<string, string>();
  for (const run of now.changed) {
    const id = randomUUID();
    renewed.set(run.runId, id);
    run.runId = id;
  }
  // Keep both the upstream UUID and any subsequently exported UUIDs pointing
  // at the same generation, without making old IDs usable by lifecycle APIs.
  if (renewed.size) {
    for (const [source, previous] of mapped.runAliases) {
      const id = renewed.get(previous);
      if (id) mapped.bindings.push({ kind: 'run', source, local: id });
    }
  }
  // Retain local records at conflicted revisions. An individually acyclic
  // source can still introduce a cycle through edges retained in this union.
  if (hasCycle(nodes.final)) conflicts.push('Node cycle in merged graph');
  const authors = new Set(mapped.roster);
  if (mode === 'merge') for (const actor of local.actors) authors.add(actor.id);
  if (lanes.final.length > 256 || nodes.final.length > 5000 || now.final.length > 512 || authors.size > 4096) {
    conflicts.push('Project record limit exceeded');
  }
  let bytes = actorBudget * authors.size;
  for (const items of [lanes.final, nodes.final, now.final]) {
    for (const item of items) bytes += Buffer.byteLength(JSON.stringify(item)) - String(item.version).length + 1;
  }
  if (bytes > snapshotBudget) conflicts.push('Project snapshot size limit exceeded');

  // The destination's identity, slug and archive state are administrative,
  // not portable. Foreign merges add data without renaming the destination.
  const incoming = source.project;
  const updated = { ...project };
  const same = incoming.id === project.id;
  const different = incoming.name !== project.name || incoming.description !== project.description ||
    !isDeepStrictEqual(incoming.statusLabels, project.statusLabels);
  if (mode === 'replace' || (same && incoming.version > project.version)) {
    updated.name = incoming.name;
    updated.description = incoming.description;
    updated.statusLabels = incoming.statusLabels;
    if (different) updated.version = nextVersion(project.version);
    if (same) updated.version = Math.max(updated.version, incoming.version);
  } else if (same && (different || incoming.version < project.version)) {
    conflicts.push(`Project version conflict: ${project.slug}`);
  }
  return { conflicts, updated, mapped, lanes: lanes.changed, nodes: nodes.changed, now: now.changed, renewed };
}

export function preview(db: DatabaseSync, project: Project, body: Record<string, unknown>): Preview {
  const request = previewInput.parse(body);
  const { conflicts } = plan(db, project, request);
  return { boardVersion: project.boardVersion, confirmation: confirmation(project, request), conflicts };
}

export function importSnapshot(w: Write) {
  const { db, project, body, time } = w;
  const request = importInput.parse(body);
  const pid = project.id;
  if (request.boardVersion !== project.boardVersion) conflict('Board version changed; preview again');
  if (request.confirmation !== confirmation(project, request)) conflict('Preview confirmation does not match');
  const { conflicts, updated, mapped, lanes, nodes, now, renewed } = plan(db, project, request);
  if (conflicts.length) fail(409, 'Snapshot conflicts', conflicts);
  const retire = `UPDATE now_items SET payload=NULL,state='replaced',version=version+1
    WHERE project_id=? AND state='active'`;
  if (request.mode === 'replace') {
    db.prepare(retire).run(pid);
    db.prepare('DELETE FROM nodes WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM lanes WHERE project_id=?').run(pid);
    db.prepare('DELETE FROM project_authors WHERE project_id=?').run(pid);
  } else if (renewed.size) {
    db.prepare(`${retire} AND run_id IN (SELECT value FROM json_each(?))`).run(pid, JSON.stringify([...renewed.keys()]));
  }
  saveHistorical(db, mapped.created);
  rememberActors(db, pid, mapped.roster);
  saveEntities(db, pid, 'lanes', lanes);
  saveEntities(db, pid, 'nodes', nodes);
  saveRuns(db, pid, now);
  const bind = db.prepare(`INSERT INTO import_ids(project_id,source_project,kind,source_id,local_id) VALUES(?,?,?,?,?)
    ON CONFLICT(project_id,source_project,kind,source_id) DO UPDATE SET local_id=excluded.local_id`);
  for (const item of mapped.bindings) {
    bind.run(pid, item.kind === 'run' ? '' : request.snapshot.project.id, item.kind, item.source, item.local);
  }
  updated.boardVersion = nextVersion(project.boardVersion);
  updated.updatedAt = time;
  saveProject(db, updated);
  return board(db, updated);
}

// Only for the trusted demo fixture; the caller owns the transaction. The
// import API never accepts caller-chosen local identities or run UUIDs.
export function seedProject(db: DatabaseSync, input: Snapshot): void {
  const data = snapshotSchema.parse(input);
  if (db.prepare('SELECT 1 FROM projects WHERE slug=?').get(data.project.slug)) return;
  validateSource(data);
  const pid = data.project.id;
  if (db.prepare('SELECT 1 FROM projects WHERE id=?').get(pid)) conflict(`Project id exists: ${pid}`);
  saveProject(db, data.project);
  const exists = db.prepare('SELECT 1 FROM actors WHERE id=?');
  saveHistorical(db, data.actors.filter(a => !exists.get(a.id)));
  rememberActors(db, pid, data.actors.map(a => a.id));
  saveEntities(db, pid, 'lanes', data.lanes);
  saveEntities(db, pid, 'nodes', data.nodes);
  saveRuns(db, pid, data.now);
  checkCapacity(db, pid);
}
