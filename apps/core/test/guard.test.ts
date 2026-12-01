/**
 * Tunnel guard (public requests only reach ingest + health), repo allow-list on ingest, and loopback-only
 * agent registration (no SSRF before the token check).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { agentToken } from '../src/auth.ts';
import { hostnameOf, isAllowedPublicRoute, isLoopbackHostname, isLoopbackUrl, isPublicRequest, TUNNEL_FORBIDDEN_MESSAGE } from '../src/api/guard.ts';
import { REPO_ROOT } from './helpers/fake-agent.ts';
import { INGEST, MASTER, b1Report, startNexus, type TestNexus } from './helpers/nexus.ts';

const PUBLIC = 'example.ngrok-free.dev';
const blueCard = JSON.parse(readFileSync(join(REPO_ROOT, 'agents/blue/agent-card.json'), 'utf8')) as Record<string, unknown>;

/** Records every outbound URL; serves a card with a remote `url` from a fake loopback host; never leaves the machine. */
const fetchCalls: string[] = [];
const spyFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  fetchCalls.push(url);
  if (url.startsWith('http://127.0.0.1:9/')) {
    return new Response(JSON.stringify({ ...blueCard, url: 'http://evil.example/a2a' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) throw new TypeError(`fetch failed (offline test): ${url}`);
  return fetch(input, init);
};

let t: TestNexus;
beforeAll(async () => {
  t = await startNexus({ extra: { fetch: spyFetch } });
  t.nx.settings.update({ autoTrigger: false });
});
afterAll(async () => {
  await t.close();
});

const inject = (method: 'GET' | 'POST' | 'OPTIONS' | 'PUT', url: string, headers: Record<string, string> = {}, payload?: unknown) =>
  t.nx.app.inject({ method, url, headers, ...(payload !== undefined ? { payload: payload as object } : {}) });

describe('guard helpers', () => {
  it('classifies hosts, proxy headers and allowed public routes', () => {
    for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'LOCALHOST', 'localhost.']) expect(isLoopbackHostname(h), h).toBe(true);
    for (const h of [PUBLIC, '10.0.0.1', '0.0.0.0', '', 'localhost.evil.com', '127.0.0.1.nip.io']) expect(isLoopbackHostname(h), h).toBe(false);
    expect(hostnameOf('localhost:4000')).toBe('localhost');
    expect(hostnameOf('[::1]:4000')).toBe('::1');
    expect(isLoopbackUrl('http://localhost:4101')).toBe(true);
    expect(isLoopbackUrl('http://10.0.0.5:4101')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);

    expect(isPublicRequest({ host: 'localhost:4000' })).toBe(false);
    expect(isPublicRequest({ host: '127.0.0.1:4000', 'content-type': 'application/json' })).toBe(false);
    expect(isPublicRequest({ host: `${PUBLIC}` })).toBe(true);
    expect(isPublicRequest({})).toBe(true);
    expect(isPublicRequest({ host: 'localhost:4000', 'x-forwarded-for': '1.2.3.4' })).toBe(true);
    expect(isPublicRequest({ host: 'localhost:4000', 'x-forwarded-host': PUBLIC })).toBe(true);
    expect(isPublicRequest({ host: 'localhost:4000', 'ngrok-skip-browser-warning': '1' })).toBe(true);

    expect(isAllowedPublicRoute('POST', '/api/incidents')).toBe(true);
    expect(isAllowedPublicRoute('OPTIONS', '/api/incidents')).toBe(true);
    expect(isAllowedPublicRoute('GET', '/api/health?x=1')).toBe(true);
    expect(isAllowedPublicRoute('GET', '/api/incidents')).toBe(false);
    expect(isAllowedPublicRoute('POST', '/api/incidents/../runs')).toBe(false);
    expect(isAllowedPublicRoute('POST', '/api/runs')).toBe(false);
  });
});

