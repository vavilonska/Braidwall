import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { actorColor, actorSchema, color, icon, id, slug, type Actor } from '@braidwall/shared';
import { digest, randomSecret } from './crypto.ts';
import { bindProjects, insertActor } from './store.ts';

export const identityFields = { slug, name: actorSchema.shape.name, color: color.optional(), icon: icon.optional() };
export const projectIds = z.array(id).max(512).refine(items => new Set(items).size === items.length);

export function activeProjects(db: DatabaseSync, ids: string[]) {
  if (!ids.length) return true;
  return !db.prepare(`SELECT 1 FROM json_each(?) p WHERE NOT EXISTS (
    SELECT 1 FROM projects WHERE id=p.value AND archived=0) LIMIT 1`).get(JSON.stringify(ids));
}

// Both enrollment methods call this inside profileChange. Never upsert, and
// never send the result via a persistence-backed idempotency cache.
export function issueActor(db: DatabaseSync, observe: (actors: string[], projects: string[]) => void,
  input: Pick<Actor, 'slug' | 'name'> & Partial<Pick<Actor, 'color' | 'icon'>>,
  { projects, allProjects, canCreateProjects }: { projects: string[]; allProjects: boolean; canCreateProjects: boolean }) {
  const actor: Actor = {
    id: randomUUID(), slug: input.slug, name: input.name, color: input.color ?? actorColor(input.slug),
    icon: input.icon ?? 'bot', origin: 'actor', revoked: false,
  };
  if (projects.length) observe([actor.id], projects);
  insertActor(db, actor, allProjects, canCreateProjects);
  const token = `bw_act_${randomSecret()}`;
  db.prepare('INSERT INTO actor_secrets(actor_id,digest) VALUES (?,?)').run(actor.id, digest(token));
  bindProjects(db, actor.id, projects);
  return { actor, token, allProjects, canCreateProjects, projects: allProjects ? null : projects };
}
