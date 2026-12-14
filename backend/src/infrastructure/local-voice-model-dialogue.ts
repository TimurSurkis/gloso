const markers = {
  name: '[IMIE]',
  phone: '[TELEFON]',
  registration: '[REJESTRACJA]',
  vin: '[VIN]',
  make: '[MARKA]',
  model: '[MODEL]',
  date: '[DATA]',
  time: '[GODZINA]',
} as const;

type Field = keyof typeof markers;
type Marker = (typeof markers)[Field];
type KnownValues = Partial<Record<Field, readonly string[]>>;
type ModelMessage = Readonly<{ role: 'user'; content: string }>;
type ModelRequest = (messages: readonly ModelMessage[], signal: AbortSignal) => Promise<string>;
type TurnResult =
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
]);

function normalize(text: string): string {
  return text.normalize('NFC').toLocaleLowerCase('pl').trim().replace(/\s+/g, ' ');
}

function projectDescription(transcript: string, known: KnownValues): string | null {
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
  for (const clause of masked.split(/[.!?,;]+/)) {
    const text = clause.trim();
    if (text.length === 0) continue;
    const allowed = allowedClauses.get(text);
    if (allowed === undefined) return null;
    projected.push(allowed);
  }
  return projected.length > 0 ? projected.join(' ') : null;
}

/** Create one per call. Private values are supplied by the local caller and never enter model history. */
export function createLocalVoiceModelDialogue(requestModel: ModelRequest) {
  const abort = new AbortController();
  const history: ModelMessage[] = [];
  let inFlight = false;

  async function send(content: string): Promise<TurnResult> {
    const message = { role: 'user', content } as const;
    inFlight = true;
    try {
      const text = await requestModel([...history.map((entry) => ({ ...entry })), { ...message }], abort.signal);
      if (abort.signal.aborted) return { kind: 'CLOSED' };
      history.push(message);
      return { kind: 'MODEL_REPLY', text };
    } catch {
      return { kind: abort.signal.aborted ? 'CLOSED' : 'MODEL_UNAVAILABLE' };
    } finally {
      inFlight = false;
    }
  }

  return {
    submit(turn: {
      transcript: string;
      known: KnownValues;
      uncertainField?: 'name' | 'phone';
    }): Promise<TurnResult> {
      if (abort.signal.aborted) return Promise.resolve({ kind: 'CLOSED' });
      if (inFlight) return Promise.resolve({ kind: 'BUSY' });
      if (turn.uncertainField === 'name') return Promise.resolve({ kind: 'REPEAT_NAME' });
      if (turn.uncertainField === 'phone') return Promise.resolve({ kind: 'REPEAT_PHONE' });
      const content = projectDescription(turn.transcript, turn.known);
      if (content === null) return Promise.resolve({ kind: 'REPEAT_DESCRIPTION' });
      return send(content);
    },
    close() {
      abort.abort();
      history.length = 0;
    },
  };
}
