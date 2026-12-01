import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { IncidentReportSchema, type IncidentView, type IngestResponse } from '@nexus/contracts';
import { redact, REDACTED } from '../src/util.ts';
import { analyzeReport } from '../src/connectors/triage.ts';
import type { Connector } from '../src/connectors/types.ts';
import { createFakeBrain } from './fakes/brain.ts';
import { FakeAgent } from './helpers/fake-agent.ts';
import { B1_STACK, INGEST, MASTER, b1Report, startNexus, yaml, type TestNexus } from './helpers/nexus.ts';

const RAW = 'raw-secret-123';
const RAW_MERGE = 'raw-merge-456';
const echoed: unknown[] = [];
const connectors: Record<string, Connector> = {
  'test.secret': async () => ({ token: RAW, nested: { mergeToken: RAW_MERGE, list: [{ secret: 's3' }] }, ok: true }),
  'test.echo': async (input) => {
    echoed.push(input);
    return { got: input.token === RAW };
  },
  'http.replay': async () => ({ reproduced: true, status: 500, bodyExcerpt: '{"error":"boom"}', durationMs: 3 }),
};

let t: TestNexus;
const agents: FakeAgent[] = [];
const get = async (p: string, headers: Record<string, string> = {}) => {
  const r = await fetch(`${t.url}${p}`, { headers });
  return { status: r.status, text: await r.text() };
};
const ingest = (body: unknown, token: string | null = INGEST) =>
  fetch(`${t.url}/api/incidents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-nexus-ingest-token': token } : {}) },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  t = await startNexus({ connectors });
});
afterAll(async () => {
  for (const id of t.nx.engine.activeRunIds()) t.nx.engine.cancelRun(id);
  await t.close();
  for (const a of agents) await a.stop();
});

describe('redact()', () => {
  it('replaces sensitive keys deeply (case-insensitive) without touching other values', () => {
    const input = {
      token: 'a',
      Authorization: 'Bearer x',
      nested: { mergeToken: 'b', keep: 'tokenish', arr: [{ secret: 'c' }, { other: 1 }] },
      nullToken: { token: null },
    };
    expect(redact(input)).toEqual({
      token: REDACTED,
      Authorization: REDACTED,
      nested: { mergeToken: REDACTED, keep: 'tokenish', arr: [{ secret: REDACTED }, { other: 1 }] },
      nullToken: { token: null },
    });
    expect(input.token).toBe('a'); // no mutation
  });
});

describe('redaction in API, events, records and SSE', () => {
  it('never exposes raw secrets while the engine keeps raw values internally', async () => {
    const cw = t.nx.workflows.registerYaml(
      yaml(`
id: redaction-test
version: 1
name: redaction
nodes:
  - { id: issue, kind: system, name: issue, uses: test.secret }
  - id: use
    kind: system
    name: use
    uses: test.echo
    input: { token: "{{ nodes.issue.output.token }}", mergeToken: "{{ nodes.issue.output.nested.mergeToken }}" }
outputs:
  token: "{{ nodes.issue.output.token }}"
  got: "{{ nodes.use.output.got }}"
`),
      'test',
    );
    // subscribe to SSE before starting
    const ctrl = new AbortController();
    const sse = await fetch(`${t.url}/api/stream?after=0`, { signal: ctrl.signal });
    expect(sse.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = sse.body!.getReader();
    let sseText = '';
    const pump = (async () => {
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          sseText += dec.decode(value);
        }
      } catch {
        /* aborted */
      }
    })();

    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: { authorization: 'Bearer zzz' } });
    const summary = await t.waitRun(run.id);
    expect(summary.status).toBe('completed');
    // the engine used the raw value for templates
    expect(echoed.at(-1)).toEqual({ token: RAW, mergeToken: RAW_MERGE });
    await new Promise((r) => setTimeout(r, 100));
    ctrl.abort();
    await pump;

    const detail = await get(`/api/runs/${run.id}`);
    const events = await get(`/api/runs/${run.id}/events`);
    const record = await get(`/api/runs/${run.id}/record`);
    const list = await get(`/api/runs`);
    for (const body of [detail.text, events.text, record.text, list.text, sseText]) {
      expect(body).not.toContain(RAW);
      expect(body).not.toContain(RAW_MERGE);
      expect(body).not.toContain('Bearer zzz');
    }
    expect(detail.status).toBe(200);
    expect(JSON.parse(detail.text).output).toEqual({ token: REDACTED, got: true });
    expect(sseText).toContain(`"runId":"${run.id}"`);
    expect(sseText).toMatch(/id: \d+\nevent: node\.updated\ndata: /);
    // DB rows are redacted too
    const dbDump = JSON.stringify(t.nx.db.prepare('SELECT view FROM node_states').all()) + JSON.stringify(t.nx.db.prepare('SELECT * FROM node_tasks').all());
    expect(dbDump).not.toContain(RAW);
  });

  it('replays SSE from Last-Event-ID with the runId filter', async () => {
    const cw = t.nx.workflows.get('redaction-test')!;
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    await t.waitRun(run.id);
    const evs = t.nx.events.list({ runId: run.id });
    const mid = evs[Math.floor(evs.length / 2)]!.seq;
    const ctrl = new AbortController();
    const res = await fetch(`${t.url}/api/stream?runId=${run.id}`, { headers: { 'last-event-id': String(mid) }, signal: ctrl.signal });
    const reader = res.body!.getReader();
    let text = '';
    const dec = new TextDecoder();
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && !text.includes(`id: ${evs.at(-1)!.seq}\n`)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
    ctrl.abort();
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids[0]).toBe(evs.find((e) => e.seq > mid)!.seq);
    expect(ids.at(-1)).toBe(evs.at(-1)!.seq);
    expect(ids.every((id, i) => i === 0 || id > ids[i - 1]!)).toBe(true);
  });

  it('GET /api/runs/:id/record: UI allowed, agents need runs:read', async () => {
    const yellow = await new FakeAgent({ id: 'yellow', masterSecret: MASTER, handlers: {} }).start();
    agents.push(yellow);
    await yellow.register(t.url);
    const runId = t.nx.views.list({ limit: 1 })[0]!.id;
    expect((await get(`/api/runs/${runId}/record`)).status).toBe(200);
    expect((await yellow.call(t.url, 'GET', `/api/runs/${runId}/record`)).status).toBe(403);
    expect((await get(`/api/runs/${runId}/record`, { authorization: 'Bearer nope' })).status).toBe(401);
  });
});

describe('incident ingestion', () => {
  it('requires the ingest token and validates the report', async () => {
    expect((await ingest(b1Report(), null)).status).toBe(401);
    expect((await ingest(b1Report(), 'wrong-token')).status).toBe(401);
    const bad = await ingest({ source: { app: 'x' } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe('VALIDATION');
  });

  it('is idempotent by client report id', async () => {
    t.nx.settings.update({ autoTrigger: false });
    const r1 = await ingest(b1Report('client-123'));
    expect(r1.status).toBe(201);
    const b1 = (await r1.json()) as IngestResponse;
    expect(b1).toMatchObject({ runId: null, deduplicated: false });
    const r2 = await ingest(b1Report('client-123'));
    const b2 = (await r2.json()) as IngestResponse;
    expect(b2).toEqual({ incidentId: b1.incidentId, runId: null, deduplicated: true });
    const inc = t.nx.incidents.get(b1.incidentId)!;
    expect(inc.occurrences).toBe(1);
    expect(inc.status).toBe('open');
    expect(inc.component).toBe('pricing');
    expect(inc.signature).toMatch(/^sig_[0-9a-f]{12}$/);
  });

  it('auto-triggers the pinned version with chaos once, dedups by signature while the run is active', async () => {
    t.nx.settings.update({ autoTrigger: true, chaosNextIncident: true, triggerVersions: { 'autonomous-maintenance': 1 } });
    const report = { ...b1Report(), error: { ...b1Report().error, message: "Cannot read properties of undefined (reading 'discount')" } };
    const r1 = (await (await ingest(report)).json()) as IngestResponse;
    expect(r1.runId).toMatch(/^run_/);
    expect(r1.deduplicated).toBe(false);
    const run = t.nx.views.summary(r1.runId!)!;
    expect(run).toMatchObject({ workflowId: 'autonomous-maintenance', workflowVersion: 1, status: 'running' });
    expect(run.options).toMatchObject({ chaos: true, maxIterations: 3 });
    expect(run.trigger).toMatchObject({ kind: 'event', event: 'incident.created', incidentId: r1.incidentId });
    expect(t.nx.settings.get().chaosNextIncident).toBe(false);
    const inc = t.nx.incidents.get(r1.incidentId)!;
    expect(inc).toMatchObject({ status: 'processing', runId: r1.runId });

    // same signature while running ⇒ occurrences++
    const r2 = (await (await ingest(report)).json()) as IngestResponse;
    expect(r2).toEqual({ incidentId: r1.incidentId, runId: r1.runId, deduplicated: true });
    expect(t.nx.incidents.get(r1.incidentId)!.occurrences).toBe(2);

    // triage ran with the real connector + fake brain; analyze waits for BLUE
    for (let i = 0; i < 100; i++) {
      const n = t.nx.views.detail(r1.runId!)!.nodes.find((x) => x.nodeId === 'analyze')!;
      if (n.status === 'waiting') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const nodes = t.nx.views.detail(r1.runId!)!.nodes;
    const triage = nodes.find((x) => x.nodeId === 'triage')!;
    expect(triage.output).toMatchObject({ files: ['src/pricing.ts', 'api/checkout.ts'], components: ['pricing', 'checkout-endpoint'] });
    expect(nodes.find((x) => x.nodeId === 'analyze')!.progress).toBe('Sin agente disponible para incident.analyze');

    // a second run of a different incident does not get chaos
    const other = { ...b1Report(), error: { name: 'RangeError', message: 'Invalid total NaN', stack: B1_STACK } };
    const r3 = (await (await ingest(other)).json()) as IngestResponse;
    expect(t.nx.views.summary(r3.runId!)!.options.chaos).toBe(false);

    t.nx.engine.cancelRun(r1.runId!);
    t.nx.engine.cancelRun(r3.runId!);
    await t.waitRun(r1.runId!);
    expect(t.nx.incidents.get(r1.incidentId)!.status).toBe('unresolved');
    const list = (await (await fetch(`${t.url}/api/incidents`)).json()) as IncidentView[];
    expect(list.map((x) => x.id)).toContain(r1.incidentId);
  });
});

describe('brain + bus endpoints', () => {
  it('GET /api/brain/nodes/by-key', async () => {
    const ok = await get('/api/brain/nodes/by-key?type=File&key=file:src/pricing.ts');
    expect(ok.status).toBe(200);
    const d = JSON.parse(ok.text);
    expect(d.node.key).toBe('file:src/pricing.ts');
    expect(d.incoming[0].node.key).toBe('component:pricing');
    expect((await get('/api/brain/nodes/by-key?type=File&key=file:nope.ts')).status).toBe(404);
    expect((await get('/api/brain/nodes/by-key?type=Nope&key=x')).status).toBe(400);
  });

  it('POST /api/bus/send resolves role:<skill> and enforces bus:send', async () => {
    const yellow = await new FakeAgent({ id: 'yellow', masterSecret: MASTER, handlers: {} }).start();
    const red = await new FakeAgent({ id: 'red', masterSecret: MASTER, handlers: {} }).start();
    const violet = await new FakeAgent({ id: 'violet', masterSecret: MASTER, handlers: {} }).start();
    agents.push(yellow, red, violet);
    for (const a of [yellow, red, violet]) await a.register(t.url);
    expect(t.nx.registry.get('violet')!.deniedPermissions).toContain('bus:send');
    const runId = t.nx.views.list({ limit: 1 })[0]!.id;
    const sent = await yellow.call(t.url, 'POST', '/api/bus/send', { to: 'role:code.merge', type: 'qa.approval', summary: 'QA ok', data: { headSha: 'abc' }, runId });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ from: 'yellow', to: 'red', type: 'qa.approval', status: 'queued', runId });
    expect((await yellow.call(t.url, 'POST', '/api/bus/send', { to: 'ghost', type: 'notification', summary: 'x' })).status).toBe(400);
    expect((await yellow.call(t.url, 'POST', '/api/bus/send', { to: 'red', type: 'not-a-type', summary: 'x' })).status).toBe(400);
    expect((await violet.call(t.url, 'POST', '/api/bus/send', { to: 'red', type: 'notification', summary: 'x' })).status).toBe(403);
    const msgs = (await (await fetch(`${t.url}/api/messages?agentId=red`)).json()) as Array<{ id: string }>;
    expect(msgs.map((m) => m.id)).toContain(sent.body.id);
  });
});

describe('triage of real Vercel stacks', () => {
  it('parses /vercel/path0 frames, drops infra frames and builds a stable signature', async () => {
    const brain = createFakeBrain({ seedDemo: true });
    const a = await analyzeReport(IncidentReportSchema.parse(b1Report()), brain);
    expect(a.files).toEqual(['src/pricing.ts', 'api/checkout.ts']);
    expect(a.components).toEqual(['pricing', 'checkout-endpoint']);
    expect(a.signatureText.endsWith('src/pricing.ts#applycoupon')).toBe(true);
    expect(a.signatureText.startsWith('typeerror|cannot read properties of undefined (reading #)|')).toBe(true);
  });

  it('B3 currency variants share a signature', async () => {
    const brain = createFakeBrain({ seedDemo: true });
    const b3 = (currency: string, msg: string) =>
      IncidentReportSchema.parse({
        ...b1Report(),
        error: {
          name: 'TypeError',
          message: msg,
          stack: `TypeError: ${msg}\n    at formatMoney (/vercel/path0/src/currency.ts:12:9)\n    at <anonymous> (/vercel/path0/api/checkout.ts:40:12)\n    at async Object.POST (/vercel/path0/src/monitor.ts:45:14)`,
        },
        request: { method: 'POST', path: '/api/checkout', body: { items: [{ sku: 'CAM-001', quantity: 1 }], currency } },
      });
    const eur = await analyzeReport(b3('EUR', "Cannot destructure property 'symbol' of 'exports.CURRENCIES[currency]' as it is undefined."), brain);
    const gbp = await analyzeReport(b3('GBP', "Cannot destructure property 'symbol' of 'CURRENCIES[\"GBP\"]' as it is undefined."), brain);
    expect(eur.signature).toBe(gbp.signature);
    expect(eur.files).toEqual(['src/currency.ts', 'api/checkout.ts']);
    expect(eur.components).toContain('currency');
    expect(eur.signatureText.endsWith('src/currency.ts#formatmoney')).toBe(true);
  });
});
