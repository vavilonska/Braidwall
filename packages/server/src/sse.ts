import type { Hono } from 'hono';
import { id, type Identity } from '@braidwall/shared';
import { activityVersion } from './activity.ts';
import { fail, type Env, type Hub, type Services } from './core.ts';

const encoder = new TextEncoder();
const heartbeat = encoder.encode(': keep-alive\n\n');
const revoked = encoder.encode('event: revoked\ndata: {}\n\n');
const archived = encoder.encode('event: archived\ndata: {}\n\n');
function message(projectId: string, boardVersion: number) {
  return encoder.encode(`data: ${JSON.stringify({ projectId, boardVersion })}\n\n`);
}
function activityMessage(version: number) {
  return encoder.encode(`data: ${JSON.stringify({ activityVersion: version })}\n\n`);
}

interface Subscription {
  projectId: string | null;
  role: Identity['role'];
  sessionId?: string;
  expiresAt?: number;
  signal: AbortSignal;
  controller: ReadableStreamDefaultController<Uint8Array>;
  abort: () => void;
  timer?: NodeJS.Timeout;
}

class StreamHub implements Hub {
  private clients = new Set<Subscription>();
  private pulse?: NodeJS.Timeout;
  onClose?: () => void;
  private closed = false;
  isPublished!: (projectId: string) => boolean;

  private remove(client: Subscription) {
    if (!this.clients.delete(client)) return false;
    client.signal.removeEventListener('abort', client.abort);
    clearTimeout(client.timer);
    if (!this.clients.size) {
      clearInterval(this.pulse);
      this.pulse = undefined;
    }
    return true;
  }

  private end(client: Subscription, event?: Uint8Array) {
    if (!this.remove(client)) return;
    if (event) client.controller.enqueue(event);
    client.controller.close();
  }

  // Long-lived TV sessions exceed Node's maximum single timeout.
  private armExpiry(client: Subscription) {
    if (client.expiresAt === undefined) return;
    const left = client.expiresAt - Date.now();
    if (left <= 0) return this.end(client, revoked);
    client.timer = setTimeout(() => this.armExpiry(client), Math.min(left, 2_147_483_647)).unref();
  }

  private send(client: Subscription, data: Uint8Array) {
    if (client.expiresAt !== undefined && client.expiresAt <= Date.now()) return this.end(client, revoked);
    if (!client.controller.desiredSize) return this.end(client);
    client.controller.enqueue(data);
  }

  subscribe(options: Pick<Subscription, 'projectId' | 'role' | 'sessionId' | 'expiresAt' | 'signal'>, version: number) {
    if (this.closed) fail(503, 'Stream unavailable');
    if (this.clients.size >= 256) fail(429, 'Too many streams');
    if (options.sessionId) {
      let count = 0;
      for (const client of this.clients) {
        if (client.sessionId === options.sessionId && ++count >= 12) fail(429, 'Too many streams');
      }
    }
    let client: Subscription;
    return new ReadableStream<Uint8Array>({
      start: controller => {
        if (options.signal.aborted) return controller.close();
        client = { ...options, controller, abort: () => this.end(client) };
        this.clients.add(client);
        client.signal.addEventListener('abort', client.abort, { once: true });
        if (!this.pulse) {
          this.pulse = setInterval(() => {
            for (const active of this.clients) this.send(active, heartbeat);
          }, 25_000).unref();
        }
        this.armExpiry(client);
        if (this.clients.has(client)) {
          this.send(client, client.projectId === null ? activityMessage(version) : message(client.projectId, version));
        }
      },
      cancel: () => { this.remove(client); },
    }, { highWaterMark: 16 });
  }

  publish(projectId: string, boardVersion: number) {
    let visible: boolean | undefined;
    let data: Uint8Array | undefined;
    for (const client of this.clients) {
      if (client.projectId !== projectId) continue;
      // The management list includes archives, but the board endpoint never does.
      if (!(visible ??= this.isPublished(projectId))) this.end(client, archived);
      else this.send(client, data ??= message(projectId, boardVersion));
    }
  }

  publishActivity(version: number) {
    let data: Uint8Array | undefined;
    for (const client of this.clients) {
      if (client.projectId !== null) continue;
      this.send(client, data ??= activityMessage(version));
    }
  }

  revoke(sessionIds: string[]) {
    const revokedIds = new Set(sessionIds);
    for (const client of this.clients) {
      if (client.sessionId && revokedIds.has(client.sessionId)) this.end(client, revoked);
    }
  }

  revokeRole(role: Identity['role']) {
    for (const client of this.clients) {
      if (client.role === role) this.end(client, revoked);
    }
  }

  close() {
    this.closed = true;
    this.onClose?.();
    for (const client of this.clients) this.end(client);
  }
}

export function createHub(onClose?: () => void): Hub {
  const hub = new StreamHub();
  hub.onClose = onClose;
  return hub;
}

export function registerStream(app: Hono<Env>, { db, hub }: Services) {
  if (!(hub instanceof StreamHub)) throw new TypeError('Expected a Braidwall stream hub');
  hub.isPublished = projectId => Boolean(db.prepare('SELECT 1 FROM projects WHERE id=? AND archived=0').get(projectId));
  app.get('/stream', c => {
    const { role, projects, sessionId } = c.get('principal');
    if (role === 'actor' || role === 'write_key') fail(403, 'Browser session required');
    const query = new URL(c.req.url).searchParams;
    if (query.size !== 1) fail(400, 'Expected only projectId');
    const projectId = id.parse(query.get('projectId'));
    if (projects && !projects.includes(projectId)) fail(403, 'Project out of scope');
    const row = db.prepare('SELECT board_version, archived FROM projects WHERE id=?').get(projectId);
    if (!row || row.archived) fail(404, 'Project not found');
    if (c.req.method === 'HEAD') return c.body(null);
    const expiresAt = sessionId ? Number(db.prepare('SELECT expires_at FROM sessions WHERE id=?').get(sessionId)?.expires_at) : undefined;
    if (sessionId && !expiresAt) fail(401, 'Authentication failed');
    const stream = hub.subscribe({ projectId, role, sessionId, expiresAt, signal: c.req.raw.signal }, Number(row.board_version));
    return c.body(stream, 200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no', 'Content-Encoding': 'identity',
    });
  });
  app.get('/activity/stream', c => {
    const { role, sessionId } = c.get('principal');
    if (role === 'actor' || role === 'write_key') fail(403, 'Browser session required');
    const query = new URL(c.req.url).searchParams;
    if (query.size !== 0) fail(400, 'Unexpected query parameters');
    if (c.req.method === 'HEAD') return c.body(null);
    const expiresAt = sessionId ? Number(db.prepare('SELECT expires_at FROM sessions WHERE id=?').get(sessionId)?.expires_at) : undefined;
    if (sessionId && !expiresAt) fail(401, 'Authentication failed');
    const stream = hub.subscribe({ projectId: null, role, sessionId, expiresAt, signal: c.req.raw.signal }, activityVersion(db));
    return c.body(stream, 200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no', 'Content-Encoding': 'identity',
    });
  });
}
