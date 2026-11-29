/** Startup already performed the first cleanup. Later runs never overlap and
 * fail closed, rather than silently losing the retention worker after an error.
 */
export class MaintenanceLoop {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly run: () => Promise<void>, private readonly onFailure: () => void,
    private readonly intervalMs = 60_000) {
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) throw new Error('MAINTENANCE_CONFIGURATION_INVALID');
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  private schedule(): void {
    this.timer = setTimeout(() => { void this.tick(); }, this.intervalMs);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    try {
      if (this.stopped) return;
      await this.run();
      if (!this.stopped) this.schedule();
    } catch {
      if (this.stopped) return;
      this.stop();
      this.onFailure(); // Only a fixed event, no raw rejected error is passed.
    }
  }
}
