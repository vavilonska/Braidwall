import { z } from 'zod';
import { idemKey } from '@braidwall/shared';
import { project, type Client } from './client.ts';

export const idempotencyKey = idemKey.optional();

export interface Operation {
  description: string;
  input: z.ZodObject;
  execute(client: Client, args: unknown): Promise<unknown>;
}

// Resource, project and authentication paths never come from MCP tool arguments.
export function mutation(description: string, fields: z.ZodObject, method: 'POST' | 'PATCH' | 'DELETE', path: string): Operation {
  const input = fields.extend({ idempotencyKey });
  return {
    description, input,
    execute(client, args) {
      const parsed: Record<string, unknown> & { idempotencyKey?: string } = input.parse(args);
      const { id, runId, idempotencyKey: key, ...body } = parsed;
      const resource = path.replace(':id', String(id)).replace(':runId', String(runId));
      return client.request(`/projects/${project(client)}${resource}`, method, body, key);
    },
  };
}
