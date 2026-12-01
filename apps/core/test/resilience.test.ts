/**
 * Demo-hardening behaviours: SSE resume after a data reset, version pick / NO_AGENT when agents are missing,
 * demo trigger relay, bus:send on A2A results, replay echo, restart hygiene, agent.updated throttle.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentView, Envelope, NexusEvent, NodeRunView, TaskDispatch } from '@nexus/contracts';
import { openDb } from '../src/db.ts';
import { FakeAgent } from './helpers/fake-agent.ts';
import { B1_STACK, INGEST, MASTER, b1Report, startNexus, yaml, type TestNexus } from './helpers/nexus.ts';

const FAST = { pollIntervalMs: 15, gatePollMs: 15, agentWaitPollMs: 15 };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await wait(10);
  }
}

const nexuses: TestNexus[] = [];
const agents: FakeAgent[] = [];
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const t of nexuses.splice(0)) {
    for (const id of t.nx.engine.activeRunIds()) t.nx.engine.cancelRun(id);
    await t.close().catch(() => {});
  }
  for (const a of agents.splice(0)) await a.stop();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'nexus-core-test-'));
  dirs.push(d);
  return d;
};
async function boot(opts: Parameters<typeof startNexus>[0] = {}) {
  const t = await startNexus(opts);
  nexuses.push(t);
  return t;
}
async function agent(id: string, handlers: ConstructorParameters<typeof FakeAgent>[0]['handlers'], extra: { delayMs?: number } = {}, url?: string) {
  const a = await new FakeAgent({ id, masterSecret: MASTER, handlers, ...extra }).start();
  agents.push(a);
  if (url) await a.register(url);
  return a;
}
const ingest = (t: TestNexus, body: unknown) =>
  fetch(`${t.url}/api/incidents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nexus-ingest-token': INGEST },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as { incidentId: string; runId: string | null; deduplicated: boolean } }));
/** A report with its own signature (distinct error name/message). */
const reportNamed = (id: string, name: string, message: string) => ({ ...b1Report(id), error: { name, message, stack: B1_STACK.replace(/^TypeError: .*$/m, `${name}: ${message}`) } });
const logs = (t: TestNexus, runId: string | null = null) =>
  t.nx.events
    .list({ runId, types: ['log'] })
    .map((e) => e.payload as { level: string; source: string; message: string });

async function readSse(url: string, headers: Record<string, string>, stopWhen: (text: string) => boolean, timeoutMs = 3000) {
  const ctrl = new AbortController();
  const res = await fetch(url, { headers, signal: ctrl.signal });
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline && !stopWhen(text)) {
      const { value, done } = await reader.read();
      if (done) break;
      text += dec.decode(value);
    }
  } finally {
    ctrl.abort();
  }
  return text;
}

// --------------------------------------------------------------------------------------- C1
describe('SSE resume after a data reset', () => {
  it('a Last-Event-ID / ?after= beyond the newest event replays from the start and keeps streaming live events', async () => {
    const t = await boot();
    t.nx.events.emit('log', null, { level: 'info', source: 'test', message: 'before-connect' });
    const stale = t.nx.events.lastSeq() + 500; // cursor of a tab opened before the DB wipe
    setTimeout(() => t.nx.events.emit('log', null, { level: 'info', source: 'test', message: 'live-after-connect' }), 150);
    const text = await readSse(`${t.url}/api/stream`, { 'last-event-id': String(stale) }, (s) => s.includes('live-after-connect'));
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids[0]).toBe(1);
    expect(text).toContain('before-connect');
    expect(text).toContain('live-after-connect');

    const viaQuery = await readSse(`${t.url}/api/stream?after=${stale + 1000}`, {}, (s) => s.includes('before-connect'));
    expect(viaQuery).toContain('id: 1\n');
    // a valid cursor still resumes after it
    const last = t.nx.events.lastSeq();
    t.nx.events.emit('log', null, { level: 'info', source: 'test', message: 'after-cursor' });
    const resumed = await readSse(`${t.url}/api/stream?after=${last}`, {}, (s) => s.includes('after-cursor'));
    expect([...resumed.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]))).toEqual([last + 1]);
  });
});

