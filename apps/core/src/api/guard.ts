/**
 * Tunnel guard: core is exposed to the internet through ngrok only so the monitored app can report incidents.
 * A request is "public" when its Host is not loopback or it carries proxy headers (X-Forwarded-For/-Host,
 * Forwarded, any `ngrok-*`). Public requests may only reach the ingest endpoint (+ its CORS preflight) and
 * the health check. Local clients (agents, curl, the UI through the Vite proxy — `changeOrigin` rewrites Host
 * to localhost:4000 and `xfwd` is off, so no X-Forwarded-* is added) are unaffected.
 */
import type { FastifyInstance } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';

export const TUNNEL_FORBIDDEN_MESSAGE = 'Endpoint no disponible a través del túnel público';

/** True for localhost, 127.0.0.0/8 and ::1 (brackets and a trailing dot are tolerated). */
export function isLoopbackHostname(hostname: string | null | undefined): boolean {
  const h = String(hostname ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '');
  if (!h) return false;
  return h === 'localhost' || h === '::1' || h === '::ffff:127.0.0.1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** Hostname part of a Host header value ("localhost:4000" → "localhost", "[::1]:4000" → "::1"). */
export function hostnameOf(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : h;
  }
  const parts = h.split(':');
  return parts.length === 2 ? parts[0]! : h;
}

/** True for a URL whose host is loopback (used for agent registration URLs). Invalid URLs ⇒ false. */
export function isLoopbackUrl(url: string | null | undefined): boolean {
  try {
    return isLoopbackHostname(new URL(String(url ?? '')).hostname);
  } catch {
    return false;
  }
}

const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'forwarded'];

export function isPublicRequest(headers: IncomingHttpHeaders): boolean {
  const host = Array.isArray(headers.host) ? headers.host[0] : headers.host;
  if (!host || !isLoopbackHostname(hostnameOf(host))) return true;
  for (const name of Object.keys(headers)) {
    const n = name.toLowerCase();
    if (PROXY_HEADERS.includes(n) || n.startsWith('ngrok-')) return true;
  }
  return false;
}

/** Endpoints reachable through the public tunnel. */
export function isAllowedPublicRoute(method: string, url: string): boolean {
  const path = url.split('?')[0]!;
  const m = method.toUpperCase();
  if (path === '/api/incidents') return m === 'POST' || m === 'OPTIONS';
  if (path === '/api/health') return m === 'GET' || m === 'HEAD';
  return false;
}

/** Registers the guard as the first onRequest hook (before CORS, so public preflights are filtered too). */
export function registerTunnelGuard(app: FastifyInstance) {
  app.addHook('onRequest', async (req, reply) => {
    if (!isPublicRequest(req.headers) || isAllowedPublicRoute(req.method, req.url)) return;
    reply.code(403).send({ error: 'FORBIDDEN', message: TUNNEL_FORBIDDEN_MESSAGE });
    return reply;
  });
}
