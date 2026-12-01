import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { BrainService, IncidentReport, IncidentView } from '@nexus/contracts';
import { createFakeBrain, type FakeBrain } from './fakes/brain.ts';
import { ConnectorError, type ConnectorContext } from '../src/connectors/types.ts';
import {
  analyzeReport,
  createDefaultConnectors,
  deployVerify,
  httpReplay,
  incidentTitle,
  incidentTriage,
  brainSimilarIncidents,
  scopeCheck,
  shaMatches,
} from '../src/connectors/index.ts';
import { stripRequestSuffix } from '../src/connectors/similar-incidents.ts';
import { ReplayLedger, replayFingerprint } from '../src/connectors/replay-ledger.ts';

// ------------------------------------------------------------------ helpers

function makeCtx(overrides: Partial<ConnectorContext> = {}) {
  const progress: string[] = [];
  const logs: Array<{ level: string; message: string }> = [];
  const controller = new AbortController();
  const brain = createFakeBrain({ seedDemo: true });
  const ctx: ConnectorContext = {
    brain,
    signal: controller.signal,
    runId: 'run_test',
    nodeId: 'test_node',
    iteration: 1,
    progress: (text) => progress.push(text),
    log: (level, message) => logs.push({ level, message }),
    config: { demoRepo: 'juanccollazos/nexus-demo-shop', deployPollMs: 20, replayTimeoutMs: 2000 },
    fetch: globalThis.fetch,
    ...overrides,
  };
  return { ctx, brain, progress, logs, controller };
}

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
const servers: Server[] = [];

async function startServer(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => handler(req, res, body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.closeAllConnections();
          s.close(() => resolve());
        }),
    ),
  );
});

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

const VERCEL_STACK = [
  "TypeError: Cannot read properties of undefined (reading 'percent')",
  '    at applyCoupon (/var/task/src/pricing.js:14:27)',
  '    at computeTotals (/var/task/src/pricing.js:40:10)',
  '    at handler (/var/task/api/checkout.js:22:18)',
  '    at Object.withMonitoring (/var/task/node_modules/x/index.js:1:1)',
  '    at node:internal/process/task_queues:95:5',
].join('\n');

function makeReport(overrides: Partial<IncidentReport> = {}): IncidentReport {
  return {
    id: 'evt_test_0001',
    source: {
      app: 'nexus-demo-shop',
      service: 'checkout-api',
      environment: 'production',
      baseUrl: 'https://nexus-demo-shop.vercel.app',
      commitSha: 'abc1234def',
      repo: 'juanccollazos/nexus-demo-shop',
    },
    occurredAt: '2026-12-01T10:00:00.000Z',
    error: {
      name: 'TypeError',
      message: "Cannot read properties of undefined (reading 'percent')",
      stack: VERCEL_STACK,
    },
    request: {
      method: 'POST',
      path: '/api/checkout',
      body: { items: [{ sku: 'CAM-001', quantity: 1 }], couponCode: 'NOEXISTE' },
    },
    route: '/api/checkout',
    severity: 'high',
    tags: {},
    ...overrides,
  };
}

function makeIncident(report: IncidentReport = makeReport()): IncidentView {
  return {
    id: 'inc_test1',
    title: incidentTitle(report),
    signature: 'sig_x',
    component: null,
    status: 'open',
    occurrences: 1,
    runId: null,
    report,
    createdAt: '2026-12-01T10:00:01.000Z',
    updatedAt: '2026-12-01T10:00:01.000Z',
  };
}

// ------------------------------------------------------------------ registry

describe('createDefaultConnectors', () => {
  it('registers the 5 built-in connectors under their uses ids', () => {
    expect(createDefaultConnectors().list()).toEqual([
      'brain.similar_incidents',
      'deploy.verify',
      'http.replay',
      'incident.triage',
      'scope.check',
    ]);
  });
});

// ------------------------------------------------------------------ incident.triage

