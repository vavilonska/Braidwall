import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { z } from 'zod';
import { maxJsonBytes } from '@braidwall/shared';
import { createHub, registerAuth } from './auth.ts';
import { rateLimiter } from './auth/rate-limit.ts';
import { cleanupRequests, registerMachineRequests } from './auth/requests.ts';
import { registerBoard } from './board.ts';
import { connect } from './connection.ts';
import { fail, RequestError, transaction, type Config, type Env } from './core.ts';
import { seed } from './seed.ts';

async function jsonBody(request: Request, limit = maxJsonBytes): Promise<Record<string, unknown>> {
  if (Number(request.headers.get('content-length')) > limit) fail(413, 'Body too large');
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'JSON body required');
  }
  const reader = request.body?.getReader();
  if (!reader) fail(400, 'JSON object required');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let size = 0;
  let body: unknown;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel();
        fail(413, 'Body too large');
      }
      text += decoder.decode(value, { stream: true });
    }
    body = JSON.parse(text + decoder.decode());
  } catch (e) {
    if (e instanceof RequestError) throw e;
    fail(400, 'Invalid UTF-8 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'JSON object required');
  return body as Record<string, unknown>;
}

export function createApp(config: Config, withSeed = false) {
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
      return c.json({ error: e.message, conflicts: e.conflicts }, e.status as 400);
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
  registerMachineRequests(api, services, jsonBody);
  api.use('*', async (c, next) => {
    const body = ['GET', 'HEAD'].includes(c.req.method) ? {} : await jsonBody(c.req.raw);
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
    registerBoard(api, services);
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
