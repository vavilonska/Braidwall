import { z } from 'zod';
import { codeRefs, id, nodeFields, version } from '@braidwall/shared';
import { mutation } from '../operations.ts';

const target = { id, expectedVersion: version };
const fields = nodeFields.partial().extend({ codeRefs: codeRefs.optional() });
export const node = {
  create: mutation('Create a dated node; parents and actors are arrays of IDs.',
    fields.required({ slug: true, title: true, laneId: true }), 'POST', '/nodes'),
  update: mutation('Patch a node by ID and version. Supplied arrays replace the entire field.',
    fields.extend(target), 'PATCH', '/nodes/:id'),
  delete: mutation('Delete one node. unlinkChildren explicitly removes its downstream references.',
    z.strictObject({ ...target, unlinkChildren: z.boolean().optional() }), 'DELETE', '/nodes/:id'),
};
