import { describe, it, expect, afterEach } from 'vitest';
import type { NodeRunView } from '@nexus/contracts';
import { FakeAgent, TaskFailure } from './helpers/fake-agent.ts';
import { MASTER, startNexus, yaml, type TestNexus } from './helpers/nexus.ts';

let t: TestNexus | null = null;
const agents: FakeAgent[] = [];
afterEach(async () => {
  if (t) for (const id of t.nx.engine.activeRunIds()) t.nx.engine.cancelRun(id);
  await t?.close();
  t = null;
  for (const a of agents.splice(0)) await a.stop();
});
const node = (runId: string, id: string): NodeRunView => t!.nx.views.detail(runId)!.nodes.find((n) => n.nodeId === id)!;

describe('agent nodes over A2A', () => {
  it('times out a task that never completes and sends tasks/cancel', async () => {
    t = await startNexus();
    const red = await new FakeAgent({
      id: 'red',
      masterSecret: MASTER,
      delayMs: 3000,
      progress: ['Clonando repositorio…'],
      handlers: { 'code.implement': () => ({ output: {}, summary: 'never' }) },
    }).start();
    agents.push(red);
    await red.register(t.url);
    const cw = t.nx.workflows.registerYaml(
      yaml(`
id: agent-timeout
version: 1
name: timeout
nodes:
  - { id: impl, kind: agent, name: impl, skill: code.implement, timeoutSec: 1, input: { x: 1 } }
`),
      'test',
    );
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    const summary = await t.waitRun(run.id);
    const n = node(run.id, 'impl');
    expect(summary.status).toBe('failed');
    expect(n.status).toBe('failed');
    expect(n.error).toMatch(/^TIMEOUT/);
    expect(n.agentId).toBe('red');
    // tasks/cancel is fire-and-forget: give it a moment to land
    for (let i = 0; i < 100 && red.cancels.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(red.cancels).toHaveLength(1);
    expect([...red.versions]).toEqual(['0.3']);
    expect(red.unauthorized).toBe(0);
    // dispatch shape
    const d = red.dispatches[0]!;
    expect(d.skill).toBe('code.implement');
    expect(d.run).toMatchObject({ runId: run.id, nodeId: 'impl', iteration: 1, attempt: 1 });
    expect(Date.parse(d.run.deadline)).toBeGreaterThan(Date.now() - 5000);
    expect(d.envelope.type).toBe('task.request');
    // progress was relayed
    const progress = t.nx.events.list({ runId: run.id, types: ['node.progress'] }).map((e) => (e.payload as { text: string }).text);
    expect(progress).toContain('Clonando repositorio…');
    // the task.request envelope was delivered + acknowledged
    const req = t.nx.views.messages(run.id).find((m) => m.type === 'task.request')!;
    expect(req.status).toBe('acknowledged');
    // agent stats / current task cleared
    expect(t.nx.registry.get('red')!.currentTask).toBeNull();
  });

  it('waits for an agent providing the skill, then dispatches when it registers', async () => {
    t = await startNexus();
    const cw = t.nx.workflows.registerYaml(
      yaml(`
id: agent-wait
version: 1
name: wait
nodes:
  - { id: learn, kind: agent, name: learn, skill: knowledge.update, timeoutSec: 10, input: { runId: "{{ run.id }}" } }
`),
      'test',
    );
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    for (let i = 0; i < 100 && node(run.id, 'learn').status !== 'waiting'; i++) await new Promise((r) => setTimeout(r, 10));
    expect(node(run.id, 'learn').status).toBe('waiting');
    expect(node(run.id, 'learn').progress).toBe('Sin agente disponible para knowledge.update');
    const green = await new FakeAgent({
      id: 'green',
      masterSecret: MASTER,
      handlers: { 'knowledge.update': (d) => ({ output: { changesetId: 'cs_1', runId: d.input.runId }, summary: 'Brain actualizado' }) },
    }).start();
    agents.push(green);
    await green.register(t.url);
    const summary = await t.waitRun(run.id);
    expect(summary.status).toBe('completed');
    expect(node(run.id, 'learn').output).toEqual({ changesetId: 'cs_1', runId: run.id });
    expect(node(run.id, 'learn').agentId).toBe('green');
    // context was injected (fake brain) with the agent's scope
    expect(node(run.id, 'learn').contextPacketId).toMatch(/^ctx_/);
    expect(t.brain.contextRequests.at(-1)!.scope.includeHistory).toBe(true);
  });

  it('retries a failed agent task (retryable) with a new taskId and fails non-retryable ones', async () => {
    t = await startNexus();
    let calls = 0;
    const yellow = await new FakeAgent({
      id: 'yellow',
      masterSecret: MASTER,
      handlers: {
        'qa.validate': (d) => {
          calls++;
          if (d.input.mode === 'fatal') throw new TaskFailure({ code: 'PERMISSION_DENIED', message: 'nope', retryable: false });
          if (calls === 1) throw new TaskFailure({ code: 'LLM_QUOTA_UNAVAILABLE', message: 'sin cupo', retryable: true });
          return { output: { verdict: 'pass' }, summary: 'ok' };
        },
      },
    }).start();
    agents.push(yellow);
    await yellow.register(t.url);
    const cw = t.nx.workflows.registerYaml(
      yaml(`
id: agent-retry
version: 1
name: retry
nodes:
  - { id: qa, kind: agent, name: qa, skill: qa.validate, retry: { max: 1, backoffSec: 0.02 }, input: { mode: ok } }
  - { id: qa2, kind: agent, name: qa2, skill: qa.validate, dependsOn: [qa], retry: { max: 2, backoffSec: 0.02 }, input: { mode: fatal } }
`),
      'test',
    );
    const run = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} });
    await t.waitRun(run.id);
    const qa = node(run.id, 'qa');
    expect(qa.status).toBe('completed');
    expect(qa.history.map((h) => h.status)).toEqual(['failed', 'completed']);
    expect(qa.history[0]!.error).toMatch(/LLM_QUOTA_UNAVAILABLE/);
    expect(qa.history[0]!.taskId).not.toBe(qa.history[1]!.taskId);
    const qa2 = node(run.id, 'qa2');
    expect(qa2.status).toBe('failed');
    expect(qa2.history).toHaveLength(1);
    const types = t.nx.views.messages(run.id).map((m) => m.type);
    expect(types.filter((x) => x === 'task.error')).toHaveLength(2);
    expect(t.nx.registry.get('yellow')!.stats.tasksFailed).toBe(2);
    expect(t.nx.registry.get('yellow')!.stats.tasksCompleted).toBe(1);
  });
});