describe('tunnel guard', () => {
  it('blocks every endpoint but ingest + health for public hosts', async () => {
    for (const [method, url] of [
      ['GET', '/api/runs'],
      ['GET', '/api/agents'],
      ['GET', '/api/stream'],
      ['GET', '/api/incidents'],
      ['GET', '/api/settings'],
      ['PUT', '/api/settings'],
      ['POST', '/api/demo/trigger'],
      ['GET', '/api/nope'],
      ['OPTIONS', '/api/runs'],
    ] as const) {
      const r = await inject(method, url, { host: PUBLIC });
      expect(r.statusCode, `${method} ${url}`).toBe(403);
      expect(r.json()).toEqual({ error: 'FORBIDDEN', message: TUNNEL_FORBIDDEN_MESSAGE });
    }
    expect((await inject('GET', '/api/health', { host: PUBLIC })).statusCode).toBe(200);
    // ingest reaches its handler (token check → 401, validation → 400, ok → 201)
    expect((await inject('POST', '/api/incidents', { host: PUBLIC, 'content-type': 'application/json' }, {})).statusCode).toBe(401);
    const bad = await inject('POST', '/api/incidents', { host: PUBLIC, 'x-nexus-ingest-token': INGEST, 'content-type': 'application/json' }, {});
    expect(bad.statusCode).toBe(400);
    const ok = await inject(
      'POST',
      '/api/incidents',
      { host: PUBLIC, 'x-forwarded-for': '203.0.113.7', 'ngrok-skip-browser-warning': '1', 'x-nexus-ingest-token': INGEST, 'content-type': 'application/json' },
      b1Report('guard-public-1'),
    );
    expect(ok.statusCode).toBe(201);
    // CORS preflight of the browser relay is allowed
    const pre = await inject('OPTIONS', '/api/incidents', {
      host: PUBLIC,
      origin: 'http://localhost:5173',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type,x-nexus-ingest-token,ngrok-skip-browser-warning',
    });
    expect(pre.statusCode).toBe(204);
  });

  it('local clients (agents, curl, UI through the Vite proxy) are unaffected; proxy headers make a request public', async () => {
    // Vite proxy: changeOrigin rewrites Host to localhost:4000 and xfwd is off (no X-Forwarded-*)
    expect((await inject('GET', '/api/runs', { host: 'localhost:4000' })).statusCode).toBe(200);
    expect((await inject('GET', '/api/agents', { host: '127.0.0.1:4000' })).statusCode).toBe(200);
    expect((await inject('GET', '/api/settings', { host: '[::1]:4000' })).statusCode).toBe(200);
    expect((await fetch(`${t.url}/api/runs`)).status).toBe(200);
    const proxied: Array<Record<string, string>> = [{ 'x-forwarded-for': '1.2.3.4' }, { 'x-forwarded-host': PUBLIC }, { 'ngrok-trace-id': 'abc' }];
    for (const h of proxied) {
      expect((await inject('GET', '/api/runs', { host: 'localhost:4000', ...h })).statusCode, JSON.stringify(h)).toBe(403);
    }
  });

  it('NEXUS_PUBLIC_API=1 disables the guard', async () => {
    const prev = process.env.NEXUS_PUBLIC_API;
    process.env.NEXUS_PUBLIC_API = '1';
    const open = await startNexus({ config: { publicApi: undefined } });
    try {
      expect((await open.nx.app.inject({ method: 'GET', url: '/api/runs', headers: { host: PUBLIC } })).statusCode).toBe(200);
    } finally {
      if (prev === undefined) delete process.env.NEXUS_PUBLIC_API;
      else process.env.NEXUS_PUBLIC_API = prev;
      await open.close();
    }
  });
});