// --------------------------------------------------------------------------------------- C3
describe('missing agents', () => {
  const PICK_SUB = yaml(`
id: pick-sub
version: 1
name: sub
nodes:
  - { id: review, kind: agent, name: review, skill: security.review, input: {} }
`);
  const PICK_V1 = yaml(`
id: pick
version: 1
name: pick v1
trigger: { event: incident.created }
nodes:
  - { id: learn, kind: agent, name: learn, skill: knowledge.update, input: {} }
`);
  const PICK_V2 = yaml(`
id: pick
version: 2
name: pick v2
trigger: { event: incident.created }
nodes:
  - { id: learn, kind: agent, name: learn, skill: knowledge.update, input: {} }
  - { id: sub, kind: subworkflow, name: sub, workflow: pick-sub, version: 1, input: {} }
`);

  it('auto-trigger picks the highest version whose skills (subworkflows included) are online; a pin still wins', async () => {
    const t = await boot({ workflowsDir: tmp(), extra: { engine: FAST } });
    for (const y of [PICK_SUB, PICK_V1, PICK_V2]) t.nx.workflows.registerYaml(y, 'test');
    await agent('green', { 'knowledge.update': () => ({ output: { ok: true }, summary: 'ok' }) }, {}, t.url);

    // VIOLET (security.review, only needed inside the v2 subworkflow) is offline ⇒ v1 + warning
    const a = await ingest(t, reportNamed('pick-a', 'AlphaError', 'alpha failure'));
    expect(t.nx.views.summary(a.body.runId!)!.workflowVersion).toBe(1);
    const warn = logs(t, a.body.runId).find((l) => l.level === 'warn' && l.source === 'ingest')!;
    expect(warn.message).toMatch(/pick@2 needs security\.review .*started pick@1/);

    // VIOLET online ⇒ latest (v2), no warning
    await agent('violet', { 'security.review': () => ({ output: { ok: true }, summary: 'ok' }) }, {}, t.url);
    const b = await ingest(t, reportNamed('pick-b', 'BetaError', 'beta failure'));
    expect(t.nx.views.summary(b.body.runId!)!.workflowVersion).toBe(2);
    expect(logs(t, b.body.runId).some((l) => l.source === 'ingest' && l.level === 'warn')).toBe(false);

    // settings.triggerVersions still wins
    t.nx.settings.update({ triggerVersions: { pick: 1 } });
    const c = await ingest(t, reportNamed('pick-c', 'GammaError', 'gamma failure'));
    expect(t.nx.views.summary(c.body.runId!)!.workflowVersion).toBe(1);
    for (const r of [a, b, c]) expect((await t.waitRun(r.body.runId!)).status).toBe('completed');
  });

  it('with no qualifying version it starts the latest and says which skills are missing', async () => {
    const t = await boot({ workflowsDir: tmp(), extra: { engine: { ...FAST, agentWaitSec: 0.05 } } });
    for (const y of [PICK_SUB, PICK_V1, PICK_V2]) t.nx.workflows.registerYaml(y, 'test');
    const a = await ingest(t, reportNamed('pick-none', 'DeltaError', 'delta failure'));
    expect(t.nx.views.summary(a.body.runId!)!.workflowVersion).toBe(2);
    expect(logs(t, a.body.runId).find((l) => l.source === 'ingest')!.message).toMatch(/missing: knowledge\.update, security\.review/);
    await t.waitRun(a.body.runId!);
  });

  it('an agent node without provider waits the grace period, then fails with non-retryable NO_AGENT', async () => {
    const t = await boot({ extra: { engine: { ...FAST, agentWaitSec: 0.3 } } });
    const cw = t.nx.workflows.registerYaml(
      yaml(`
id: no-agent
version: 1
name: no agent
nodes:
  - { id: learn, kind: agent, name: learn, skill: knowledge.update, timeoutSec: 30, retry: { max: 2, backoffSec: 0.01 }, input: {} }
`),
      'test',
    );
    const started = Date.now();
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    await until(() => t.nx.views.detail(run.id)!.nodes[0]!.status === 'waiting');
    expect(t.nx.views.detail(run.id)!.nodes[0]!.progress).toBe('Sin agente disponible para knowledge.update');
    const summary = await t.waitRun(run.id);
    const elapsed = Date.now() - started;
    const n = t.nx.views.detail(run.id)!.nodes[0]!;
    expect(summary.status).toBe('failed');
    expect(n.status).toBe('failed');
    expect(n.error).toBe('NO_AGENT: Sin agente disponible para knowledge.update');
    expect(n.history).toHaveLength(1); // not retried
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(5000);
  });
});

