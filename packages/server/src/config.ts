import { resolve } from 'node:path';
import { z } from 'zod';
import type { Config } from './core.ts';

function internalHost(host: string) {
  // Permit loopback, RFC1918, ULA and single-label service discovery (Compose).
  return host === '[::1]' || /^\[f[cd][a-f0-9]{2}:/.test(host) ||
    /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)\d[\d.]*$/.test(host) ||
    /^[a-z0-9][a-z0-9-]*$/.test(host) || host.endsWith('.internal');
}

export function indexerConfig(indexerUrl?: string, indexerKey?: string) {
  if (!indexerUrl && !indexerKey) return;
  if (!indexerKey || !/^[\x21-\x7e]{32,256}$/.test(indexerKey)) {
    throw new Error('BRAIDWALL_INDEXER_KEY must contain 32–256 printable non-space characters');
  }
  const url = indexerUrl && URL.parse(indexerUrl);
  if (!url || url.username || url.password || url.href.includes('?') || url.href.includes('#') ||
      !(url.protocol === 'https:' || (url.protocol === 'http:' && internalHost(url.hostname)))) {
    throw new Error('BRAIDWALL_INDEXER_URL must be a trusted internal HTTP or HTTPS endpoint');
  }
  return { indexerUrl: url.href.replace(/\/+$/, ''), indexerKey };
}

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
    ...indexerConfig(env.BRAIDWALL_INDEXER_URL, env.BRAIDWALL_INDEXER_KEY),
  };
}