describe('incident.triage', () => {
  it('maps a Vercel stack to repo .ts files, components and signature', async () => {
    const { ctx } = makeCtx();
    const out = await incidentTriage({ incident: makeIncident() }, ctx);
    expect(out.incidentId).toBe('inc_test1');
    expect(out.incidentKey).toBe('incident:inc_test1');
    expect(out.files).toEqual(['src/pricing.ts', 'api/checkout.ts']);
    expect(out.components).toEqual(['pricing', 'checkout-endpoint']);
    expect(out.signatureText).toBe('typeerror|cannot read properties of undefined (reading #)|src/pricing.ts#applycoupon');
    expect(out.signature).toMatch(/^sig_[0-9a-f]{12}$/);
    expect(out.repo).toBe('juanccollazos/nexus-demo-shop');
    expect(out.baseUrl).toBe('https://nexus-demo-shop.vercel.app');
    expect(out.commitSha).toBe('abc1234def');
    expect(out.severity).toBe('high');
    expect(out.occurredAt).toBe('2026-12-01T10:00:00.000Z');
    expect(out.request).toMatchObject({ method: 'POST', path: '/api/checkout' });
    expect(out.error).toMatchObject({ name: 'TypeError', stack: VERCEL_STACK });
    expect(out.title).toBe("TypeError: Cannot read properties of undefined (reading 'percent') — POST /api/checkout");
    expect(Object.keys(out).sort()).toEqual(
      [
        'incidentId',
        'incidentKey',
        'title',
        'signature',
        'signatureText',
        'components',
        'files',
        'repo',
        'baseUrl',
        'request',
        'error',
        'severity',
        'occurredAt',
        'commitSha',
      ].sort(),
    );
  });

  it('uses analyzeReport so signatures match ingestion', async () => {
    const { ctx, brain } = makeCtx();
    const report = makeReport();
    const out = await incidentTriage({ incident: makeIncident(report) }, ctx);
    const analysis = await analyzeReport(report, brain);
    expect(out.signature).toBe(analysis.signature);
    expect(analysis.frames[0]).toEqual({ fn: 'applyCoupon', file: 'src/pricing.ts', line: 14, col: 27 });
    expect(analysis.frames.map((f) => f.file)).toEqual(['src/pricing.ts', 'src/pricing.ts', 'api/checkout.ts']);
  });

  it('keeps the signature stable across numbers / quoted literals and changes it for another location', async () => {
    const brain = createFakeBrain({ seedDemo: true });
    const a = await analyzeReport(makeReport(), brain);
    const b = await analyzeReport(
      makeReport({
        error: {
          name: 'TypeError',
          message: 'Cannot read properties of undefined (reading "discount")',
          stack: VERCEL_STACK.replace(':14:27', ':99:3').replace(':40:10', ':41:2'),
        },
      }),
      brain,
    );
    expect(b.signature).toBe(a.signature);

    const r1 = await analyzeReport(
      makeReport({ error: { name: 'RangeError', message: 'Invalid total: NaN', stack: VERCEL_STACK } }),
      brain,
    );
    const r2 = await analyzeReport(
      makeReport({ error: { name: 'RangeError', message: 'Invalid total: -59000', stack: VERCEL_STACK } }),
      brain,
    );
    expect(r1.signature).toBe(r2.signature);
    expect(r1.signatureText).toBe('rangeerror|invalid total: #|src/pricing.ts#applycoupon');

    const other = await analyzeReport(
      makeReport({
        error: {
          name: 'TypeError',
          message: "Cannot read properties of undefined (reading 'percent')",
          stack: 'TypeError: x\n    at formatMoney (/var/task/src/currency.js:20:5)',
        },
      }),
      brain,
    );
    expect(other.signature).not.toBe(a.signature);
    expect(other.components).toEqual(['currency']);
  });

  it('parses file:// async frames, receivers, anonymous frames and /vercel/path0 roots', async () => {
    const brain = createFakeBrain({ seedDemo: true });
    const stack = [
      'Error: boom 42',
      '    at Array.map (<anonymous>)',
      '    at async Object.handler (file:///var/task/api/checkout.js:20:5)',
      '    at /vercel/path0/src/pricing.mjs:3:1',
      '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
    ].join('\n');
    const res = await analyzeReport(makeReport({ error: { name: 'Error', message: 'boom 42', stack } }), brain);
    expect(res.frames).toEqual([
      { fn: 'handler', file: 'api/checkout.ts', line: 20, col: 5 },
      { fn: '<anonymous>', file: 'src/pricing.ts', line: 3, col: 1 },
    ]);
    expect(res.signatureText).toBe('error|boom #|api/checkout.ts#handler');
    expect(res.components).toEqual(['checkout-endpoint', 'pricing']);
  });

  it('does not map .js → .ts when the Brain has no such File node', async () => {
    const brain = createFakeBrain({ seedDemo: true });
    const stack = 'Error: x\n    at helper (/var/task/src/unknown.js:1:2)';
    const res = await analyzeReport(makeReport({ error: { name: 'Error', message: 'x', stack } }), brain);
    expect(res.files).toEqual(['src/unknown.js']);
    expect(res.components).toEqual([]);
  });

  it('falls back to unknown#unknown without repo frames', async () => {
    const res = await analyzeReport(
      makeReport({ error: { name: 'Error', message: 'Failed after 3 retries', stack: undefined } }),
      null,
    );
    expect(res.signatureText).toBe('error|failed after # retries|unknown#unknown');
    expect(res.files).toEqual([]);
    expect(res.frames).toEqual([]);
  });

  it('works without a brain (no mapping, no components)', async () => {
    const res = await analyzeReport(makeReport(), null);
    expect(res.files).toEqual(['src/pricing.js', 'api/checkout.js']);
    expect(res.components).toEqual([]);
    expect(res.signatureText).toBe('typeerror|cannot read properties of undefined (reading #)|src/pricing.js#applycoupon');
  });

  it('never fails when the Brain throws (warns and continues)', async () => {
    const broken: BrainService = {
      ...createFakeBrain({ seedDemo: true }),
      getNodeByKey: async () => {
        throw new Error('db locked');
      },
    };
    const { ctx, logs } = makeCtx({ brain: broken });
    const out = await incidentTriage({ incident: makeIncident() }, ctx);
    expect(out.files).toEqual(['src/pricing.js', 'api/checkout.js']);
    expect(out.components).toEqual([]);
    expect(out.signature).toMatch(/^sig_[0-9a-f]{12}$/);
    expect(logs.filter((l) => l.level === 'warn')).toHaveLength(1);
    expect(logs[0]!.message).toContain('db locked');
  });

  it('defaults repo to config.demoRepo and rejects a missing incident', async () => {
    const { ctx } = makeCtx();
    const report = makeReport();
    delete report.source.repo;
    const out = await incidentTriage({ incident: makeIncident(report) }, ctx);
    expect(out.repo).toBe('juanccollazos/nexus-demo-shop');

    const err = await incidentTriage({ incident: null }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).retryable).toBe(false);
  });

  it('builds bounded titles', () => {
    const long = incidentTitle(makeReport({ error: { name: 'Error', message: 'x'.repeat(400) } }));
    expect(long.length).toBeLessThanOrEqual(160);
    expect(long.endsWith(' — POST /api/checkout')).toBe(true);
    expect(incidentTitle(makeReport({ request: undefined, route: undefined }))).toBe(
      "TypeError: Cannot read properties of undefined (reading 'percent')",
    );
  });
});

