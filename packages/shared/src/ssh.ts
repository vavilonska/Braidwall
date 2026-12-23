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
export const sshState = z.strictObject({
  kind: z.literal('state'), version, origins: z.array(origin).max(64), keys: z.array(key).max(128),
  hosts: z.array(host).max(64), mappings: z.array(mapping).max(512),
});
export type SshState = z.infer<typeof sshState>;
export type SshMaterial = z.infer<typeof material>;
export type SshHostKey = z.infer<typeof hostKey>;
export type SshMapping = z.infer<typeof mapping>;

const change = { expectedVersion: version };
export const sshAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('generate'), ...change, name }),
  z.strictObject({ action: z.enum(['prepareRotation', 'activateRotation', 'cancelRotation', 'deleteKey']), ...change, keyId }),
  z.strictObject({ action: z.enum(['discover', 'forget']), ...change, origin }),
  z.strictObject({ action: z.literal('trust'), ...change, origin, fingerprint }),
  z.strictObject({ action: z.enum(['test', 'map']), ...change, ...target, keyId }),
  z.strictObject({ action: z.literal('unmap'), ...change, ...target }),
]);
export type SshAction = z.infer<typeof sshAction>;
export const sshBranches = z.strictObject({
  kind: z.literal('branches'), branches: z.array(codeBind.shape.branch.unwrap()).max(2048), truncated: z.boolean(),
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
