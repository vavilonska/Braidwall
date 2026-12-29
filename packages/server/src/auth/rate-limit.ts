import { isIP } from 'node:net';
import type { HttpBindings } from '@hono/node-server';
import type { Context } from 'hono';
import { fail, type Env } from '../core.ts';
import { digest } from './crypto.ts';

interface Bucket { count: number; until: number }

export function sourceIp(c: Context<Env>, trustProxy: boolean) {
  const forwarded = trustProxy ? c.req.header('X-Forwarded-For')?.split(',').at(-1)?.trim() : undefined;
  if (forwarded) {
    const family = isIP(forwarded);
    if (family === 4) return forwarded;
    if (family === 6 && !forwarded.includes('%')) return new URL(`http://[${forwarded}]`).hostname.slice(1, -1);
  }
  return (c.env as HttpBindings | undefined)?.incoming?.socket.remoteAddress ?? 'local';
}

export function tooMany(c: Context<Env>, seconds = 60): never {
  c.header('Retry-After', String(seconds));
  fail(429, 'Too many requests');
}

export function minuteBuckets() {
  const buckets = new Map<string, Bucket>();
  return (c: Context<Env>, key: string, max: number) => {
    const now = Date.now();
    const previous = buckets.get(key);
    if (previous && previous.until > now) {
      if (++previous.count <= max) return;
      tooMany(c, Math.ceil((previous.until - now) / 1000));
    }
    // Insertion order is expiration order. Do not evict live limits under pressure.
    for (const [id, bucket] of buckets) {
      if (bucket.until > now) break;
      buckets.delete(id);
    }
    if (buckets.size >= 8192) tooMany(c);
    buckets.set(key, { count: 1, until: now + 60_000 });
  };
}

export type RateLimiter = (c: Context<Env>, kind: 'login' | 'tv' | 'join' | 'write_key' | 'project.create' | 'code' | 'activity', credential: string) => void;
export function rateLimiter(trustProxy: boolean): RateLimiter {
  const take = minuteBuckets();
  return (c, kind, credential) => {
    if (kind === 'write_key') return take(c, `key:${credential}`, 120);
    if (kind === 'code') return take(c, `code:${credential}`, 300);
    if (kind === 'activity') return take(c, `activity:${credential}`, 240);
    const ip = sourceIp(c, trustProxy);
    take(c, `${kind}:ip:${ip}`, 30);
    take(c, `${kind}:credential:${digest(credential)}`, 12);
  };
}
