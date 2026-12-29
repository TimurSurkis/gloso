import { untilAborted } from './local-voice-deadline.js';

const markers = {
  name: '[IMIE]',
  phone: '[TELEFON]',
  registration: '[REJESTRACJA]',
  vin: '[VIN]',
  make: '[MARKA]',
  model: '[MODEL]',
  date: '[DATA]',
  time: '[GODZINA]',
  service: '[USLUGA]',
} as const;

type Field = keyof typeof markers;
type Marker = (typeof markers)[Field];
export type LocalVoiceKnownValues = Partial<Record<Field, readonly string[]>>;
type ModelMessage = Readonly<{ role: 'user'; content: string }>;
export type LocalVoiceModelRequest = (messages: readonly ModelMessage[], signal: AbortSignal) => Promise<string>;
export type LocalVoiceTurnResult =
  | { kind: 'MODEL_REPLY'; text: string }
  | { kind: 'REPEAT_DESCRIPTION' | 'REPEAT_NAME' | 'REPEAT_PHONE' | 'BUSY' | 'CLOSED' | 'MODEL_UNAVAILABLE' };

// Only these local patterns can produce cloud-bound text. Unknown clauses fail
// closed rather than assuming that no detected identifiers means no private data.
const allowedClauses = new Map<string, string>([
  ['nazywam się [IMIE]', '[IMIE]'],
  ['mój numer to [TELEFON]', '[TELEFON]'],
  ['mój nowy numer to [TELEFON]', '[TELEFON]'],
  ['numer rejestracyjny to [REJESTRACJA]', '[REJESTRACJA]'],
  ['vin to [VIN]', '[VIN]'],
  ['pasuje mi [DATA] o [GODZINA]', '[DATA] [GODZINA]'],
  ['w [MARKA] [MODEL] piszczą hamulce', 'W [MARKA] [MODEL] piszczą hamulce.'],
  ['piszczą hamulce', 'Piszczą hamulce.'],
  ['samochód nie odpala', 'Samochód nie odpala.'],
  ['świeci się kontrolka oleju', 'Świeci się kontrolka oleju.'],
  ['sprawdź terminy na [USLUGA] [DATA]', 'Sprawdź terminy na [USLUGA] [DATA].'],
  ['sprawdź terminy na [USLUGA] [DATA] od [GODZINA] do [GODZINA]',
    'Sprawdź terminy na [USLUGA] [DATA] od [GODZINA] do [GODZINA].'],
  ['pierwszy termin', 'Pierwszy termin.'],
  ['drugi termin', 'Drugi termin.'],
  ['trzeci termin', 'Trzeci termin.'],
  ['[MARKA] [MODEL]', '[MARKA] [MODEL]'],
  ['silnik nie działa', 'Silnik nie działa.'],
  ['proszę przekazać zgłoszenie do warsztatu', 'Proszę przekazać zgłoszenie do warsztatu.'],
  ['termin dowolny', 'Termin dowolny.'],
  ['do widzenia', 'Do widzenia.'],
]);

function normalize(text: string): string {
  return text.normalize('NFC').toLocaleLowerCase('pl').trim().replace(/\s+/g, ' ');
}

function projectDescription(transcript: string, known: LocalVoiceKnownValues): string | null {
  if (transcript.length > 2000 || transcript.includes('[') || transcript.includes(']')) return null;

  const substitutions = new Map<string, Marker | null>();
  for (const field of Object.keys(markers) as Field[]) {
    for (const variant of known[field] ?? []) {
      const value = normalize(variant);
      if (value.length === 0) continue;
      const previous = substitutions.get(value);
      substitutions.set(value, previous === undefined || previous === markers[field] ? markers[field] : null);
    }
  }

  let masked = normalize(transcript);
  if (substitutions.size > 0) {
    const literals = [...substitutions.keys()].sort((a, b) => b.length - a.length)
      .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const values = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${literals.join('|')})(?![\\p{L}\\p{M}\\p{N}])`, 'gu');
    let ambiguous = false;
    masked = masked.replace(values, (matched: string) => {
      const marker = substitutions.get(matched);
      if (marker) return marker;
      ambiguous = true;
      return '';
    });
    if (ambiguous) return null;
  }

  const projected: string[] = [];
  for (const clause of masked.replace(/\bnazywam się[,:]\s*\[IMIE\]/gu, 'nazywam się [IMIE]').split(/[.!?,;]+/)) {
    const text = clause.trim();
    if (text.length === 0) continue;
    const allowed = allowedClauses.get(text);
    if (allowed === undefined) return null;
    projected.push(allowed);
  }
  return projected.length > 0 ? projected.join(' ') : null;
}

export interface VoiceTurnForMasking {
  readonly transcript: string;
  readonly known: LocalVoiceKnownValues;
  readonly uncertainField?: 'name' | 'phone';
}

export function projectVoiceTurn(turn: VoiceTurnForMasking):
  | { kind: 'MASKED'; text: string }
  | { kind: 'REPEAT_DESCRIPTION' | 'REPEAT_NAME' | 'REPEAT_PHONE' } {
  if (turn.uncertainField === 'name') return { kind: 'REPEAT_NAME' };
  if (turn.uncertainField === 'phone') return { kind: 'REPEAT_PHONE' };
  const content = projectDescription(turn.transcript, turn.known);
  if (content !== null) return { kind: 'MASKED', text: content };
  const onlyName = /^nazywam się[,:]?\s+[\p{L}\p{M}’' -]+[.!?]?$/u.test(normalize(turn.transcript));
  return { kind: onlyName ? 'REPEAT_NAME' : 'REPEAT_DESCRIPTION' };
}

/** Create one per call. Private values are supplied by the local caller and never enter model history. */
export function createLocalVoiceModelDialogue(requestModel: LocalVoiceModelRequest, options: {
  requestTimeoutMs?: number;
  onModelUnavailable?: () => Promise<void>;
} = {}) {
  const abort = new AbortController();
  const history: ModelMessage[] = [];
  let inFlight = false;

  function close() {
    abort.abort();
    history.length = 0;
  }

  async function modelUnavailable(): Promise<LocalVoiceTurnResult> {
    if (abort.signal.aborted) return { kind: 'CLOSED' };
    if (options.onModelUnavailable) {
      close();
      await options.onModelUnavailable();
    }
    return { kind: 'MODEL_UNAVAILABLE' };
  }

  async function send(content: string): Promise<LocalVoiceTurnResult> {
    const message = { role: 'user', content } as const;
    inFlight = true;
    const deadline = new AbortController();
    const signal = AbortSignal.any([abort.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), options.requestTimeoutMs ?? 5_000);
    try {
      const request = requestModel([...history.map((entry) => ({ ...entry })), { ...message }], signal);
      const text = await untilAborted(request, signal);
      if (abort.signal.aborted) return { kind: 'CLOSED' };
      if (text === undefined || deadline.signal.aborted) return modelUnavailable();
      history.push(message);
      return { kind: 'MODEL_REPLY', text };
    } catch {
      return modelUnavailable();
    } finally {
      clearTimeout(timer);
      inFlight = false;
    }
  }

  return {
    submit(turn: VoiceTurnForMasking): Promise<LocalVoiceTurnResult> {
      if (abort.signal.aborted) return Promise.resolve({ kind: 'CLOSED' });
      if (inFlight) return Promise.resolve({ kind: 'BUSY' });
      const projected = projectVoiceTurn(turn);
      return projected.kind === 'MASKED' ? send(projected.text) : Promise.resolve(projected);
    },
    close,
  };
}
