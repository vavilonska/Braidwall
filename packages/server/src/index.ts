import { serve } from '@hono/node-server';
import { configuration } from './config.ts';
import { createApp } from './app.ts';

if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Node.js 24 or newer required');
const config = configuration(process.env);
const seedOnly = process.argv.includes('--seed');
const { app, db, hub } = createApp(config, seedOnly || process.env.BRAIDWALL_SEED === 'true');
if (seedOnly) {
  hub.close();
  db.close();
  console.info('Demo projects initialized');
} else {
  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, () => {
    console.info('Braidwall listening on %s:%d', config.host, config.port);
  });
  const stop = () => {
    hub.close();
    server.close(() => db.close());
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
