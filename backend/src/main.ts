import { ConfigurationError, readConfig } from './config.js';
import { createSafeLog } from './infrastructure/safe-log.js';
import { createApp } from './http/app.js';
import { createHttpServer } from './http/server.js';
import { StartupCoordinator } from './shared/application/startup.js';

const log = createSafeLog((line) => process.stderr.write(`${line}\n`));

try {
  const config = readConfig(process.env);
  const startup = new StartupCoordinator();
  const server = createHttpServer(createApp({
    config,
    isReady: () => startup.isReady(),
    reportInternalError: () => log('INTERNAL_ERROR'),
  }));
  // Intentionally no initialize(): real schema checks/retention cleanup are next.
  // DATABASE_URL is neither read nor connected here. Readiness stays false.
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
    server.close(() => {
      clearTimeout(deadline);
      log('SERVER_STOPPED');
    });
  };
  server.on('error', () => {
    log('INTERNAL_ERROR');
    process.exitCode = 1;
    stop();
  });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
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
