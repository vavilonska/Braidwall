import { existsSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { z } from 'zod';
import { registerActivity } from './activity.ts';
import { createHub, registerAuth } from './auth.ts';
import { rateLimiter } from './auth/rate-limit.ts';
import { cleanupRequests, registerMachineRequests } from './auth/requests.ts';
import { registerBoard } from './board.ts';
import { jsonBody } from './body.ts';
import { registerCode, registerCodeIngress } from './code.ts';
import { indexerConfig } from './config.ts';
import { connect } from './connection.ts';
import { fail, RequestError, transaction, type Config, type Env } from './core.ts';
import { seed } from './seed.ts';

export function createApp(config: Config, withSeed = false) {
  const endpoint = indexerConfig(config.indexerUrl, config.indexerKey);
  if (endpoint) config = { ...config, ...endpoint };
  const db = connect(config.dataDir);
  let cleanup: NodeJS.Timeout | undefined;
  const hub = createHub(() => clearInterval(cleanup));
  const services = { db, hub, config, limit: rateLimiter(config.trustProxy) };
  const app = new Hono<Env>();
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Content-Security-Policy', "default-src 'self'; base-uri 'none'; object-src 'none'; form-action 'self'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:");
    await next();
  });
  app.onError((e, c) => {
    if (e instanceof RequestError) {
      return c.json({ error: e.message, conflicts: e.conflicts, reason: e.reason }, e.status as 400);
    }
    if (e instanceof z.ZodError) {
      const first = e.issues[0];
      return c.json({ error: `Invalid ${first.path.join('.') || 'request'}: ${first.code}` }, 400);
    }
    const sqlite = e as Error & { errcode?: number; code?: string };
    if (sqlite.code === 'ERR_SQLITE_ERROR' && sqlite.errcode !== undefined) {
      const primary = sqlite.errcode & 255;
      if (primary === 5 || primary === 6) {
        c.header('Retry-After', '2');
        return c.json({ error: 'Database busy; retry later' }, 503);
      }
      if (primary === 19) return c.json({ error: 'Conflicting record or reference' }, 409);
    }
    // Even a stack's second line can contain arbitrary multiline error text.
    console.error('Request failed:', typeof sqlite.errcode === 'number' ? `SQLite ${sqlite.errcode}` : 'internal error');
    return c.json({ error: 'Internal error' }, 500);
  });

  const api = new Hono<Env>();
  const manifest = 'packages/server/dist/agent-kit/SHA256SUMS';
  const kit = existsSync(manifest) && /^([a-f0-9]{64})  braidwall\.mjs$/m.exec(readFileSync(manifest, 'utf8'))?.[1];
  if (kit) api.use('/whoami', async (c, next) => {
    c.header('X-Braidwall-Agent-Kit', kit);
    await next();
  });
  registerMachineRequests(api, services, jsonBody);
  registerCodeIngress(api, services);
  api.use('*', async (c, next) => {
    const body = ['GET', 'HEAD'].includes(c.req.method) ? {} : await jsonBody(c.req.raw, c.get('bodyLimit'));
    const match = c.req.header('If-Match');
    if (match !== undefined) {
      if (!/^(?:[1-9]\d*|"[1-9]\d*")$/.test(match)) fail(400, 'Invalid If-Match');
      const version = Number(match.replaceAll('"', ''));
      if ('expectedVersion' in body && body.expectedVersion !== version) fail(400, 'Ambiguous version');
      body.expectedVersion = version;
    }
    c.set('body', body);
    await next();
  });
  try {
    registerAuth(api, services);
    registerCode(api, services);
    registerBoard(api, services);
    registerActivity(api, services);
    cleanupRequests(db, Date.now());
    cleanup = setInterval(() => {
      try {
        cleanupRequests(db, Date.now());
      } catch {
        // Expired rows remain inaccessible even if maintenance meets a busy writer.
        console.error('Enrollment cleanup failed');
      }
    }, 60_000).unref();
    if (withSeed) transaction(db, () => seed(db));
  } catch (error) {
    hub.close();
    db.close();
    throw error;
  }
  app.route('/api/v1', api);
  app.get('/agent-kit/:name', async (c, next) => {
    const name = c.req.param('name');
    if (!['braidwall.mjs', 'SKILL.md', 'SHA256SUMS'].includes(name)) return c.notFound();
    c.header('Content-Disposition', `attachment; filename="${name}"`);
    return serveStatic({ path: `packages/server/dist/agent-kit/${name}` })(c, next);
  });
  for (const path of ['/', '/tv']) app.get(path, serveStatic({ path: 'packages/web/dist/index.html' }));
  app.get('/assets/*', serveStatic({ root: 'packages/web/dist' }));
  app.notFound(c => c.json({ error: 'Not found' }, 404));
  return { app, db, hub };
}
