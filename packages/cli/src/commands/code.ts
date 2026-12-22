import { z } from 'zod';
import { codeExplore, workspaceId, type CodeAnswer, type CodeStatus } from '@braidwall/shared';
import { project } from '../client.ts';
import { localDrift } from '../code-sync.ts';
import type { Operation } from '../operations.ts';
import { repository } from '../repository.ts';

/** For MCP the workspace is host configuration, never a model-selected path. */
export function codeOperations(binding?: { workspace?: string }) {
  const input = binding ? codeExplore.omit({ workspace: true }) : codeExplore;
  const status = z.strictObject({ workspace: workspaceId.optional() });
  const statusInput = binding ? status.omit({ workspace: true }) : status;
  return {
    explore: {
      description: 'Locate unfamiliar code before broad reads. Ask once with symbols, file or both flow endpoints. quick: locations; explore: callers, paths, impact; precise: compiler evidence. Request source only for missing details. Budget is for answer text.',
      input,
      async execute(client, args) {
        const request = { ...input.parse(args), ...binding };
        const answer = await client.request<CodeAnswer>(`/projects/${project(client)}/code/explore`, 'POST', request);
        const warning = await localDrift(repository(), client, answer.revision, request.workspace, answer.workspaceRevision);
        return warning ? { ...answer, localWarning: warning } : answer;
      },
    },
    status: {
      description: 'Check after binding or for missing/stale maps, not before every lookup. Inspect provider, revision, coverage and access before arranging a build.',
      input: statusInput,
      async execute(client, args) {
        const { workspace } = { ...statusInput.parse(args), ...binding };
        const query = workspace ? `?workspace=${encodeURIComponent(workspace)}` : '';
        const state = await client.request<CodeStatus>(`/projects/${project(client)}/code/status${query}`);
        if (!binding) return state;
        const { versions, webUrl, ...summary } = state;
        return summary;
      },
    },
  } satisfies Record<string, Operation>;
}
