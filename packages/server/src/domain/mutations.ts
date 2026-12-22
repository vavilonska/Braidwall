import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  actorColor, laneFields, localDate, nodeFields, nowFields, projectFields, version,
  type Lane, type NowItem, type Project, type WallNode,
} from '@braidwall/shared';
import { fail } from '../core.ts';
import { promoteLinks, replaceLinks, type LinkUpdate } from './code.ts';
import {
  activeRun, attribute, childrenOf, closeRun, conflict, ensureLane, ensureSlug, findEntity,
  getEntity, nextVersion, saveEntities, saveProject, saveRuns,
} from './store.ts';

export interface Write {
  db: DatabaseSync;
  project: Project;
  actorId: string;
  admin: boolean;
  time: number;
  body: Record<string, unknown>;
  code?: LinkUpdate;
}

const expected = z.strictObject({ expectedVersion: version });
const actorProject = projectFields.omit({ archived: true });
const editProject = projectFields.partial().extend(expected.shape);
const editLane = laneFields.partial().extend(expected.shape);
const editNode = nodeFields.partial().extend(expected.shape);
const removeNode = expected.extend({ unlinkChildren: z.boolean().optional() });
const editRun = nowFields.partial().extend(expected.shape);
const heartbeat = expected.extend({ summary: nowFields.shape.summary.optional() });
const promote = nodeFields.omit({ durationMs: true }).partial().required({ laneId: true, slug: true })
  .extend({ expectedVersion: version.optional() });
const finish = expected.extend({ promote: promote.optional() });

function checkOwner(w: Write, entity: { submittedBy: string }) {
  if (!w.admin && entity.submittedBy !== w.actorId) fail(403, 'Only the submitter or administrator can edit this record');
}

function checkVersion(entity: { version: number }, expectedVersion: number) {
  if (entity.version !== expectedVersion) conflict(`Version mismatch: expected ${expectedVersion}, current ${entity.version}`);
}

export function createProject(db: DatabaseSync, body: Record<string, unknown>, time: number, admin: boolean): Project {
  const input = { description: '', statusLabels: {}, ...body };
  const fields = admin ? projectFields.parse({ archived: false, ...input }) : { ...actorProject.parse(input), archived: false };
  const project = { ...fields, id: randomUUID(), version: 1, boardVersion: 1, updatedAt: time };
  saveProject(db, project);
  return project;
}

export function patchProject(w: Write, archive = false): Project {
  const { expectedVersion, ...fields } = archive
    ? { ...expected.parse(w.body), archived: true } : editProject.parse(w.body);
  checkVersion(w.project, expectedVersion);
  const project = {
    ...w.project, ...fields, version: nextVersion(w.project.version),
    updatedAt: w.time, boardVersion: nextVersion(w.project.boardVersion),
  };
  saveProject(w.db, project);
  return project;
}

export function writeLane(w: Write, id?: string): Lane {
  const { db, project: { id: pid }, actorId } = w;
  let lane: Lane;
  if (id === undefined) {
    const fields = laneFields.parse({ description: '', status: 'active', icon: 'layers', color: actorColor(String(w.body.slug)), ...w.body });
    lane = { ...fields, id: randomUUID(), version: 1, submittedBy: actorId };
  } else {
    const { expectedVersion, ...fields } = editLane.parse(w.body);
    const old = getEntity(db, pid, 'lanes', id);
    checkOwner(w, old);
    checkVersion(old, expectedVersion);
    lane = { ...old, ...fields, version: nextVersion(old.version) };
  }
  ensureSlug(db, pid, 'lanes', lane.slug, lane.id);
  attribute(db, pid, lane.submittedBy);
  saveEntities(db, pid, 'lanes', [lane]);
  return lane;
}

export function deleteLane(w: Write, id: string) {
  const { db, project: { id: pid } } = w;
  const lane = getEntity(db, pid, 'lanes', id);
  checkOwner(w, lane);
  checkVersion(lane, expected.parse(w.body).expectedVersion);
  const used = db.prepare(`SELECT 1 FROM nodes WHERE project_id=? AND lane_id=?
    UNION ALL SELECT 1 FROM now_items WHERE project_id=? AND lane_id=? AND state='active' LIMIT 1`).get(pid,id,pid,id);
  if (used) conflict(`Lane still referenced: ${lane.slug}`);
  db.prepare('DELETE FROM lanes WHERE project_id=? AND id=?').run(pid, id);
  return { ok: true };
}

function checkAndSaveNode(w: Write, node: WallNode) {
  const { db, project: { id: pid } } = w;
  ensureSlug(db, pid, 'nodes', node.slug, node.id);
  ensureLane(db, pid, node.laneId);
  attribute(db, pid, node.submittedBy, node.actors);
  if (node.parents.length) {
    const missing = db.prepare(`SELECT value FROM json_each(?) WHERE value NOT IN
      (SELECT id FROM nodes WHERE project_id=?) LIMIT 1`).get(JSON.stringify(node.parents), pid);
    if (missing) conflict(`Parent not in this project: ${missing.value}`);
  }
  saveEntities(db, pid, 'nodes', [node]);
  // The old graph was a DAG. A cycle in the final graph must visit this one
  // changed child. UNION (not UNION ALL) also terminates on invalid graphs.
  if (node.parents.length && db.prepare(`WITH RECURSIVE ancestors(id) AS (
    SELECT parent_id FROM node_edges WHERE project_id=? AND child_id=?
    UNION SELECT e.parent_id FROM ancestors a JOIN node_edges e ON e.project_id=? AND e.child_id=a.id
  ) SELECT 1 FROM ancestors WHERE id=? LIMIT 1`).get(pid, node.id, pid, node.id)) {
    conflict(`Node cycle: ${node.slug}`);
  }
  if (w.code) replaceLinks(db, pid, 'node', node.id, w.code);
  return node;
}

