/**
 * `http.replay` connector: replays the failing request of an incident against the deployed app.
 * Never throws for HTTP/network problems — they are returned (`status: 0` + `error`).
 */
import { ConnectorError, type Connector } from './types.ts';

export interface ReplayRequestSpec {
  method: string;
  path: string;
  query?: Record<string, unknown> | null;
  body?: unknown;
}

export interface ReplayResponse {
  url: string;
  status: number;
  bodyExcerpt: string;
  durationMs: number;
  error?: string;
}

export interface ReplayOptions {
  baseUrl: string;
  request: ReplayRequestSpec;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export const DEFAULT_REPLAY_TIMEOUT_MS = 15_000;
const EXCERPT_MAX = 500;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Accepts `{method, path, query?, body?}` (or `{request: {...}}`); returns null when there is nothing to replay. */
export function normalizeReplayRequest(raw: unknown): ReplayRequestSpec | null {
  if (!isRecord(raw)) return null;
  const r = typeof raw.path !== 'string' && isRecord(raw.request) ? raw.request : raw;
  if (typeof r.path !== 'string' || r.path.trim() === '') return null;
  const method = typeof r.method === 'string' && r.method.trim() ? r.method.trim().toUpperCase() : 'GET';
  return {
    method,
    path: r.path.trim(),
    query: isRecord(r.query) ? r.query : null,
    body: r.body,
  };
}

export function buildReplayUrl(baseUrl: string, request: ReplayRequestSpec): string {
  let path = request.path;
  if (/^https?:\/\//i.test(path)) {
    // Never follow an absolute URL from the report: keep only its path + query on the configured origin.
    const u = new URL(path);
    path = u.pathname + u.search;
  }
  const url = new URL(baseUrl.replace(/\/+$/, '') + (path.startsWith('/') ? path : `/${path}`));
  for (const [k, v] of Object.entries(request.query ?? {})) {
    if (v === undefined || v === null) continue;
    url.searchParams.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }
  return url.toString();
}

function encodeBody(body: unknown): { body: string; contentType: string } | null {
  if (body === undefined || body === null) return null;
  if (typeof body === 'string') {
    try {
      JSON.parse(body);
      return { body, contentType: 'application/json' };
    } catch {
      return { body, contentType: 'text/plain; charset=utf-8' };
    }
  }
  return { body: JSON.stringify(body), contentType: 'application/json' };
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const causeMsg = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
    return causeMsg && !err.message.includes(causeMsg) ? `${err.message}: ${causeMsg}` : err.message;
  }
  return String(err);
}

/** Performs one HTTP request. Never throws for HTTP/network errors, timeouts or aborts (status 0 + error). */
export async function replayRequest(opts: ReplayOptions): Promise<ReplayResponse> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS;
  const started = Date.now();
  let url = '';
  try {
    url = buildReplayUrl(opts.baseUrl, opts.request);
  } catch (err) {
    return { url, status: 0, bodyExcerpt: '', durationMs: 0, error: `Invalid replay URL: ${errorMessage(err)}` };
  }

  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const method = opts.request.method.toUpperCase();
  const headers: Record<string, string> = { accept: 'application/json, text/plain, */*' };
  const encoded = method === 'GET' || method === 'HEAD' ? null : encodeBody(opts.request.body);
  if (encoded) headers['content-type'] = encoded.contentType;

  try {
    const res = await fetchImpl(url, { method, headers, body: encoded?.body, signal, redirect: 'follow' });
    let text = '';
    try {
      text = await res.text();
    } catch {
      /* body unavailable — status is what matters */
    }
    return {
      url,
      status: res.status,
      bodyExcerpt: text.slice(0, EXCERPT_MAX),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const error = opts.signal?.aborted
      ? 'Aborted'
      : timeout.aborted
        ? `Timeout after ${timeoutMs} ms`
        : `Request failed: ${errorMessage(err)}`;
    return { url, status: 0, bodyExcerpt: '', durationMs: Date.now() - started, error };
  }
}

export const httpReplay: Connector = async (input, ctx) => {
  const expect = input?.expect === 'success' ? 'success' : 'failure';
  const request = normalizeReplayRequest(input?.request);
  if (!request) {
    return { reproduced: false, status: 0, bodyExcerpt: '', durationMs: 0, error: 'No request to replay' };
  }
  const baseUrl = typeof input?.baseUrl === 'string' ? input.baseUrl.trim() : '';
  if (!baseUrl) {
    return { reproduced: false, status: 0, bodyExcerpt: '', durationMs: 0, error: 'No baseUrl to replay against' };
  }

  ctx.progress?.(`Reproduciendo ${request.method} ${request.path} contra ${baseUrl}`);
  // The app will report this request again if it still fails: let ingest recognize the echo.
  ctx.config?.replayLedger?.record(request);
  const res = await replayRequest({
    baseUrl,
    request,
    fetchImpl: ctx.fetch,
    timeoutMs: ctx.config?.replayTimeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS,
    signal: ctx.signal,
  });
  if (ctx.signal?.aborted) throw new ConnectorError('Replay aborted', 'ABORTED', true);

  const reproduced = expect === 'failure' ? res.status >= 500 : res.status > 0 && res.status < 500;
  return {
    reproduced,
    status: res.status,
    bodyExcerpt: res.bodyExcerpt,
    durationMs: res.durationMs,
    url: res.url,
    ...(res.error ? { error: res.error } : {}),
  };
};
