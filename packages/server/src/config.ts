import { resolve } from 'node:path';
import { z } from 'zod';
import type { Config } from './core.ts';

export function configuration(env: NodeJS.ProcessEnv): Config {
  const port = z.coerce.number().int().min(1).max(65535).parse(env.PORT ?? 8787);
  const host = env.HOST || '127.0.0.1';
  const url = new URL(env.BRAIDWALL_PUBLIC_URL || 'http://127.0.0.1:' + port);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('BRAIDWALL_PUBLIC_URL must be a site origin');
  }
  const mode = z.enum(['protected', 'open']).parse(env.BRAIDWALL_AUTH_MODE || 'protected');
  const proxy = z.enum(['true', 'false']).parse(env.BRAIDWALL_TRUST_PROXY || 'false');
  return {
    host, port, open: mode === 'open', trustProxy: proxy === 'true', publicUrl: url.origin,
    dataDir: resolve(env.BRAIDWALL_DATA_DIR || 'data'),
    adminPassword: env.BRAIDWALL_ADMIN_PASSWORD || undefined,
    viewPassword: env.BRAIDWALL_VIEW_PASSWORD || undefined,
  };
}