// --------------------------------------------------------------------------------------- C4
describe('POST /api/demo/trigger relay', () => {
  it('ingests the app report itself when the app answered reported:false (idempotent by report id)', async () => {
    let reported = false;
    const report = b1Report('evt_relay_0001');
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'TypeError: boom', incidentId: report.id, reported, reportError: reported ? null : 'NEXUS responded 502', report }));
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const t = await boot({ config: { demoAppUrl: appUrl } });
    t.nx.settings.update({ autoTrigger: false });
    const trigger = async () => {
      const r = await fetch(`${t.url}/api/demo/trigger`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ scenarioId: 'b1-coupon' }) });
      return { status: r.status, body: (await r.json()) as Record<string, unknown> };
    };

    const first = await trigger();
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: 500, relayed: true, ingest: { deduplicated: false } });
    const incidentId = (first.body.ingest as { incidentId: string }).incidentId;
    expect(t.nx.incidents.get(incidentId)!.report.id).toBe('evt_relay_0001');
    expect(logs(t).some((l) => l.level === 'warn' && l.source === 'demo' && l.message.includes('relayed by core'))).toBe(true);

    const again = await trigger();
    expect(again.body).toMatchObject({ relayed: true, ingest: { incidentId, deduplicated: true } });
    expect(t.nx.incidents.list().filter((i) => i.report.id === 'evt_relay_0001')).toHaveLength(1);

    reported = true;
    const normal = await trigger();
    expect(normal.body.relayed).toBeUndefined();
  });
});

// --------------------------------------------------------------------------------------- C6
describe('bus:send enforcement on A2A results', () => {
  it('messages of an agent without bus:send are recorded as failed and never delivered', async () => {
    const t = await boot({ extra: { engine: FAST } });
    await agent(
      'violet',
      {
        'security.review': () => ({
          output: { ok: true },
          summary: 'revisión ok',
          messages: [{ to: 'red', type: 'notification', summary: 'mensaje no autorizado', data: { x: 1 }, artifacts: [] }],
        }),
      },
      {},
      t.url,
    );
    const red = await agent('red', { 'code.implement': () => ({ output: { done: true }, summary: 'ok' }) }, {}, t.url);
    expect(t.nx.registry.hasPermission('violet', 'bus:send')).toBe(false);
    const cw = t.nx.workflows.registerYaml(
      yaml(`
id: bus-perm
version: 1
name: bus perm
nodes:
  - { id: review, kind: agent, name: review, skill: security.review, input: {} }
  - { id: impl, kind: agent, name: impl, skill: code.implement, dependsOn: [review], input: {} }
`),
      'test',
    );
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    expect((await t.waitRun(run.id)).status).toBe('completed');

    const msgs = t.nx.views.messages(run.id) as Envelope[];
    const denied = msgs.find((m) => m.type === 'notification')!;
    expect(denied).toMatchObject({ from: 'violet', to: 'red', status: 'failed' });
    expect(denied.error).toMatch(/^PERMISSION_DENIED/);
    const inbox = (red.dispatches[0] as TaskDispatch).inbox;
    expect(inbox.some((m) => m.type === 'notification')).toBe(false);
    expect(inbox.some((m) => m.from === 'violet' && m.type === 'task.result')).toBe(true); // DAG routing unaffected
    expect(logs(t, run.id).some((l) => l.level === 'warn' && /PERMISSION_DENIED/.test(l.message))).toBe(true);
    expect(t.nx.registry.get('violet')!.stats.messagesSent).toBeGreaterThanOrEqual(1); // task.result still counted
  });
});

// --------------------------------------------------------------------------------------- C8
describe('replay echo', () => {
  it("the app's report of NEXUS' own replay does not count as an occurrence (one echo per replay)", async () => {
    let echoes = 0;
    let coreUrl = '';
    const server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', async () => {
        // like withMonitoring: report the failing request to NEXUS, then answer 500 — twice, to prove a
        // single replay only absorbs a single echo
        for (let i = 0; i < 2; i++) {
          echoes++;
          await fetch(`${coreUrl}/api/incidents`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-nexus-ingest-token': INGEST },
            body: JSON.stringify({ ...b1Report(`evt_echo_${echoes}`), source: { ...b1Report().source, baseUrl: appUrl }, request: { method: req.method, path: req.url, body: JSON.parse(raw) } }),
          });
        }
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":"TypeError"}');
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const appUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const t = await boot({ workflowsDir: tmp() });
    coreUrl = t.url;
    t.nx.workflows.registerYaml(
      yaml(`
id: echo-test
version: 1
name: echo
trigger: { event: incident.created }
nodes:
  - { id: triage, kind: system, name: triage, uses: incident.triage, input: { incident: "{{ inputs.incident }}" } }
  - id: reproduce
    kind: system
    name: reproduce
    uses: http.replay
    input: { baseUrl: "{{ nodes.triage.output.baseUrl }}", request: "{{ nodes.triage.output.request }}", expect: failure }
`),
      'test',
    );
    const original = { ...b1Report('evt_original'), source: { ...b1Report().source, baseUrl: appUrl } };
    const first = await ingest(t, original);
    expect(first.status).toBe(201);
    expect((await t.waitRun(first.body.runId!)).status).toBe('completed');
    expect(t.nx.views.detail(first.body.runId!)!.nodes.find((n) => n.nodeId === 'reproduce')!.output).toMatchObject({ reproduced: true, status: 500 });

    expect(echoes).toBe(2);
    const inc = t.nx.incidents.get(first.body.incidentId)!;
    expect(inc.occurrences).toBe(2); // original + 2nd echo; the 1st echo was absorbed
    expect(t.nx.incidents.list()).toHaveLength(1);
    const echoLog = logs(t, first.body.runId).find((l) => l.message.startsWith('Eco de replay'))!;
    expect(echoLog).toMatchObject({ level: 'debug', source: 'ingest' });
  });
});

