import { z } from 'zod';
import { id, version, type Identity } from './schema.ts';

// Code requests always use the authenticated project. Only an explicit binding
// operation accepts a remote; credentials and host paths never come from clients.
export const revisionId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const workspaceId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const symbolId = z.string().min(1).max(256);
export const codePath = z.string().min(1).max(768).refine(path =>
  !/[\\<>:"|?*\x00-\x1f\x7f]/.test(path) && path.split('/').every(p =>
    p.length > 0 && p.length <= 255 && !/[. ]$/.test(p) && !/^(?:\.git|\.spannercg|\.codegraph|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(p)));
export const codePermission = z.enum(['code.read', 'code.source', 'code.sync']);
export const maxCodeFileBytes = 1024 * 1024;
const ignored = /(?:^|\/)(?:\.|(?:node_modules|dist|target|out|build|coverage|vendor|__pycache__|generated)(?:\/|$)|(?:secrets?|credentials?|private[-_]?key)(?:[._-]|$))/i;
const sourceExtension = /\.(?:[cm]?[tj]sx?|ets|vue|svelte|astro|py[iw]?|go|rs|java|kts?|cs|vb|php|rb|[ch](?:pp|xx|\+{2})?|cc|hh|cuh?|mm?|metal|swift|scala|dart|luau?|r|nix|erl|hrl|cf[cms]|cob(?:ol)?|cbl|sol|tf|liquid|pas|dpr)$/i;
/** Deliberately narrower than Git: never synchronize general config or dotfiles. */
export function isCodeFile(path: string): boolean {
  return sourceExtension.test(path) && !ignored.test(path) && !/\.(?:min|bundle|generated)\.[^.]+$/i.test(path)
    && codePath.safeParse(path).success;
}

export function canBindCode(identity: Identity): boolean {
  return identity.role === 'admin' || (identity.role === 'actor' && identity.actor?.origin === 'actor'
    && !identity.actor.revoked && identity.allProjects === true && identity.canCreateProjects === true);
}

export function bindingDenied(identity: Identity) {
  if (identity.role !== 'actor' || identity.actor?.origin !== 'actor' || identity.actor.revoked) {
    return 'Code binding requires an enrolled actor with allProjects and canCreateProjects, or an administrator.';
  }
  const missing = (['allProjects', 'canCreateProjects'] as const).filter(flag => !identity[flag]);
  return `Code binding requires the missing grant${missing.length > 1 ? 's' : ''}: ${missing.join(' and ')}.`;
}

// Only these machine-readable reasons can be translated across the indexer boundary.
export type IndexReason = 'repository_unbound' | 'git_origin_denied' | 'ssh_host_untrusted' | 'ssh_mapping_missing'
  | 'git_remote_unreadable' | 'git_branch_missing' | 'git_default_missing' | 'git_empty'
  | 'git_history_mismatch' | 'git_migration_unavailable';

export function isGitBranch(branch: string): boolean {
  return !!branch && branch !== '@' && branch !== 'HEAD' && !branch.startsWith('-') && !branch.endsWith('.')
    && !/[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{/.test(branch)
    && branch.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

const credential = /bw_(?:act|join|key|tv|poll|claim)_|(?:gh[pousr]_|github_pat_|glpat-)[a-z0-9_-]{12,}/i;
const provider = z.enum(['local', 'git', 'gitea']);
// Parse the original Git spelling before URL normalization can hide escapes,
// dot segments or userinfo. SCP paths are relative: never rewrite them for Git.
const gitAddress = /^(https:\/\/|ssh:\/\/(?:git@)?)(\[[\da-fA-F:.]+\]|[a-zA-Z0-9][a-zA-Z0-9._-]*)(:[1-9]\d{0,4})?\/([\p{L}\p{M}\p{N}._/-]+?)\/?$/u;
export function parseGitRemote(remote: string) {
  const scp = remote.startsWith('git@');
  const address = scp ? remote.replace(/^git@(\[[\da-fA-F:.]+\]|[\w.-]+):/, 'ssh://git@$1/') : remote;
  const match = gitAddress.exec(address);
  if (!match || !URL.canParse(address)) return;
  const [, prefix, host, port = '', path] = match;
  if ((scp && path.startsWith('-')) || path.split('/').some(p => !p || p === '.' || p === '..')) return;
  const ssh = prefix !== 'https://';
  const origin = ssh ? `ssh://${host.toLowerCase()}${port === ':22' ? '' : port}` : `https://${host}${port}`;
  return { ssh, origin, path, gitUser: prefix.endsWith('git@') };
}

const gitOrigin = z.string().max(260)
  .regex(/^(?:https:\/\/[a-z0-9][a-z0-9.-]*|ssh:\/\/(?:[a-z0-9][a-z0-9.-]*|\[[\da-f:.]+\]))(?::[1-9]\d{0,4})?$/)
  .refine(value => value.startsWith('ssh://') ? URL.canParse(value) : URL.parse(value)?.origin === value)
  .overwrite(value => value.startsWith('ssh://') ? value.replace(/:22$/, '') : value);
const remote = z.string().trim().max(512).refine(value => {
  const parsed = parseGitRemote(value);
  return !!parsed && !value.endsWith('/') && parsed.path.includes('/') && !credential.test(value)
    && (parsed.ssh || /^https:\/\/[a-zA-Z0-9][a-zA-Z0-9.-]*(?::\d+)?\//.test(value));
}).describe('HTTPS URL, ssh://git@host[:port]/owner/repo.git or git@host:owner/repo.git; no secrets.');
const branch = z.string().min(1).max(255).refine(value => isGitBranch(value) && !credential.test(value));
const repository = z.string().trim().min(1).max(180);

// Keep a flat object so CLI options and MCP input use the same strict schema.
export const codeBind = z.strictObject({
  provider, remote: remote.optional(), branch: branch.optional(),
  repository: repository.regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N}._ -]*$/u).refine(value => !credential.test(value)).optional(),
}).refine(input => input.provider === 'local'
  ? input.remote === undefined && input.branch === undefined
  : input.remote !== undefined && input.repository === undefined);
export type CodeBind = z.infer<typeof codeBind>;
// An address move preserves repositoryId. Older editors without the new
// address version must not be able to replace or unbind a moved repository.
const bindingGuard = { expectedRepositoryId: id, expectedAddressVersion: version.optional() };
export const codeRebind = z.strictObject({ ...bindingGuard, binding: codeBind.nullable() });
export const codeMigrate = z.strictObject({ ...bindingGuard, expectedRevision: revisionId, remote });
export type CodeMigrate = z.infer<typeof codeMigrate>;
export const codeBindingResult = z.strictObject({
  binding: z.strictObject({ repositoryId: id, provider, repository, branch: z.string(), managed: z.boolean(),
    remote: remote.optional(), addressVersion: version.optional() }).nullable(),
});
export type CodeBindingResult = z.infer<typeof codeBindingResult>;
export type CodeBindingInfo = NonNullable<CodeBindingResult['binding']>;

export const codeIndexSettings = z.strictObject({
  version: z.int().positive(), pollSeconds: z.int().min(30).max(86400),
  workspaceTtlSeconds: z.int().min(60).max(604800),
  gitOrigins: z.array(gitOrigin).max(64).refine(values => new Set(values).size === values.length),
});
export const codeSettingsUpdate = codeIndexSettings.omit({ version: true }).extend({ expectedVersion: z.int().positive() });
export type CodeIndexSettings = z.infer<typeof codeIndexSettings>;

export type CodePermission = z.infer<typeof codePermission>;
export const codeRef = z.strictObject({ path: codePath, revision: revisionId, symbol: symbolId.optional() });
export const codeRefs = z.array(codeRef).max(32);
export type CodeRef = z.infer<typeof codeRef>;
export interface CodeLink { target: 'run' | 'node'; id: string; refs: CodeRef[] }

export const codeModes = ['quick', 'explore', 'precise'] as const;
export const codeScope = z.strictObject({ revision: revisionId.optional(), workspace: workspaceId.optional() });
export const codeExplore = codeScope.extend({
  query: z.string().trim().min(1).max(1024), mode: z.enum(codeModes).optional(),
  budget: z.int().min(128).max(8192).optional(), source: z.boolean().optional(),
  sourceLines: z.int().min(1).max(40).optional().describe('With source:true, show up to this many lines per definition (default 3).'),
  symbol: symbolId.optional(), depth: z.int().min(1).max(4).optional(),
  fallbackFor: z.string().regex(/^[a-zA-Z0-9_-]{16}$/).optional(),
});
export type CodeExplore = z.infer<typeof codeExplore>;
export const mapInput = codeScope.extend({
  view: z.enum(['files', 'modules', 'symbols', 'calls', 'references', 'impact']),
  query: z.string().trim().max(256).optional(), path: codePath.optional(), symbol: symbolId.optional(),
  depth: z.int().min(1).max(4).optional(), offset: z.int().min(0).max(1_000_000).optional(),
  limit: z.int().min(1).max(200).optional(),
});
export type MapInput = z.infer<typeof mapInput>;
export type Evidence = 'scip' | 'ast' | 'name';
export interface CodeSymbol {
  id: string; name: string; kind: string; path: string; line: number; end: number;
  evidence: Evidence; signature?: string; doc?: string;
}
export interface CodeEdge { source: string; target: string; kind: string; evidence: Evidence; line?: number }
export interface CodeMap extends CodeVersion {
  workspace?: string; root?: string; nodes: CodeSymbol[]; edges: CodeEdge[];
  truncated: boolean; nextOffset?: number; edgesTruncated?: boolean;
}
export interface CodeAnswer {
  revision: string; workspace?: string; text: string; tokens: number; truncated: boolean;
  workspaceRevision?: string;
  outcome: 'hit' | 'miss' | 'unconfirmed'; stale?: boolean; receipt?: string;
}
export interface CodeStats { queries: number; hits: number; tokens: number; fallbacks: number; reportedFallbacks: number }
export interface CodeVersion { revision: string; indexedAt: number }
export interface CodeStatus {
  repositoryId: string; repository: string; provider: 'git' | 'gitea' | 'local'; branch: string;
  webUrl?: string; head?: string; revision?: string; indexedAt?: number; workspace?: string;
  workspaceRevision?: string;
  state: 'empty' | 'syncing' | 'ready' | 'stale' | 'error'; error?: string;
  files: number; symbols: number; edges: number; scip: number; versions: CodeVersion[];
  stats: CodeStats; permissions: CodePermission[];
}

// On first upload only file hashes are sent. Batches transfer missing contents
// and a separate finalization advances the visible revision atomically.
export const codeSync = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('refresh') }),
  z.strictObject({ action: z.literal('plan'), repositoryId: id, workspace: workspaceId.optional(),
    deleted: z.array(codePath).max(50000).optional(),
    base: revisionId.optional(), files: z.array(z.strictObject({ path: codePath, hash: z.string().regex(/^[a-f0-9]{64}$/) })).max(50000) }),
  z.strictObject({ action: z.literal('upload'), ticket: z.uuid(),
    files: z.array(z.strictObject({ path: codePath, content: z.string().max(1_048_576) })).min(1).max(256) }),
  z.strictObject({ action: z.literal('finish'), ticket: z.uuid() }),
]);
export type CodeSync = z.infer<typeof codeSync>;
export interface SyncPlan { ticket: string; needed: string[] }
export interface SyncResult { revision: string; workspace?: string; workspaceRevision?: string; changed: number }
