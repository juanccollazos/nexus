/**
 * END-TO-END engine test (no LLMs): the REAL workflows/autonomous-maintenance.v1.yaml + release.v1.yaml,
 * tiny fake A2A agents (JSON-RPC servers with the REAL agent cards, registered with real HMAC tokens) and
 * fake http.replay / deploy.verify connectors injected through the connector registry.
 *  (a) QA fails on iteration 1 → loop → passes on iteration 2 → release (gate needs YELLOW's approval) → learn
 *  (b) QA always fails → exhausted after 3 iterations, learn still runs.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Envelope, NexusEvent, RunDetail, TaskDispatch } from '@nexus/contracts';
import { FakeAgent, type Handler } from './helpers/fake-agent.ts';
import { b1Report, INGEST, MASTER, startNexus, type TestNexus } from './helpers/nexus.ts';
import type { Connector } from '../src/connectors/types.ts';
import { REDACTED } from '../src/util.ts';

const HEAD = (it: number) => `${String(it).repeat(7)}abcdef0123456789`.slice(0, 40);
const MERGE_SHA = 'feedc0ffee1234567890feedc0ffee1234567890';

interface World {
  t: TestNexus;
  agents: Record<string, FakeAgent>;
  replayCalls: unknown[];
  verifyCalls: Array<Record<string, unknown>>;
  rawTokens: string[];
}

async function setup(qaPassesOn: number | null): Promise<World> {
  const replayCalls: unknown[] = [];
  const verifyCalls: Array<Record<string, unknown>> = [];
  const rawTokens: string[] = [];
  const connectors: Record<string, Connector> = {
    'http.replay': async (input) => {
      replayCalls.push(input);
      return { reproduced: true, status: 500, bodyExcerpt: '{"error":"TypeError"}', durationMs: 12 };
    },
    'deploy.verify': async (input) => {
      verifyCalls.push(input);
      return {
        verified: true,
        deployedSha: input.expectedSha,
        url: input.baseUrl,
        waitedMs: 5,
        replay: { status: 200, ok: true, bodyExcerpt: '{"total":45000}' },
      };
    },
  };
  const t = await startNexus({ connectors });
  t.nx.settings.update({ triggerVersions: { 'autonomous-maintenance': 1 } });
  const base = t.url;

  const blue: Handler = (d) => {
    const it = d.run.iteration;
    return {
      summary: `Plan v${it}: ignorar cupones desconocidos`,
      output: {
        plan: {
          title: 'Ignorar cupones desconocidos',
          rootCause: 'applyCoupon lee COUPONS[code].percent sin validar',
          strategy: it === 1 ? 'patch' : 'structural',
          filesInvolved: ['src/pricing.ts'],
          expectedChanges: [{ file: 'src/pricing.ts', change: 'validar cupón' }],
          version: it,
        },
      },
      usage: { llmCalls: [{ provider: 'claude-cli', model: 'sonnet', purpose: 'plan', inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0, costUsd: 0.01, durationMs: 900, ok: true }] },
    };
  };
  const red: Record<string, Handler> = {
    'code.implement': (d) => ({
      summary: `PR #7 actualizado (iteración ${d.run.iteration})`,
      output: {
        repo: d.input.repo,
        prNumber: 7,
        prUrl: 'https://github.com/juanccollazos/nexus-demo-shop/pull/7',
        branch: `nexus/${d.run.runId}`,
        headSha: HEAD(d.run.iteration),
        changedFiles: ['src/pricing.ts', 'tests/pricing.regression.test.ts'],
        outOfScope: [],
      },
    }),
    'code.merge': async (d, agent) => {
      rawTokens.push(String(d.input.mergeToken));
      const redeem = await agent.call(base, 'POST', '/api/gates/merge/redeem', {
        token: d.input.mergeToken,
        repo: d.input.repo,
        prNumber: d.input.prNumber,
        headSha: d.input.headSha,
      });
      if (redeem.status !== 200 || !redeem.body.ok) throw new Error(`redeem failed: ${JSON.stringify(redeem.body)}`);
      return { summary: `PR #${d.input.prNumber} mergeado en main`, output: { merged: true, mergeSha: MERGE_SHA } };
    },
  };
  const yellow: Handler = async (d, agent) => {
    const it = d.run.iteration;
    const changes = d.input.changes as { repo: string; prNumber: number; headSha: string };
    const pass = qaPassesOn !== null && it >= qaPassesOn;
    if (!pass) {
      return {
        summary: `QA falló: 1 prueba en rojo (iteración ${it})`,
        output: {
          verdict: 'fail',
          repo: changes.repo,
          prNumber: changes.prNumber,
          headSha: changes.headSha,
          failures: [{ test: 'tests/pricing.regression.test.ts > cupón desconocido', message: 'expected 200, got 500' }],
        },
      };
    }
    const apr = await agent.call(base, 'POST', '/api/approvals', {
      runId: d.run.runId,
      nodeId: d.run.nodeId,
      decision: 'approved',
      subject: { kind: 'pull_request', repo: changes.repo, prNumber: changes.prNumber, headSha: changes.headSha },
      evidence: { tests: 12, failed: 0 },
    });
    if (apr.status !== 201) throw new Error(`approval failed ${apr.status}`);
    return {
      summary: 'QA aprobado: 12/12 pruebas',
      output: { verdict: 'pass', repo: changes.repo, prNumber: changes.prNumber, headSha: changes.headSha, approvalId: apr.body.id },
      messages: [
        { to: 'role:code.merge', type: 'qa.approval', summary: `QA aprobó ${changes.headSha.slice(0, 7)}`, data: { headSha: changes.headSha }, artifacts: [] },
      ],
    };
  };
  const green: Handler = async (d, agent) => {
    const rec = await agent.call(base, 'GET', `/api/runs/${d.input.runId}/record`);
    if (rec.status !== 200) throw new Error(`record ${rec.status}`);
    const cs = await agent.call(base, 'POST', '/api/brain/changesets', {
      summary: `Incidente ${(d.input.incident as { incidentId: string }).incidentId}: ${d.input.outcome}`,
      runId: d.input.runId,
      ops: [{ op: 'upsert_node', type: 'Incident', key: `incident:${(d.input.incident as { incidentId: string }).incidentId}`, label: 'B1' }],
      provenance: { source: 'agent', agentId: 'green', runId: d.input.runId, evidence: [] },
    });
    if (cs.status !== 200 || !cs.body.ok) throw new Error(`changeset failed ${cs.status}`);
    return {
      summary: `Brain actualizado (${d.input.outcome}); ${rec.body.tasks.length} tareas leídas`,
      output: { changesetId: cs.body.changeset.id, outcome: d.input.outcome, tasksSeen: rec.body.tasks.length },
    };
  };

  const agents = {
    blue: await new FakeAgent({ id: 'blue', masterSecret: MASTER, handlers: { 'incident.analyze': blue }, progress: ['Leyendo el repositorio…'] }).start(),
    red: await new FakeAgent({ id: 'red', masterSecret: MASTER, handlers: red }).start(),
    yellow: await new FakeAgent({ id: 'yellow', masterSecret: MASTER, handlers: { 'qa.validate': yellow } }).start(),
    green: await new FakeAgent({ id: 'green', masterSecret: MASTER, handlers: { 'knowledge.update': green } }).start(),
  };
  for (const a of Object.values(agents)) await a.register(base);
  return { t, agents, replayCalls, verifyCalls, rawTokens };
}

async function ingest(w: World) {
  const res = await fetch(`${w.t.url}/api/incidents`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-nexus-ingest-token': INGEST },
    body: JSON.stringify(b1Report('e2e-client-1')),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { incidentId: string; runId: string; deduplicated: boolean };
}

const get = async <T>(w: World, p: string): Promise<T> => (await (await fetch(`${w.t.url}${p}`)).json()) as T;
const node = (d: RunDetail, id: string) => d.nodes.find((n) => n.nodeId === id)!;

let world: World | null = null;
afterEach(async () => {
  if (!world) return;
  for (const a of Object.values(world.agents)) await a.stop();
  await world.t.close();
  world = null;
});

describe('e2e: autonomous-maintenance v1 + release v1 with fake A2A agents', () => {
  it('(a) QA fails → loop → passes → protected release → learn ⇒ resolved', async () => {
    const w = (world = await setup(2));
    const { incidentId, runId } = await ingest(w);
    expect(runId).toBeTruthy();
    const summary = await w.t.waitRun(runId);

    expect(summary.status).toBe('completed');
    expect(summary.outcome).toBe('resolved');
    expect(summary.iteration).toBe(2);
    expect(summary.workflowVersion).toBe(1);

    const d = await get<RunDetail>(w, `/api/runs/${runId}`);
    // node states & iterations
    for (const id of ['triage', 'reproduce', 'similar_incidents', 'analyze', 'implement', 'qa', 'scope_check', 'decide', 'release', 'release/authorize', 'release/merge', 'release/verify_deploy', 'learn']) {
      expect(node(d, id)?.status, id).toBe('completed');
    }
    expect(node(d, 'triage').iteration).toBe(1);
    expect(node(d, 'analyze').iteration).toBe(2);
    expect(node(d, 'qa').iteration).toBe(2);
    expect(node(d, 'learn').iteration).toBe(2);
    expect(node(d, 'release/merge').parentNodeId).toBe('release');
    expect(node(d, 'analyze').history.map((h) => [h.iteration, h.status])).toEqual([
      [1, 'completed'],
      [2, 'completed'],
    ]);
    expect(node(d, 'decide').history.map((h) => h.iteration)).toEqual([1, 2]);
    expect(node(d, 'analyze').llm.calls).toBe(2); // cumulative across iterations
    expect(node(d, 'analyze').contextPacketId).toMatch(/^ctx_/);
    expect(d.children).toHaveLength(1);
    expect(d.graph.nodes.find((n) => n.id === 'release/verify_deploy')?.parentId).toBe('release');

    // triage ran the real connector on the real Vercel stack (monitor wrapper dropped)
    const triage = node(d, 'triage').output as Record<string, unknown>;
    expect(triage.files).toEqual(['src/pricing.ts', 'api/checkout.ts']);
    expect(triage.components).toEqual(['pricing', 'checkout-endpoint']);
    expect(String(triage.signatureText)).toMatch(/src\/pricing\.ts#applycoupon$/);
    expect(node(d, 'scope_check').output).toMatchObject({ ok: true });
    expect(w.verifyCalls[0]!.expectedSha).toBe(MERGE_SHA);

    // dispatch contents: feedback + previous plan on iteration 2, inbox routing
    const blueDispatches = w.agents.blue.dispatches;
    expect(blueDispatches).toHaveLength(2);
    const second = blueDispatches[1]!;
    expect(second.run.iteration).toBe(2);
    expect((second.input.feedback as { verdict: string }).verdict).toBe('fail');
    expect((second.input.previousPlan as { version: number }).version).toBe(1);
    expect(blueDispatches[0]!.input.feedback).toBeNull();
    expect(second.inbox.map((m) => m.type)).toContain('qa.report');
    expect(second.context?.agentId).toBe('blue');
    const redImplement = w.agents.red.dispatches.filter((x) => x.skill === 'code.implement');
    expect(redImplement.map((x) => x.input.chaos)).toEqual([false, false]);
    expect(redImplement[1]!.inbox.some((m) => m.type === 'plan' && m.from === 'blue')).toBe(true);
    const merge = w.agents.red.dispatches.find((x) => x.skill === 'code.merge')!;
    expect(merge.run.nodeId).toBe('release/merge');
    expect(merge.run.runId).toBe(runId);
    expect(merge.inbox.map((m) => m.type).sort()).toEqual(['merge.authorization', 'qa.approval']);
    expect(merge.input.headSha).toBe(HEAD(2));
    expect(w.rawTokens[0]).toMatch(/^[0-9a-f]{64}$/);
    const learnDispatch = w.agents.green.dispatches[0]!;
    expect(learnDispatch.input.outcome).toBe('resolved');
    expect(learnDispatch.inbox.map((m) => m.type)).toContain('deploy.result');

    // messages on the bus
    const msgs = await get<Envelope[]>(w, `/api/runs/${runId}/messages`);
    const of = (type: string) => msgs.filter((m) => m.type === type);
    expect(of('plan').length).toBeGreaterThanOrEqual(2);
    expect(of('plan').every((m) => m.from === 'blue')).toBe(true);
    expect(of('changes').some((m) => m.from === 'red' && m.to === 'yellow')).toBe(true);
    const fb = of('qa.report');
    expect(fb).toHaveLength(1);
    expect(fb[0]).toMatchObject({ from: 'yellow', to: 'blue', nodeId: 'analyze', iteration: 2 });
    expect(['delivered', 'acknowledged']).toContain(fb[0]!.status);
    expect((fb[0]!.content.data as { verdict: string }).verdict).toBe('fail');
    expect(of('qa.approval')[0]).toMatchObject({ from: 'yellow', to: 'red' });
    expect(['delivered', 'acknowledged']).toContain(of('qa.approval')[0]!.status);
    const auth = of('merge.authorization')[0]!;
    expect(auth).toMatchObject({ from: 'nexus', to: 'red', nodeId: 'release/merge' });
    expect((auth.content.data as { token: string }).token).toBe(REDACTED);
    expect(of('deploy.result')[0]).toMatchObject({ from: 'nexus', to: 'green', nodeId: 'learn' });
    expect(of('task.request').length).toBeGreaterThanOrEqual(8);
    expect(of('task.request').every((m) => m.status === 'acknowledged')).toBe(true);
    expect(msgs.every((m) => m.runId === runId)).toBe(true);
    expect(msgs.filter((m) => m.status === 'queued')).toEqual([]);

    // events
    const events = await get<NexusEvent[]>(w, `/api/runs/${runId}/events`);
    const types = new Set(events.map((e) => e.type));
    for (const t of ['run.created', 'run.updated', 'node.updated', 'node.progress', 'message.created', 'message.updated', 'loop.iteration', 'context.injected', 'approval.created', 'gate.evaluated', 'llm.call', 'incident.updated', 'brain.changeset']) {
      expect(types.has(t as NexusEvent['type']), t).toBe(true);
    }
    const loops = events.filter((e) => e.type === 'loop.iteration');
    expect(loops.map((e) => (e.payload as { iteration: number; exhausted: boolean }))).toMatchObject([{ iteration: 2, exhausted: false }]);
    expect(events.find((e) => e.type === 'gate.evaluated' && (e.payload as { allowed: boolean }).allowed)).toBeTruthy();
    const seqs = events.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

    // secrets never leave core
    const everything = JSON.stringify([d, msgs, events, await get(w, `/api/runs/${runId}/record`)]);
    expect(everything).not.toContain(w.rawTokens[0]);
    expect(everything).not.toContain(MASTER);

    // incident + agents + A2A protocol details
    const incident = (await get<Array<{ id: string; status: string; runId: string }>>(w, '/api/incidents')).find((i) => i.id === incidentId)!;
    expect(incident).toMatchObject({ status: 'resolved', runId });
    const agents = await get<Array<{ id: string; stats: { tasksCompleted: number; llmCalls: number }; status: string }>>(w, '/api/agents');
    expect(agents.find((a) => a.id === 'blue')!.stats).toMatchObject({ tasksCompleted: 2, llmCalls: 2 });
    expect(agents.find((a) => a.id === 'red')!.stats.tasksCompleted).toBe(3);
    for (const a of Object.values(w.agents)) {
      expect([...a.versions]).toEqual(['0.3']);
      expect(a.unauthorized).toBe(0);
    }
    expect(w.t.brain.contextRequests.some((r) => r.agentId === 'blue' && r.seeds.components?.includes('pricing'))).toBe(true);
    expect(w.t.brain.proposals[0]!.principal).toMatchObject({ kind: 'agent', id: 'green' });
    expect(d.output).toMatchObject({ outcome: 'resolved', mergeSha: MERGE_SHA, prUrl: 'https://github.com/juanccollazos/nexus-demo-shop/pull/7' });
  }, 30_000);

  it('(b) QA always fails ⇒ exhausted after 3 iterations, learn still runs', async () => {
    const w = (world = await setup(null));
    const { runId } = await ingest(w);
    const summary = await w.t.waitRun(runId);
    expect(summary.status).toBe('completed');
    expect(summary.outcome).toBe('exhausted');
    expect(summary.iteration).toBe(3);

    const d = await get<RunDetail>(w, `/api/runs/${runId}`);
    expect(node(d, 'decide')).toMatchObject({ status: 'completed', iteration: 3 });
    expect((node(d, 'decide').output as { result: boolean }).result).toBe(false);
    expect(node(d, 'release').status).toBe('skipped');
    expect(node(d, 'learn')).toMatchObject({ status: 'completed', iteration: 3 });
    expect(d.nodes.some((n) => n.nodeId.startsWith('release/'))).toBe(false);
    expect(w.agents.blue.dispatches).toHaveLength(3);
    expect(w.agents.yellow.dispatches).toHaveLength(3);
    expect(w.agents.red.dispatches.filter((x) => x.skill === 'code.merge')).toHaveLength(0);
    expect(w.agents.green.dispatches[0]!.input.outcome).toBe('unresolved');

    const events = await get<NexusEvent[]>(w, `/api/runs/${runId}/events`);
    const loops = events.filter((e) => e.type === 'loop.iteration').map((e) => e.payload as { iteration: number; exhausted: boolean });
    expect(loops).toMatchObject([
      { iteration: 2, exhausted: false },
      { iteration: 3, exhausted: false },
      { iteration: 3, exhausted: true },
    ]);
    const msgs = await get<Envelope[]>(w, `/api/runs/${runId}/messages`);
    expect(msgs.filter((m) => m.type === 'qa.report')).toHaveLength(2);
    expect(msgs.some((m) => m.type === 'merge.authorization' || m.type === 'deploy.result')).toBe(false);
    const incident = (await get<Array<{ runId: string; status: string }>>(w, '/api/incidents')).find((i) => i.runId === runId)!;
    expect(incident.status).toBe('unresolved');
  }, 30_000);
});

export type { TaskDispatch };
