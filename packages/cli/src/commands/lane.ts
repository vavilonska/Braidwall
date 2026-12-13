import { z } from 'zod';
import { id, laneFields, version } from '@braidwall/shared';
import { mutation } from '../operations.ts';

const target = { id, expectedVersion: version };
export const lane = {
  create: mutation('Create a lane.', laneFields.partial().required({ slug: true, name: true }), 'POST', '/lanes'),
  update: mutation('Update a lane by ID and version.', laneFields.partial().extend(target), 'PATCH', '/lanes/:id'),
  delete: mutation('Delete a lane by ID and version.', z.strictObject(target), 'DELETE', '/lanes/:id'),
};
