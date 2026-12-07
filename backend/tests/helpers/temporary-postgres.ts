import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Client, Pool } from 'pg';

const execute = promisify(execFile);
export const temporaryPostgresPort = 55487; // Private Unix socket directory; never listens on TCP.

export interface TemporaryDatabase {
  readonly databaseName: string;
  readonly socketDirectory: string;
  connect(): Promise<Client>;
  createPool(): Pool;
  stop(): Promise<void>;
}

/** Always creates its own cluster/database. No connection URL can be supplied. */
export async function withTemporaryPostgres<T>(run: (database: TemporaryDatabase) => Promise<T>): Promise<T> {
  const bin = process.env.GLOSO_TEST_PG_BIN ?? '/usr/lib/postgresql/16/bin';
  const directory = await mkdtemp(join(process.env.GLOSO_TEST_TMPDIR ?? tmpdir(), 'gloso-tests-'));
  await chmod(directory, 0o700);
  const data = join(directory, 'data');
  const socketDirectory = join(directory, 'socket');
  const databaseName = `gloso_test_${randomUUID().replaceAll('-', '')}`;
  const port = temporaryPostgresPort;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '',
    LANG: 'C.UTF-8',
    ...(process.env.HOME === undefined ? {} : { HOME: process.env.HOME }),
  };
  const clients: Client[] = [];
  const pools: Pool[] = [];
  let server: ChildProcess | undefined;
  let stopping: Promise<void> | undefined;
  function stopServer(signal: 'SIGTERM' | 'SIGINT') {
    if (stopping) return stopping;
    const process = server;
    if (!process || process.exitCode !== null || process.signalCode !== null || process.pid === undefined) return Promise.resolve();
    const exited = once(process, 'exit');
    process.kill(signal);
    const force = setTimeout(() => { process.kill('SIGKILL'); }, 5_000);
    force.unref();
    stopping = exited.then(() => undefined).finally(() => clearTimeout(force));
    return stopping;
  }
  try {
    await mkdir(socketDirectory, { mode: 0o700 });
    await execute(join(bin, 'initdb'), ['-D', data, '-U', 'gloso_test', '--auth-local=trust', '--auth-host=reject', '--no-locale', '--encoding=UTF8'], { env });
    server = spawn(join(bin, 'postgres'), ['-D', data, '-k', socketDirectory, '-p', String(port), '-c', 'listen_addresses=', '-c', 'unix_socket_permissions=0700', '-c', 'fsync=off'], { env, stdio: 'ignore' });
    let failedToStart = false;
    server.on('error', () => { failedToStart = true; });
    let ready = false;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (failedToStart || server.exitCode !== null || server.signalCode !== null) throw new Error('TEST_DATABASE_START_FAILED');
      try {
        await execute(join(bin, 'pg_isready'), ['-q', '-h', socketDirectory, '-p', String(port), '-U', 'gloso_test', '-d', 'postgres'], { env });
        ready = true;
        break;
      } catch {
        await delay(25);
      }
    }
    if (!ready) throw new Error('TEST_DATABASE_START_FAILED');
    const config = (database: string) => ({
      host: socketDirectory, port, user: 'gloso_test', password: '', database,
      ssl: false, application_name: 'gloso_isolated_tests', connectionTimeoutMillis: 2_000,
      statement_timeout: 5_000,
    });
    const connection = (database: string) => new Client(config(database));
    const admin = connection('postgres');
    clients.push(admin);
    await admin.connect();
    // Identifier is server-generated ASCII UUID, never user/environment text.
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    await admin.end();
    clients.pop();
    return await run({
      databaseName,
      socketDirectory,
      stop: () => stopServer('SIGINT'),
      createPool() {
        const pool = new Pool({ ...config(databaseName), max: 4 });
        pools.push(pool);
        return pool;
      },
      async connect() {
        const client = connection(databaseName);
        clients.push(client);
        await client.connect();
        return client;
      },
    });
  } finally {
    await Promise.allSettled(pools.map((pool) => pool.end()));
    await Promise.allSettled(clients.map((client) => client.end()));
    await stopServer('SIGTERM');
    // Only the exact cluster directory allocated above, never an input DB/path.
    await rm(directory, { recursive: true, force: true });
  }
}
