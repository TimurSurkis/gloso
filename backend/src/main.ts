import { ConfigurationError, readConfig } from './config.js';
import { Client } from 'pg';
import { createSafeLog } from './infrastructure/safe-log.js';
import { createApp } from './http/app.js';
import { createHttpServer } from './http/server.js';
import { StartupCoordinator } from './shared/application/startup.js';
import { databaseStartupChecks } from './infrastructure/database/startup-checks.js';
import { readLocalDatabaseConfig } from './infrastructure/database/local-config.js';

const log = createSafeLog((line) => process.stderr.write(`${line}\n`));

try {
  const config = readConfig(process.env);
  const databaseConfig = readLocalDatabaseConfig(process.env);
  // Dedicated process only: pg otherwise consults PG* for omitted/falsy fields.
  if (databaseConfig !== undefined) {
    for (const key of Object.keys(process.env)) if (key.startsWith('PG')) delete process.env[key];
  }
  const database = databaseConfig === undefined ? undefined : new Client(databaseConfig);
  const startup = new StartupCoordinator();
  const server = createHttpServer(createApp({
    config,
    isReady: () => startup.isReady(),
    reportInternalError: () => log('INTERNAL_ERROR'),
  }));
  // DB preparation is real and opt-in. Full initialize()/READY still requires
  // key configuration checks; no dummy success is supplied for missing crypto.
  // Ordinary DATABASE_URL is never read. Migrations are never run at startup.
  server.listen(config.port, config.host, () => log('SERVER_STARTED'));

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    startup.stop();
    const deadline = setTimeout(() => {
      server.closeAllConnections();
    }, 5_000);
    deadline.unref();
    const closingDatabase = database?.end().catch(() => { log('DATABASE_UNAVAILABLE'); process.exitCode = 1; });
    server.close(() => {
      void Promise.resolve(closingDatabase).finally(() => {
        clearTimeout(deadline);
        log('SERVER_STOPPED');
      });
    });
  };
  server.on('error', () => {
    log('INTERNAL_ERROR');
    process.exitCode = 1;
    stop();
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (database !== undefined) {
    database.on('error', () => { log('DATABASE_UNAVAILABLE'); process.exitCode = 1; stop(); });
    void database.connect().then(() => startup.prepareDatabase(databaseStartupChecks(database))).then(() => {
      if (startup.isDatabasePrepared()) log('DATABASE_PREPARED');
    }).catch(() => {
      if (stopping) return;
      log('STARTUP_FAILED'); process.exitCode = 1; stop();
    });
  }
  process.on('unhandledRejection', () => {
    log('INTERNAL_ERROR');
    process.exitCode = 1;
    stop();
  });
  process.on('uncaughtException', () => {
    log('INTERNAL_ERROR');
    process.exitCode = 1;
    stop();
  });
} catch (error: unknown) {
  log(error instanceof ConfigurationError ? error.code : 'INTERNAL_ERROR');
  process.exitCode = 1;
}