// ------------------------------------------------------------------ http.replay

describe('http.replay', () => {
  it('reproduces a 500 with a JSON body and query', async () => {
    let seen: { method?: string; url?: string; type?: string; body?: string } = {};
    const baseUrl = await startServer((req, res, body) => {
      seen = { method: req.method, url: req.url, type: req.headers['content-type'], body };
      sendJson(res, 500, { error: 'TypeError: boom', pad: 'y'.repeat(2000) });
    });
    const { ctx } = makeCtx();
    const out = await httpReplay(
      {
        baseUrl: `${baseUrl}/`,
        request: { method: 'post', path: '/api/checkout', query: { debug: '1' }, body: { couponCode: 'NOEXISTE' } },
        expect: 'failure',
      },
      ctx,
    );
    expect(out.reproduced).toBe(true);
    expect(out.status).toBe(500);
    expect(String(out.bodyExcerpt)).toContain('TypeError: boom');
    expect(String(out.bodyExcerpt).length).toBeLessThanOrEqual(500);
    expect(out.durationMs).toBeTypeOf('number');
    expect(out.error).toBeUndefined();
    expect(seen).toEqual({
      method: 'POST',
      url: '/api/checkout?debug=1',
      type: 'application/json',
      body: JSON.stringify({ couponCode: 'NOEXISTE' }),
    });
  });

  it('expect=success: 200 ⇒ reproduced, 500 ⇒ not', async () => {
    const baseUrl = await startServer((req, res) => sendJson(res, req.url === '/ok' ? 200 : 503, { ok: true }));
    const { ctx } = makeCtx();
    const ok = await httpReplay({ baseUrl, request: { method: 'GET', path: '/ok' }, expect: 'success' }, ctx);
    expect(ok).toMatchObject({ reproduced: true, status: 200 });
    const ko = await httpReplay({ baseUrl, request: { method: 'GET', path: '/ko' }, expect: 'success' }, ctx);
    expect(ko).toMatchObject({ reproduced: false, status: 503 });
  });

  it('never throws on network errors or timeouts', async () => {
    const closedUrl = await startServer(() => {});
    const port = new URL(closedUrl).port;
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    const { ctx } = makeCtx({ config: { replayTimeoutMs: 150 } });
    const refused = await httpReplay(
      { baseUrl: `http://127.0.0.1:${port}`, request: { method: 'GET', path: '/x' }, expect: 'failure' },
      ctx,
    );
    expect(refused).toMatchObject({ reproduced: false, status: 0, bodyExcerpt: '' });
    expect(refused.error).toMatch(/Request failed/);

    const hangingUrl = await startServer(() => {
      /* never responds */
    });
    const slow = await httpReplay(
      { baseUrl: hangingUrl, request: { method: 'GET', path: '/slow' }, expect: 'failure' },
      ctx,
    );
    expect(slow).toMatchObject({ reproduced: false, status: 0 });
    expect(slow.error).toMatch(/Timeout after 150 ms/);
  });

  it('returns the fixed shape when there is no request', async () => {
    const { ctx } = makeCtx();
    expect(await httpReplay({ baseUrl: 'http://127.0.0.1:1', request: null, expect: 'failure' }, ctx)).toEqual({
      reproduced: false,
      status: 0,
      bodyExcerpt: '',
      durationMs: 0,
      error: 'No request to replay',
    });
  });
});

