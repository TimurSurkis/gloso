import type { MockCallMetadata } from './mock-call-lifecycle-port.js';
import type { CallLifecycleBinding } from '../modules/calls/domain/lifecycle.js';

/**
 * Stateful local mock control plane (spec-local-core-contracts §3, §7,
 * spec-booking-recovery R-03 §9). NOT a production provider: local-only,
 * scriptable, no PII persisted; created events keep only technical metadata for the
 * lifetime of this process only. Calendar/busy and SMS state survive backend
 * restarts because this provider is a separate process; restarting the backend
 * does not reset it.
 */

export interface MockBusyInterval { readonly startAt: number; readonly endAt: number }
export type MockCalendarOutcome = 'CREATED' | 'REJECTED_NO_CREATE' | 'UNKNOWN';
/** Scripted one-shot create phase (spec-local-core-contracts §3):
 * `HOLD_BEFORE_INSERT` keeps the accepted request in flight before the event
 * exists; `INSERTED_RESPONSE_LOST` creates the event and then drops the socket,
 * modelling a completed insert whose response the backend never sees. */
export type MockCreateScript = MockCalendarOutcome | 'HOLD_BEFORE_INSERT' | 'INSERTED_RESPONSE_LOST'
  | 'DUPLICATE_MATCHED' | 'DUPLICATE_MISMATCH' | 'HTTP_503_WITHOUT_INSERT' | 'HTTP_503_AFTER_INSERT';
export type MockCreateResult = MockCalendarOutcome | 'RESPONSE_LOST' | 'HTTP_409' | 'HTTP_503';
export type MockSmsOutcome = 'ACCEPTED' | 'REJECTED_TRANSIENT_NO_ACCEPT' | 'REJECTED_PERMANENT_NO_ACCEPT' | 'UNKNOWN';
export type MockSmsScript = MockSmsOutcome | 'HOLD_AFTER_ACCEPT';
export type MockInspectOutcome = 'MATCHED' | 'NOT_FOUND' | 'MISMATCH' | 'UNAVAILABLE';
/** Telegram delivery script: `HANG` keeps the request open until released. */
export type MockTelegramOutcome = 'ACCEPTED' | 'REJECTED' | 'UNKNOWN' | 'HANG';

interface MockTelegramSend {
  readonly text: string;
}

interface MockCreatedEvent {
  readonly calendarRef: string;
  readonly eventId: string;
  readonly glosoProtocol: string;
  readonly glosoOperation: string;
  readonly startAt: number;
  readonly endAt: number;
}

export class MockProviderState {
  private readonly callMetadata = new Map<string, MockCallMetadata>();
  private readonly events = new Map<string, MockCreatedEvent>(); // key calendarRef + ' ' + eventId
  private readonly manualBusy = new Map<string, MockBusyInterval[]>(); // calendarRef -> intervals
  /** Next createEvent phase per profile, consumed once. */
  readonly nextCreate = new Map<string, MockCreateScript>();
  readonly nextSms = new Map<string, MockSmsScript>();
  private readonly heldSms = new Set<() => void>();
  private smsAttempts = 0;
  readonly nextInspect = new Map<string, MockInspectOutcome>();
  private nextTelegram: MockTelegramOutcome | undefined;
  private readonly telegramSends: MockTelegramSend[] = [];
  private telegramAttempts = 0;
  private telegramHolding = false;
  private releaseTelegramResolve: (() => void) | null = null;
  readonly busyUnavailable = new Set<string>(); // profileRef
  readonly busyNestedError = new Set<string>(); // profileRef
  readonly smsUnavailable = new Set<string>(); // profileRef
  /** Provider read/recovery unavailable (e.g. access revoked): no evidence. */
  readonly inspectUnavailable = new Set<string>(); // profileRef
  /** Trusted mock-only terminal witness: accepted request proved no effect. */
  private readonly terminalNoCreate = new Set<string>(); // profileRef + ' ' + eventId
  private createAttempts = 0;
  private holdResolve: (() => void) | null = null;
  private holding = false;

