import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { NodeRunView } from '@nexus/contracts';
import { ConnectorError, type Connector } from '../src/connectors/types.ts';
import { startNexus, yaml, type TestNexus } from './helpers/nexus.ts';

const flakyCounts = new Map<string, number>();

const connectors: Record<string, Connector> = {
  'test.wait': async (input, ctx) => {
    const start = Date.now();
    await new Promise((r) => setTimeout(r, Number(input.ms ?? 1)));
    if (ctx.signal.aborted) throw new ConnectorError('aborted', 'ABORTED', true);
    return { value: input.value ?? null, start, end: Date.now() };
  },
  'test.fail': async (input) => {
    throw new ConnectorError(String(input.message ?? 'boom'), 'BOOM', input.retryable !== false);
  },
  'test.flaky': async (input, ctx) => {
    const key = `${ctx.runId}:${ctx.nodeId}`;
    const n = (flakyCounts.get(key) ?? 0) + 1;
    flakyCounts.set(key, n);
    if (n <= Number(input.failTimes ?? 2)) throw new ConnectorError(`flaky ${n}`, 'FLAKY', true);
    return { ok: true, calls: n };
  },
  'test.hang': () => new Promise(() => {}),
};

let t: TestNexus;
const node = (runId: string, id: string): NodeRunView => t.nx.views.detail(runId)!.nodes.find((n) => n.nodeId === id)!;
const run = async (y: string, inputs: Record<string, unknown> = {}) => {
  const cw = t.nx.workflows.registerYaml(yaml(y), 'test');
  const r = t.nx.engine.startRun({ workflowId: cw.def.id, version: cw.def.version, inputs });
  const summary = await t.waitRun(r.id);
  return { runId: r.id, summary };
};

beforeAll(async () => {
  t = await startNexus({ connectors });
});
afterAll(async () => {
  await t.close();
});

