import type { Client } from '../client.ts';

export function whoami(client: Client) {
  const { role, actor, projects } = client.identity;
  return { serverUrl: client.serverUrl, role, actor, projects };
}
