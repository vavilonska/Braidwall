import { actorSchema, slug, type Actor } from '@braidwall/shared';
import { explicitUrl, http, type Options } from '../client.ts';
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
  let actor: Actor | undefined;
  let projects: string[] = [];
  await enrollProfile(name, async () => {
    const token = await secret('BRAIDWALL_JOIN_TOKEN', 'Join Token');
    const { result } = await http<{ actor: Actor; token: string; projects: string[] }>(serverUrl, '/auth/enroll', 'POST',
      { Origin: serverUrl }, { ...fields, token });
    actor = actorSchema.parse(result.actor);
    projects = result.projects;
    return { name, serverUrl, actorId: actor.id, token: result.token, projects };
  });
  return { profile: name, serverUrl, actor, projects };
}
