type StreamEvent = 'stream-started' | 'stream-stopped' | 'stream-error';
export type StreamDetachReason = 'CALLER_STOP' | 'LOCAL_HANGUP' | 'DEADLINE' | 'SOCKET_LOST' | 'ERROR' | 'PROTOCOL_REJECTED';
export type StreamFrameCheck =
  | 'BINARY' | 'JSON' | 'CONNECTED' | 'START' | 'START_BINDING' | 'DUPLICATE_START'
  | 'STREAM_ID' | 'ENVELOPE' | 'SEQUENCE' | 'MEDIA' | 'MEDIA_SIZE' | 'DTMF'
  | 'MARK' | 'STOP' | 'EVENT' | 'DIALOGUE' | 'HANDSHAKE_TIMEOUT';

type SocketClose = Readonly<{
  localCode: number | null;
  peerCode: number | null;
  rejectedCheck: StreamFrameCheck | null;
}>;

type ProviderTiming = {
  startedAt: number | null;
  startReceivedBeforeReady: boolean;
  stoppedAt: number | null;
  conflicted: boolean;
  reportedError: boolean;
};

/** In-memory observations for the local probe; never produces settlement facts. */
export function trackTwilioStreamTiming() {
  const callbacks = new Map<string, ProviderTiming>();
  let boundSid: string | null = null;
  let readyAt: number | null = null;
  let detachedAt: number | null = null;
  let detachReason: StreamDetachReason | null = null;
  let socketClose: SocketClose | null = null;

  return {
    bind(sid: string) {
      boundSid = sid;
      const observed = callbacks.get(sid);
      callbacks.clear();
      if (observed) callbacks.set(sid, observed);
    },
    markReady() {
      readyAt = Date.now();
    },
    detach(reason: StreamDetachReason, details: SocketClose) {
      if (detachedAt !== null) return;
      detachedAt = Date.now();
      detachReason = reason;
      socketClose = details;
    },
    observe(sid: string, event: StreamEvent, occurredAt: number): boolean {
      if (boundSid !== null && boundSid !== sid) return false;
      let timing = callbacks.get(sid);
      if (!timing) {
        // A callback can arrive before WebSocket start. Only that authenticated
        // start selects the actual stream; pre-start candidates stay bounded.
        if (callbacks.size >= 4) return false;
        timing = { startedAt: null, startReceivedBeforeReady: false, stoppedAt: null, conflicted: false, reportedError: false };
        callbacks.set(sid, timing);
      }
      if (event === 'stream-error') {
        timing.reportedError = true;
        return true;
      }
      const key = event === 'stream-started' ? 'startedAt' : 'stoppedAt';
      if (timing[key] !== null && timing[key] !== occurredAt) {
        timing.conflicted = true;
        return false;
      }
      if (event === 'stream-started' && timing.startedAt === null) {
        timing.startReceivedBeforeReady = readyAt === null;
      }
      timing[key] = occurredAt;
      return true;
    },
    snapshot() {
      const observed = boundSid === null ? undefined : callbacks.get(boundSid);
      const twilioStartedAt = observed?.startedAt ?? null;
      const twilioStoppedAt = observed?.stoppedAt ?? null;
      const ordered = twilioStartedAt !== null && twilioStoppedAt !== null && twilioStoppedAt >= twilioStartedAt;
      const conflict = observed?.conflicted === true
        || (twilioStartedAt !== null && twilioStoppedAt !== null && !ordered);
      const state = boundSid === null ? 'UNBOUND' : conflict ? 'CONFLICT'
        : readyAt !== null && detachedAt !== null && ordered ? 'COMPARABLE' : 'INCOMPLETE';
      return {
        state,
        localReadyAt: readyAt,
        localDetachedAt: detachedAt,
        detachReason,
        socketClose,
        twilioStartedAt,
        twilioStartReceivedBeforeReady: observed?.startReceivedBeforeReady ?? false,
        twilioStoppedAt,
        twilioReportedError: observed?.reportedError ?? false,
      };
    },
    clear() {
      callbacks.clear();
      boundSid = null;
      readyAt = null;
      detachedAt = null;
      detachReason = null;
      socketClose = null;
    },
  };
}
