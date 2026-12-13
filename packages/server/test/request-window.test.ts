import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApp } from '../src/app.ts';
import { configuration } from '../src/config.ts';
import { connect } from '../src/connection.ts';
import { fixture } from './fixture.ts';

const root = '/auth/requests';
const adminPath = '/admin/requests';
const windowPath = '/admin/request-window';
const valid = { slug: 'new-agent', name: 'Editor', supportsAllProjects: true };
const ip = (value: string) => ({ 'X-Forwarded-For': value });
type WindowState = { mode: string; version: number; untilMs: number | null };
type Ticket = { requestId: string; pollSecret: string; claimSecret: string; code: string; serverTime: number; expiresAt: number };

async function site(t: TestContext, trustProxy = true) {
  const f = await fixture({ open: true, trustProxy });
  t.after(f.close);
  const admin = await f.login();
  const patch = (body: object, headers = admin) => f.request(windowPath, { method: 'PATCH', body, headers });
  async function change(body: object) {
    const response = await patch(body);
    assert.equal(response.status, 200);
    return await response.json() as WindowState;
  }
  async function queue() {
    const response = await f.request(adminPath, { headers: admin });
    assert.equal(response.status, 200);
    return await response.json() as { window: WindowState; requests: { requestId: string; sourceIp: string; code: string }[] };
  }
  const submit = (source: string) => f.request(root, { body: valid, headers: ip(source) });
  async function approve({ requestId, code }: Ticket) {
    const response = await f.request(`${adminPath}/${requestId}/approve`, { headers: admin, body: {
      expectedVersion: 1, code, projects: [], canCreateProjects: false, allProjects: true,
    } });
    assert.equal(response.status, 200);
  }
  return { ...f, admin, patch, change, queue, submit, approve };
}

async function limited(response: Response) {
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('Retry-After')) > 0);
  assert.deepEqual(await response.json(), { error: 'Too many requests' });
}

test('closed by default even on open boards; window CAS, canonical deadlines and restart do not renew a window', async t => {
  const f = await site(t);
  const initial = { mode: 'closed', version: 1, untilMs: null };
  assert.deepEqual((await f.queue()).window, initial);
  assert.equal((await f.submit('192.0.2.1')).status, 403);
  const now = Date.now();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  for (const input of [
    { mode: 'timed' }, { mode: 'timed', minutes: 1 }, { mode: 'timed', minutes: 60 }, { mode: 'timed', minutes: '10' },
    { mode: 'open', untilMs: now }, { mode: 'closed', minutes: 10 }, { mode: 'open', extra: true }, { mode: 'public' },
  ]) assert.equal((await f.patch({ ...input, expectedVersion: 1 })).status, 400);
  assert.equal((await f.patch({ mode: 'open' })).status, 400);
  assert.equal((await f.patch({ mode: 'open', expectedVersion: 1 }, { ...f.admin, 'If-Match': '"2"' })).status, 400);
  assert.deepEqual((await f.queue()).window, initial);
  assert.deepEqual(await f.change({ mode: 'closed', expectedVersion: 1 }), { ...initial, version: 2 });
  const race = await Promise.all(['open', 'closed'].map(mode => f.patch({ mode, expectedVersion: 2 })));
  assert.deepEqual(race.map(r => r.status).sort(), [200, 409]);
  const permanent = await f.patch({ mode: 'open' }, { ...f.admin, 'If-Match': '"3"' });
  const open = { mode: 'open', version: 4, untilMs: null };
  assert.deepEqual(await permanent.json(), open);
  async function restarted() {
    const { app, db, hub } = createApp(configuration({ BRAIDWALL_PUBLIC_URL: f.origin, BRAIDWALL_DATA_DIR: f.dir }));
    try {
      const response = await app.request('/api/v1' + adminPath, { headers: f.admin });
      assert.equal(response.status, 200);
      return (await response.json() as { window: WindowState }).window;
    } finally { hub.close(); db.close(); }
  }
  assert.deepEqual(await restarted(), open);
  const timed = await f.change({ expectedVersion: 4, mode: 'timed', minutes: 30 });
  assert.deepEqual(timed, { mode: 'timed', version: 5, untilMs: now + 1_800_000 });
  clock = timed.untilMs! - 1;
  assert.deepEqual(await restarted(), timed);
  const ticket = await (await f.submit('192.0.2.2')).json() as Ticket;
  assert.equal(ticket.expiresAt, clock + 600_000);
  clock++;
  assert.deepEqual((await f.queue()).window, { ...initial, version: 5 });
  assert.equal((await f.submit('192.0.2.2')).status, 403);
  assert.deepEqual(await restarted(), { ...initial, version: 5 });
  await f.approve(ticket);
  const ten = await f.change({ expectedVersion: 5, mode: 'timed', minutes: 10 });
  assert.deepEqual(ten, { mode: 'timed', version: 6, untilMs: clock + 600_000 });
  const [closed, submitted] = await Promise.all([f.change({ expectedVersion: 6, mode: 'closed' }), f.submit('192.0.2.3')]);
  assert.deepEqual(closed, { ...initial, version: 7 });
  assert.ok([201, 403].includes(submitted.status));
  assert.equal((await f.queue()).requests.length, submitted.ok ? 2 : 1);
  assert.equal((await f.submit('192.0.2.3')).status, 403);
  assert.equal((await f.request(root + '/claim', { body: { requestId: ticket.requestId, claimSecret: ticket.claimSecret } })).status, 200);
});

