/** Immediate first pass, then non-overlapping passes at a fixed delay.
 * The caller reports a safe code and the loop continues after a failed pass. */
export class BackgroundScanLoop {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly run: () => Promise<void>, private readonly onFailure: () => void,
    private readonly intervalMs = 60_000) {
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647)
      throw new Error('BACKGROUND_SCAN_CONFIGURATION_INVALID');
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => { void this.tick(); }, delay);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    try { await this.run(); }
    catch { if (!this.stopped) this.onFailure(); }
    if (!this.stopped) this.schedule(this.intervalMs);
  }
}
