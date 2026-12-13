import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createApp } from '../src/app.ts';
import type { Identity } from '@braidwall/shared';

interface RequestOptions { method?: string; body?: unknown; headers?: Record<string, string> }

export async function fixture(options: { open?: boolean; seed?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bw-server-'));
  const adminPassword = randomBytes(24).toString('hex');
  const viewPassword = randomBytes(24).toString('hex');
  const host = '127.0.0.1';
  const server = createServer();
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local TCP listener');
  const { port } = address;
  const origin = `http://${host}:${port}`;
  const base = origin + '/api/v1';
  const { app, db, hub } = createApp({
    host, port, publicUrl: origin, dataDir: dir, open: options.open ?? false, trustProxy: false,
    adminPassword, viewPassword,
  }, options.seed);
  server.on('request', getRequestListener(app.fetch));

  function request(path: string, { method, body, headers }: RequestOptions = {}) {
    const h = new Headers(headers);
    if (body !== undefined && !h.has('Content-Type')) h.set('Content-Type', 'application/json');
    return fetch(base + path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'), headers: h,
      body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
    });
  }
  async function login(role: 'admin' | 'viewer' = 'admin'): Promise<Record<string, string>> {
    const response = await request('/auth/login', {
      headers: { Origin: origin }, body: { role, password: role === 'admin' ? adminPassword : viewPassword },
    });
    const cookie = response.headers.get('set-cookie')?.split(';')[0];
    const identity = await response.json() as Identity;
    if (!response.ok || !cookie || !identity.csrf) throw new Error(`Login failed: ${response.status}`);
    return { Cookie: cookie, Origin: origin, 'X-Braidwall-CSRF': identity.csrf };
  }
  async function close() {
    hub.close();
    const done = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await done;
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  }
  return { base, origin, adminPassword, viewPassword, db, dir, close, request, login };
}