export function writeNode(w: Write, id?: string): WallNode {
  const { db, project: { id: pid }, actorId } = w;
  if (id === undefined) {
    const fields = nodeFields.parse({
      summary: '', actors: [actorId], date: localDate(w.time), status: 'active', why: '', conclusion: '', nextStep: '',
      artifacts: [], parents: [], durationMs: null, ...w.body,
    });
    return checkAndSaveNode(w, { ...fields, id: randomUUID(), version: 1, submittedBy: actorId });
  }
  const { expectedVersion, ...fields } = editNode.parse(w.body);
  const old = getEntity(db, pid, 'nodes', id);
  checkOwner(w, old);
  checkVersion(old, expectedVersion);
  return checkAndSaveNode(w, { ...old, ...fields, version: nextVersion(old.version) });
}

export function deleteNode(w: Write, id: string) {
  const { db, project: { id: pid } } = w;
  const { expectedVersion, unlinkChildren } = removeNode.parse(w.body);
  const node = getEntity(db, pid, 'nodes', id);
  checkOwner(w, node);
  checkVersion(node, expectedVersion);
  const children = childrenOf(db, pid, id);
  if (children.length && !unlinkChildren) conflict(`Node has children: ${node.slug}`);
  for (const child of children) {
    checkOwner(w, child);
    child.parents = child.parents.filter(parent => parent !== id);
    child.version = nextVersion(child.version);
  }
  saveEntities(db, pid, 'nodes', children);
  db.prepare('DELETE FROM nodes WHERE project_id=? AND id=?').run(pid, id);
  return { ok: true };
}

export function writeRun(w: Write, runId?: string): NowItem {
  const { db, project: { id: pid }, actorId, time } = w;
  let run: NowItem;
  if (runId === undefined) {
    const fields = nowFields.parse({ summary: '', actors: [actorId], laneId: null, staleAfterSec: 1800, ...w.body });
    run = { ...fields, runId: randomUUID(), submittedBy: actorId, version: 1, startedAt: time, lastHeartbeatAt: time };
  } else {
    const { expectedVersion, ...fields } = editRun.parse(w.body);
    const old = activeRun(db, pid, runId);
    checkOwner(w, old);
    checkVersion(old, expectedVersion);
    run = { ...old, ...fields, version: nextVersion(old.version) };
  }
  ensureSlug(db, pid, 'now_items', run.slug, run.runId);
  ensureLane(db, pid, run.laneId);
  attribute(db, pid, run.submittedBy, run.actors);
  saveRuns(db, pid, [run]);
  if (w.code) replaceLinks(db, pid, 'run', run.runId, w.code);
  return run;
}

export function advanceRun(w: Write, runId: string, action: 'heartbeat' | 'finish' | 'dismiss') {
  const { db, project: { id: pid } } = w;
  const run = activeRun(db, pid, runId);
  checkOwner(w, run);
  if (action === 'heartbeat') {
    const { expectedVersion, ...changes } = heartbeat.parse(w.body);
    checkVersion(run, expectedVersion);
    const updated = {
      ...run, ...changes, version: nextVersion(run.version), lastHeartbeatAt: Math.max(w.time, run.lastHeartbeatAt),
    };
    saveRuns(db, pid, [updated]);
    return updated;
  }
  if (action === 'dismiss') {
    checkVersion(run, expected.parse(w.body).expectedVersion);
    closeRun(db, pid, run, 'dismissed');
    return { ok: true };
  }
  const request = finish.parse(w.body);
  checkVersion(run, request.expectedVersion);
  const durationMs = Math.max(0, w.time - run.startedAt);
  if (!request.promote) {
    closeRun(db, pid, run, 'finished');
    return { runId, durationMs };
  }
  const { expectedVersion, ...fields } = request.promote;
  const target = findEntity(db, pid, 'nodes', 'slug', fields.slug);
  if (target && expectedVersion === undefined) conflict(`Target node exists: ${fields.slug}; supply its expectedVersion`);
  if (!target && expectedVersion !== undefined) conflict(`Target node no longer exists: ${fields.slug}`);
  const body = target
    ? { ...fields, expectedVersion, durationMs }
    : { title: run.title, summary: run.summary, actors: run.actors, ...fields, durationMs };
  const node = writeNode({ ...w, body, code: undefined }, target?.id);
  promoteLinks(db, pid, runId, node.id, w.code?.repositoryId);
  closeRun(db, pid, run, 'finished');
  if (w.code) replaceLinks(db, pid, 'node', node.id, w.code);
  return { runId, durationMs, node };
}
