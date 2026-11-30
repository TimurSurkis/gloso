export type TenantAdminCode = 'INVALID_REQUEST' | 'IDEMPOTENCY_KEY_REQUIRED' | 'IDEMPOTENCY_WINDOW_EXPIRED'
  | 'IDEMPOTENCY_KEY_CONSUMED' | 'TENANT_NOT_FOUND' | 'TENANT_NOT_SERVICEABLE' | 'CONFIG_VERSION_CONFLICT'
  | 'CONFIGURATION_INCOMPLETE' | 'RESOURCE_NOT_VERIFIED' | 'RESOURCE_IN_USE' | 'RESOURCE_CHANGE_BLOCKED'
  | 'SERVICE_NOT_FOUND' | 'INVALID_CURSOR' | 'DEPENDENCY_UNAVAILABLE';

export class TenantAdminError extends Error {
  constructor(readonly code: TenantAdminCode, readonly configVersion?: string) {
    super(code); this.name = 'TenantAdminError';
  }
}

export interface ResourceCandidate {
  readonly kind: 'VOICE' | 'AGENT' | 'CALENDAR';
  readonly id: string;
  readonly profile: string;
}

export interface TenantSettings {
  readonly displayName: string;
  readonly mode: 'CALENDAR' | 'RELAY';
  readonly voicePhone: string | null;
  readonly voiceProfileRef: string | null;
  readonly agentRef: string | null;
  readonly agentProfileRef: string | null;
  readonly calendarRef: string | null;
  readonly calendarProfileRef: string | null;
  readonly employeePhone: string | null;
  readonly smsProfileRef: string | null;
  readonly maxAiSeconds: number;
  readonly allowedContactCountries: readonly string[] | null;
}

export type TenantChanges = Partial<TenantSettings>;

export function changedAssignments(previous: TenantSettings, next: TenantSettings): ResourceCandidate[] {
  return assignmentCandidates(next).filter((candidate) => {
    const old = assignmentCandidates(previous).find((value) => value.kind === candidate.kind);
    return old === undefined || old.id !== candidate.id || old.profile !== candidate.profile;
  });
}
export function resourceChanged(previous: TenantSettings, next: TenantSettings, kind: ResourceCandidate['kind']): boolean {
  const keys = kind === 'VOICE' ? ['voicePhone', 'voiceProfileRef'] as const
    : kind === 'AGENT' ? ['agentRef', 'agentProfileRef'] as const : ['calendarRef', 'calendarProfileRef'] as const;
  return keys.some((key) => previous[key] !== next[key]);
}

export function assignmentCandidates(settings: TenantSettings): ResourceCandidate[] {
  const values: ResourceCandidate[] = [];
  if (settings.voicePhone !== null && settings.voiceProfileRef !== null) values.push({ kind: 'VOICE', id: settings.voicePhone, profile: settings.voiceProfileRef });
  if (settings.agentRef !== null && settings.agentProfileRef !== null) values.push({ kind: 'AGENT', id: settings.agentRef, profile: settings.agentProfileRef });
  if (settings.calendarRef !== null && settings.calendarProfileRef !== null) values.push({ kind: 'CALENDAR', id: settings.calendarRef, profile: settings.calendarProfileRef });
  return values;
}

export function configurationComplete(settings: Pick<TenantSettings, 'mode' | 'voicePhone' | 'voiceProfileRef'
  | 'agentRef' | 'agentProfileRef' | 'calendarRef' | 'calendarProfileRef' | 'employeePhone' | 'smsProfileRef'>): boolean {
  return [settings.voicePhone, settings.voiceProfileRef, settings.agentRef, settings.agentProfileRef,
    settings.employeePhone, settings.smsProfileRef].every((value) => value !== null)
    && (settings.mode === 'RELAY' || (settings.calendarRef !== null && settings.calendarProfileRef !== null));
}