describe('incident ingest repo allow-list', () => {
  const report = (id: string, repo?: string) => {
    const base = b1Report(id);
    const { repo: _drop, ...source } = base.source;
    return { ...base, source: repo === undefined ? source : { ...source, repo } };
  };
  const post = (nx: TestNexus, body: unknown) =>
    nx.nx.app.inject({ method: 'POST', url: '/api/incidents', headers: { 'x-nexus-ingest-token': INGEST, 'content-type': 'application/json' }, payload: body as object });

  it('accepts the demo repo (case-insensitive) or a missing repo, rejects others with 400', async () => {
    const evil = await post(t, report('repo-1', 'attacker/other'));
    expect(evil.statusCode).toBe(400);
    expect(evil.json()).toMatchObject({ error: 'REPO_NOT_ALLOWED' });
    expect(t.nx.incidents.list().some((i) => i.report.id === 'repo-1')).toBe(false);
    expect((await post(t, report('repo-2', 'JuanCCollazos/Nexus-Demo-Shop'))).statusCode).toBe(201);
    expect((await post(t, report('repo-3'))).statusCode).toBe(201);
  });

  it('NEXUS_ALLOWED_REPOS (comma-separated) replaces the default', async () => {
    const prev = process.env.NEXUS_ALLOWED_REPOS;
    process.env.NEXUS_ALLOWED_REPOS = 'acme/shop, acme/api';
    const other = await startNexus({ config: { allowedRepos: undefined } });
    try {
      other.nx.settings.update({ autoTrigger: false });
      expect((await post(other, report('env-1', 'juanccollazos/nexus-demo-shop'))).statusCode).toBe(400);
      expect((await post(other, report('env-2', 'acme/api'))).statusCode).toBe(201);
    } finally {
      if (prev === undefined) delete process.env.NEXUS_ALLOWED_REPOS;
      else process.env.NEXUS_ALLOWED_REPOS = prev;
      await other.close();
    }
  });
});

describe('agent registration is loopback-only', () => {
  afterEach(() => {
    fetchCalls.length = 0;
  });
  const register = (nx: TestNexus, url: string, token: string | null = agentToken(MASTER, 'blue')) =>
    nx.nx.app.inject({
      method: 'POST',
      url: '/api/agents/register',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      payload: { url },
    });

  it('refuses remote card URLs before fetching anything (any or no valid token)', async () => {
    const r = await register(t, 'http://10.0.0.5:4101');
    expect(r.statusCode).toBe(403);
    expect(r.json().message).toMatch(/not loopback/);
    expect((await register(t, 'http://metadata.internal/latest', 'bogus-token')).statusCode).toBe(403);
    expect((await register(t, 'http://10.0.0.5:4101', null)).statusCode).toBe(401);
    expect(fetchCalls).toEqual([]);
    expect(t.nx.registry.get('blue')).toBeUndefined();
  });

  it('refuses a loopback card whose A2A url points elsewhere (dispatches carry the agent token)', async () => {
    const r = await register(t, 'http://127.0.0.1:9');
    expect(r.statusCode).toBe(403);
    expect(r.json().message).toMatch(/card url http:\/\/evil\.example\/a2a is not loopback/);
    expect(fetchCalls).toEqual(['http://127.0.0.1:9/.well-known/agent-card.json']);
    expect(t.nx.registry.get('blue')).toBeUndefined();
  });

  it('NEXUS_ALLOW_REMOTE_AGENTS=1 lets remote URLs through to the card fetch', async () => {
    const prev = process.env.NEXUS_ALLOW_REMOTE_AGENTS;
    process.env.NEXUS_ALLOW_REMOTE_AGENTS = '1';
    const remote = await startNexus({ config: { allowRemoteAgents: undefined }, extra: { fetch: spyFetch } });
    try {
      const r = await register(remote, 'http://10.0.0.5:4101');
      expect(r.statusCode).toBe(400);
      expect(r.json()).toMatchObject({ error: 'CARD_UNREACHABLE' });
      expect(fetchCalls).toEqual(['http://10.0.0.5:4101/.well-known/agent-card.json']);
    } finally {
      if (prev === undefined) delete process.env.NEXUS_ALLOW_REMOTE_AGENTS;
      else process.env.NEXUS_ALLOW_REMOTE_AGENTS = prev;
      await remote.close();
    }
  });
});
