import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { NodeRunView } from '@nexus/contracts';
import type { Connector } from '../src/connectors/types.ts';
import { FakeAgent } from './helpers/fake-agent.ts';
import { MASTER, startNexus, yaml, type TestNexus } from './helpers/nexus.ts';

const slowCalls: Array<{ iteration: number; start: number; end?: number }> = [];

const connectors: Record<string, Connector> = {
  'test.wait': async (input) => {
    await new Promise((r) => setTimeout(r, Number(input.ms ?? 1)));
    return { value: input.value ?? null };
  },
  'test.check': async (input) => {
    const iteration = Number(input.iteration);
    const pass = input.never ? false : iteration >= 2;
    return { pass, report: `iteración ${iteration}: ${pass ? 'ok' : 'fallan 2 tests'}`, summary: pass ? 'QA ok' : 'QA falló' };
  },
  // Ignores its abort signal on purpose: the iteration-1 result arrives after the loop reset and must be discarded.
  'test.slow': async (input) => {
    const iteration = Number(input.iteration);
    const call: { iteration: number; start: number; end?: number } = { iteration, start: Date.now() };
    slowCalls.push(call);
    await new Promise((r) => setTimeout(r, iteration === 1 ? 300 : 20));
    call.end = Date.now();
    return { iteration };
  },
};

let t: TestNexus;
let blue: FakeAgent;
const node = (runId: string, id: string): NodeRunView => t.nx.views.detail(runId)!.nodes.find((n) => n.nodeId === id)!;

beforeAll(async () => {
  t = await startNexus({ connectors });
  blue = await new FakeAgent({
    id: 'blue',
    masterSecret: MASTER,
    handlers: {
      'incident.analyze': (d) => ({
        output: { plan: { title: `plan v${d.run.iteration}`, iteration: d.run.iteration } },
        summary: `Plan v${d.run.iteration}`,
      }),
    },
  }).start();
  await blue.register(t.url);
});
afterAll(async () => {
  await t.close();
  await blue.stop();
});

const WF = (id: string, max: number, never: boolean) =>
  yaml(`
id: ${id}
version: 1
name: loop test
nodes:
  - { id: start, kind: system, name: start, uses: test.wait, input: { ms: 1, value: s } }
  - id: analyze
    kind: agent
    name: analyze
    skill: incident.analyze
    dependsOn: [start]
    message: { type: plan }
    input:
      iteration: "{{ run.iteration }}"
      feedback: "{{ loop.feedback }}"
      previousPlan: "{{ loop.previous.analyze.output.plan }}"
  - id: check
    kind: system
    name: check
    uses: test.check
    input: { iteration: "{{ run.iteration }}", plan: "{{ nodes.analyze.output.plan }}", never: ${never} }
  - id: slow
    kind: system
    name: slow
    uses: test.slow
    input: { iteration: "{{ run.iteration }}", plan: "{{ nodes.analyze.output.plan }}" }
  - id: decide
    kind: condition
    name: decide
    dependsOn: [check]
    condition: "nodes.check.output.pass = true"
  - id: release
    kind: system
    name: release
    uses: test.wait
    dependsOn: [decide, slow]
    when: "nodes.decide.output.result = true"
    input: { value: "{{ nodes.slow.output.iteration }}" }
  - { id: learn, kind: system, name: learn, uses: test.wait, dependsOn: [release], trigger: all_done }
loops:
  - id: retry_loop
    from: decide
    to: analyze
    when: "nodes.decide.output.result = false"
    maxIterations: ${max}
    feedback: { node: check, messageType: qa.report }
outputs:
  outcome: "{{ nodes.release.status = 'completed' ? 'resolved' : 'unresolved' }}"
  slowIteration: "{{ nodes.slow.output.iteration }}"
`);

