import type { DatabaseSync } from 'node:sqlite';
import type { Hono } from 'hono';
import {
  activityInstanceInputSchema, activityReportSchema, isLiveActivityPhase,
  type ActivityActionRecord, type ActivityCollector, type ActivityInstance, type ActivityInstanceInput,
  type ActivityPhase, type ActivitySnapshot, type ActivitySource, type Project,
} from '@braidwall/shared';
import { materializeAlias } from './auth.ts';
import { currentPrincipal } from './auth/middleware.ts';
import { fail, transaction, type Env, type Principal, type Services } from './core.ts';
import { accessible, consistentRead, projects } from './domain/store.ts';
import { ensureObjects } from './schema.ts';

const RETENTION_MS = 24 * 60 * 60 * 1000;

const activityDeclarations = [
  `CREATE TABLE activity_meta (
    id INTEGER PRIMARY KEY CHECK(id=1),
    version INTEGER NOT NULL CHECK(version BETWEEN 0 AND 9007199254740990)
  ) STRICT`,
  `CREATE TABLE activity_collectors (
    collector_id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    submitted_by_actor_id TEXT NOT NULL REFERENCES actors(id),
    last_seen_at INTEGER NOT NULL,
    stale_after_sec INTEGER NOT NULL CHECK(stale_after_sec BETWEEN 10 AND 3600),
    sources_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT`,
  `CREATE TABLE activity_instances (
    collector_id TEXT NOT NULL REFERENCES activity_collectors(collector_id) ON DELETE CASCADE,
    instance_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    client TEXT NOT NULL CHECK(client IN ('AGY','OMP','Codex')),
    phase TEXT NOT NULL CHECK(phase IN ('running','waiting_user','approval','upstream','async','done','lost','observed')),
    last_seen_at INTEGER NOT NULL,
    ended_at INTEGER,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(collector_id, instance_id)
  ) STRICT`,
  `CREATE INDEX activity_instances_project ON activity_instances(project_id, updated_at)`,
];

export function initializeActivity(db: DatabaseSync, create: boolean): void {
  ensureObjects(db, create, activityDeclarations);
  if (create) db.exec('INSERT INTO activity_meta VALUES(1, 0)');
}

export function validateActivity(db: DatabaseSync): void {
  const meta = db.prepare('SELECT id, version FROM activity_meta').all();
  if (meta.length !== 1 || Number(meta[0]?.id) !== 1 || Number(meta[0]?.version) < 0) {
    throw new Error('Inconsistent activity metadata');
  }
}

export function activityVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT version FROM activity_meta WHERE id=1').get();
  return row ? Number(row.version) : 0;
}

function canReadActivity(p: Principal): boolean {
  return ['admin', 'open', 'viewer', 'tv_session', 'actor', 'write_key'].includes(p.role);
}

function canWriteActivity(p: Principal): boolean {
  if (p.role === 'admin') return true;
  return (p.role === 'actor' || p.role === 'write_key') && Boolean(p.actor) && !p.actor!.revoked;
}

function canAccessUnmapped(p: Principal): boolean {
  return p.role === 'admin' || p.role === 'open' || p.role === 'viewer' || Boolean(p.allProjects);
}

function canWriteUnmapped(p: Principal): boolean {
  return p.role === 'admin' || Boolean(p.allProjects);
}

function closeOpenSegments(input: ActivityInstanceInput, endedAt: number): ActivityInstanceInput {
  const segments = input.segments.map((segment, index) =>
    segment.to === null && index === input.segments.length - 1
      ? { ...segment, to: Math.max(segment.from, endedAt) }
      : segment,
  );
  return {
    ...input,
    phase: 'done',
    endedAt: input.endedAt ?? endedAt,
    lastSeenAt: Math.max(input.lastSeenAt, endedAt),
    segments,
    actions: [],
  };
}

