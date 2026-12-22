import { z } from 'zod';
import { id, projectFields, slug, version } from '@braidwall/shared';
import { project, type Client } from '../client.ts';
import { mutation, idempotencyKey, type Operation } from '../operations.ts';

export const boardInput = z.strictObject({ full: z.boolean().optional(), slug: slug.optional(), target: id.optional() });
export function board(client: Client, args: unknown) {
  const options = boardInput.parse(args);
  const url = `/projects/${project(client)}/board`;
  if (options.full) {
    if (options.slug || options.target) throw new Error('Board filters require summary mode.');
    return client.request(url);
  }
  const params = new URLSearchParams({ summary: '1' });
  if (options.slug) params.set('slug', options.slug);
  if (options.target) params.set('target', options.target);
  return client.request(`${url}?${params}`);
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
