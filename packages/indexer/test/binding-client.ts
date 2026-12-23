import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { IndexerConfig } from '../src/config.ts';
import { createIndexer } from '../src/service.ts';

export function startIndexer(config: IndexerConfig, root: string) {
  const key = randomBytes(32).toString('hex');
  const { app, close, whenIdle } = createIndexer(config, root, key);
  const headers = { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  async function post<T = unknown>(action: string, input: object = {}, options: {
    expected?: number; actorId?: string; repositoryId?: string; projectId?: string; source?: boolean;
  } = {}) {
    const { expected = 200, actorId = 'operator', repositoryId, projectId = 'demo', source = true } = options;
    const route = action === 'settings' || action === 'ssh' ? `/${action}` : `/projects/${projectId}/${action}`;
    const res = await app.request(route, { method: 'POST', headers,
      body: JSON.stringify({ actorId, repositoryId, source, input }) });
    assert.equal(res.status, expected, `${action} returned ${res.status}`);
    return await res.json() as T;
  }
  return { app, close, whenIdle, post, headers };
}