// ------------------------------------------------------------------ brain.similar_incidents

describe('brain.similar_incidents', () => {
  function seedSimilar(brain: FakeBrain) {
    const inc = brain.addNode('Incident', 'incident:inc_old', 'TypeError en applyCoupon');
    const sol = brain.addNode('Solution', 'solution:run_1', 'Ignorar cupones desconocidos');
    const pat = brain.addNode('Pattern', 'pattern:missing-lookup-guard', 'Lookup sin guardia');
    const self = brain.addNode('Incident', 'incident:inc_test1', 'self');
    brain.similar = [
      { node: inc, score: 0.92, reason: 'same component', solutions: [sol], patterns: [pat] },
      { node: self, score: 1, reason: 'same signature', solutions: [], patterns: [] },
    ];
  }

  it('maps matches and normalizes single-string inputs', async () => {
    const { ctx, brain } = makeCtx();
    seedSimilar(brain);
    const calls: unknown[] = [];
    const orig = brain.findSimilarIncidents.bind(brain);
    brain.findSimilarIncidents = async (q) => {
      calls.push(q);
      return orig(q);
    };
    const out = await brainSimilarIncidents(
      { signature: 'sig_abc', components: 'pricing', text: 'TypeError percent', excludeKeys: 'incident:inc_test1' },
      ctx,
    );
    expect(calls[0]).toEqual({
      signature: 'sig_abc',
      components: ['pricing'],
      text: 'TypeError percent',
      excludeKeys: ['incident:inc_test1'],
      limit: 5,
    });
    expect(out).toEqual({
      matches: [
        {
          key: 'incident:inc_old',
          title: 'TypeError en applyCoupon',
          score: 0.92,
          reason: 'same component',
          solutions: [{ key: 'solution:run_1', label: 'Ignorar cupones desconocidos' }],
          patterns: [{ key: 'pattern:missing-lookup-guard', label: 'Lookup sin guardia' }],
        },
      ],
      count: 1,
      recurring: true,
    });
  });

  it('no matches ⇒ recurring false; brain failure ⇒ retryable ConnectorError', async () => {
    const { ctx, brain } = makeCtx();
    expect(await brainSimilarIncidents({ signature: 'sig_x', components: null, text: null, excludeKeys: null }, ctx)).toEqual({
      matches: [],
      count: 0,
      recurring: false,
    });
    brain.findSimilarIncidents = async () => {
      throw new Error('fts down');
    };
    const err = await brainSimilarIncidents({ signature: 'sig_x' }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).retryable).toBe(true);
  });
});

