import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { id } from '@braidwall/shared';
import { origin } from './config-store.ts';

const configName = '.braidwall.json';
const hints = z.strictObject({
  serverUrl: z.string().transform(origin).optional(), projectId: id.optional(), snapshotPath: z.string().optional(),
});
export type Repository = z.output<typeof hints> & { root: string };

export function repository(): Repository {
  const cwd = realpathSync(process.cwd());
  let root = cwd;
  let nearest: string | undefined;
  for (let here = cwd; ; here = dirname(here)) {
    if (!nearest && lstatSync(join(here, configName), { throwIfNoEntry: false })) nearest = here;
    if (lstatSync(join(here, '.git'), { throwIfNoEntry: false })) {
      root = nearest ?? here;
      break;
    }
    // Outside Git only the invocation directory is authorized, never a parent.
    if (dirname(here) === here) break;
  }
  const path = join(root, configName);
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return { root };
  if (!file.isFile() || file.nlink !== 1 || file.size > 16384) throw new Error('Unsafe .braidwall.json');
  return { root, ...hints.parse(JSON.parse(readFileSync(path, 'utf8'))) };
}

export function checkServer(repo: Repository, url: string) {
  if (repo.serverUrl && repo.serverUrl !== url) throw new Error('.braidwall.json serverUrl does not match the trusted server.');
}

export function snapshotFile(repo: Repository, file?: string) {
  const path = file ?? repo.snapshotPath ?? 'braidwall.snapshot.json';
  const parts = path.split(/[\\/]/);
  const unsafe = new Error('Snapshot must be a regular .json file inside the project, without links or traversal.');
  if (!/\.json$/i.test(path)) throw unsafe;
  let here = repo.root;
  for (const [index, part] of parts.entries()) {
    const last = index === parts.length - 1;
    if (part === '.') continue;
    if (!part || /[<>:"|?*\x00-\x1f]|[. ]$/.test(part) || /^(\.git|\.braidwall\.json)$/i.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) throw unsafe;
    here = join(here, part);
    const info = lstatSync(here, { throwIfNoEntry: false });
    if (!info && last) break;
    if (!info || (last ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) throw unsafe;
    const resolved = realpathSync(here);
    const rel = relative(repo.root, resolved);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw unsafe;
    here = resolved;
  }
  return here;
}

export function saveLinkPath(repo: Repository) {
  return join(repo.root, configName);
}
