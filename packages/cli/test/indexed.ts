import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { getRequestListener } from '@hono/node-server';
import type { Project } from '@braidwall/shared';
import { createIndexer } from '../../indexer/src/service.ts';
import { fixture, listenHttp } from '../../server/test/fixture.ts';
import { consumer } from './consumer.ts';

export async function indexed(t: TestContext) {
  const internal = createServer();
  const indexerKey = randomBytes(32).toString('hex');
  const { origin: indexerUrl } = await listenHttp(internal);
  const f = await fixture({ indexerUrl, indexerKey });
  const adminHeaders = await f.login();
  async function admin<T>(path: string, body?: object, method?: string) {
    const res = await f.request(path, { method, body, headers: adminHeaders });
    assert.ok(res.ok, `${path}: ${res.status}`);
    return await res.json() as T;
  }
  const project = await admin<Project>('/projects', {slug:'project', name:'Notes'});
  const base = `/projects/${project.id}`;
  const indexer = createIndexer({ repositories: [{ projectId: project.id, repositoryId:'notes', repository:'Notes', provider:'local' }],
    pollSeconds:300, workspaceTtlSeconds:3600 }, join(f.dir, 'index'), indexerKey);
  internal.on('request', getRequestListener(indexer.app.fetch));
  t.after(async () => {
    const done = once(internal, 'close');
    internal.close(); internal.closeAllConnections();
    await done;
    await indexer.close();
    await f.close();
  });
  return { f, admin, adminHeaders, project, base, cli: consumer(t), whenIdle: indexer.whenIdle };
}