// ------------------------------------------------------------------ scope.check

describe('scope.check', () => {
  const { ctx } = makeCtx();
  const base = { allowed: ['src/pricing.ts'], expected: ['tests/pricing.test.ts'], alwaysAllowed: ['tests/'] };

  it('accepts planned files and always-allowed prefixes', async () => {
    const out = await scopeCheck(
      { ...base, changed: ['./src/pricing.ts', '/tests/pricing.test.ts', 'tests/new.test.ts'], justified: [] },
      ctx,
    );
    expect(out).toEqual({ ok: true, checked: 3, outOfScope: [] });
  });

  it('flags unjustified out-of-scope files', async () => {
    const out = await scopeCheck(
      { ...base, changed: ['src/pricing.ts', 'src/currency.ts'], justified: [{ file: 'src/currency.ts', justification: '  ' }] },
      ctx,
    );
    expect(out).toEqual({
      ok: false,
      checked: 2,
      outOfScope: [{ file: 'src/currency.ts', justified: false, justification: null }],
    });
  });

  it('accepts justified out-of-scope files', async () => {
    const out = await scopeCheck(
      {
        ...base,
        changed: ['src/pricing.ts', 'src/currency.ts'],
        justified: [{ file: './src/currency.ts', justification: 'formatMoney comparte el cálculo del total' }],
      },
      ctx,
    );
    expect(out).toEqual({
      ok: true,
      checked: 2,
      outOfScope: [
        { file: 'src/currency.ts', justified: true, justification: 'formatMoney comparte el cálculo del total' },
      ],
    });
  });

  it('normalizes single-string and null inputs (JSONata collapse)', async () => {
    const out = await scopeCheck(
      {
        allowed: 'src/pricing.ts',
        expected: null,
        changed: 'src/catalog.ts',
        justified: { file: 'src/catalog.ts', justification: 'sku lookup' },
        alwaysAllowed: 'tests/',
      },
      ctx,
    );
    expect(out).toEqual({
      ok: true,
      checked: 1,
      outOfScope: [{ file: 'src/catalog.ts', justified: true, justification: 'sku lookup' }],
    });
    expect(await scopeCheck({}, ctx)).toEqual({ ok: true, checked: 0, outOfScope: [] });
  });
});