describe('loops', () => {
  it('fail → loop back → pass: region reset incl. parallel sibling, counters, feedback, stale discard', async () => {
    const cw = t.nx.workflows.registerYaml(WF('loop-pass', 3, false), 'test');
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    const summary = await t.waitRun(run.id);
    expect(summary.status).toBe('completed');
    expect(summary.outcome).toBe('resolved');
    expect(summary.iteration).toBe(2);

    // iteration counters: region nodes at 2, outside at 1
    expect(node(run.id, 'start').iteration).toBe(1);
    for (const id of ['analyze', 'check', 'slow', 'decide', 'release', 'learn']) expect(node(run.id, id).iteration).toBe(2);
    expect(node(run.id, 'analyze').history.map((h) => [h.iteration, h.status])).toEqual([
      [1, 'completed'],
      [2, 'completed'],
    ]);
    // parallel sibling was running when the loop fired → its iteration-1 attempt was cancelled
    const slowHist = node(run.id, 'slow').history;
    expect(slowHist.map((h) => [h.iteration, h.status])).toEqual([
      [1, 'cancelled'],
      [2, 'completed'],
    ]);
    // stale result of iteration 1 arrived later but was ignored: iteration-2 output wins
    await new Promise((r) => setTimeout(r, 350));
    expect(slowCalls.filter((c) => c.iteration === 1)[0]!.end).toBeDefined();
    expect(node(run.id, 'slow').output).toEqual({ iteration: 2 });
    expect(t.nx.views.detail(run.id)!.output).toMatchObject({ outcome: 'resolved', slowIteration: 2 });

    // loop.iteration event
    const loopEvents = t.nx.events.list({ runId: run.id, types: ['loop.iteration'] });
    expect(loopEvents).toHaveLength(1);
    expect(loopEvents[0]!.payload).toMatchObject({ loopId: 'retry_loop', from: 'decide', to: 'analyze', iteration: 2, maxIterations: 3, exhausted: false });

    // feedback message: qa.report from the feedback node's agent ('nexus' for a system node) to blue, nodeId = to
    const msgs = t.nx.views.messages(run.id);
    const fb = msgs.filter((m) => m.type === 'qa.report');
    expect(fb).toHaveLength(1);
    expect(fb[0]).toMatchObject({ from: 'nexus', to: 'blue', nodeId: 'analyze', iteration: 2, runId: run.id });
    expect(['delivered', 'acknowledged']).toContain(fb[0]!.status);
    expect((fb[0]!.content.data as { pass: boolean }).pass).toBe(false);

    // second dispatch carries the feedback in its inbox and loop.feedback / loop.previous in its input
    const ds = blue.dispatches.filter((d) => d.run.runId === run.id);
    expect(ds).toHaveLength(2);
    expect(ds[0]!.input).toMatchObject({ iteration: 1, feedback: null, previousPlan: null });
    expect(ds[1]!.run.iteration).toBe(2);
    expect(ds[1]!.input).toMatchObject({ iteration: 2, feedback: { pass: false }, previousPlan: { title: 'plan v1' } });
    expect(ds[1]!.inbox.map((m) => m.type)).toContain('qa.report');
    expect(ds[0]!.inbox.map((m) => m.type)).not.toContain('qa.report');
  });

  it('exhausts after maxIterations: all_done node still runs and outcome is exhausted', async () => {
    const cw = t.nx.workflows.registerYaml(WF('loop-exhaust', 2, true), 'test');
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    const summary = await t.waitRun(run.id);
    expect(summary.status).toBe('completed');
    expect(summary.outcome).toBe('exhausted');
    expect(summary.iteration).toBe(2);
    expect(node(run.id, 'release').status).toBe('skipped');
    expect(node(run.id, 'learn').status).toBe('completed');
    const loopEvents = t.nx.events.list({ runId: run.id, types: ['loop.iteration'] }).map((e) => e.payload as { iteration: number; exhausted: boolean });
    expect(loopEvents).toEqual([
      expect.objectContaining({ iteration: 2, exhausted: false }),
      expect.objectContaining({ iteration: 2, exhausted: true }),
    ]);
    expect(blue.dispatches.filter((d) => d.run.runId === run.id)).toHaveLength(2);
    expect(t.nx.views.messages(run.id).filter((m) => m.type === 'qa.report')).toHaveLength(1);
  });

  it('run option maxIterations is a ceiling, never raises the workflow limit', async () => {
    // the global setting (3) must not override a workflow that asks for 2 iterations (pilot: "limita a 2 vueltas")
    const cw = t.nx.workflows.registerYaml(WF('loop-ceiling', 2, true), 'test');
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {}, options: { maxIterations: 3 } });
    const summary = await t.waitRun(run.id);
    expect(summary.outcome).toBe('exhausted');
    expect(summary.iteration).toBe(2);
    // …and a lower setting still caps a workflow that allows more
    const cw4 = t.nx.workflows.registerYaml(WF('loop-capped', 4, true), 'test');
    const run4 = t.nx.engine.startRun({ workflowId: cw4.def.id, inputs: {}, options: { maxIterations: 2 } });
    expect((await t.waitRun(run4.id)).iteration).toBe(2);
  });
});
