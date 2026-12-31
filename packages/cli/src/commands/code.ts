import { z } from 'zod';
import { bindingDenied, canBindCode, codeBind, codeBindingResult, codeExplore, workspaceId, type CodeAnswer, type CodeStatus } from '@braidwall/shared';
import { containsCredential, HttpError, project, publicJson } from '../client.ts';
import { localDrift } from '../code-sync.ts';
import { fetchOrigin } from '../code-sync/git.ts';
import type { Operation } from '../operations.ts';
import { repository } from '../repository.ts';

const remoteHelp = 'Use the exact approved HTTPS URL, ssh://git@HOST:PORT/OWNER/REPO.git (git@ optional) or git@HOST:OWNER/REPO.git. No local paths or credentials.';
const sshSetup = 'SSH uses the project’s exact remote mapping first, then the site’s organization-scoped or single-user machine key. Ask an administrator about missing SSH access. Never send keys or known_hosts.';

export const bindCode = {
  description: 'First binding of the fixed project base, even with a pinned workspace. Never replace, unlink or upload. Requires allProjects and canCreateProjects. For local use an optional repository label (default local). For git/gitea supply remote; omit branch to track the default verified from remote HEAD at binding, or specify an approved branch. '
    + remoteHelp + ' ' + sshSetup,
  input: codeBind,
  async execute(client, args, originRoot?: string) {
    if (!canBindCode(client.identity)) throw new Error(bindingDenied(client.identity));
    // Only the CLI can supply a trusted checkout, never MCP arguments.
    if (originRoot) args = { ...args as object, remote: await fetchOrigin(originRoot) };
    const parsed = codeBind.safeParse(args);
    if (!parsed.success) {
      if (parsed.error.issues.some(issue => issue.path[0] === 'remote')) throw new Error(remoteHelp);
      if (parsed.error.issues.some(issue => issue.code === 'custom' && !issue.path.length)) {
        throw new Error('For local supply only an optional repository label; for git/gitea supply a remote and optional branch.');
      }
      throw parsed.error;
    }
    const body = parsed.data;
    if (Object.values(body).some(value => value && containsCredential(value))) {
      throw new Error('Do not include credentials in a code binding.');
    }
    const result = await client.request(`/projects/${project(client)}/code/bind`, 'POST', body).catch(error => {
      if (!body.remote || !(error instanceof HttpError) || error.status !== 422 || error.reason) throw error;
      throw new Error('HTTP 422: This site did not identify the failed binding prerequisite. Ask the administrator to check Index Settings.');
    });
    return codeBindingResult.parse(result);
  },
} satisfies Operation;

export function codeLines(result: unknown) {
  // Check the intact answer before creating boundaries that could hide a credential.
  publicJson(result);
  if (!result || typeof result !== 'object' || !('text' in result) || typeof result.text !== 'string') {
    throw new Error('Invalid code answer.');
  }
  const { text, ...metadata } = result;
  const textChunks: string[] = [];
  for (const [line] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    if (Buffer.byteLength(JSON.stringify(line)) <= 720) {
      textChunks.push(line);
      continue;
    }
    let start = 0, end = 0, bytes = 2; // JSON string delimiters
    for (const point of line) {
      const size = Buffer.byteLength(JSON.stringify(point)) - 2;
      if (bytes + size > 720) {
        textChunks.push(line.slice(start, end));
        start = end;
        bytes = 2;
      }
      bytes += size;
      end += point.length;
    }
    textChunks.push(line.slice(start));
  }
  return JSON.stringify({ ...metadata, textChunks }, null, 2);
}

const lookup = codeExplore.extend({
  lines: z.boolean().optional().describe('Narrow display only: join textChunks with no separator instead of reading text.'),
});

/** For MCP the workspace is host configuration, never a model-selected path. */
export function codeOperations(binding?: { workspace?: string }) {
  const input = binding ? lookup.omit({ workspace: true }) : lookup;
  const status = z.strictObject({ workspace: workspaceId.optional() });
  const statusInput = binding ? status.omit({ workspace: true }) : status;
  return {
    explore: {
      description: 'quick: name or path:line. explore: ask a focused question, use “callers of X” at depth 1 or “X -> Y”. precise needs SCIP. '
        + (binding ? 'For implementation use source:true, sourceLines:8. Narrow terminals: lines:true.'
          : 'For implementation use --source --source-lines 8. Narrow terminals: --lines.'),
      input,
      async execute(client, args) {
        const { lines: _display, ...query } = input.parse(args);
        const request = { ...query, ...binding };
        // Keep the outcome and drift visible even when a host clips the end of a long JSON line.
        const { text, ...answer } = await client.request<CodeAnswer>(`/projects/${project(client)}/code/explore`, 'POST', request);
        const warning = await localDrift(repository(), client, answer.revision, request.workspace, answer.workspaceRevision);
        return { ...answer, ...(warning && { localWarning: warning }), text };
      },
    },
    status: {
      description: (binding?.workspace ? 'Checks the pinned workspace, not the base. Check the base with CLI code status without --workspace. ' : '')
        + 'Check after linking or for missing/stale maps, not before every lookup. Inspect provider, revision, coverage and access before arranging a build. A 404 alone does not authorize binding.',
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