// ------------------------------------------------------------------ deploy.verify

describe('deploy.verify', () => {
  const EXPECTED = 'abc1234567890abcdef1234567890abcdef12345';

  async function startApp(opts: { flipAfter: number; checkoutStatus: number; sha?: () => string }) {
    let versionCalls = 0;
    const baseUrl = await startServer((req, res) => {
      if (req.url?.startsWith('/api/version')) {
        versionCalls++;
        const sha = opts.sha ? opts.sha() : versionCalls > opts.flipAfter ? EXPECTED : 'def5678999999999';
        return sendJson(res, 200, { sha, ref: 'main', deployedAt: 'now', env: 'production' });
      }
      if (req.url === '/api/checkout') return sendJson(res, opts.checkoutStatus, { total: 1 });
      sendJson(res, 404, { error: 'not found' });
    });
    return { baseUrl, calls: () => versionCalls };
  }

  const replay = { method: 'POST', path: '/api/checkout', body: { couponCode: 'NOEXISTE' } };

  it('waits for the expected sha then verifies the fix', async () => {
    const app = await startApp({ flipAfter: 2, checkoutStatus: 200 });
    const { ctx, progress } = makeCtx();
    const out = await deployVerify({ baseUrl: app.baseUrl, expectedSha: 'abc1234', replay }, ctx);
    expect(out).toMatchObject({
      verified: true,
      deployedSha: EXPECTED,
      url: app.baseUrl,
      replay: { status: 200, ok: true },
    });
    expect(out.waitedMs).toBeGreaterThanOrEqual(30);
    expect(app.calls()).toBe(3);
    const waiting = progress.filter((p) => p.startsWith('Esperando despliegue de abc1234 (producción sirve def5678'));
    expect(waiting).toHaveLength(2);
  });

  it('fails non-retryably when the fix is not effective', async () => {
    const app = await startApp({ flipAfter: 0, checkoutStatus: 500 });
    const { ctx } = makeCtx();
    const err = await deployVerify({ baseUrl: app.baseUrl, expectedSha: EXPECTED, replay }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).message).toBe('Fix not effective in production');
    expect((err as ConnectorError).code).toBe('FIX_NOT_EFFECTIVE');
    expect((err as ConnectorError).retryable).toBe(false);
  });

  it('stops when the signal aborts', async () => {
    const app = await startApp({ flipAfter: Number.POSITIVE_INFINITY, checkoutStatus: 200 });
    const { ctx, controller } = makeCtx();
    setTimeout(() => controller.abort(), 80);
    const err = await deployVerify({ baseUrl: app.baseUrl, expectedSha: EXPECTED, replay }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).code).toBe('ABORTED');
    expect(app.calls()).toBeGreaterThanOrEqual(2);
  });

  it('rejects missing input non-retryably', async () => {
    const { ctx } = makeCtx();
    const err = await deployVerify({ baseUrl: 'http://x', expectedSha: null, replay }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).retryable).toBe(false);
  });

  it('matches SHAs by ≥7-char prefix in either direction', () => {
    expect(shaMatches(EXPECTED, 'abc1234')).toBe(true);
    expect(shaMatches('abc1234', EXPECTED)).toBe(true);
    expect(shaMatches(EXPECTED, 'abc12')).toBe(false);
    expect(shaMatches(null, EXPECTED)).toBe(false);
  });
});

// ------------------------------------------------------------------ deploy.verify: transient replay retries

