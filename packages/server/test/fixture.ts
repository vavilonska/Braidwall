import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { getRequestListener } from '@hono/node-server';
import { createApp } from '../src/app.ts';
import type { Identity } from '@braidwall/shared';

interface RequestOptions { method?: string; body?: unknown; headers?: Record<string, string> }

// Some Windows installations allocate ephemeral ports from 1024. Fetch
// blocks these non-privileged ports before any HTTP request reaches the app.
const blocked = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080]);

export async function listenHttp(server: Server) {
  const host = '127.0.0.1';
  for (let attempt = 0; attempt < 8; attempt++) {
    server.listen(0, host);
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a local TCP listener');
    const { port } = address;
    if (port >= 1024 && !blocked.has(port)) return { host, port, origin: `http://${host}:${port}` };
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  throw new Error('No Fetch-compatible loopback port allocated');
}

export async function fixture(options: {
  open?: boolean; seed?: boolean; trustProxy?: boolean; indexerUrl?: string; indexerKey?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bw-server-'));
  const adminPassword = randomBytes(24).toString('hex');
  const viewPassword = randomBytes(24).toString('hex');
  const server = createServer();
  const { host, port, origin } = await listenHttp(server);
  const base = origin + '/api/v1';
  const { app, db, hub } = createApp({
    host, port, publicUrl: origin, dataDir: dir, open: options.open ?? false, trustProxy: options.trustProxy ?? false,
    adminPassword, viewPassword, indexerUrl: options.indexerUrl, indexerKey: options.indexerKey,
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
  return { base, origin, adminPassword, viewPassword, db, hub, dir, close, request, login };
}
