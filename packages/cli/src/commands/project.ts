import { projectFields, version } from '@braidwall/shared';
import { project, type Client } from '../client.ts';
import { mutation, idempotencyKey, type Operation } from '../operations.ts';

export function board(client: Client) {
  return client.request(`/projects/${project(client)}/board`);
}

const input = projectFields.partial().required({ slug: true, name: true }).extend({ idempotencyKey });
export const projectWrites = {
  create: {
    description: 'Create a project as administrator or an authorized Actor (requires --idempotency-key).', input,
    execute(client, args) {
      const { idempotencyKey: key, ...body } = input.parse(args);
      if (client.identity.role !== 'admin') {
        if (client.identity.role !== 'actor' || !client.identity.canCreateProjects) throw new Error('Project creation is not authorized.');
        if (!key) throw new Error('Actor project creation requires --idempotency-key.');
        if (body.archived !== undefined) throw new Error('Only administrators can set --archived.');
      }
      return client.request('/projects', 'POST', body, key);
    },
  } satisfies Operation,
  update: mutation('Update or archive a project as administrator.',
    projectFields.partial().extend({ expectedVersion: version }), 'PATCH', ''),
};