  setCallMetadata({ profileRef, callRef, aiRef }: CallLifecycleBinding, metadata: MockCallMetadata): void {
    this.callMetadata.set(`${profileRef}/${callRef}/${aiRef}`, metadata);
  }

  inspectCall({ profileRef, callRef, aiRef }: CallLifecycleBinding): MockCallMetadata {
    return this.callMetadata.get(`${profileRef}/${callRef}/${aiRef}`) ?? { state: 'UNKNOWN' };
  }

  // ---- calendar ----
  addBusy(calendarRef: string, interval: MockBusyInterval): void {
    const list = this.manualBusy.get(calendarRef) ?? []; list.push(interval); this.manualBusy.set(calendarRef, list);
  }

  readBusy(profileRef: string, calendarRef: string, rangeStart: number, rangeEnd: number):
    { status: 'AVAILABLE'; busy: MockBusyInterval[]; calendar?: { errors: readonly { code: 'CALENDAR_UNAVAILABLE' }[] } }
    | { status: 'UNAVAILABLE' } {
    if (this.busyUnavailable.has(profileRef)) return { status: 'UNAVAILABLE' };
    if (this.busyNestedError.has(profileRef)) {
      return { status: 'AVAILABLE', busy: [], calendar: { errors: [{ code: 'CALENDAR_UNAVAILABLE' }] } };
    }
    const created: MockBusyInterval[] = [];
    for (const e of this.events.values())
      if (e.calendarRef === calendarRef && e.startAt < rangeEnd && e.endAt > rangeStart)
        created.push({ startAt: e.startAt, endAt: e.endAt });
    const manual = (this.manualBusy.get(calendarRef) ?? []).filter((b) => b.startAt < rangeEnd && b.endAt > rangeStart);
    return { status: 'AVAILABLE', busy: [...created, ...manual] };
  }

  async createEvent(profileRef: string, calendarRef: string, eventId: string, glosoProtocol: string,
    glosoOperation: string, startAt: number, endAt: number): Promise<MockCreateResult> {
    this.createAttempts += 1;
    const scripted = this.nextCreate.get(profileRef);
    if (scripted !== undefined) { this.nextCreate.delete(profileRef); }
    if (scripted === 'HOLD_BEFORE_INSERT') {
      // Accepted request in flight: the event does not exist yet, so an
      // inspect at this moment must observe NOT_FOUND. Only the explicit
      // release below continues it.
      this.holding = true;
      await new Promise<void>((resolve) => { this.holdResolve = resolve; });
      this.holding = false;
    }
    const key = `${calendarRef} ${eventId}`;
    if (scripted === 'UNKNOWN') return 'UNKNOWN';
    if (scripted === 'REJECTED_NO_CREATE') { this.terminalNoCreate.add(`${profileRef} ${eventId}`); return 'REJECTED_NO_CREATE'; }
    if (scripted === 'HTTP_503_WITHOUT_INSERT') return 'HTTP_503';
    if (this.events.has(key)) return 'HTTP_409';
    if (scripted === 'DUPLICATE_MATCHED' || scripted === 'DUPLICATE_MISMATCH') {
      // Fixture for an already existing event under the ID supplied to insert.
      this.events.set(key, { calendarRef, eventId, glosoProtocol, startAt, endAt,
        glosoOperation: scripted === 'DUPLICATE_MATCHED' ? glosoOperation : randomUUID() });
      return 'HTTP_409';
    }
    this.events.set(key, { calendarRef, eventId, glosoProtocol, glosoOperation, startAt, endAt });
    if (scripted === 'INSERTED_RESPONSE_LOST') return 'RESPONSE_LOST';
    if (scripted === 'HTTP_503_AFTER_INSERT') return 'HTTP_503';
    return 'CREATED';
  }

  /** Releases the single held create request; false when nothing is held. */
  releaseHeldCreate(): boolean {
    const resolve = this.holdResolve;
    if (resolve === null) return false;
    this.holdResolve = null;
    resolve();
    return true;
  }