describe('deploy.verify replay retries', () => {
  const SHA = 'abc1234567890abcdef1234567890abcdef12345';
  const replay = { method: 'POST', path: '/api/checkout', body: { couponCode: 'NOEXISTE' } };

  /** App already serving SHA; /api/checkout answers statuses[i] (last one repeats). */
  async function startApp(statuses: number[]) {
    let checkoutCalls = 0;
    const baseUrl = await startServer((req, res) => {
      if (req.url?.startsWith('/api/version')) return sendJson(res, 200, { sha: SHA });
      if (req.url === '/api/checkout') {
        const status = statuses[Math.min(checkoutCalls, statuses.length - 1)]!;
        checkoutCalls++;
        return sendJson(res, status, { status });
      }
      sendJson(res, 404, {});
    });
    return { baseUrl, calls: () => checkoutCalls };
  }
  const ctxWithRetry = (overrides: Partial<ConnectorContext> = {}) =>
    makeCtx({ config: { deployPollMs: 20, replayTimeoutMs: 2000, replayRetryMs: 15 }, ...overrides });

  it('retries 502/503/504 and decides on the first definitive answer', async () => {
    const app = await startApp([503, 502, 200]);
    const { ctx, progress, logs } = ctxWithRetry();
    const out = await deployVerify({ baseUrl: app.baseUrl, expectedSha: SHA, replay }, ctx);
    expect(out).toMatchObject({ verified: true, replay: { status: 200, ok: true } });
    expect(app.calls()).toBe(3);
    expect(progress.filter((p) => p.includes('reintento'))).toHaveLength(2);
    expect(logs.filter((l) => l.level === 'warn')).toHaveLength(2);
  });

  it('gives up after 3 retries (4 attempts): persistent 504 ⇒ FIX_NOT_EFFECTIVE (non-retryable)', async () => {
    const app = await startApp([504]);
    const { ctx } = ctxWithRetry();
    const err = await deployVerify({ baseUrl: app.baseUrl, expectedSha: SHA, replay }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectorError);
    expect((err as ConnectorError).code).toBe('FIX_NOT_EFFECTIVE');
    expect(app.calls()).toBe(4);
  });

  it('does not retry a plain 500 (the fix is not effective)', async () => {
    const app = await startApp([500, 200]);
    const { ctx } = ctxWithRetry();
    const err = await deployVerify({ baseUrl: app.baseUrl, expectedSha: SHA, replay }, ctx).catch((e: unknown) => e);
    expect((err as ConnectorError).code).toBe('FIX_NOT_EFFECTIVE');
    expect(app.calls()).toBe(1);
  });

  it('retries network errors (status 0) and records each replay in the ledger', async () => {
    const app = await startApp([200]);
    let failures = 2;
    const flakyFetch: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/api/checkout') && failures-- > 0) throw new TypeError('fetch failed');
      return fetch(input, init);
    };
    const ledger = new ReplayLedger();
    const { ctx } = ctxWithRetry({ fetch: flakyFetch });
    ctx.config.replayLedger = ledger;
    const out = await deployVerify({ baseUrl: app.baseUrl, expectedSha: SHA, replay }, ctx);
    expect(out).toMatchObject({ verified: true, replay: { status: 200 } });
    expect(app.calls()).toBe(1);
    expect(ledger.size()).toBe(3);
  });
});

// ------------------------------------------------------------------ brain.similar_incidents: recurrence threshold