// --------------------------------------------------------------------------------------- C9
describe('restart hygiene', () => {
  const RESTART_WF = yaml(`
id: restart-test
version: 1
name: restart
nodes:
  - { id: impl, kind: agent, name: impl, skill: code.implement, timeoutSec: 60, input: {} }
  - { id: qa, kind: agent, name: qa, skill: qa.validate, dependsOn: [impl], input: {} }
`);

  it('recoverInterrupted closes running tasks and undeliverable messages of interrupted runs', async () => {
    const dir = tmp();
    const t1 = await boot({ config: { dbFile: join(dir, 'live.db') }, extra: { engine: FAST } });
    const red = await agent('red', { 'code.implement': () => ({ output: {}, summary: 'never' }) }, { delayMs: 30_000 }, t1.url);
    t1.nx.workflows.registerYaml(RESTART_WF, 'test');
    const run = t1.nx.engine.startRun({ workflowId: 'restart-test', inputs: {} });
    await until(() => red.dispatches.length === 1 && t1.nx.views.detail(run.id)!.nodes.find((n) => n.nodeId === 'impl')!.status === 'running');
    const sent = await red.call(t1.url, 'POST', '/api/bus/send', { to: 'role:qa.validate', type: 'notification', summary: 'pendiente', runId: run.id });
    expect(sent.body.status).toBe('queued');
    // snapshot of the DB as a crash would leave it (+ one inbox message caught in "delivered")
    const crashed = join(dir, 'crashed.db');
    t1.nx.db.exec(`VACUUM INTO '${crashed}'`);
    const raw = openDb(crashed);
    const req = raw.prepare(`SELECT id FROM messages WHERE json_extract(envelope, '$.type') = 'task.request'`).get() as { id: string };
    raw.prepare(`UPDATE messages SET status = 'delivered', envelope = json_set(envelope, '$.status', 'delivered') WHERE id = ?`).run(req.id);
    raw.close();

    const t2 = await boot({ config: { dbFile: crashed } });
    const runRow = t2.nx.db.prepare('SELECT status FROM runs WHERE id = ?').get(run.id) as { status: string };
    expect(runRow.status).toBe('failed');
    const tasks = t2.nx.db.prepare('SELECT status, error, ended_at FROM node_tasks WHERE run_id = ?').all(run.id) as Array<{ status: string; error: string; ended_at: string | null }>;
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ status: 'cancelled', error: 'Interrumpido por reinicio de NEXUS core' });
    expect(tasks[0]!.ended_at).toBeTruthy();
    const view = JSON.parse((t2.nx.db.prepare(`SELECT view FROM node_states WHERE run_id = ? AND node_id = 'impl'`).get(run.id) as { view: string }).view) as NodeRunView;
    expect(view.status).toBe('cancelled');
    expect(view.history.map((h) => h.status)).toEqual(['cancelled']);
    const byId = new Map((t2.nx.bus.list({ rootRunId: run.id }) as Envelope[]).map((m) => [m.id, m]));
    expect(byId.get(sent.body.id)).toMatchObject({ status: 'expired', error: 'Interrumpido por reinicio de NEXUS core' });
    expect(byId.get(req.id)).toMatchObject({ status: 'failed' });
    expect([...byId.values()].filter((m) => m.status === 'queued' || m.status === 'delivered')).toEqual([]);
    const updates = t2.nx.events.list({ runId: run.id, types: ['message.updated'] }).map((e) => e.payload as { messageId: string; status: string });
    expect(updates).toContainEqual(expect.objectContaining({ messageId: sent.body.id, status: 'expired' }));
    expect(updates).toContainEqual(expect.objectContaining({ messageId: req.id, status: 'failed' }));
  });

  it('close() waits for in-flight tasks/cancel calls (capped)', async () => {
    let cancelDone = 0;
    let cancelDelayMs = 300;
    const slowCancel: typeof fetch = async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('"method":"tasks/cancel"')) {
        await wait(cancelDelayMs);
        const r = await fetch(input, init);
        cancelDone++;
        return r;
      }
      return fetch(input, init);
    };
    const t = await startNexus({ extra: { fetch: slowCancel, engine: FAST } });
    let closed = false;
    try {
      const red = await agent('red', { 'code.implement': () => ({ output: {}, summary: 'never' }) }, { delayMs: 30_000 }, t.url);
      t.nx.workflows.registerYaml(RESTART_WF, 'test');
      const run = t.nx.engine.startRun({ workflowId: 'restart-test', inputs: {} });
      await until(() => red.dispatches.length === 1 && t.nx.views.detail(run.id)!.nodes.find((n) => n.nodeId === 'impl')!.status === 'running');
      await wait(50); // the A2A task id is known (n.remote set)
      const started = Date.now();
      await t.close();
      closed = true;
      expect(cancelDone).toBe(1);
      expect(red.cancels).toHaveLength(1);
      expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    } finally {
      if (!closed) await t.close();
    }

    // the cap: a cancel slower than the cap does not block
    const t2 = await boot({ extra: { fetch: slowCancel, engine: FAST } });
    cancelDelayMs = 600;
    const red2 = await agent('red', { 'code.implement': () => ({ output: {}, summary: 'never' }) }, { delayMs: 30_000 }, t2.url);
    t2.nx.workflows.registerYaml(RESTART_WF, 'test');
    const run2 = t2.nx.engine.startRun({ workflowId: 'restart-test', inputs: {} });
    await until(() => red2.dispatches.length === 1 && t2.nx.views.detail(run2.id)!.nodes.find((n) => n.nodeId === 'impl')!.status === 'running');
    await wait(50);
    t2.nx.engine.cancelRun(run2.id);
    const s2 = Date.now();
    expect(await t2.nx.engine.drainCancels(100)).toBe(false);
    expect(Date.now() - s2).toBeLessThan(400);
    expect(await t2.nx.engine.drainCancels(3000)).toBe(true);
    expect(cancelDone).toBe(2);
  });
});

