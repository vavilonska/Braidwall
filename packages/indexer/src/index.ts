import { serve } from '@hono/node-server';
import { loadConfig } from './config.ts';
import { createIndexer } from './service.ts';

const { BRAIDWALL_INDEXER_KEY, BRAIDWALL_CODE_CONFIG, BRAIDWALL_CODE_DIR } = process.env;
const hostname = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || '8788');
if (!BRAIDWALL_INDEXER_KEY || !BRAIDWALL_CODE_CONFIG || !BRAIDWALL_CODE_DIR) {
  throw new Error('Set BRAIDWALL_INDEXER_KEY, BRAIDWALL_CODE_CONFIG and BRAIDWALL_CODE_DIR');
}
process.umask(0o077);
try {
  const indexer = createIndexer(loadConfig(BRAIDWALL_CODE_CONFIG), BRAIDWALL_CODE_DIR, BRAIDWALL_INDEXER_KEY);
  const server = serve({ fetch: indexer.app.fetch, hostname, port }, () => console.log(`Braidwall indexer listening on ${port}`));
  const close = () => server.close(() => { void indexer.close(); });
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
} catch {
  // A parser or a Git client may embed private paths and remote URLs in errors.
  console.error('Cannot start the indexer. Check repository bindings, permissions and index storage.');
  process.exitCode = 1;
}
