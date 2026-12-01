/**
 * `deploy.verify` connector: waits until production serves the expected commit (`GET /api/version`), then replays
 * the incident request — it must no longer fail (status < 500).
 */
import { ConnectorError, type Connector, type ConnectorContext } from './types.ts';
import {
  DEFAULT_REPLAY_TIMEOUT_MS,
  normalizeReplayRequest,
  replayRequest,
  type ReplayRequestSpec,
  type ReplayResponse,
} from './http-replay.ts';

const DEFAULT_POLL_MS = 5000;
const MIN_PREFIX = 7;
/** Extra replay attempts when the result is transient (network error or 502/503/504). */
export const REPLAY_RETRIES = 3;
const DEFAULT_REPLAY_RETRY_MS = 3000;

const isTransientReplay = (status: number) => status === 0 || status === 502 || status === 503 || status === 504;

async function replayOnce(ctx: ConnectorContext, baseUrl: string, request: ReplayRequestSpec, timeoutMs: number): Promise<ReplayResponse> {
  ctx.config?.replayLedger?.record(request);
  const res = await replayRequest({ baseUrl, request, fetchImpl: ctx.fetch, timeoutMs, signal: ctx.signal });
  if (ctx.signal.aborted) throw abortedError();
  return res;
}

/** True when both SHAs denote the same commit (equal, or one is a ≥7-char prefix of the other). */
export function shaMatches(deployed: string | null | undefined, expected: string | null | undefined): boolean {
  const d = (deployed ?? '').trim().toLowerCase();
  const e = (expected ?? '').trim().toLowerCase();
  if (!d || !e) return false;
  if (d === e) return true;
  if (e.length >= MIN_PREFIX && d.startsWith(e)) return true;
  if (d.length >= MIN_PREFIX && e.startsWith(d)) return true;
  return false;
}

const short = (sha: string | null) => (sha ? sha.slice(0, 7) : 'desconocido');

function abortedError(): ConnectorError {
  return new ConnectorError('Deploy verification aborted', 'ABORTED', true);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(abortedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readDeployedSha(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<{ sha: string | null; error?: string }> {
  try {
    const res = await fetchImpl(url, {
      headers: { accept: 'application/json', 'cache-control': 'no-cache' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (!res.ok) return { sha: null, error: `HTTP ${res.status}` };
    const data = (await res.json()) as { sha?: unknown };
    return { sha: typeof data?.sha === 'string' && data.sha.trim() ? data.sha.trim() : null };
  } catch (err) {
    return { sha: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export const deployVerify: Connector = async (input, ctx) => {
  const baseUrl = typeof input?.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : '';
  const expectedSha = typeof input?.expectedSha === 'string' ? input.expectedSha.trim() : '';
  if (!baseUrl || !expectedSha) {
    throw new ConnectorError('deploy.verify requires baseUrl and expectedSha', 'INVALID_INPUT', false);
  }

  const pollMs = Math.max(1, ctx.config?.deployPollMs ?? DEFAULT_POLL_MS);
  const timeoutMs = ctx.config?.replayTimeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS;
  const versionUrl = `${baseUrl}/api/version`;
  const started = Date.now();

  let deployedSha: string | null = null;
  for (;;) {
    if (ctx.signal.aborted) throw abortedError();
    const version = await readDeployedSha(ctx.fetch, versionUrl, timeoutMs, ctx.signal);
    if (ctx.signal.aborted) throw abortedError();
    deployedSha = version.sha;
    if (shaMatches(deployedSha, expectedSha)) break;
    const waited = Math.round((Date.now() - started) / 1000);
    ctx.progress(
      `Esperando despliegue de ${short(expectedSha)} (producción sirve ${short(deployedSha)}` +
        `${version.error ? `, error: ${version.error}` : ''}) · ${waited} s`,
    );
    await sleep(pollMs, ctx.signal);
  }
  const waitedMs = Date.now() - started;
  ctx.progress(`Despliegue ${short(deployedSha)} activo en producción; verificando la corrección`);

  const request = normalizeReplayRequest(input?.replay);
  if (!request) {
    ctx.log('warn', 'deploy.verify: no request to replay; deployment verified without functional check');
    return {
      verified: true,
      deployedSha,
      url: baseUrl,
      waitedMs,
      replay: { status: 0, ok: true, bodyExcerpt: '', skipped: true },
    };
  }

  // Transient failures (network / 502-504 while the new deployment warms up) are retried before deciding.
  const retryMs = Math.max(1, ctx.config?.replayRetryMs ?? DEFAULT_REPLAY_RETRY_MS);
  let res = await replayOnce(ctx, baseUrl, request, timeoutMs);
  for (let retry = 1; retry <= REPLAY_RETRIES && isTransientReplay(res.status); retry++) {
    ctx.progress(
      `Replay transitorio (${res.status === 0 ? (res.error ?? 'sin respuesta') : `HTTP ${res.status}`}); ` +
        `reintento ${retry}/${REPLAY_RETRIES} en ${Math.round(retryMs / 100) / 10} s`,
    );
    ctx.log('warn', `deploy.verify: transient replay result ${res.status}${res.error ? ` (${res.error})` : ''}; retry ${retry}/${REPLAY_RETRIES}`);
    await sleep(retryMs, ctx.signal);
    res = await replayOnce(ctx, baseUrl, request, timeoutMs);
  }
  const replay = { status: res.status, ok: res.status > 0 && res.status < 500, bodyExcerpt: res.bodyExcerpt };

  if (res.status === 0) {
    throw new ConnectorError(`Replay request failed: ${res.error ?? 'no response'}`, 'REPLAY_FAILED', true, {
      deployedSha,
      replay,
    });
  }
  if (res.status >= 500) {
    throw new ConnectorError('Fix not effective in production', 'FIX_NOT_EFFECTIVE', false, { deployedSha, replay });
  }
  return { verified: true, deployedSha, url: baseUrl, waitedMs, replay };
};