function readSnapshot(db: DatabaseSync, principal: Principal, now: number): ActivitySnapshot {
  const version = activityVersion(db);
  const visibleProjects = projects(db, principal.role === 'admin', principal.projects).filter(p => !p.archived);
  const projectMap = new Map<string, Project>(visibleProjects.map(p => [p.id, p]));
  const allowUnmapped = canAccessUnmapped(principal);

  const collectorRows = db.prepare(
    'SELECT collector_id, label, submitted_by_actor_id, last_seen_at, stale_after_sec, sources_json FROM activity_collectors ORDER BY last_seen_at DESC',
  ).all();

  const collectorMap = new Map<string, ActivityCollector>();
  for (const row of collectorRows) {
    const lastSeenAt = Number(row.last_seen_at);
    const staleAfterSec = Number(row.stale_after_sec);
    const online = now <= lastSeenAt + staleAfterSec * 1000;
    let sources: ActivitySource[] = [];
    try {
      const parsed = JSON.parse(String(row.sources_json));
      if (Array.isArray(parsed)) sources = parsed as ActivitySource[];
    } catch {
      sources = [];
    }
    collectorMap.set(String(row.collector_id), {
      collectorId: String(row.collector_id),
      label: String(row.label),
      submittedBy: String(row.submitted_by_actor_id),
      lastSeenAt,
      staleAfterSec,
      online,
      sources,
    });
  }

  const instanceRows = db.prepare(
    'SELECT collector_id, instance_id, project_id, payload, updated_at FROM activity_instances WHERE updated_at >= ? ORDER BY last_seen_at DESC',
  ).all(now - RETENTION_MS);

  const instances: ActivityInstance[] = [];
  const visibleCollectorIds = new Set<string>();

  for (const row of instanceRows) {
    const collectorId = String(row.collector_id);
    const collector = collectorMap.get(collectorId);
    if (!collector) continue;
    const rawProjectId = row.project_id === null ? null : String(row.project_id);
    const project = rawProjectId ? projectMap.get(rawProjectId) : undefined;
    if (rawProjectId !== null && !project) continue;
    if (rawProjectId === null && !allowUnmapped) continue;

    let parsed: ActivityInstanceInput;
    try {
      parsed = activityInstanceInputSchema.parse(JSON.parse(String(row.payload)));
    } catch {
      continue;
    }

    const stale = isLiveActivityPhase(parsed.phase)
      && (!collector.online || now > parsed.lastSeenAt + parsed.staleAfterSec * 1000);
    const effectivePhase: ActivityPhase = stale ? 'lost' : parsed.phase;
    const actions = effectivePhase === 'done' ? [] : parsed.actions;
    const segments = stale
      ? parsed.segments.map(s => s.to === null ? { ...s, to: Math.max(s.from, parsed.lastSeenAt) } : s)
      : parsed.segments;

    visibleCollectorIds.add(collectorId);
    const unmappedSlug = parsed.workspaceLabel
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'local';
    instances.push({
      instanceId: parsed.instanceId,
      collectorId,
      client: parsed.client,
      title: parsed.title,
      host: parsed.host,
      mode: parsed.mode,
      projectId: rawProjectId,
      projectSlug: project ? project.slug : `local:${unmappedSlug.slice(0, 64)}`,
      projectName: project ? project.name : parsed.workspaceLabel,
      workspaceLabel: parsed.workspaceLabel,
      parentId: parsed.parentId ?? null,
      unlinked: parsed.unlinked,
      nodeIds: parsed.nodeIds,
      phase: effectivePhase,
      stale,
      startedAt: parsed.startedAt,
      lastSeenAt: parsed.lastSeenAt,
      endedAt: parsed.endedAt ?? null,
      spend: parsed.spend,
      segments,
      events: parsed.events,
      actions,
      staleAfterSec: parsed.staleAfterSec,
    });
  }

  // Filter out dangling cross-project parent references so a restricted view never hints at hidden instances.
  const visibleIds = new Set(instances.map(item => item.instanceId));
  for (const item of instances) {
    if (item.parentId && !visibleIds.has(item.parentId)) {
      item.parentId = null;
    }
  }

  const actions: ActivityActionRecord[] = [];
  let actualCents = 0;
  let tokens = 0;
  let unpriced = 0;
  let active = 0;
  for (const item of instances) {
    if (isLiveActivityPhase(item.phase)) active++;
    if (item.spend.kind === 'actual') actualCents += Math.round(item.spend.value * 100);
    else unpriced++;
    if (item.spend.kind === 'tokens') tokens += item.spend.value;
    for (const action of item.actions) {
      actions.push({ ...action, instanceId: item.instanceId, projectId: item.projectId });
    }
  }
  actions.sort((a, b) => b.at - a.at);

  const collectors = [...collectorMap.values()].filter(
    collector => allowUnmapped || visibleCollectorIds.has(collector.collectorId),
  );

  return {
    version,
    serverTime: now,
    collectors,
    instances,
    actions,
    totals: {
      actual: actualCents / 100,
      tokens,
      unpriced,
      active,
      pending: actions.length,
    },
  };
}