test('20 live slots including approved, concurrent admission, process restart, busy writer and hard expiry', async t => {
  const f = await site(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  await f.change({ expectedVersion: 1, mode: 'open' });
  const first = await (await f.submit('192.0.2.1')).json() as Ticket;
  clock += 100_000;
  await f.approve(first);
  const attempts = await Promise.all(Array.from({ length: 20 }, (_, i) => f.submit(`192.0.2.${i + 2}`)));
  assert.equal(attempts.filter(r => r.status === 201).length, 19);
  await limited(attempts.find(r => !r.ok)!);
  const { requests } = await f.queue();
  assert.equal(requests.length, 20);
  assert.equal(new Set(requests.map(r => r.code)).size, 20);
  const restart = createApp(configuration({ BRAIDWALL_DATA_DIR: f.dir }));
  try {
    await limited(await restart.app.request('/api/v1' + root, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(valid),
    }));
  } finally { restart.hub.close(); restart.db.close(); }
  const other = connect(f.dir);
  f.db.exec('PRAGMA busy_timeout=5');
  try {
    other.exec('BEGIN IMMEDIATE');
    const busy = await f.submit('192.0.2.50');
    assert.equal(busy.status, 503);
    assert.ok(Number(busy.headers.get('Retry-After')) > 0);
  } finally { other.close(); }
  clock = first.expiresAt - 1;
  await limited(await f.submit('192.0.2.51'));
  clock++;
  assert.equal((await f.submit('192.0.2.51')).status, 201);
  const next = await f.queue();
  assert.equal(next.requests.length, 20);
  assert.ok(next.requests.every(r => r.requestId !== first.requestId));
  assert.equal(f.db.prepare("SELECT count(*) n FROM actors WHERE origin='actor'").get()!.n, 0);
});

test('machine routes reject browser and mixed headers, URLs, methods, wrong media and streamed overflow before generic parsing', async t => {
  const f = await site(t);
  await f.change({ expectedVersion: 1, mode: 'open' });
  let source = 0;
  for (const suffix of ['', '/status', '/claim']) {
    const path = root + suffix;
    for (const headers of [
      { Origin: f.origin }, { Origin: 'null' }, { Origin: 'https://other.invalid' }, { Origin: '' },
      { Cookie: 'other=1' }, { Cookie: '' }, { Authorization: '' }, { 'X-Braidwall-CSRF': '' },
      { 'X-Braidwall-Actor': 'one' }, { 'Content-Type': 'text/plain' },
    ] as Record<string, string>[]) {
      const r = await f.request(path, { headers: { ...ip(`192.0.2.${++source}`), ...headers }, body: valid });
      assert.equal(r.status, headers['Content-Type'] ? 415 : 400);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    }
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT']) {
      const r = await f.request(path, { method, headers: ip(`192.0.2.${++source}`) });
      assert.equal(r.status, 405);
      assert.equal(r.headers.get('access-control-allow-origin'), null);
    }
    assert.equal((await f.request(path + '?check=1', { headers: ip(`192.0.2.${++source}`), body: valid })).status, 400);
    const raw = JSON.stringify(valid).padEnd(4096);
    for (const size of [4096, 4097]) {
      const bytes = Buffer.from(raw.padEnd(size));
      const body = new ReadableStream({ start(ctrl) {
        ctrl.enqueue(bytes.subarray(0, 2048)); ctrl.enqueue(bytes.subarray(2048)); ctrl.close();
      } });
      const r = await fetch(f.base + path, { method: 'POST', body, duplex: 'half',
        headers: { 'Content-Type': 'application/json', ...ip(`192.0.2.${++source}`) } } as RequestInit);
      assert.equal(r.status, size > 4096 ? 413 : suffix ? 400 : 201);
    }
    const declared = await fetch(f.base + path, { method: 'POST', body: raw + ' ',
      headers: { 'Content-Type': 'application/json', ...ip(`192.0.2.${++source}`) } });
    assert.equal(declared.status, 413);
  }
  assert.equal((await f.queue()).requests.length, 1);
});

