import { z } from 'zod';

// The wall's CSP forbids code generation. Disable Zod's eval probe before
// constructing any schemas, rather than relaxing script-src for validation.
if (typeof document !== 'undefined') z.config({ jitless: true });

export const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
export const idemKey = z.string().regex(/^[\x21-\x2b\x2d-\x7e]{1,255}$/);
export const profileName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)
  .refine(s => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s), 'Reserved profile name');
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/);
export const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const icon = z.enum(['bot', 'user', 'terminal', 'clock', 'layers', 'code', 'book', 'rocket', 'git-branch']);
export const statuses = ['active', 'running', 'done', 'sealed', 'rejected', 'paused'] as const;
export type Status = typeof statuses[number];
export const status = z.union([z.enum(statuses), z.literal('forward')]).transform(s => s === 'forward' ? 'running' : s);
export const statusLabels: Record<Status, string> = {
  active: '进行中', running: '前向运行', done: '阶段完成', sealed: '已封存', rejected: '证伪/终止', paused: '暂停待定',
};
export const version = z.int().positive().max(Number.MAX_SAFE_INTEGER - 1);
const time = z.int().min(0).max(8640000000000000);
const name = z.string().trim().min(1).max(80);
const text = z.string().max(4096);
const labels = z.partialRecord(z.enum(statuses), z.string().trim().min(1).max(24));
const refs = (max: number) => z.array(id).max(max).refine(items => new Set(items).size === items.length, 'Duplicate reference');

export const actorSchema = z.strictObject({
  id, slug: id, name, color, icon, origin: z.enum(['admin', 'actor', 'key', 'snapshot']), revoked: z.boolean(),
});
export const projectFields = z.strictObject({ slug, name, description: text, statusLabels: labels, archived: z.boolean() });
export const projectSchema = projectFields.extend({ id, version, boardVersion: version, updatedAt: time });
export const laneFields = z.strictObject({ slug, name, description: text, status, color, icon });
const identity = { id, version, submittedBy: id };
export const laneSchema = laneFields.extend(identity);
const content = { slug, title: z.string().trim().min(1).max(180), summary: text, actors: refs(24) };
export const nodeFields = z.strictObject({
  ...content, laneId: id, date: z.iso.date(), status, why: text, conclusion: text, nextStep: text,
  artifacts: z.array(z.string().min(1).max(2048)).max(32), parents: refs(64), durationMs: time.nullable(),
});
export const nodeSchema = nodeFields.extend(identity);
export const nowFields = z.strictObject({ ...content, laneId: id.nullable(), staleAfterSec: z.int().min(1).max(31536000) });
export const nowSchema = nowFields.extend({
  runId: z.uuid(), submittedBy: id, version, startedAt: time, lastHeartbeatAt: time,
}).refine(r => r.lastHeartbeatAt >= r.startedAt, 'Invalid heartbeat time');
export const boardFields = {
  project: projectSchema, actors: z.array(actorSchema).max(4096), lanes: z.array(laneSchema).max(256),
  nodes: z.array(nodeSchema).max(5000), now: z.array(nowSchema).max(512),
};
export const boardSchema = z.strictObject({ ...boardFields, serverTime: time });
export const snapshotSchema = z.strictObject({
  schema: z.literal('braidwall.snapshot/v1'), ...boardFields,
});
export type Actor = z.infer<typeof actorSchema>;
export type Project = z.infer<typeof projectSchema>;
export type Lane = z.infer<typeof laneSchema>;
export type WallNode = z.infer<typeof nodeSchema>;
export type NowItem = z.infer<typeof nowSchema>;
export type Board = z.infer<typeof boardSchema>;
export type Snapshot = z.infer<typeof snapshotSchema>;
export type Role = 'open' | 'viewer' | 'admin' | 'tv_session' | 'actor' | 'write_key';
interface Permissions { allProjects: boolean; canCreateProjects: boolean }
export interface Identity extends Partial<Permissions> {
  role: Role; projects: string[] | null; actor?: Actor; csrf?: string;
}
// Management uses an empty explicit list for dynamic access. Never spread
// this record into the public actor schema, a board or an export.
export type ManagedActor = Actor & Permissions & { profileVersion: number; projects: string[] };
export interface Grant extends Permissions {
  id: string; kind: 'join' | 'write_key' | 'tv'; projects: string[]; expiresAt: number;
  maxUses: number | null; usesCount: number; revoked: boolean;
}
export interface Preview { boardVersion: number; confirmation: string; conflicts: string[] }
