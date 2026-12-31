import { z } from 'zod';
import { id, projectFields, slug, version, type Board, type CodeLink, type NowItem, type WallNode } from '@braidwall/shared';
import { HttpError, project, type Client } from '../client.ts';
import { mutation, idempotencyKey, type Operation } from '../operations.ts';

async function fullBoard(client: Client, projectId: string) {
  const base = `/projects/${projectId}`;
  const wall = await client.request<Board>(`${base}/board`);
  if (wall.project.id !== projectId) throw new Error('Board project mismatch.');
  if (client.identity.role !== 'actor' && client.identity.role !== 'admin') return wall;
  if (!wall.now.length && !wall.nodes.length) return wall;

  // Resolve the live binding and scope on every full read, never from an earlier MCP call.
  let links: CodeLink[];
  try {
    links = await client.request<CodeLink[]>(`${base}/code/links`);
  } catch (error) {
    if (error instanceof HttpError && (error.status === 404 || error.status === 503)) return wall;
    throw error;
  }
  if (!links.length) return wall;

  const refs = { run: new Map<string, CodeLink['refs']>(), node: new Map<string, CodeLink['refs']>() };
  for (const link of links) refs[link.target].set(link.id, link.refs);
  const linked = <T extends NowItem | WallNode>(item: T) => {
    const codeRefs = 'runId' in item ? refs.run.get(item.runId) : refs.node.get(item.id);
    return codeRefs ? { ...item, codeRefs } : item;
  };
  return {
    ...wall,
    now: refs.run.size ? wall.now.map(linked) : wall.now,
    nodes: refs.node.size ? wall.nodes.map(linked) : wall.nodes,
  };
}

export const boardInput = z.strictObject({ full: z.boolean().optional(), slug: slug.optional(), target: id.optional() });
export function board(client: Client, args: unknown) {
  const options = boardInput.parse(args);
  const projectId = project(client);
  if (options.full) {
    if (options.slug || options.target) throw new Error('Use slug or target without full for a filtered summary. Full boards are unfiltered.');
    return fullBoard(client, projectId);
  }
  const params = new URLSearchParams({ summary: '1' });
  if (options.slug) params.set('slug', options.slug);
  if (options.target) params.set('target', options.target);
  return client.request(`/projects/${projectId}/board?${params}`);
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