describe('scheduler', () => {
  it('runs independent branches in parallel and joins them', async () => {
    const { runId, summary } = await run(`
id: sched-par
version: 1
name: par
nodes:
  - { id: a, kind: system, name: a, uses: test.wait, input: { ms: 150, value: a } }
  - { id: b, kind: system, name: b, uses: test.wait, input: { ms: 150, value: b } }
  - id: join
    kind: system
    name: join
    uses: test.wait
    input: { ms: 1, value: "{{ nodes.a.output.value & nodes.b.output.value }}" }
outputs:
  joined: "{{ nodes.join.output.value }}"
`);
    expect(summary.status).toBe('completed');
    const a = node(runId, 'a').output as { start: number; end: number };
    const b = node(runId, 'b').output as { start: number; end: number };
    expect(a.start).toBeLessThan(b.end);
    expect(b.start).toBeLessThan(a.end);
    expect(t.nx.views.detail(runId)!.output).toEqual({ joined: 'ab' });
  });

  it('applies trigger rules, when=false, skip and failure propagation', async () => {
    const { runId, summary } = await run(`
id: sched-rules
version: 1
name: rules
nodes:
  - { id: root, kind: system, name: root, uses: test.wait, input: { ms: 1 } }
  - { id: skipme, kind: system, name: skipme, uses: test.wait, dependsOn: [root], when: "false" }
  - { id: after_skip, kind: system, name: after_skip, uses: test.wait, dependsOn: [skipme] }
  - { id: boom, kind: system, name: boom, uses: test.fail, dependsOn: [root], input: { retryable: false } }
  - { id: after_boom, kind: system, name: after_boom, uses: test.wait, dependsOn: [boom] }
  - { id: after_after, kind: system, name: after_after, uses: test.wait, dependsOn: [after_boom] }
  - { id: cleanup, kind: system, name: cleanup, uses: test.wait, dependsOn: [boom, skipme], trigger: all_done }
  - { id: nf_ok, kind: system, name: nf_ok, uses: test.wait, dependsOn: [root, skipme], trigger: none_failed_min_one_success }
  - { id: nf_skip, kind: system, name: nf_skip, uses: test.wait, dependsOn: [skipme], trigger: none_failed_min_one_success }
  - { id: nf_fail, kind: system, name: nf_fail, uses: test.wait, dependsOn: [root, boom], trigger: none_failed_min_one_success }
  - id: when_true
    kind: system
    name: when_true
    uses: test.wait
    when: "nodes.root.status = 'completed'"
`);
    const st = (id: string) => node(runId, id).status;
    expect(st('root')).toBe('completed');
    expect(st('skipme')).toBe('skipped');
    expect(st('after_skip')).toBe('skipped');
    expect(st('boom')).toBe('failed');
    expect(node(runId, 'boom').error).toMatch(/^BOOM: boom/);
    expect(node(runId, 'boom').history).toHaveLength(1);
    expect(st('after_boom')).toBe('upstream_failed');
    expect(st('after_after')).toBe('upstream_failed');
    expect(st('cleanup')).toBe('completed');
    expect(st('nf_ok')).toBe('completed');
    expect(st('nf_skip')).toBe('skipped');
    expect(st('nf_fail')).toBe('upstream_failed');
    expect(st('when_true')).toBe('completed');
    expect(summary.status).toBe('failed');
    expect(summary.outcome).toBeNull();
  });

  it('retries retryable failures with exponential backoff', async () => {
    const started = Date.now();
    const { runId, summary } = await run(`
id: sched-retry
version: 1
name: retry
nodes:
  - id: flaky
    kind: system
    name: flaky
    uses: test.flaky
    retry: { max: 2, backoffSec: 0.05 }
    input: { failTimes: 2 }
`);
    const elapsed = Date.now() - started;
    const n = node(runId, 'flaky');
    expect(summary.status).toBe('completed');
    expect(n.status).toBe('completed');
    expect(n.attempt).toBe(3);
    expect(n.history.map((h) => [h.attempt, h.status])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'completed'],
    ]);
    expect(new Set(n.history.map((h) => h.taskId)).size).toBe(3);
    expect(n.output).toEqual({ ok: true, calls: 3 });
    expect(elapsed).toBeGreaterThanOrEqual(140); // 50ms + 100ms backoff
    expect(summary.stats.retries).toBe(2);
    const record = await t.nx.views.record(runId);
    expect(record!.tasks.filter((x) => x.nodeId === 'flaky').map((x) => x.status)).toEqual(['failed', 'failed', 'completed']);
  });

  it('gives up when retries are exhausted and does not retry non-retryable errors', async () => {
    const { runId } = await run(`
id: sched-giveup
version: 1
name: giveup
nodes:
  - { id: flaky, kind: system, name: flaky, uses: test.flaky, retry: { max: 1, backoffSec: 0.01 }, input: { failTimes: 5 } }
  - { id: fatal, kind: system, name: fatal, uses: test.fail, retry: { max: 3, backoffSec: 0.01 }, input: { retryable: false } }
`);
    expect(node(runId, 'flaky').status).toBe('failed');
    expect(node(runId, 'flaky').history).toHaveLength(2);
    expect(node(runId, 'fatal').status).toBe('failed');
    expect(node(runId, 'fatal').history).toHaveLength(1);
  });

  it('times out a hanging system node', async () => {
    const { runId, summary } = await run(`
id: sched-timeout
version: 1
name: timeout
nodes:
  - { id: hang, kind: system, name: hang, uses: test.hang, timeoutSec: 1 }
`);
    const n = node(runId, 'hang');
    expect(n.status).toBe('failed');
    expect(n.error).toMatch(/^TIMEOUT/);
    expect(summary.status).toBe('failed');
  });

  it('fails unknown connectors without retrying', async () => {
    const { runId } = await run(`
id: sched-unknown
version: 1
name: unknown
nodes:
  - { id: x, kind: system, name: x, uses: does.not.exist, retry: { max: 2, backoffSec: 0.01 } }
`);
    expect(node(runId, 'x').error).toMatch(/^UNKNOWN_CONNECTOR/);
    expect(node(runId, 'x').history).toHaveLength(1);
  });
});
