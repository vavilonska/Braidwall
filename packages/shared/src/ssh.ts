import { z } from 'zod';
import { codeBind, codeIndexSettings, parseGitRemote } from './code.ts';
import { id, version } from './schema.ts';

// Neither private material nor filesystem locations are part of this protocol.
const origin = codeIndexSettings.shape.gitOrigins.element.refine(value => value.startsWith('ssh://'));
export const sshRemote = codeBind.shape.remote.unwrap().refine(value => parseGitRemote(value)?.ssh === true);
const fingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/);
const keyId = z.uuid();
const name = z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._-]*$/u);
const material = z.strictObject({
  publicKey: z.string().regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/), fingerprint,
});
const key = z.strictObject({ id: keyId, name, active: material, pending: material.optional() });
const hostKey = z.strictObject({ algorithm: z.enum(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa']), fingerprint });
const host = hostKey.extend({ origin });
const target = { projectId: id, remote: sshRemote };
const mapping = z.strictObject({ ...target, keyId });
const organization = z.string().max(64).regex(/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/);
// Existing rules omit scope. Only an explicit machine rule may omit the allowlist.
const organizationDefault = z.strictObject({
  origin, keyId, scope: z.literal('organizations').optional(),
  organizations: z.array(organization).min(1).max(64).refine(names => new Set(names).size === names.length),
});
const machineDefault = z.strictObject({ origin, keyId, scope: z.literal('machine') });
export const sshDefault = z.discriminatedUnion('scope', [organizationDefault, machineDefault]);
export type SshDefault = z.infer<typeof sshDefault>;

// Both scopes pin the exact SSH origin. Organization names remain literal,
// never authorizing a subgroup or path prefix.
export function matchSshDefault(defaults: readonly SshDefault[], remote: string) {
  if (!defaults.length || remote.endsWith('/')) return;
  const parsed = parseGitRemote(remote);
  if (!parsed?.ssh) return;
  const rule = defaults.find(item => item.origin === parsed.origin);
  if (!rule) return;
  const parts = parsed.path.split('/');
  if (parts.length < 2 || ['', '.', '..'].includes(parts.at(-1)!.replace(/\.git$/, ''))) return;
  if (rule.scope === 'machine' || (parts.length === 2 && rule.organizations.includes(parts[0]))) return rule;
}

export const sshState = z.strictObject({
  kind: z.literal('state'), version, origins: z.array(origin).max(64), keys: z.array(key).max(128),
  hosts: z.array(host).max(64), mappings: z.array(mapping).max(512),
  defaults: z.array(sshDefault).max(64).refine(rules => new Set(rules.map(rule => rule.origin)).size === rules.length).default([]),
});
export type SshState = z.infer<typeof sshState>;
export type SshMaterial = z.infer<typeof material>;
export type SshHostKey = z.infer<typeof hostKey>;
export type SshMapping = z.infer<typeof mapping>;

const change = { expectedVersion: version };
const setDefault = { action: z.literal('setDefault'), ...change };
export const sshAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('generate'), ...change, name }),
  z.strictObject({ action: z.enum(['prepareRotation', 'activateRotation', 'cancelRotation', 'deleteKey']), ...change, keyId }),
  z.strictObject({ action: z.enum(['discover', 'forget']), ...change, origin }),
  z.strictObject({ action: z.literal('trust'), ...change, origin, fingerprint }),
  z.discriminatedUnion('scope', [organizationDefault.extend(setDefault), machineDefault.extend(setDefault)]),
  z.strictObject({ action: z.literal('removeDefault'), ...change, origin }),
  z.strictObject({ action: z.enum(['test', 'map']), ...change, ...target, keyId }),
  z.strictObject({ action: z.literal('unmap'), ...change, ...target }),
]);
export type SshAction = z.infer<typeof sshAction>;
export const sshBranches = z.strictObject({
  kind: z.literal('branches'), branches: z.array(codeBind.shape.branch.unwrap()).max(2048), truncated: z.boolean(),
  defaultBranch: codeBind.shape.branch,
});
export type SshBranches = z.infer<typeof sshBranches>;
export const sshResult = z.discriminatedUnion('kind', [
  sshState,
  z.strictObject({ kind: z.literal('fingerprints'), origin, fingerprints: z.array(hostKey).min(1).max(12) }),
  sshBranches,
  z.strictObject({ kind: z.literal('failure'), reason: z.enum(['notApproved', 'notTrusted', 'hostUnavailable',
    'fingerprintChanged', 'connection', 'inUse', 'external', 'duplicate', 'limit']) }),
]);
export type SshResult = z.infer<typeof sshResult>;
