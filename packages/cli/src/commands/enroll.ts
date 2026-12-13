import { z } from 'zod';
import { actorSchema, slug } from '@braidwall/shared';
import { containsCredential, explicitUrl, http, publicJson, type Options } from '../client.ts';
import { enrollProfile, preflightProfile, projectIds } from '../config-store.ts';
import { secret } from '../secret.ts';
import type { Repository } from '../repository.ts';

const actorInput = actorSchema.pick({ name: true, color: true, icon: true })
  .partial({ color: true, icon: true }).extend({ slug });

export interface EnrollmentTarget {
  name: string;
  serverUrl: string;
  fields: z.output<typeof actorInput>;
}

export function prepareEnrollment(repo: Repository, opts: Options, input: unknown): EnrollmentTarget {
  const name = opts.profile;
  if (!name || opts.admin) throw new Error('Registration requires --profile NAME and --url ORIGIN, without --admin.');
  const serverUrl = explicitUrl(repo, opts);
  if (containsCredential(serverUrl)) throw new Error('Unsafe server origin.');
  const fields = actorInput.parse(input);
  preflightProfile(name);
  return { name, serverUrl, fields };
}

const registration = z.strictObject({
  actor: actorSchema.extend({ id: z.uuidv4(), origin: z.literal('actor'), revoked: z.literal(false) }),
  token: z.string().regex(/^bw_act_[A-Za-z0-9_-]{43}$/),
  projects: projectIds.min(1).nullable(),
  allProjects: z.boolean().optional(), canCreateProjects: z.boolean().optional(),
});

// Only old Join servers can omit both permission flags. A newly issued finite grant cannot be empty.
export function enrollmentResult(target: EnrollmentTarget, data: unknown, secrets: string[], requestId?: string) {
  const { name, serverUrl, fields } = target;
  const { actor, token, projects, allProjects, canCreateProjects } = registration.parse(data);
  if (actor.slug !== fields.slug || actor.name !== fields.name ||
      (fields.color !== undefined && actor.color !== fields.color) ||
      (fields.icon !== undefined && actor.icon !== fields.icon) ||
      (allProjects === undefined) !== (canCreateProjects === undefined) ||
      (requestId !== undefined && allProjects === undefined) ||
      (allProjects ?? false) !== (projects === null)) throw new Error('Invalid enrollment identity or scope.');
  const result = publicJson({
    requestId, profile: name, serverUrl, actor, projects,
    allProjects: allProjects ?? false, canCreateProjects: canCreateProjects ?? false,
  });
  const rawToken = token.slice('bw_act_'.length);
  if (result.includes(rawToken) || secrets.some(value => result.includes(value) || value === rawToken)) {
    throw new Error('Unsafe enrollment response.');
  }
  return { profile: { name, serverUrl, actorId: actor.id, token, projects }, result };
}

export async function enroll(repo: Repository, opts: Options, input: unknown) {
  const target = prepareEnrollment(repo, opts, input);
  const token = await secret('BRAIDWALL_JOIN_TOKEN', 'Join Token');
  return enrollProfile(target.name, async () => {
    try {
      const { result } = await http<unknown>(target.serverUrl, '/auth/enroll', 'POST',
        { Origin: target.serverUrl }, { ...target.fields, token, supportsAllProjects: true });
      return enrollmentResult(target, result, [token]);
    } catch {
      throw new Error('Join enrollment failed. Check the trusted site and verify the profile before trying again.');
    }
  });
}
