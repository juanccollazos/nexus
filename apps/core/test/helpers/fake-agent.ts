/**
 * Tiny in-test A2A agent (JSON-RPC 0.3: message/send, tasks/get, tasks/cancel) backed by canned handlers.
 * Uses the REAL agent cards from agents/<id>/agent-card.json (url rewritten) and registers with a real token.
 */
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import type { A2ATask, TaskDispatch, TaskError, TaskResult } from '@nexus/contracts';
import { agentToken } from '../../src/auth.ts';

export const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..');

export type HandlerResult = Partial<TaskResult> & { output: Record<string, unknown>; summary: string };
export type Handler = (dispatch: TaskDispatch, agent: FakeAgent) => Promise<HandlerResult> | HandlerResult;

export class TaskFailure extends Error {
  constructor(public readonly error: TaskError) {
    super(error.message);
  }
}

interface TaskRec {
  task: A2ATask;
  dispatch: TaskDispatch;
  cancelled: boolean;
}

export interface FakeAgentOptions {
  id: string;
  masterSecret: string;
  handlers: Record<string, Handler>;
  /** Delay before the handler runs (ms). */
  delayMs?: number;
  /** Progress texts reported while working. */
  progress?: string[];
  /** Override card (defaults to agents/<id>/agent-card.json). */
  card?: Record<string, unknown>;
}

export class FakeAgent {
  app: FastifyInstance;
  url = '';
  tasks = new Map<string, TaskRec>();
  dispatches: TaskDispatch[] = [];
  cancels: string[] = [];
  versions = new Set<string>();
  unauthorized = 0;
  token: string;
  private seq = 0;

  constructor(public opts: FakeAgentOptions) {
    this.token = agentToken(opts.masterSecret, opts.id);
    // force-close: aborted polls (timeouts) must not keep sockets open on close
    this.app = Fastify({ forceCloseConnections: true });
    const card =
      opts.card ?? (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'agents', opts.id, 'agent-card.json'), 'utf8')) as Record<string, unknown>);
    this.app.get('/.well-known/agent-card.json', async () => ({ ...card, url: `${this.url}/a2a` }));
    this.app.post('/a2a', async (req, reply) => {
      this.versions.add(String(req.headers['a2a-version'] ?? ''));
      if (req.headers.authorization !== `Bearer ${this.token}`) {
        this.unauthorized++;
        reply.code(401);
        return { error: 'unauthorized' };
      }
      const body = req.body as { id: number; method: string; params: Record<string, unknown> };
      const ok = (result: unknown) => ({ jsonrpc: '2.0', id: body.id, result });
      if (body.method === 'message/send') {
        const msg = body.params.message as { parts: Array<{ data?: { nexus?: TaskDispatch } }>; contextId: string };
        const dispatch = msg.parts[0]!.data!.nexus!;
        this.dispatches.push(dispatch);
        const id = `t${++this.seq}`;
        const rec: TaskRec = {
          task: { kind: 'task', id, contextId: msg.contextId, status: { state: 'submitted', timestamp: new Date().toISOString() } },
          dispatch,
          cancelled: false,
        };
        this.tasks.set(id, rec);
        void this.work(rec);
        return ok(rec.task);
      }
      const rec = this.tasks.get(String(body.params.id));
      if (!rec) return { jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'Task not found' } };
      if (body.method === 'tasks/get') return ok(rec.task);
      if (body.method === 'tasks/cancel') {
        this.cancels.push(rec.task.id);
        rec.cancelled = true;
        rec.task = { ...rec.task, status: { state: 'canceled', timestamp: new Date().toISOString() } };
        return ok(rec.task);
      }
      return { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'Method not found' } };
    });
  }

  private async work(rec: TaskRec) {
    const text = (t: string, waiting = false) => ({
      kind: 'message' as const,
      role: 'agent' as const,
      messageId: `m${Math.random()}`,
      parts: [{ kind: 'text' as const, text: t }],
      metadata: waiting ? { 'nexus/waiting': true } : {},
    });
    rec.task = { ...rec.task, status: { state: 'working', message: text('Trabajando…'), timestamp: new Date().toISOString() } };
    for (const p of this.opts.progress ?? []) {
      await new Promise((r) => setTimeout(r, 15));
      if (rec.cancelled) return;
      rec.task = { ...rec.task, status: { state: 'working', message: text(p), timestamp: new Date().toISOString() } };
    }
    await new Promise((r) => setTimeout(r, this.opts.delayMs ?? 5));
    if (rec.cancelled) return;
    const handler = this.opts.handlers[rec.dispatch.skill];
    try {
      if (!handler) throw new TaskFailure({ code: 'UNKNOWN_SKILL', message: rec.dispatch.skill, retryable: false });
      const r = await handler(rec.dispatch, this);
      if (rec.cancelled) return;
      const result: TaskResult = {
        artifacts: [],
        messages: [],
        usage: { llmCalls: [] },
        logs: [],
        ...r,
      };
      rec.task = {
        ...rec.task,
        status: { state: 'completed', timestamp: new Date().toISOString() },
        artifacts: [{ artifactId: 'a1', name: 'nexus-result', parts: [{ kind: 'data', data: result }] }],
      };
    } catch (e) {
      if (rec.cancelled) return;
      const error: TaskError =
        e instanceof TaskFailure ? e.error : { code: 'TOOL_FAILED', message: (e as Error).message, retryable: true };
      rec.task = {
        ...rec.task,
        status: { state: 'failed', message: text(error.message), timestamp: new Date().toISOString() },
        artifacts: [{ artifactId: 'a1', name: 'nexus-result', parts: [{ kind: 'data', data: { error } }] }],
      };
    }
  }

  async start(): Promise<this> {
    const addr = await this.app.listen({ port: 0, host: '127.0.0.1' });
    this.url = addr;
    return this;
  }

  async register(nexusUrl: string) {
    const res = await fetch(`${nexusUrl}/api/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ url: this.url }),
    });
    if (!res.ok) throw new Error(`register ${this.opts.id} failed: ${res.status} ${await res.text()}`);
    return res.json();
  }

  /** Authenticated call to NEXUS core as this agent. */
  async call(nexusUrl: string, method: string, p: string, body?: unknown) {
    const res = await fetch(`${nexusUrl}${p}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async stop() {
    await this.app.close();
  }
}
