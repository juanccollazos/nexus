import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { TaskResultSchema, type A2ATask, type TaskDispatch } from '@nexus/contracts';
import { AgentError, createAgent, type LLMProvider, type NexusAgent } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = 'test-token-0123456789';

const fakeLlm: LLMProvider = {
  id: 'fake',
  async generate(req) {
    req.onRecord?.({ provider: 'fake', model: 'fake-1', purpose: req.purpose, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, costUsd: 0.001, durationMs: 1, ok: true });
    return req.schema.parse({ answer: 42 });
  },
};

let release: (() => void) | null = null;
let slowAborted = false;
let agent: NexusAgent;
let core: FastifyInstance;
const registered: unknown[] = [];

function dispatch(skill: string, taskId: string, input: Record<string, unknown> = {}): TaskDispatch {
  return {
    envelope: {} as TaskDispatch['envelope'],
    skill,
    run: {
      runId: 'run_1',
      workflowId: 'wf',
      workflowVersion: 1,
      nodeId: 'n1',
      taskId,
      iteration: 1,
      attempt: 1,
      traceId: 't'.repeat(32),
      spanId: 's'.repeat(16),
      deadline: new Date(Date.now() + 60_000).toISOString(),
      options: {},
    },
    input,
    context: null,
    inbox: [],
    nexusUrl: 'http://unused',
  };
}

