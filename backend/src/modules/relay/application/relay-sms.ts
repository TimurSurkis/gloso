import type { RelayIntent } from '../../calls/domain/tool-request.js';
import type { RelayReason } from '../domain/relay-token.js';

export type RelaySmsReason = RelayReason | 'WORKSHOP_RELAY_MODE' | 'CALENDAR_RECOVERY_REQUIRED'
  | 'RESCHEDULE_REQUEST' | 'CANCEL_REQUEST';

export interface RelayBodyInput {
  readonly intent: RelayIntent; readonly reason: RelaySmsReason;
  readonly clientName: string; readonly contactPhone: string;
  readonly vehicleMake: string; readonly vehicleModel: string;
  readonly problemDescription: string; readonly preferredTimeText: string | null;
}

const titles: Record<RelayIntent, string> = {
  NEW_REQUEST: 'nowe zgłoszenie',
  RESCHEDULE_REQUEST: 'prośba o zmianę terminu',
  CANCEL_REQUEST: 'prośba o odwołanie wizyty',
};

const reasons: Record<RelaySmsReason, string> = {
  WORKSHOP_RELAY_MODE: 'Warsztat obsługuje zgłoszenia ręcznie.',
  CALENDAR_RECOVERY_REQUIRED: 'Kalendarz wymaga ręcznego sprawdzenia.',
  CALENDAR_UNAVAILABLE: 'Nie udało się odczytać kalendarza.',
  UNKNOWN_SERVICE: 'Nie znaleziono usługi w katalogu.',
  NO_SLOTS: 'Brak pasujących wolnych terminów.',
  RESCHEDULE_REQUEST: 'Wizyty nie przełożono. Nie użyto kodu SMS.',
  CANCEL_REQUEST: 'Wizyty nie odwołano. Nie użyto kodu SMS.',
};

/** R-05 §9: the employee gets the request and its canonical reason in one SMS body. */
export function renderRelayBody(input: RelayBodyInput): string {
  return [
    `Gloso: ${titles[input.intent]}`,
    'Wizyta niepotwierdzona.',
    reasons[input.reason],
    '',
    `Klient: ${input.clientName}`,
    `Kontakt: ${input.contactPhone}`,
    `Pojazd: ${input.vehicleMake} ${input.vehicleModel}`,
    `Problem: ${input.problemDescription}`,
    `Preferowany termin: ${input.preferredTimeText ?? 'dowolny'}`,
  ].join('\n');
}
