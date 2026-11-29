export interface StartupChecks {
  verifyDatabase(): Promise<void>;
  verifySchema(): Promise<void>;
  cleanupExpired(): Promise<void>;
}

/** No migrations or provider calls belong in this coordinator. */
export class StartupCoordinator {
  private state: 'STARTING' | 'READY' | 'FAILED' | 'STOPPING' = 'STARTING';
  private initialization: Promise<void> | undefined;

  isReady(): boolean {
    return this.state === 'READY';
  }

  initialize(checks: StartupChecks): Promise<void> {
    this.initialization ??= this.run(checks);
    return this.initialization;
  }

  stop(): void {
    this.state = 'STOPPING';
  }

  private async run(checks: StartupChecks): Promise<void> {
    try {
      if (this.state !== 'STARTING') return;
      await checks.verifyDatabase();
      if (this.state !== 'STARTING') return;
      await checks.verifySchema();
      if (this.state !== 'STARTING') return;
      await checks.cleanupExpired();
      if (this.state === 'STARTING') this.state = 'READY';
    } catch {
      if (this.state !== 'STOPPING') this.state = 'FAILED';
      // Deliberately do not retain or rethrow a driver/SDK error containing data.
      throw new Error('STARTUP_FAILED');
    }
  }
}
