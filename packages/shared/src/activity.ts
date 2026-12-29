import { z } from 'zod';
import { id } from './schema.ts';

if (typeof document !== 'undefined') z.config({ jitless: true });

export const activityId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/);
const timeMs = z.int().min(0).max(8_640_000_000_000_000);
const shortText = (max: number) => z.string().trim().min(1).max(max);

export const activityClients = ['AGY', 'OMP', 'Codex'] as const;
export type ActivityClient = typeof activityClients[number];
export const activityClientSchema = z.enum(activityClients);

export const activityPhases = [
  'running', 'waiting_user', 'approval', 'upstream', 'async', 'done', 'lost', 'observed',
] as const;
export type ActivityPhase = typeof activityPhases[number];
export const activityPhaseSchema = z.enum(activityPhases);

export const activitySpendKinds = ['actual', 'partial', 'tokens', 'subscription', 'estimate'] as const;
export type ActivitySpendKind = typeof activitySpendKinds[number];
export const activitySpendSchema = z.strictObject({
  kind: z.enum(activitySpendKinds),
  value: z.number().finite().min(0).max(1_000_000_000_000),
  note: z.string().trim().max(180),
});
export type ActivitySpend = z.infer<typeof activitySpendSchema>;

export const activitySegmentSchema = z.strictObject({
  from: timeMs,
  to: timeMs.nullable(),
  phase: activityPhaseSchema,
}).refine(s => s.to === null || s.to >= s.from, 'Invalid segment interval');
export type ActivitySegment = z.infer<typeof activitySegmentSchema>;

export const activityEventSchema = z.strictObject({
  id: activityId.optional(),
  at: timeMs,
  label: shortText(240),
});
export type ActivityEvent = z.infer<typeof activityEventSchema>;

export const activityActionKinds = ['question', 'approval', 'waiting_user'] as const;
export type ActivityActionKind = typeof activityActionKinds[number];
export const activityActionSchema = z.strictObject({
  id: activityId,
  kind: z.enum(activityActionKinds),
  title: shortText(240),
  at: timeMs,
});
export type ActivityAction = z.infer<typeof activityActionSchema>;

export const activitySourceSchema = z.strictObject({
  client: activityClientSchema,
  ok: z.boolean(),
  detail: z.string().trim().max(160).default(''),
});
export type ActivitySource = z.infer<typeof activitySourceSchema>;

export const activityCollectorInputSchema = z.strictObject({
  collectorId: activityId,
  label: shortText(80),
  staleAfterSec: z.int().min(10).max(3600).default(60),
  sources: z.array(activitySourceSchema).max(8).default([]),
});
export type ActivityCollectorInput = z.infer<typeof activityCollectorInputSchema>;

export const activityInstanceInputSchema = z.strictObject({
  instanceId: activityId,
  client: activityClientSchema,
  title: shortText(180),
  host: shortText(64),
  mode: z.enum(['冲刺', '常规']).default('常规'),
  projectId: id.nullable(),
  workspaceLabel: shortText(120),
  parentId: activityId.nullable().optional(),
  unlinked: z.boolean().default(false),
  nodeIds: z.array(id).max(16).refine(items => new Set(items).size === items.length, 'Duplicate node reference').default([]),
  phase: activityPhaseSchema,
  startedAt: timeMs.nullable(),
  lastSeenAt: timeMs,
  endedAt: timeMs.nullable().optional(),
  spend: activitySpendSchema,
  segments: z.array(activitySegmentSchema).max(64).default([]),
  events: z.array(activityEventSchema).max(24).default([]),
  actions: z.array(activityActionSchema).max(16).default([]),
  staleAfterSec: z.int().min(10).max(86_400).default(90),
}).refine(i => i.startedAt === null || i.lastSeenAt >= i.startedAt - 5_000, 'Invalid lastSeenAt before startedAt')
  .refine(i => i.endedAt == null || i.startedAt === null || i.endedAt >= i.startedAt - 5_000, 'Invalid endedAt before startedAt');
export type ActivityInstanceInput = z.infer<typeof activityInstanceInputSchema>;

export const activityReportSchema = z.strictObject({
  collector: activityCollectorInputSchema,
  reportedAt: timeMs,
  instances: z.array(activityInstanceInputSchema).max(256)
    .refine(items => new Set(items.map(i => i.instanceId)).size === items.length, 'Duplicate instanceId'),
  replaceCollector: z.boolean().default(true),
});
export type ActivityReport = z.infer<typeof activityReportSchema>;

export const activityCollectorRecordSchema = z.strictObject({
  collectorId: activityId,
  label: shortText(80),
  submittedBy: id,
  lastSeenAt: timeMs,
  staleAfterSec: z.int().min(10).max(3600),
  online: z.boolean(),
  sources: z.array(activitySourceSchema).max(8),
});
export type ActivityCollector = z.infer<typeof activityCollectorRecordSchema>;

export const activityInstanceRecordSchema = z.strictObject({
  instanceId: activityId,
  collectorId: activityId,
  client: activityClientSchema,
  title: shortText(180),
  host: shortText(64),
  mode: z.enum(['冲刺', '常规']),
  projectId: id.nullable(),
  projectSlug: z.string().trim().min(1).max(80),
  projectName: z.string().trim().min(1).max(120),
  workspaceLabel: shortText(120),
  parentId: activityId.nullable(),
  unlinked: z.boolean(),
  nodeIds: z.array(id).max(16),
  phase: activityPhaseSchema,
  stale: z.boolean(),
  startedAt: timeMs.nullable(),
  lastSeenAt: timeMs,
  endedAt: timeMs.nullable(),
  spend: activitySpendSchema,
  segments: z.array(activitySegmentSchema).max(64),
  events: z.array(activityEventSchema).max(24),
  actions: z.array(activityActionSchema).max(16),
  staleAfterSec: z.int().min(10).max(86_400),
});
export type ActivityInstance = z.infer<typeof activityInstanceRecordSchema>;

export const activityActionRecordSchema = activityActionSchema.extend({
  instanceId: activityId,
  projectId: id.nullable(),
});
export type ActivityActionRecord = z.infer<typeof activityActionRecordSchema>;

export const activitySnapshotSchema = z.strictObject({
  version: z.int().min(0),
  serverTime: timeMs,
  collectors: z.array(activityCollectorRecordSchema),
  instances: z.array(activityInstanceRecordSchema),
  actions: z.array(activityActionRecordSchema),
  totals: z.strictObject({
    actual: z.number().finite().min(0),
    tokens: z.number().finite().min(0),
    unpriced: z.int().min(0),
    active: z.int().min(0),
    pending: z.int().min(0),
  }),
});
export type ActivitySnapshot = z.infer<typeof activitySnapshotSchema>;

export function isLiveActivityPhase(phase: ActivityPhase): boolean {
  return phase === 'running' || phase === 'waiting_user' || phase === 'approval' || phase === 'upstream' || phase === 'async';
}
