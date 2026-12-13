import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { Options } from '../client.ts';
import { enrollProfile } from '../config-store.ts';
import { enrollmentResult, prepareEnrollment } from './enroll.ts';

const pollInterval = 5_000;
const secret = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const ticket = z.strictObject({
  requestId: z.uuidv4(), code: z.string().regex(/^BW-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/),
  serverTime: z.int().nonnegative(), expiresAt: z.int().positive(), pollSecret: secret, claimSecret: secret,
}).refine(t => t.pollSecret !== t.claimSecret && t.expiresAt > t.serverTime && t.expiresAt - t.serverTime <= 600_000);
const status = z.strictObject({ status: z.enum(['pending', 'approved', 'rejected', 'expired']) });

// Only local, fixed diagnostics cross this boundary. Never decode an error body or print a status text.
class RequestError extends Error {}

function remaining(deadline: number) {
  const ms = Math.ceil(deadline - performance.now());
  if (ms <= 0) throw new RequestError('Request expired.');
  return ms;
}

async function post(url: string, body: object, signal: AbortSignal, deadline = Infinity) {
  signal.throwIfAborted();
  const response = await fetch(url, {
    method: 'POST', credentials: 'omit', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(20_000, remaining(deadline)))]),
  });
  if (response.redirected || response.url !== url) throw new RequestError('Unexpected response origin.');
  return response;
}

async function readResult(response: Response, expected: number) {
  if (response.status !== expected || !response.body) {
    await response.body?.cancel();
    if (response.status === 403) throw new RequestError('Request window closed. Ask the administrator to open it.');
    if (response.status === 429 || response.status === 503) throw new RequestError('Service busy or rate limited. Try later.');
    if (response.status === 401) throw new RequestError('Request expired or unavailable.');
    throw new RequestError('The server did not accept this request.');
  }
  // Even the largest finite grant (512 IDs) fits. Bound the decoded stream, not just Content-Length.
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0, text = '';
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) return JSON.parse(text + decoder.decode()) as unknown;
    bytes += chunk.value.length;
    if (bytes > 128 * 1024) {
      await reader.cancel();
      throw new RequestError('Invalid response size.');
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

function retryDelay(headers: Headers) {
  const value = headers.get('Retry-After');
  if (!value) return pollInterval;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return delay > pollInterval ? delay : pollInterval;
}

async function waitForApproval(url: string, requestId: string, pollSecret: string, deadline: number, signal: AbortSignal) {
  let delay = pollInterval;
  for (;;) {
    const ttl = remaining(deadline);
    await sleep(Math.min(delay, ttl), undefined, { signal });
    if (delay >= ttl) throw new RequestError('Request expired.');
    const response = await post(url, { requestId, pollSecret }, signal, deadline);
    if (response.status === 429 || response.status === 503) {
      delay = retryDelay(response.headers);
      await response.body?.cancel();
      continue;
    }
    const state = status.parse(await readResult(response, 200));
    if (state.status === 'approved') return;
    if (state.status === 'expired') throw new RequestError('Request expired.');
    if (state.status === 'rejected') throw new RequestError('Request rejected.');
    delay = retryDelay(response.headers);
  }
}

export async function request(opts: Options, input: unknown) {
  if (opts.project !== undefined || opts.idempotencyKey !== undefined ||
      Object.keys(process.env).some(key => /^BRAIDWALL_(?:.*(?:TOKEN|PASSWORD|SECRET)|PROFILE|ACTOR|URL|COOKIE|CSRF)$/i.test(key))) {
    throw new Error('Use request with an explicit site and profile only. Remove other credentials and project options.');
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const { signal } = controller;
  process.on('SIGINT', cancel);
  let claiming = false;
  try {
    // Repository discovery and profile inspection can raise OS errors containing private paths.
    const target = prepareEnrollment(opts, input);
    const site = new URL(target.serverUrl);
    if (site.protocol !== 'https:' && !/^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(site.hostname)) {
      throw new RequestError('Use HTTPS outside the local loopback interface.');
    }
    // Don't submit a pasted 32-byte proof as a public display name. This is
    // local to new requests, never a length restriction on stored identities.
    const name = target.fields.name;
    if (name.length === 43 && Buffer.from(name, 'base64url').toString('base64url') === name) {
      throw new RequestError('Use a display name, not a credential.');
    }
    const url = `${target.serverUrl}/api/v1/auth/requests`;
    // Count transit time against the server's remaining TTL without relying on synchronized clocks.
    const start = performance.now();
    const response = await post(url, { ...target.fields, supportsAllProjects: true }, signal);
    const { serverTime, expiresAt, requestId, code, pollSecret, claimSecret } = ticket.parse(await readResult(response, 201));
    const deadline = start + (expiresAt - serverTime);
    console.error(`${target.serverUrl} requestId=${requestId} code=${code} — Ask the administrator to verify this code. Keep this process running.`);
    await waitForApproval(`${url}/status`, requestId, pollSecret, deadline, signal);
    signal.throwIfAborted();
    remaining(deadline);
    return await enrollProfile(target.name, async () => {
      // ACL preparation can consume the last seconds of the TTL. Never retry under this lock.
      remaining(deadline);
      claiming = true;
      const claim = await post(`${url}/claim`, { requestId, claimSecret }, signal, deadline);
      return enrollmentResult(target, await readResult(claim, 200), [pollSecret, claimSecret], requestId);
    });
  } catch (error) {
    if (claiming) throw new Error('Claim or profile save unconfirmed. Do not retry. Check the profile and whoami; ask the site administrator to verify the full requestId.');
    if (signal.aborted) throw new Error('Request cancelled.');
    if (error instanceof RequestError) throw error;
    throw new Error('Request failed before claiming. Check the trusted site and local profile.');
  } finally {
    process.off('SIGINT', cancel);
  }
}
