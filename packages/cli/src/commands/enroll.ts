import { actorSchema, slug } from '@braidwall/shared';
import { explicitUrl, http, publicAccess, type Options } from '../client.ts';
import { enrollProfile } from '../config-store.ts';
import { secret } from '../secret.ts';
import type { Repository } from '../repository.ts';

const actorInput = actorSchema.pick({ name: true, color: true, icon: true })
  .partial({ color: true, icon: true }).extend({ slug });

export async function enroll(repo: Repository, opts: Options, input: unknown) {
  const name = opts.profile;
  if (!name || opts.admin) throw new Error('Enroll requires --profile NAME and --url ORIGIN.');
  const serverUrl = explicitUrl(repo, opts);
  const fields = actorInput.parse(input);
  return enrollProfile(name, async () => {
    const token = await secret('BRAIDWALL_JOIN_TOKEN', 'Join Token');
    const { result } = await http<{ token: string }>(serverUrl, '/auth/enroll', 'POST',
      { Origin: serverUrl }, { ...fields, token, supportsAllProjects: true });
    const access = publicAccess.parse(result);
    if (access.actor.origin !== 'actor' || access.actor.slug !== fields.slug) throw new Error('Enrollment identity mismatch.');
    return {
      profile: { name, serverUrl, actorId: access.actor.id, token: result.token, projects: access.projects },
      result: { profile: name, serverUrl, ...access },
    };
  });
}