let rpcCount = 0;
async function rpc(method: string, params: unknown, token: string | null = TOKEN) {
  const res = await fetch(agent.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      // alternate: with and without the A2A-Version header (both must be accepted)
      ...(rpcCount++ % 2 === 0 ? { 'a2a-version': '0.3' } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  expect(res.headers.get('a2a-version')).toBe('0.3');
  return { status: res.status, body: (await res.json()) as { result?: A2ATask; error?: { code: number; message: string } } };
}

const send = (d: TaskDispatch) =>
  rpc('message/send', {
    message: { kind: 'message', role: 'user', messageId: 'm1', contextId: d.run.runId, parts: [{ kind: 'data', data: { nexus: d } }], metadata: { 'nexus/skill': d.skill } },
    configuration: { blocking: false },
  });

async function waitFor(taskId: string, pred: (t: A2ATask) => boolean, ms = 3000) {
  const t0 = Date.now();
  for (;;) {
    const { body } = await rpc('tasks/get', { id: taskId });
    if (body.result && pred(body.result)) return body.result;
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${taskId}: ${JSON.stringify(body)}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

beforeAll(async () => {
  core = Fastify();
  core.post('/api/agents/register', async (req) => {
    registered.push({ body: req.body, auth: req.headers.authorization });
    return { effectivePermissions: ['repo:read', 'brain:read'], deniedPermissions: ['bus:send'] };
  });
  const coreUrl = await core.listen({ port: 0, host: '127.0.0.1' });
  agent = await createAgent({
    cardPath: path.join(here, 'fixtures/card.json'),
    env: { port: 0, agentToken: TOKEN, nexusUrl: coreUrl, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-test-')) },
    handleSignals: false,
    llmProvider: fakeLlm,
    ioSchemas: { 'test.echo': { input: z.object({ text: z.string() }), output: z.object({ echo: z.string(), answer: z.number() }) } },
    handlers: {
      'test.echo': async (ctx) => {
        ctx.progress('pensando');
        const r = await ctx.llm.generate({ system: 's', prompt: 'p', schema: z.object({ answer: z.number() }), purpose: 'echo' });
        return { output: { echo: String(ctx.input.text), answer: r.answer }, summary: 'eco listo', messages: [{ to: 'role:x', type: 'notification', summary: 'hola', artifacts: [] }] };
      },
      'test.slow': async (ctx) => {
        ctx.progress('Esperando cupo', { waiting: true });
        await new Promise<void>((resolve) => {
          release = resolve;
          ctx.signal.addEventListener('abort', () => {
            slowAborted = true;
            resolve();
          });
        });
        return { output: {}, summary: 'slow done' };
      },
      'test.fail': async () => {
        throw new AgentError('PERMISSION_DENIED', 'nope', { retryable: false });
      },
    },
  });
});

afterAll(async () => {
  await agent?.close();
  await core?.close();
});

describe('agent card', () => {
  it('serves the card with url and io schemas', async () => {
    const card = (await (await fetch(agent.url.replace('/a2a', '/.well-known/agent-card.json'))).json()) as Record<string, any>;
    expect(card.url).toBe(agent.url);
    expect(card.url.endsWith('/a2a')).toBe(true);
    const params = card.capabilities.extensions[0].params;
    expect(params.io['test.echo'].input.properties.text.type).toBe('string');
    expect(params.io['test.echo'].output.required).toContain('echo');
  });
});

describe('registration', () => {
  it('registers with core using its bearer token and applies effective permissions', async () => {
    const t0 = Date.now();
    while (!registered.length && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
    expect(registered[0]).toMatchObject({ body: { url: agent.url.replace('/a2a', '') }, auth: `Bearer ${TOKEN}` });
    await new Promise((r) => setTimeout(r, 20));
    expect([...agent.effectivePermissions()].sort()).toEqual(['brain:read', 'repo:read']);
  });
});

describe('JSON-RPC', () => {
  it('rejects missing or wrong bearer token with 401', async () => {
    expect((await rpc('tasks/get', { id: 'x' }, null)).status).toBe(401);
    expect((await rpc('tasks/get', { id: 'x' }, 'wrong-token-0123456789')).status).toBe(401);
  });

  it('runs message/send asynchronously and returns a nexus-result artifact', async () => {
    const { body } = await send(dispatch('test.echo', 'task_echo', { text: 'hola' }));
    expect(['submitted', 'working']).toContain(body.result!.status.state);
    expect(body.result!.id).toBe('task_echo');
    const done = await waitFor('task_echo', (t) => t.status.state === 'completed');
    const art = done.artifacts!.find((a) => a.name === 'nexus-result')!;
    const part = art.parts[0] as { kind: 'data'; data: unknown };
    const result = TaskResultSchema.parse(part.data);
    expect(result.output).toEqual({ echo: 'hola', answer: 42 });
    expect(result.summary).toBe('eco listo');
    expect(result.usage.llmCalls).toHaveLength(1);
    expect(result.usage.llmCalls[0]!.purpose).toBe('echo');
    expect(result.messages[0]!.to).toBe('role:x');
    // idempotent re-send returns the same task
    expect((await send(dispatch('test.echo', 'task_echo', { text: 'hola' }))).body.result!.status.state).toBe('completed');
  });

  it('fails with INVALID_INPUT when the input does not match the skill schema', async () => {
    await send(dispatch('test.echo', 'task_bad', { nope: 1 }));
    const t = await waitFor('task_bad', (x) => x.status.state === 'failed');
    const data = (t.artifacts![0]!.parts[0] as { data: { error: { code: string; retryable: boolean } } }).data;
    expect(data.error.code).toBe('INVALID_INPUT');
    expect(data.error.retryable).toBe(false);
  });

  it('reports handler errors as failed with {error: TaskError}', async () => {
    await send(dispatch('test.fail', 'task_fail'));
    const t = await waitFor('task_fail', (x) => x.status.state === 'failed');
    const data = (t.artifacts![0]!.parts[0] as { data: { error: { code: string; retryable: boolean } } }).data;
    expect(data.error).toMatchObject({ code: 'PERMISSION_DENIED', retryable: false });
    expect((t.status.message!.parts[0] as { text: string }).text).toContain('PERMISSION_DENIED');
  });

  it('exposes waiting progress and supports tasks/cancel (AbortSignal)', async () => {
    await send(dispatch('test.slow', 'task_slow'));
    const w = await waitFor('task_slow', (x) => x.status.state === 'working' && x.status.message?.metadata?.['nexus/waiting'] === true);
    expect((w.status.message!.parts[0] as { text: string }).text).toBe('Esperando cupo');
    const { body } = await rpc('tasks/cancel', { id: 'task_slow' });
    expect(body.result!.status.state).toBe('canceled');
    await new Promise((r) => setTimeout(r, 20));
    expect(slowAborted).toBe(true);
    // late completion is ignored
    release?.();
    await new Promise((r) => setTimeout(r, 20));
    expect((await rpc('tasks/get', { id: 'task_slow' })).body.result!.status.state).toBe('canceled');
    expect((await rpc('tasks/cancel', { id: 'task_slow' })).body.error!.code).toBe(-32002);
  });

  it('returns JSON-RPC errors for unknown tasks, methods and skills', async () => {
    expect((await rpc('tasks/get', { id: 'nope' })).body.error!.code).toBe(-32001);
    expect((await rpc('foo/bar', {})).body.error!.code).toBe(-32601);
    expect((await send(dispatch('unknown.skill', 'task_x'))).body.error!.code).toBe(-32004);
  });
});
