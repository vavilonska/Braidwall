import { z } from 'zod';
import { codeRefs, nodeFields, nowFields, version } from '@braidwall/shared';
import { mutation } from '../operations.ts';

const target = { runId: z.uuid(), expectedVersion: version };
const runFields = nowFields.partial().extend({ codeRefs: codeRefs.optional() });
export const promotion = nodeFields.omit({ durationMs: true }).partial().required({ slug: true, laneId: true })
  .extend({ expectedVersion: version.optional() });
export const now = {
  start: mutation('Start a new NOW run; capture its runId and version.',
    runFields.required({ slug: true, title: true }), 'POST', '/now/start'),
  update: mutation('Edit an active run by runId and version.', runFields.extend(target), 'PATCH', '/now/:runId'),
  heartbeat: mutation('Heartbeat one active run and optionally replace its summary.',
    z.strictObject({ ...target, summary: nowFields.shape.summary.optional() }), 'POST', '/now/:runId/heartbeat'),
  finish: mutation('Finish a run. Optional promotion requires a node slug and laneId; include the node version for updates.',
    z.strictObject({ ...target, codeRefs: codeRefs.optional(), promote: promotion.optional() }), 'POST', '/now/:runId/finish'),
  dismiss: mutation('Remove an active NOW run without promoting it.', z.strictObject(target), 'POST', '/now/:runId/dismiss'),
};
