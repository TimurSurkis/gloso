import { isAllowedTechnicalAlert } from '../domain/technical-alert.js';
import type { TechnicalAlertDelivery, TechnicalAlertPayload, TechnicalAlertPort }
  from '../domain/technical-alert.js';

/**
 * R-06 §6 delivery worker (spec-audit-and-service-state). A logical alert is
 * already stored atomically with its source transition by the business
 * transaction. This worker only moves an existing row through:
 *
 *   READY --authorize (tx, commit)--> AUTHORIZED --send outside tx--> result
 *
 * One physical send per logical alert. No automatic retry, even for REJECTED.
 * The repository can classify abandoned authorizations as UNKNOWN, without
 * handing them to another sender. A local rate limit leaves the alert READY.
 */

export interface ReadyTechnicalAlert {
  readonly tenantId: string;
  readonly alertId: string;
}

export interface AuthorizedTechnicalAlert {
  readonly expiresAt: number;
  readonly payload: TechnicalAlertPayload;
}

export interface TechnicalAlertRepository {
  /** Candidate ids only; no tenant lock yet. */
  listReady(limit: number): Promise<readonly ReadyTechnicalAlert[]>;
  /** Authorize, invoke delivery outside SQL, then record its outcome for the same owner. */
  attempt(candidate: ReadyTechnicalAlert,
    deliver: (alert: AuthorizedTechnicalAlert) => Promise<TechnicalAlertDelivery | null>,
  ): Promise<TechnicalAlertDelivery | null>;
}

export const TECHNICAL_ALERT_GLOBAL_PER_MINUTE = 10;
export const TECHNICAL_ALERT_PER_TENANT_PER_MINUTE = 1;
export const TECHNICAL_ALERT_WINDOW_MS = 60_000;

export type TechnicalAlertRateDecision = 'ALLOWED' | 'GLOBAL_LIMIT' | 'TENANT_LIMIT';

/** Local, per-process protection. At most ten send timestamps are retained. */
export class TechnicalAlertRateLimiter {
  #sends: { tenantId: string | null; at: number; expiresAt: number }[] = [];

  constructor(
    private readonly maxGlobal = TECHNICAL_ALERT_GLOBAL_PER_MINUTE,
    private readonly maxPerTenant = TECHNICAL_ALERT_PER_TENANT_PER_MINUTE,
    private readonly windowMs = TECHNICAL_ALERT_WINDOW_MS,
  ) {
    if (!Number.isInteger(maxGlobal) || maxGlobal < 1 || !Number.isInteger(maxPerTenant) || maxPerTenant < 1
      || !Number.isInteger(windowMs) || windowMs < 1) throw new Error('TECHNICAL_ALERT_CONFIGURATION_INVALID');
  }

  check(tenantId: string, now: number): TechnicalAlertRateDecision {
    this.#sends = this.#sends.filter(({ at }) => at > now - this.windowMs);
    for (const send of this.#sends) {
      if (send.expiresAt <= now) send.tenantId = null;
    }
    if (this.#sends.length >= this.maxGlobal) return 'GLOBAL_LIMIT';
    const used = this.#sends.filter((send) => send.tenantId === tenantId).length;
    if (used >= this.maxPerTenant) return 'TENANT_LIMIT';
    return 'ALLOWED';
  }

  record(tenantId: string, at: number, expiresAt: number): void {
    this.#sends.push({ tenantId, at, expiresAt });
  }
}

export interface TechnicalAlertDispatchReport {
  readonly sent: number;
  readonly skipped: number;
  readonly failed: number;
}

export class DispatchTechnicalAlerts {
  constructor(
    private readonly repository: TechnicalAlertRepository,
    private readonly port: TechnicalAlertPort,
    private readonly limiter = new TechnicalAlertRateLimiter(),
    private readonly batchSize = 50,
    private readonly now: () => number = Date.now,
  ) {}

  /** One bounded pass. A rate limit leaves the row READY for a later pass. */
  async runOnce(): Promise<TechnicalAlertDispatchReport> {
    const ready = await this.repository.listReady(this.batchSize);
    let sent = 0; let skipped = 0; let failed = 0;
    for (const candidate of ready) {
      const decision = this.limiter.check(candidate.tenantId, this.now());
      if (decision === 'GLOBAL_LIMIT') break;
      if (decision === 'TENANT_LIMIT') { skipped += 1; continue; }

      const delivery = await this.repository.attempt(candidate, async ({ expiresAt, payload }) => {
        const sendTime = this.now();
        if (!(expiresAt > sendTime)) return null;
        // Defense in depth: the database CHECK already enforces the same list.
        if (!isAllowedTechnicalAlert(payload)) return 'REJECTED';
        this.limiter.record(candidate.tenantId, sendTime, expiresAt);
        try { return await this.port.send(payload); }
        catch { return 'UNKNOWN'; }
      });
      if (delivery === null) skipped += 1;
      else if (delivery === 'ACCEPTED') sent += 1;
      else failed += 1;
    }
    return { sent, skipped, failed };
  }
}

/** Immediate first pass, then a fixed interval. A failed pass is reported as a
 * safe code and the loop continues; Telegram is never on the readiness path. */
export class TechnicalAlertLoop {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly run: () => Promise<unknown>, private readonly onFailure: () => void,
    private readonly intervalMs = 60_000) {
    if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647)
      throw new Error('TECHNICAL_ALERT_CONFIGURATION_INVALID');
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
    catch { this.onFailure(); }
    if (!this.stopped) this.schedule(this.intervalMs);
  }
}