// --------------------------------------------------------------------------------------- C10
describe('event volume', () => {
  it('agent.updated: at most one per agent per 500 ms, coalesced to the latest state', async () => {
    const t = await boot();
    await agent('green', {}, {}, t.url);
    const seen: AgentView[] = [];
    t.nx.events.subscribe((ev: NexusEvent) => {
      if (ev.type === 'agent.updated' && (ev.payload as { agent: AgentView }).agent.id === 'green') seen.push((ev.payload as { agent: AgentView }).agent);
    });
    await wait(600); // leave the window opened by the registration
    const base = t.nx.registry.get('green')!.stats.llmCalls;
    for (let i = 0; i < 10; i++) t.nx.registry.addStats('green', { llmCalls: 1 });
    expect(seen).toHaveLength(1); // leading edge
    expect(seen[0]!.stats.llmCalls).toBe(base + 1);
    // persistence is not throttled
    const row = JSON.parse((t.nx.db.prepare('SELECT view FROM agents WHERE id = ?').get('green') as { view: string }).view) as AgentView;
    expect(row.stats.llmCalls).toBe(base + 10);
    await wait(300);
    expect(seen).toHaveLength(1);
    await wait(350);
    expect(seen).toHaveLength(2); // one trailing event with the latest state
    expect(seen[1]!.stats.llmCalls).toBe(base + 10);
    await wait(600);
    expect(seen).toHaveLength(2);
  });

  it('boot prunes global events older than 24 h (run events are kept)', async () => {
    const dbFile = join(tmp(), 'old.db');
    const db = openDb(dbFile);
    const old = new Date(Date.now() - 25 * 3600 * 1000).toISOString();
    const ins = db.prepare('INSERT INTO events(type, ts, run_id, payload) VALUES (?, ?, ?, ?)');
    ins.run('log', old, null, '{"message":"old global"}');
    ins.run('log', old, 'run_kept', '{"message":"old run"}');
    ins.run('log', new Date().toISOString(), null, '{"message":"recent global"}');
    db.close();
    const t = await boot({ config: { dbFile } });
    const msgs = t.nx.events.list({ types: ['log'] }).map((e) => (e.payload as { message: string }).message);
    expect(msgs).not.toContain('old global');
    expect(msgs).toContain('old run');
    expect(msgs).toContain('recent global');
    expect(t.nx.events.lastSeq()).toBeGreaterThan(3); // AUTOINCREMENT: seqs are never reused
  });
});

