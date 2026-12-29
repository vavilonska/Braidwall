import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { id } from '@braidwall/shared';
import { origin } from '../config-store.ts';

const linkSchema = z.strictObject({
  serverUrl: z.string().transform(origin).optional(),
  projectId: id.optional(),
  snapshotPath: z.string().optional(),
});

export interface ExplicitMap {
  dir: string;
  projectId: string;
}

export interface ProjectResolution {
  projectId: string | null;
  workspaceLabel: string;
}

function normalizePath(input: string): string {
  try {
    const resolved = realpathSync(input);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  } catch {
    const resolved = resolve(input);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  }
}

export function parseMapFlag(raw: string): ExplicitMap {
  const eq = raw.lastIndexOf('=');
  if (eq <= 0 || eq === raw.length - 1) {
    throw new Error('Invalid --map entry; expected <directory>=<projectId>.');
  }
  const dir = normalizePath(raw.slice(0, eq).trim());
  const projectId = id.parse(raw.slice(eq + 1).trim());
  return { dir, projectId };
}

export function createProjectResolver(options: {
  serverUrl: string;
  authorizedProjects: Set<string> | null;
  explicitMaps?: ExplicitMap[];
}) {
  const targetOrigin = origin(options.serverUrl);
  const maps = [...(options.explicitMaps ?? [])].sort((a, b) => b.dir.length - a.dir.length);
  const cache = new Map<string, ProjectResolution>();

  function isAuthorized(projectId: string): boolean {
    return options.authorizedProjects === null || options.authorizedProjects.has(projectId);
  }

  return function resolveCwd(cwd: string | null | undefined): ProjectResolution {
    if (!cwd || !cwd.trim()) return { projectId: null, workspaceLabel: 'local' };
    const normalized = normalizePath(cwd);
    const cached = cache.get(normalized);
    if (cached) return cached;

    const label = basename(cwd.replace(/[\\/]+$/, '')) || 'local';

    for (const entry of maps) {
      if (normalized === entry.dir || normalized.startsWith(entry.dir + (process.platform === 'win32' ? '\\' : '/'))) {
        const out = isAuthorized(entry.projectId)
          ? { projectId: entry.projectId, workspaceLabel: label }
          : { projectId: null, workspaceLabel: label };
        cache.set(normalized, out);
        return out;
      }
    }

    let here = resolve(cwd);
    for (let depth = 0; depth < 24; depth++) {
      const candidate = join(here, '.braidwall.json');
      const info = lstatSync(candidate, { throwIfNoEntry: false });
      if (info?.isFile() && info.nlink === 1 && info.size <= 16_384) {
        try {
          const parsed = linkSchema.parse(JSON.parse(readFileSync(candidate, 'utf8')));
          if (parsed.serverUrl === targetOrigin && parsed.projectId && isAuthorized(parsed.projectId)) {
            const out = { projectId: parsed.projectId, workspaceLabel: basename(here) || label };
            cache.set(normalized, out);
            return out;
          }
        } catch {
          // Ignore malformed link files in unrelated folders.
        }
        break;
      }
      const parent = dirname(here);
      if (parent === here) break;
      here = parent;
    }

    const fallback = { projectId: null, workspaceLabel: label };
    cache.set(normalized, fallback);
    return fallback;
  };
}
