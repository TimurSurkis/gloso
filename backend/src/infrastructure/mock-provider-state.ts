/**
 * Stateful local mock control plane (spec-local-core-contracts §3, §7,
 * spec-booking-recovery R-03 §9). NOT a production provider: local-only,
 * scriptable, no PII persisted; created events keep content in memory for the
 * lifetime of this process only. Calendar/busy and SMS state survive backend
 * restarts because this provider is a separate process; restarting the backend
 * does not reset it.
 */

export interface MockBusyInterval { readonly startAt: number; readonly endAt: number }
export type MockCalendarOutcome = 'CREATED' | 'REJECTED_NO_CREATE' | 'UNKNOWN';
export type MockSmsOutcome = 'ACCEPTED' | 'REJECTED_TRANSIENT_NO_ACCEPT' | 'REJECTED_PERMANENT_NO_ACCEPT' | 'UNKNOWN';
export type MockInspectOutcome = 'MATCHED' | 'NOT_FOUND' | 'MISMATCH' | 'UNAVAILABLE';

interface MockCreatedEvent {
  readonly calendarRef: string;
  readonly eventId: string;
  readonly glosoProtocol: string;
  readonly glosoOperation: string;
  readonly startAt: number;
  readonly endAt: number;
}

export class MockProviderState {
  private readonly events = new Map<string, MockCreatedEvent>(); // key calendarRef + ' ' + eventId
  private readonly manualBusy = new Map<string, MockBusyInterval[]>(); // calendarRef -> intervals
  /** Next createEvent result per profile, consumed once. */
  readonly nextCreate = new Map<string, MockCalendarOutcome>();
  readonly nextSms = new Map<string, MockSmsOutcome>();
  readonly nextInspect = new Map<string, MockInspectOutcome>();
  readonly busyUnavailable = new Set<string>(); // profileRef
  readonly smsUnavailable = new Set<string>(); // profileRef
  /** Trusted mock-only terminal witness: accepted request proved no effect. */
  private readonly terminalNoCreate = new Set<string>(); // profileRef + ' ' + eventId

  // ---- calendar ----
  addBusy(calendarRef: string, interval: MockBusyInterval): void {
    const list = this.manualBusy.get(calendarRef) ?? []; list.push(interval); this.manualBusy.set(calendarRef, list);
  }

  readBusy(profileRef: string, calendarRef: string, rangeStart: number, rangeEnd: number):
    { status: 'AVAILABLE'; busy: MockBusyInterval[] } | { status: 'UNAVAILABLE' } {
    if (this.busyUnavailable.has(profileRef)) return { status: 'UNAVAILABLE' };
    const created: MockBusyInterval[] = [];
    for (const e of this.events.values())
      if (e.calendarRef === calendarRef && e.startAt < rangeEnd && e.endAt > rangeStart)
        created.push({ startAt: e.startAt, endAt: e.endAt });
    const manual = (this.manualBusy.get(calendarRef) ?? []).filter((b) => b.startAt < rangeEnd && b.endAt > rangeStart);
    return { status: 'AVAILABLE', busy: [...created, ...manual] };
  }

  createEvent(profileRef: string, calendarRef: string, eventId: string, glosoProtocol: string,
    glosoOperation: string, startAt: number, endAt: number): MockCalendarOutcome {
    const scripted = this.nextCreate.get(profileRef);
    if (scripted !== undefined) { this.nextCreate.delete(profileRef); }
    const key = `${calendarRef} ${eventId}`;
    if (scripted === 'UNKNOWN') return 'UNKNOWN';
    if (scripted === 'REJECTED_NO_CREATE') { this.terminalNoCreate.add(`${profileRef} ${eventId}`); return 'REJECTED_NO_CREATE'; }
    if (this.events.has(key)) return 'UNKNOWN'; // duplicate id: ambiguous, never silently CREATED
    this.events.set(key, { calendarRef, eventId, glosoProtocol, glosoOperation, startAt, endAt });
    return 'CREATED';
  }

  inspectEvent(profileRef: string, calendarRef: string, eventId: string, glosoProtocol: string, glosoOperation: string):
    MockInspectOutcome {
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
  sendSms(profileRef: string, _recipient: string, _body: string): MockSmsOutcome {
    if (this.smsUnavailable.has(profileRef)) return 'UNKNOWN';
    const scripted = this.nextSms.get(profileRef);
    if (scripted !== undefined) { this.nextSms.delete(profileRef); return scripted; }
    return 'ACCEPTED';
  }

  // ---- introspection (no PII returned) ----
  createdEventCount(): number { return this.events.size; }

  reset(): void {
    this.events.clear(); this.manualBusy.clear(); this.nextCreate.clear(); this.nextSms.clear();
    this.nextInspect.clear(); this.busyUnavailable.clear(); this.smsUnavailable.clear(); this.terminalNoCreate.clear();
  }
}
