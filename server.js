'use strict';
const config = require('./src/config');
const logger = require('./src/lib/logger');
const { createApp } = require('./src/app');
const { pool } = require('./src/db/pool');
const notify = require('./src/lib/notify');
const worker = require('./src/lib/worker');

async function start() {
  // Migrations normally run in Railway's pre-deploy step. If that step was skipped or the
  // database is behind the code (e.g. a new feature's tables are missing), apply the pending
  // migrations here. Each runs once, in a transaction, under an advisory lock, so this is safe
  // with several replicas. A failed migration stops startup, so the previous deploy stays live.
  const { migrate, pending } = require('./src/db/migrate');
  const todo = process.env.MIGRATE_ON_START === 'true' ? ['(forced)'] : await pending();
  if (todo.length) {
    logger.info('applying database migrations at startup', { pending: todo });
    const { seed } = require('./src/db/seed');
    await migrate();
    await seed();
  }
  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info('server listening', { port: config.port, env: config.env, baseUrl: config.baseUrl || '(not set)', storage: config.storage.driver, email: config.emailProvider() || 'not configured', stripe: config.stripeConfigured() });
  });
  worker.start();
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const shutdown = (signal) => {
    logger.info('shutting down', { signal });
    server.close(async () => {
      await worker.stop().catch(() => {}); // let an in-flight send finish so it is recorded as sent
      await notify.flush().catch(() => {});
      await pool.end().catch(() => {});
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 25000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('unhandledRejection', (err) => logger.error('unhandled rejection', { err }));

start().catch((err) => {
  logger.error('failed to start', { err });
  process.exit(1);
});
