export interface StartupChecks {
  verifyDatabase(): Promise<void>;
  verifySchema(): Promise<void>;
  cleanupExpired(): Promise<void>;
}

/** No migrations or provider calls belong in this coordinator. */
export class StartupCoordinator {
  private state: 'STARTING' | 'DATABASE_PREPARED' | 'READY' | 'FAILED' | 'STOPPING' = 'STARTING';
  private preparation: Promise<void> | undefined;
  private initialization: Promise<void> | undefined;

  isReady(): boolean {
    return this.state === 'READY';
  }

  isDatabasePrepared(): boolean {
    return this.state === 'DATABASE_PREPARED' || this.state === 'READY';
  }

  prepareDatabase(checks: StartupChecks): Promise<void> {
    this.preparation ??= this.runDatabase(checks);
    return this.preparation;
  }

  initialize(checks: StartupChecks, verifyReadinessConfiguration: () => Promise<void>): Promise<void> {
    this.initialization ??= this.run(checks, verifyReadinessConfiguration);
    return this.initialization;
  }

  stop(): void {
    this.state = 'STOPPING';
  }

  private async runDatabase(checks: StartupChecks): Promise<void> {
    try {
      if (this.state !== 'STARTING') return;
      await checks.verifyDatabase();
      if (this.state !== 'STARTING') return;
      await checks.verifySchema();
      if (this.state !== 'STARTING') return;
      await checks.cleanupExpired();
      if (this.state === 'STARTING') this.state = 'DATABASE_PREPARED';
    } catch {
      if (this.state !== 'STOPPING') this.state = 'FAILED';
      // Deliberately do not retain or rethrow a driver/SDK error containing data.
      throw new Error('STARTUP_FAILED');
    }
  }

  private async run(checks: StartupChecks, verifyConfiguration: () => Promise<void>): Promise<void> {
    try {
      await this.prepareDatabase(checks);
      if (this.state !== 'DATABASE_PREPARED') return;
      await verifyConfiguration();
      if (this.state === 'DATABASE_PREPARED') this.state = 'READY';
    } catch {
      if (this.state !== 'STOPPING') this.state = 'FAILED';
      throw new Error('STARTUP_FAILED');
    }
  }
}
