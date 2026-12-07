import type { IncomingMessage } from 'node:http';

export class TransportError extends Error {
  constructor(readonly status: number, readonly code: 'INVALID_REQUEST' | 'PAYLOAD_TOO_LARGE' | 'UNSUPPORTED_MEDIA_TYPE' | 'DEPENDENCY_UNAVAILABLE',
    readonly field: 'body' | 'query' | 'headers' = 'body', readonly fieldCode: 'INVALID_FORMAT' | 'INVALID_TYPE' | 'UNKNOWN_FIELDS' = 'INVALID_FORMAT') {
    super(code);
  }
}
const invalid = () => new TransportError(400, 'INVALID_REQUEST');

/** Scan before JSON.parse: decoded duplicate keys, depth and every Unicode
 * string are checked. No free-form parser errors or source slices escape.
 */
export function strictJson(bytes: Uint8Array): Record<string, unknown> {
  try {
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    let at = 0;
    const whitespace = () => { while (/[\x20\t\r\n]/.test(source[at] ?? '\0')) at += 1; };
    const string = (): string => {
      const begin = at; if (source[at++] !== '"') throw invalid();
      for (;;) {
        const char = source[at++]; if (char === undefined) throw invalid();
        if (char === '\\') { if (source[at++] === undefined) throw invalid(); continue; }
        if (char === '"') break;
      }
      const value: unknown = JSON.parse(source.slice(begin, at));
      if (typeof value !== 'string' || /[\ud800-\udfff]/u.test(value)) throw invalid();
      return value;
    };
    const value = (depth: number): void => {
      whitespace(); const char = source[at];
      if (char === '{' || char === '[') {
        if (depth > 12) throw invalid();
        const object = char === '{'; const end = object ? '}' : ']'; const keys = new Set<string>(); at += 1; whitespace();
        if (source[at] === end) { at += 1; return; }
        for (;;) {
          whitespace();
          if (object) {
            const key = string(); if (keys.has(key)) throw invalid(); keys.add(key); whitespace();
            if (source[at++] !== ':') throw invalid();
          }
          value(depth + 1); whitespace();
          const separator = source[at++]; if (separator === end) return;
          if (separator !== ',') throw invalid();
        }
      }
      if (char === '"') { string(); return; }
      const token = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(source.slice(at));
      if (token === null) throw invalid(); at += token[0].length;
    };
    value(1); whitespace(); if (at !== source.length) throw invalid();
    const result: unknown = JSON.parse(source);
    if (result === null || typeof result !== 'object' || Array.isArray(result)) throw new TransportError(400, 'INVALID_REQUEST', 'body', 'INVALID_TYPE');
    return result as Record<string, unknown>;
  } catch (error: unknown) {
    if (error instanceof TransportError) throw error;
    throw invalid();
  }
}

export function rejectAdminQuery(request: IncomingMessage): void {
  if ((request.url?.length ?? 0) > 4096 + 2048) throw new TransportError(400, 'INVALID_REQUEST', 'query', 'INVALID_FORMAT');
  const query = request.url?.split('?')[1];
  if (query !== undefined) throw new TransportError(400, 'INVALID_REQUEST', 'query', 'UNKNOWN_FIELDS');
}

export function readAdminListQuery(request: IncomingMessage): Record<string, string> {
  const raw = request.url?.split('?').slice(1).join('?') ?? '';
  if (Buffer.byteLength(raw) > 4096) throw new TransportError(400, 'INVALID_REQUEST', 'query');
  try { decodeURIComponent(raw.replace(/\+/g, ' ')); }
  catch { throw new TransportError(400, 'INVALID_REQUEST', 'query'); }
  const result: Record<string, string> = {};
  for (const [key, value] of new URLSearchParams(raw)) {
    if (!['limit', 'cursor'].includes(key) || Object.hasOwn(result, key)) throw new TransportError(400, 'INVALID_REQUEST', 'query', 'UNKNOWN_FIELDS');
    result[key] = value;
  }
  return result;
}

export async function readAdminJson(request: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(contentType)
    || request.headers['content-encoding'] !== undefined) throw new TransportError(415, 'UNSUPPORTED_MEDIA_TYPE');
  const bytes = await readBoundedBody(request, limit);
  try { return strictJson(bytes); } finally { bytes.fill(0); }
}

export async function readBoundedBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  const contentLength = request.headers['content-length'];
  if (contentLength !== undefined && (!/^(0|[1-9][0-9]*)$/.test(contentLength) || BigInt(contentLength) > BigInt(limit))) {
    throw new TransportError(413, 'PAYLOAD_TOO_LARGE');
  }
  // One bounded allocation, not one retained object per incoming HTTP chunk.
  const storage = Buffer.alloc(limit); let size = 0;
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const finish = (error?: TransportError) => {
      if (settled) return; settled = true;
      clearTimeout(timer); request.off('data', data); request.off('end', end); request.off('error', failed); request.off('aborted', failed);
      if (error !== undefined) { storage.fill(0); request.pause(); reject(error); }
      else resolve(storage.subarray(0, size));
    };
    const data = (chunk: Buffer) => {
      if (chunk.byteLength > limit - size) finish(new TransportError(413, 'PAYLOAD_TOO_LARGE'));
      else { chunk.copy(storage, size); size += chunk.byteLength; }
    };
    const end = () => finish();
    const failed = () => finish(new TransportError(503, 'DEPENDENCY_UNAVAILABLE'));
    const timer = setTimeout(() => finish(new TransportError(503, 'DEPENDENCY_UNAVAILABLE')), 5_000); timer.unref();
    request.on('data', data); request.once('end', end); request.once('error', failed); request.once('aborted', failed);
  });
}

export class AdminRateLimits {
  private admin: { count: number; until: number } | undefined;
  private readonly unauthorized = new Map<string, { count: number; until: number }>();
  constructor(private readonly now = () => performance.now()) {}
  take(authenticated: boolean, ip: string): number | null {
    const now = this.now();
    for (const [key, bucket] of this.unauthorized) if (bucket.until <= now) this.unauthorized.delete(key);
    let bucket = authenticated ? this.admin : this.unauthorized.get(ip);
    if (bucket === undefined || bucket.until <= now) {
      if (!authenticated && this.unauthorized.size >= 1024) return 60;
      bucket = { count: 0, until: now + 60_000 };
      if (authenticated) this.admin = bucket; else this.unauthorized.set(ip, bucket);
    }
    const limit = authenticated ? 60 : 30;
    if (bucket.count >= limit) return Math.max(1, Math.min(60, Math.ceil((bucket.until - now) / 1000)));
    bucket.count += 1; return null;
  }
}

/** R-03 §10 local fuse: 10 recovery requests/minute per tenant, per process.
 * Not a cross-process guarantee and not an admission decision. */
export class RecoveryRateLimits {
  private readonly buckets = new Map<string, { count: number; until: number }>();
  constructor(private readonly now = () => performance.now()) {}
  take(tenantId: string): number | null {
    const now = this.now();
    for (const [key, bucket] of this.buckets) if (bucket.until <= now) this.buckets.delete(key);
    let bucket = this.buckets.get(tenantId);
    if (bucket === undefined) {
      if (this.buckets.size >= 1024) return 60;
      bucket = { count: 0, until: now + 60_000 };
      this.buckets.set(tenantId, bucket);
    }
    if (bucket.count >= 10) return Math.max(1, Math.min(60, Math.ceil((bucket.until - now) / 1000)));
    bucket.count += 1; return null;
  }
}
