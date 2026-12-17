'use strict';
const config = require('./src/config');
const logger = require('./src/lib/logger');
const { createApp } = require('./src/app');
const { pool } = require('./src/db/pool');
const notify = require('./src/lib/notify');

async function start() {
  if (process.env.MIGRATE_ON_START === 'true') {
    const { migrate } = require('./src/db/migrate');
    const { seed } = require('./src/db/seed');
    await migrate();
    await seed();
  }
  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info('server listening', { port: config.port, env: config.env, baseUrl: config.baseUrl || '(not set)', storage: config.storage.driver, email: config.emailProvider() || 'not configured', stripe: config.stripeConfigured() });
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const shutdown = (signal) => {
    logger.info('shutting down', { signal });
    server.close(async () => {
      await notify.flush().catch(() => {});
      await pool.end().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 15000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (err) => logger.error('unhandled rejection', { err }));

start().catch((err) => {
  logger.error('failed to start', { err });
  process.exit(1);
});
