import { isIP } from 'node:net';
import type { HttpBindings } from '@hono/node-server';
import type { Context } from 'hono';
import { fail, type Env } from '../core.ts';
import { digest } from './crypto.ts';

interface Bucket { count: number; until: number }

export type RateLimiter = (c: Context<Env>, kind: 'login' | 'tv' | 'join' | 'write_key' | 'project.create', credential: string) => void;
export function rateLimiter(trustProxy: boolean): RateLimiter {
  const buckets = new Map<string, Bucket>();
  function take(c: Context<Env>, key: string, max: number) {
    const now = Date.now();
    const previous = buckets.get(key);
    if (previous && previous.until > now) {
      if (++previous.count <= max) return;
      c.header('Retry-After', String(Math.ceil((previous.until - now) / 1000)));
      fail(429, 'Too many requests');
    }
    // Insertion order is expiration order. Do not evict live limits under pressure.
    for (const [id, bucket] of buckets) {
      if (bucket.until > now) break;
      buckets.delete(id);
    }
    if (buckets.size >= 8192) {
      c.header('Retry-After', '60');
      fail(429, 'Too many requests');
    }
    buckets.set(key, { count: 1, until: now + 60_000 });
  }
  return (c, kind, credential) => {
    if (kind === 'write_key') return take(c, `key:${credential}`, 120);
    const forwarded = trustProxy ? c.req.header('X-Forwarded-For')?.split(',').at(-1)?.trim() : undefined;
    const bindings = c.env as HttpBindings | undefined;
    const ip = forwarded && isIP(forwarded) ? forwarded : bindings?.incoming?.socket.remoteAddress ?? 'local';
    take(c, `${kind}:ip:${ip}`, 30);
    take(c, `${kind}:credential:${digest(credential)}`, 12);
  };
}
