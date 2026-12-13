import { projectFields, version } from '@braidwall/shared';
import { project, type Client } from '../client.ts';
import { mutation, idempotencyKey, type Operation } from '../operations.ts';

export function board(client: Client) {
  return client.request(`/projects/${project(client)}/board`);
}

const input = projectFields.partial().required({ slug: true, name: true }).extend({ idempotencyKey });
export const projectWrites = {
  create: {
    description: 'Create a project as administrator.', input,
    execute(client, args) {
      const { idempotencyKey: key, ...body } = input.parse(args);
      return client.request('/projects', 'POST', body, key);
    },
  } satisfies Operation,
  update: mutation('Update or archive a project as administrator.',
    projectFields.partial().extend({ expectedVersion: version }), 'PATCH', ''),
};
