import { createHash } from 'node:crypto';

export const REDACTED = '•••';
const SENSITIVE_KEYS = new Set(['token', 'mergetoken', 'secret', 'authorization']);

/** Deep-copies `value` replacing any property named token/mergeToken/secret/authorization with "•••". */
export function redact<T>(value: T): T {
  return redactInner(value, 0) as T;
}
function redactInner(value: unknown, depth: number): unknown {
  if (value === null || typeof value !== 'object' || depth > 64) return value;
  if (Array.isArray(value)) return value.map((v) => redactInner(v, depth + 1));
  if (value instanceof Date) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEYS.has(k.toLowerCase()) && v !== null && v !== undefined ? REDACTED : redactInner(v, depth + 1);
  }
  return out;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

export function parseJson<T = unknown>(s: string | null | undefined, fallback: T): T {
  if (s === null || s === undefined || s === '') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

/** JSON.stringify that maps undefined → null (sqlite-friendly). */
export const toJson = (v: unknown) => JSON.stringify(v === undefined ? null : v);

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  return typeof e === 'string' ? e : JSON.stringify(e);
}

export function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}