export function registerActivity(app: Hono<Env>, services: Services): void {
  const { db, hub } = services;

  app.get('/activity', c => {
    const snapshot = consistentRead(db, () => {
      const principal = currentPrincipal(c, services);
      if (!canReadActivity(principal)) fail(403, 'Forbidden');
      return readSnapshot(db, principal, Date.now());
    });
    return c.json(snapshot);
  });

  app.post('/activity/report', c => {
    const pre = c.get('principal');
    if (!canWriteActivity(pre)) fail(403, 'Forbidden');
    services.limit(c, 'activity', pre.key);
    const report = activityReportSchema.parse(c.get('body'));

    const result = transaction(db, () => {
      const principal = currentPrincipal(c, services);
      if (!canWriteActivity(principal)) fail(403, 'Forbidden');
      materializeAlias(db, principal);
      const actorId = principal.role === 'admin' ? 'admin' : principal.actor!.id;
      const now = Date.now();

      const existingCollector = db.prepare(
        'SELECT submitted_by_actor_id FROM activity_collectors WHERE collector_id=?',
      ).get(report.collector.collectorId);
      if (existingCollector && principal.role !== 'admin' && String(existingCollector.submitted_by_actor_id) !== actorId) {
        fail(403, 'Collector belongs to another actor');
      }

      const checkedProjects = new Set<string>();
      for (const instance of report.instances) {
        if (instance.projectId === null) {
          if (!canWriteUnmapped(principal)) fail(403, 'Unmapped activity requires all-project access');
        } else if (!checkedProjects.has(instance.projectId)) {
          accessible(services, principal, instance.projectId);
          checkedProjects.add(instance.projectId);
        }
      }

      const collectorSeen = Math.min(now + 5_000, Math.max(report.reportedAt, 0));
      db.prepare(`
        INSERT INTO activity_collectors(collector_id, label, submitted_by_actor_id, last_seen_at, stale_after_sec, sources_json, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(collector_id) DO UPDATE SET
          label=excluded.label,
          submitted_by_actor_id=CASE WHEN ? THEN excluded.submitted_by_actor_id ELSE activity_collectors.submitted_by_actor_id END,
          last_seen_at=MAX(activity_collectors.last_seen_at, excluded.last_seen_at),
          stale_after_sec=excluded.stale_after_sec,
          sources_json=excluded.sources_json,
          updated_at=excluded.updated_at
      `).run(
        report.collector.collectorId,
        report.collector.label,
        actorId,
        collectorSeen,
        report.collector.staleAfterSec,
        JSON.stringify(report.collector.sources),
        now,
        Number(principal.role === 'admin'),
      );

      const readExisting = db.prepare(
        'SELECT phase, last_seen_at, ended_at, payload FROM activity_instances WHERE collector_id=? AND instance_id=?',
      );
      const upsertInstance = db.prepare(`
        INSERT INTO activity_instances(collector_id, instance_id, project_id, client, phase, last_seen_at, ended_at, payload, updated_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(collector_id, instance_id) DO UPDATE SET
          project_id=excluded.project_id,
          client=excluded.client,
          phase=excluded.phase,
          last_seen_at=excluded.last_seen_at,
          ended_at=excluded.ended_at,
          payload=excluded.payload,
          updated_at=excluded.updated_at
      `);

      const incomingIds = new Set<string>();
      let accepted = 0;
      let ignored = 0;

      for (const instance of report.instances) {
        incomingIds.add(instance.instanceId);
        const prev = readExisting.get(report.collector.collectorId, instance.instanceId);
        if (prev) {
          const prevLast = Number(prev.last_seen_at);
          const prevDone = String(prev.phase) === 'done' && prev.ended_at !== null;
          // Reject out-of-order late frames and never reopen a completed instance on older/equal timestamps.
          if (instance.lastSeenAt < prevLast || (prevDone && instance.lastSeenAt <= prevLast)) {
            ignored++;
            continue;
          }
        }
        const normalized: ActivityInstanceInput = instance.phase === 'done'
          ? closeOpenSegments(instance, instance.endedAt ?? instance.lastSeenAt)
          : instance;
        upsertInstance.run(
          report.collector.collectorId,
          normalized.instanceId,
          normalized.projectId,
          normalized.client,
          normalized.phase,
          normalized.lastSeenAt,
          normalized.endedAt ?? null,
          JSON.stringify(normalized),
          now,
        );
        accepted++;
      }

      if (report.replaceCollector) {
        const previousLive = db.prepare(
          `SELECT instance_id, payload FROM activity_instances
           WHERE collector_id=? AND phase IN ('running','waiting_user','approval','upstream','async')`,
        ).all(report.collector.collectorId);
        for (const row of previousLive) {
          const instanceId = String(row.instance_id);
          if (incomingIds.has(instanceId)) continue;
          try {
            const parsed = activityInstanceInputSchema.parse(JSON.parse(String(row.payload)));
            const closed = closeOpenSegments(parsed, now);
            upsertInstance.run(
              report.collector.collectorId,
              closed.instanceId,
              closed.projectId,
              closed.client,
              closed.phase,
              closed.lastSeenAt,
              closed.endedAt ?? now,
              JSON.stringify(closed),
              now,
            );
          } catch {
            db.prepare('DELETE FROM activity_instances WHERE collector_id=? AND instance_id=?')
              .run(report.collector.collectorId, instanceId);
          }
        }
      }

      db.prepare('DELETE FROM activity_instances WHERE updated_at < ?').run(now - RETENTION_MS);

      const next = activityVersion(db) + 1;
      db.prepare('UPDATE activity_meta SET version=? WHERE id=1').run(next);
      return { version: next, accepted, ignored, serverTime: now };
    });

    hub.publishActivity(result.version);
    return c.json(result);
  });
}