  isHolding(): boolean { return this.holding; }

  inspectEvent(profileRef: string, calendarRef: string, eventId: string, glosoProtocol: string, glosoOperation: string):
    MockInspectOutcome {
    if (this.inspectUnavailable.has(profileRef)) return 'UNAVAILABLE';
    const scripted = this.nextInspect.get(profileRef);
    if (scripted !== undefined) { this.nextInspect.delete(profileRef); return scripted; }
    const e = this.events.get(`${calendarRef} ${eventId}`);
    if (e === undefined) return 'NOT_FOUND';
    if (e.glosoProtocol !== glosoProtocol || e.glosoOperation !== glosoOperation) return 'MISMATCH';
    return 'MATCHED';
  }

  /** Mock-only terminal proof source for later recovery; not exposed to Admin. */
  isTerminalNoCreate(profileRef: string, eventId: string): boolean { return this.terminalNoCreate.has(`${profileRef} ${eventId}`); }

  // ---- sms ----
  async sendSms(profileRef: string): Promise<MockSmsOutcome> {
    this.smsAttempts += 1;
    if (this.smsUnavailable.has(profileRef)) return 'UNKNOWN';
    const scripted = this.nextSms.get(profileRef);
    this.nextSms.delete(profileRef);
    if (scripted === 'HOLD_AFTER_ACCEPT') {
      await new Promise<void>((resolve) => this.heldSms.add(resolve));
      return 'ACCEPTED';
    }
    return scripted ?? 'ACCEPTED';
  }

  releaseHeldSms(): void {
    for (const resolve of this.heldSms) resolve();
    this.heldSms.clear();
  }

  smsView(): { attempts: number; holding: boolean } {
    return { attempts: this.smsAttempts, holding: this.heldSms.size > 0 };
  }

  // ---- Telegram (R-06) ----
  setNextTelegram(outcome: MockTelegramOutcome): void { this.nextTelegram = outcome; }

  async sendTelegram(text: string): Promise<MockTelegramOutcome> {
    this.telegramAttempts += 1;
    if (this.telegramSends.length >= 100) this.telegramSends.shift();
    this.telegramSends.push({ text });
    const scripted = this.nextTelegram;
    this.nextTelegram = undefined;
    if (scripted === 'HANG') {
      this.telegramHolding = true;
      await new Promise<void>((resolve) => { this.releaseTelegramResolve = resolve; });
      this.telegramHolding = false;
    }
    if (scripted === 'REJECTED' || scripted === 'UNKNOWN') return scripted;
    return 'ACCEPTED';
  }

  /** Releases the single held Telegram request; false when nothing is held. */
  releaseHeldTelegram(): boolean {
    const resolve = this.releaseTelegramResolve;
    if (resolve === null) return false;
    this.releaseTelegramResolve = null;
    resolve();
    return true;
  }

  telegramView(): { attempts: number; sends: readonly MockTelegramSend[]; holding: boolean } {
    return { attempts: this.telegramAttempts, sends: this.telegramSends, holding: this.telegramHolding };
  }

  // ---- introspection (no PII returned) ----
  createdEventCount(): number { return this.events.size; }
  /** Mutating provider calls, counted separately from created events. */
  createAttemptCount(): number { return this.createAttempts; }

  reset(): void {
    this.callMetadata.clear();
    this.releaseHeldCreate();
    this.releaseHeldTelegram();
    this.releaseHeldSms();
    this.smsAttempts = 0;
    this.events.clear(); this.manualBusy.clear(); this.nextCreate.clear(); this.nextSms.clear();
    this.nextInspect.clear(); this.busyUnavailable.clear(); this.smsUnavailable.clear(); this.terminalNoCreate.clear();
    this.busyNestedError.clear();
    this.inspectUnavailable.clear();
    this.nextTelegram = undefined; this.telegramSends.length = 0; this.telegramAttempts = 0;
    this.createAttempts = 0;
  }
}
import { randomUUID } from 'node:crypto';
