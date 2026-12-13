import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { Identity } from '@braidwall/shared';
import { activeProject, message, publicJson, verifyIdentity, type Client } from './client.ts';
import { lane } from './commands/lane.ts';
import { node } from './commands/node.ts';
import { now } from './commands/now.ts';
import { board } from './commands/project.ts';
import type { Operation } from './operations.ts';

export async function serve(client: Client) {
  const projectId = await activeProject(client);
  const empty = z.strictObject({});
  const tools = new Map<string, Operation>([
    ['whoami', {
      description: 'Read the authenticated identity and fixed project.', input: empty,
      async execute(api, args) {
        empty.parse(args);
        const current = await api.request<Identity>('/whoami');
        const { role, actor } = verifyIdentity(current, client.identity.role, client.identity.actor!.id, projectId);
        await activeProject(api);
        return { role, actor, projectId };
      },
    }],
    ['board', {
      description: 'Read the project board, IDs, versions and active runIds.', input: empty,
      execute(api, args) { empty.parse(args); return board(api); },
    }],
  ]);
  for (const [resource, actions] of Object.entries({ lane, node, now })) {
    for (const [action, operation] of Object.entries(actions)) tools.set(`${resource}_${action}`, operation);
  }
  const definitions = Array.from(tools, ([name, { description, input }]) => ({
    name, description,
    inputSchema: { ...z.toJSONSchema(input, { io: 'input', target: 'draft-7' }), type: 'object' as const },
  }));
  const server = new Server({ name: 'braidwall', version: '1.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: definitions }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const op = tools.get(params.name);
      if (!op) throw new Error('Unknown Braidwall tool.');
      const result = await op.execute(client, params.arguments ?? {});
      return { content: [{ type: 'text', text: publicJson(result) }] };
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: message(error) }] };
    }
  });
  server.onerror = error => console.error(message(error));
  await server.connect(new StdioServerTransport());
}
