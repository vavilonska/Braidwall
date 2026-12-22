import { z } from 'zod';
import { id } from './schema.ts';

// All code operations are scoped by the authenticated project. Neither a clone
// URL, a host path nor an identity is ever supplied by a query.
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

export type CodePermission = z.infer<typeof codePermission>;
export const codeGrant = z.strictObject({ actorId: id, permissions: z.array(codePermission).max(3) });
export const codeAccessInput = z.strictObject({ repositoryId: id, expectedVersion: z.int().nonnegative(), grants: z.array(codeGrant).max(4096) });
export interface CodeAccess { repositoryId: string; version: number; grants: z.infer<typeof codeGrant>[] }
export const codeRef = z.strictObject({ path: codePath, revision: revisionId, symbol: symbolId.optional() });
export const codeRefs = z.array(codeRef).max(32);
export type CodeRef = z.infer<typeof codeRef>;
export interface CodeLink { target: 'run' | 'node'; id: string; refs: CodeRef[] }

export const codeModes = ['quick', 'explore', 'precise'] as const;
export const codeScope = z.strictObject({ revision: revisionId.optional(), workspace: workspaceId.optional() });
export const codeExplore = codeScope.extend({
  query: z.string().trim().min(1).max(1024), mode: z.enum(codeModes).optional(),
  budget: z.int().min(128).max(8192).optional(), source: z.boolean().optional(),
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