describe('brain.similar_incidents recurrence threshold (B1/B2/B3)', () => {
  const B1 = "TypeError: Cannot read properties of undefined (reading 'percent') — POST /api/checkout";
  const B2 = 'RangeError: Invalid total: NaN — POST /api/checkout';
  const B3 = "TypeError: Cannot read properties of undefined (reading 'symbol') — POST /api/checkout";

  function brainWith(score: number, reason: string) {
    const { ctx, brain } = makeCtx();
    const b1 = brain.addNode('Incident', 'incident:inc_b1', B1);
    brain.similar = [{ node: b1, score, reason, solutions: [], patterns: [] }];
    const queries: Array<{ text?: string }> = [];
    const orig = brain.findSimilarIncidents.bind(brain);
    brain.findSimilarIncidents = async (q) => {
      queries.push(q);
      return orig(q);
    };
    return { ctx, queries };
  }

  it('strips the trailing " — METHOD /path" shared by every checkout incident', () => {
    expect(stripRequestSuffix(B1)).toBe("TypeError: Cannot read properties of undefined (reading 'percent')");
    expect(stripRequestSuffix('RangeError: x… — GET /api/version?x=1')).toBe('RangeError: x…');
    expect(stripRequestSuffix('Error: plain')).toBe('Error: plain');
    expect(stripRequestSuffix(' — POST /api/checkout')).toBe('— POST /api/checkout');
  });

  it('B2 vs B1 (same component pricing, 0.6) ⇒ recurring; the query text has no request suffix', async () => {
    const { ctx, queries } = brainWith(0.6, 'mismo componente');
    const out = await brainSimilarIncidents({ signature: 'sig_b2', components: ['pricing'], text: B2, excludeKeys: ['incident:inc_b2'] }, ctx);
    expect(out).toMatchObject({ count: 1, recurring: true, matches: [{ key: 'incident:inc_b1', score: 0.6 }] });
    expect(queries[0]!.text).toBe('RangeError: Invalid total: NaN');
  });

  it('B3 (currency) text-only match at 0.178 ⇒ dropped, not recurring', async () => {
    const { ctx } = brainWith(0.178, 'texto similar');
    const out = await brainSimilarIncidents({ signature: 'sig_b3', components: ['currency'], text: B3, excludeKeys: [] }, ctx);
    expect(out).toEqual({ matches: [], count: 0, recurring: false });
  });

  it('keeps weak matches ≥ 0.3 with their score but they do not make it recurring', async () => {
    const { ctx } = brainWith(0.32, 'texto similar');
    const out = await brainSimilarIncidents({ signature: 'sig_x', text: B3 }, ctx);
    expect(out).toMatchObject({ count: 1, recurring: false, matches: [{ score: 0.32 }] });
  });
});

// ------------------------------------------------------------------ replay ledger (echo of NEXUS' own replays)

describe('ReplayLedger', () => {
  it('fingerprints method + path + body (key order, string bodies and query strings do not matter)', () => {
    const a = replayFingerprint({ method: 'post', path: '/api/checkout?x=1', body: { items: [{ sku: 'A', quantity: 1 }], couponCode: 'NOEXISTE' } });
    const b = replayFingerprint({ method: 'POST', path: '/api/checkout', body: '{"couponCode":"NOEXISTE","items":[{"quantity":1,"sku":"A"}]}' });
    expect(a).toBe(b);
    expect(replayFingerprint({ method: 'POST', path: '/api/checkout', body: { couponCode: 'OTRO' } })).not.toBe(a);
    expect(replayFingerprint({ method: 'GET', path: '/api/checkout' })).not.toBe(a);
    expect(replayFingerprint({ method: 'POST', path: '' })).toBeNull();
  });

  it('each record is consumed once and expires after the TTL', () => {
    let now = 1000;
    const ledger = new ReplayLedger(60_000, () => now);
    const req = { method: 'POST', path: '/api/checkout', body: { couponCode: 'NOEXISTE' } };
    expect(ledger.consume(req)).toBe(false);
    ledger.record(req);
    ledger.record(req);
    expect(ledger.consume(req)).toBe(true);
    expect(ledger.consume(req)).toBe(true);
    expect(ledger.consume(req)).toBe(false);
    ledger.record(req);
    now += 60_001;
    expect(ledger.consume(req)).toBe(false);
    expect(ledger.size()).toBe(0);
  });

  it('http.replay records what it replays', async () => {
    const baseUrl = await startServer((_req, res) => sendJson(res, 500, { error: 'boom' }));
    const ledger = new ReplayLedger();
    const { ctx } = makeCtx();
    ctx.config.replayLedger = ledger;
    const request = { method: 'POST', path: '/api/checkout', body: { couponCode: 'NOEXISTE' } };
    const out = await httpReplay({ baseUrl, request, expect: 'failure' }, ctx);
    expect(out.reproduced).toBe(true);
    expect(ledger.consume(request)).toBe(true);
  });
});