test('source trust boundary, per-IP charging even for bad submissions, and normal 5s polling', async t => {
  const f = await site(t, false);
  const g = await site(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  for (const s of [f, g]) await s.change({ mode: 'open', expectedVersion: 1 });
  const one = await (await f.submit('192.0.2.1')).json() as Ticket;
  assert.equal((await f.queue()).requests[0].sourceIp, '127.0.0.1');
  for (let i = 2; i <= 3; i++) assert.equal((await f.request(root, { headers: ip(`192.0.2.${i}`), body: {} })).status, 400);
  await limited(await f.request(root, { headers: { ...ip('192.0.2.4'), 'Content-Type': 'text/plain' }, body: valid }));
  await g.submit('198.51.100.1, 192.0.2.2');
  await g.submit('192.0.2.3, invalid');
  await g.submit('2001:0db8::01');
  assert.deepEqual((await g.queue()).requests.map(r => r.sourceIp), ['192.0.2.2', '127.0.0.1', '2001:db8::1']);
  const body = { requestId: one.requestId, pollSecret: one.pollSecret };
  for (let i = 0; i < 24; i++) {
    clock += 5000;
    assert.deepEqual(await (await f.request(root + '/status', { body })).json(), { status: 'pending' });
  }
  assert.equal((await f.submit('192.0.2.4')).status, 201);
});

test('unknown requests consume independent ID and source budgets, full live buckets never evict or consume legacy slots', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-budget-'));
  const publicUrl = 'https://wall.invalid:16666';
  const { app, db, hub } = createApp(configuration({ BRAIDWALL_TRUST_PROXY: 'true', BRAIDWALL_DATA_DIR: dir, BRAIDWALL_PUBLIC_URL: publicUrl }));
  t.after(() => { hub.close(); db.close(); rmSync(dir, { recursive: true }); });
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const path = '/api/v1' + root;
  const id = randomUUID();
  for (const [name, key, ipMax, idMax] of [['status', 'pollSecret', 300, 18], ['claim', 'claimSecret', 30, 5]] as const) {
    const send = (ipAddress: string, requestId: string) => app.request(path + '/' + name, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...ip(ipAddress) }, body: JSON.stringify({ requestId, [key]: 'invalid' }),
    });
    for (let i = 0; i < idMax; i++) assert.equal((await send(`192.0.2.${i}`, id)).status, 401);
    await limited(await send('192.0.2.100', id));
    for (let i = 1; i < ipMax; i++) assert.equal((await send('192.0.2.100', randomUUID())).status, 401);
    await limited(await send('192.0.2.100', randomUUID()));
    assert.equal((await send('192.0.2.101', randomUUID())).status, 401);
  }
  const invalid = (source: number) => app.request(path, { headers: ip(`2001:db8::${source.toString(16)}`) });
  for (let i = 0; i < 8192; i++) assert.equal((await invalid(i)).status, 405);
  await limited(await invalid(8192));
  for (let i = 0; i < 2; i++) assert.equal((await invalid(0)).status, 405);
  await limited(await invalid(0));
  const enroll = (origin: string) => app.request('/api/v1/auth/enroll', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ ...valid, token: 'invalid' }) });
  assert.equal((await enroll(publicUrl)).status, 401);
  assert.equal((await enroll('https://wall.invalid')).status, 403);
  clock += 60_000;
  assert.equal((await invalid(8192)).status, 405);
});
