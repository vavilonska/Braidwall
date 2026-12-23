import { hash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import pkg from '../../package.json' with { type: 'json' };
import type { Client } from '../client.ts';

export const kitVersion = pkg.version;

// The CLI is shipped as one file. Remember the running copy, not the file
// installed later at the same path while a stdio process is still connected.
export function runningKit() {
  const file = new URL(import.meta.url);
  const initial = statSync(file);
  const sha256 = hash('sha256', readFileSync(file));
  return (published?: string) => {
    const current = statSync(file, { throwIfNoEntry: false });
    const changed = !current || current.ino !== initial.ino || current.mtimeMs !== initial.mtimeMs || current.size !== initial.size;
    const warning = changed ? 'Agent Kit file changed. Verify the installed CLI and reconnect MCP to reload its tools.'
      : published && published !== sha256 ? 'Agent Kit differs from the site release. Verify SHA256SUMS, update the CLI and Skill, then reconnect MCP.'
      : undefined;
    return { version: kitVersion, sha256, warning };
  };
}

export function whoami(client: Client) {
  const { role, actor, projects, allProjects, canCreateProjects } = client.identity;
  return { serverUrl: client.serverUrl, role, actor, projects, allProjects, canCreateProjects, agentKit: runningKit()(client.publishedKit) };
}
