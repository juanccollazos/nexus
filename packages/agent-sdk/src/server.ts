/**
 * createAgent — A2A JSON-RPC agent server (INTEGRATION §3, §4).
 *
 *   GET  /.well-known/agent-card.json   card (url = AGENT_URL/a2a, profile.io = JSON Schemas of the skills)
 *   POST /a2a                           JSON-RPC 2.0: message/send (non-blocking) | tasks/get | tasks/cancel
 *
 * Bearer auth (NEXUS_AGENT_TOKEN) on /a2a; registration with core + heartbeat every 10 s.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  AgentCardSchema,
  DispatchRunInfoSchema,
  NEXUS_PROFILE_EXT_URI,
  NEXUS_RESULT_ARTIFACT,
  TaskResultSchema,
  getNexusProfile,
  type A2AMessage,
  type A2ATask,
  type A2ATaskState,
  type AgentCard,
  type ArtifactRef,
  type ContextPacket,
  type DispatchRunInfo,
  type Envelope,
  type LLMCallRecord,
  type NexusAgentProfile,
  type OutboundMessage,
  type Permission,
  type TaskDispatch,
  type TaskError,
} from '@nexus/contracts';
import { loadEnv, type AgentEnv } from './env.ts';
import { AgentError, toTaskError } from './errors.ts';
import { createProvider, type BoundLLM, type LLMProvider } from './llm/index.ts';
import { NexusClient, NexusApiError } from './nexus-client.ts';
import { RepoTool } from './repo.ts';
import { sleep } from './util.ts';

export interface HandlerContext {
  agentId: string;
  profile: NexusAgentProfile;
  env: AgentEnv;
  skill: string;
  dispatch: TaskDispatch;
  input: Record<string, unknown>;
  context: ContextPacket | null;
  inbox: Envelope[];
  run: DispatchRunInfo;
  /** Updates the A2A task status message (shown as node progress; `waiting` ⇒ node shows "waiting"). */
  progress: (text: string, opts?: { waiting?: boolean }) => void;
  llm: BoundLLM;
  nexus: NexusClient;
  /** RepoTool bound to this agent's profile, permissions, workspace and cancellation signal. */
  repo: (repo: string) => RepoTool;
  signal: AbortSignal;
  log: (msg: string) => void;
  /** Effective permissions (card ∩ policy, as returned by core at registration). */
  permissions: readonly Permission[];
}

export interface HandlerResult {
  output: Record<string, unknown>;
  summary: string;
  artifacts?: ArtifactRef[];
  messages?: OutboundMessage[];
  logs?: string[];
}

export type Handler = (ctx: HandlerContext) => Promise<HandlerResult>;

export interface SkillSchemas {
  input: z.ZodType;
  output: z.ZodType;
}

export interface CreateAgentOptions {
  cardPath: string;
  handlers: Record<string, Handler>;
  ioSchemas?: Record<string, SkillSchemas>;
  env?: Partial<AgentEnv>;
  /** Register + heartbeat with core (default true). */
  register?: boolean;
  /** Override the LLM provider (tests). `null` disables LLM. */
  llmProvider?: LLMProvider | null;
  /** Install SIGINT/SIGTERM handlers (default true). */
  handleSignals?: boolean;
  /** Task retention after completion (ms). */
  retentionMs?: number;
}

interface TaskEntry {
  task: A2ATask;
  dispatch: TaskDispatch;
  controller: AbortController;
  queued: boolean;
  finishedAt: number | null;
}

export interface NexusAgent {
  app: FastifyInstance;
  card: AgentCard;
  profile: NexusAgentProfile;
  env: AgentEnv;
  url: string;
  tasks: Map<string, TaskEntry>;
  effectivePermissions(): readonly Permission[];
  close(): Promise<void>;
}

const JSONRPC = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  UNSUPPORTED: -32004,
  UNAUTHORIZED: -32010,
};
/** A2A wire version spoken by NEXUS agents (contracts/a2a.ts is 0.3). */
export const A2A_WIRE_VERSION = '0.3';
const TERMINAL: A2ATaskState[] =['completed', 'failed', 'canceled', 'rejected'];

export async function createAgent(opts: CreateAgentOptions): Promise<NexusAgent> {
  const env = loadEnv(opts.env);
  const rawCard = JSON.parse(fs.readFileSync(opts.cardPath, 'utf8'));
  const baseCard = AgentCardSchema.parse(rawCard);
  const profile = getNexusProfile(baseCard);
  const agentId = profile.id;
  if (env.agentId && env.agentId !== agentId) console.warn(`[${agentId}] AGENT_ID=${env.agentId} differs from card id "${agentId}"`);
  for (const skill of profile.capabilities)
    if (!opts.handlers[skill]) console.warn(`[${agentId}] card declares capability "${skill}" but no handler is registered`);

  const card = buildCard(rawCard, env, opts.ioSchemas ?? {});
  let effective: readonly Permission[] = profile.permissions;
  const provider = opts.llmProvider !== undefined ? opts.llmProvider : createProvider(profile, env);
  const nexus = new NexusClient(env.nexusUrl, env.agentToken);
  const tasks = new Map<string, TaskEntry>();
  const queue: string[] = [];
  let running = 0;
  const maxConcurrency = profile.constraints.maxConcurrency;
  const log = (m: string) => console.log(`[${agentId}] ${m}`);

  // ------------------------------------------------------------------ HTTP
  const app = Fastify({ logger: false, bodyLimit: 20 * 1024 * 1024 });
  // A2A protocol 0.3 (message/send, tasks/get, tasks/cancel; parts with `kind`). Requests may carry
  // `A2A-Version: 0.3` or no version header; every response advertises 0.3.
  let warnedVersion = false;
  app.addHook('onRequest', async (req) => {
    const v = req.headers['a2a-version'];
    if (v && String(v).trim() !== A2A_WIRE_VERSION && !warnedVersion) {
      warnedVersion = true;
      log(`client requested A2A-Version ${String(v)}; this agent speaks ${A2A_WIRE_VERSION}`);
    }
  });
  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('A2A-Version', A2A_WIRE_VERSION);
    return payload;
  });
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (req.url.startsWith('/a2a') && (err.statusCode ?? 500) === 400) {
      return reply.code(400).send(rpcError(null, JSONRPC.PARSE, `Parse error: ${err.message}`));
    }
    reply.code(err.statusCode ?? 500).send({ error: 'INTERNAL', message: err.message });
  });

  app.get('/.well-known/agent-card.json', async () => card);
  app.get('/health', async () => ({ ok: true, agentId, running, queued: queue.length }));

  app.post('/a2a', async (req, reply) => {
    if (!checkAuth(req.headers.authorization, env.agentToken)) {
      return reply.code(401).send(rpcError(null, JSONRPC.UNAUTHORIZED, 'Unauthorized'));
    }
    const body = req.body as { jsonrpc?: string; id?: string | number; method?: string; params?: unknown } | null;
    if (!body || typeof body !== 'object' || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return rpcError(body?.id ?? null, JSONRPC.INVALID_REQUEST, 'Invalid JSON-RPC request');
    }
    const id = body.id ?? null;
    try {
      switch (body.method) {
        case 'message/send':
          return rpcResult(id, onMessageSend(body.params));
        case 'tasks/get': {
          const p = body.params as { id?: string } | undefined;
          const entry = p?.id ? tasks.get(p.id) : undefined;
          if (!entry) return rpcError(id, JSONRPC.TASK_NOT_FOUND, `Task not found: ${p?.id}`);
          return rpcResult(id, entry.task);
        }
        case 'tasks/cancel': {
          const p = body.params as { id?: string } | undefined;
          const entry = p?.id ? tasks.get(p.id) : undefined;
          if (!entry) return rpcError(id, JSONRPC.TASK_NOT_FOUND, `Task not found: ${p?.id}`);
          if (TERMINAL.includes(entry.task.status.state))
            return rpcError(id, JSONRPC.TASK_NOT_CANCELABLE, `Task ${p!.id} is already ${entry.task.status.state}`);
          cancelTask(entry);
          return rpcResult(id, entry.task);
        }
        default:
          return rpcError(id, JSONRPC.METHOD_NOT_FOUND, `Method not found: ${body.method}`);
      }
    } catch (e) {
      if (e instanceof RpcFault) return rpcError(id, e.code, e.message);
      return rpcError(id, JSONRPC.INTERNAL, (e as Error).message);
    }
  });

  // ------------------------------------------------------------------ tasks
  function onMessageSend(params: unknown): A2ATask {
    const p = params as { message?: A2AMessage } | undefined;
    const message = p?.message;
    if (!message || !Array.isArray(message.parts)) throw new RpcFault(JSONRPC.INVALID_PARAMS, 'params.message is required');
    const part = message.parts.find((x) => x.kind === 'data' && x.data && typeof x.data === 'object' && 'nexus' in (x.data as object));
    if (!part || part.kind !== 'data') throw new RpcFault(JSONRPC.INVALID_PARAMS, 'Expected a DataPart { nexus: TaskDispatch }');
    const dispatch = (part.data as { nexus: TaskDispatch }).nexus;
    const skill = dispatch?.skill ?? (message.metadata?.['nexus/skill'] as string | undefined);
    if (!skill) throw new RpcFault(JSONRPC.INVALID_PARAMS, 'Missing skill');
    if (!opts.handlers[skill]) throw new RpcFault(JSONRPC.UNSUPPORTED, `Agent "${agentId}" does not provide skill "${skill}"`);
    const runParsed = DispatchRunInfoSchema.safeParse(dispatch.run);
    if (!runParsed.success) throw new RpcFault(JSONRPC.INVALID_PARAMS, `Invalid dispatch.run: ${z.prettifyError(runParsed.error)}`);
    const run = runParsed.data;
    const taskId = run.taskId || randomUUID();
    const existing = tasks.get(taskId);
    if (existing) return existing.task; // idempotent re-send
    const normalized: TaskDispatch = {
      ...dispatch,
      skill,
      run,
      input: (dispatch.input ?? {}) as Record<string, unknown>,
      context: dispatch.context ?? null,
      inbox: Array.isArray(dispatch.inbox) ? dispatch.inbox : [],
    };
    const task: A2ATask = {
      kind: 'task',
      id: taskId,
      contextId: message.contextId ?? run.runId,
      status: { state: 'submitted', timestamp: new Date().toISOString(), message: statusMsg(taskId, message.contextId ?? run.runId, 'En cola del agente') },
      metadata: { 'nexus/skill': skill, 'nexus/agent': agentId, 'nexus/runId': run.runId, 'nexus/nodeId': run.nodeId },
    };
    const entry: TaskEntry = { task, dispatch: normalized, controller: new AbortController(), queued: true, finishedAt: null };
    tasks.set(taskId, entry);
    queue.push(taskId);
    log(`task ${taskId} ${skill} (run ${run.runId}, node ${run.nodeId}, it ${run.iteration}, attempt ${run.attempt}) received`);
    setImmediate(pump);
    return task;
  }

  function pump() {
    while (running < maxConcurrency && queue.length) {
      const id = queue.shift()!;
      const entry = tasks.get(id);
      if (!entry || entry.task.status.state !== 'submitted') continue;
      entry.queued = false;
      running++;
      void execute(entry).finally(() => {
        running--;
        setImmediate(pump);
      });
    }
  }

  function setStatus(entry: TaskEntry, state: A2ATaskState, text?: string, waiting = false) {
    if (TERMINAL.includes(entry.task.status.state)) return;
    entry.task.status = {
      state,
      timestamp: new Date().toISOString(),
      ...(text !== undefined ? { message: statusMsg(entry.task.id, entry.task.contextId, text, waiting) } : {}),
    };
    if (TERMINAL.includes(state)) entry.finishedAt = Date.now();
  }

  function cancelTask(entry: TaskEntry) {
    entry.controller.abort(new AgentError('CANCELLED', 'Task cancelled by NEXUS', { retryable: false }));
    const err: TaskError = { code: 'CANCELLED', message: 'Tarea cancelada por NEXUS', retryable: false };
    entry.task.artifacts = [resultArtifact({ error: err })];
    setStatus(entry, 'canceled', 'Tarea cancelada');
    const qi = queue.indexOf(entry.task.id);
    if (qi >= 0) queue.splice(qi, 1);
    log(`task ${entry.task.id} cancelled`);
  }

  async function execute(entry: TaskEntry) {
    const { dispatch } = entry;
    const skill = dispatch.skill;
    const signal = entry.controller.signal;
    const records: LLMCallRecord[] = [];
    const logs: string[] = [];
    const tag = `[${agentId}:${skill}:${entry.task.id.slice(-8)}]`;
    const tlog = (m: string) => {
      logs.push(`${new Date().toISOString()} ${m}`);
      console.log(`${tag} ${m}`);
    };
    const progress = (text: string, o: { waiting?: boolean } = {}) => {
      if (signal.aborted) return;
      setStatus(entry, 'working', text, !!o.waiting);
    };
    let llmCalls = 0;
    const llm: BoundLLM = {
      provider: provider?.id ?? 'none',
      generate: async (req) => {
        if (!provider) throw new AgentError('LLM_FAILED', 'No LLM provider configured for this agent', { retryable: false });
        if (++llmCalls > profile.constraints.maxLlmCallsPerTask)
          throw new AgentError('LLM_BUDGET_EXCEEDED', `maxLlmCallsPerTask (${profile.constraints.maxLlmCallsPerTask}) exceeded`, { retryable: false });
        tlog(`LLM call #${llmCalls} (${req.purpose}), prompt ${req.prompt.length} chars`);
        const out = await provider.generate({
          ...req,
          signal,
          onProgress: progress,
          onRecord: (r) => {
            records.push(r);
            tlog(`LLM ${r.purpose}: ${r.ok ? 'ok' : 'error ' + (r.error ?? '')} ${r.model} in=${r.inputTokens} out=${r.outputTokens} $${r.costUsd.toFixed(4)} ${r.durationMs}ms`);
          },
        });
        progress('Procesando respuesta del LLM…');
        return out;
      },
    };
    const ctx: HandlerContext = {
      agentId,
      profile,
      env,
      skill,
      dispatch,
      input: dispatch.input,
      context: dispatch.context,
      inbox: dispatch.inbox,
      run: dispatch.run,
      progress,
      llm,
      nexus,
      repo: (repo: string) =>
        new RepoTool({
          repo,
          agentId,
          profile,
          permissions: () => effective,
          workspaceRoot: path.join(env.dataDir, 'workspaces', agentId),
          remoteBase: env.gitRemoteBase,
          githubApiBase: env.githubApiBase,
          githubToken: env.githubToken,
          authorEmail: env.gitAuthorEmail,
          log: tlog,
          signal,
        }),
      signal,
      log: tlog,
      permissions: effective,
    };
    setStatus(entry, 'working', 'Iniciando…');
    const t0 = Date.now();
    try {
      const schemas = opts.ioSchemas?.[skill];
      if (schemas) {
        const parsed = schemas.input.safeParse(dispatch.input);
        if (!parsed.success)
          throw new AgentError('INVALID_INPUT', `Invalid input for ${skill}: ${z.prettifyError(parsed.error).slice(0, 1500)}`, { retryable: false });
        ctx.input = parsed.data as Record<string, unknown>;
      }
      const result = await opts.handlers[skill]!(ctx);
      if (signal.aborted) return;
      let output = result.output;
      if (schemas) {
        const parsed = schemas.output.safeParse(output);
        if (!parsed.success)
          throw new AgentError('INVALID_OUTPUT', `Handler output does not match ${skill} output schema: ${z.prettifyError(parsed.error).slice(0, 1500)}`, {
            retryable: true,
          });
        output = parsed.data as Record<string, unknown>;
      }
      const taskResult = TaskResultSchema.parse({
        output,
        summary: result.summary,
        artifacts: result.artifacts ?? [],
        messages: result.messages ?? [],
        usage: { llmCalls: records },
        logs: [...(result.logs ?? []), ...logs].slice(-80),
      });
      entry.task.artifacts = [resultArtifact(taskResult)];
      setStatus(entry, 'completed', result.summary);
      log(`task ${entry.task.id} completed in ${Date.now() - t0} ms — ${result.summary}`);
    } catch (e) {
      if (signal.aborted) return;
      const err = toTaskError(e);
      tlog(`FAILED ${err.code}: ${err.message}`);
      entry.task.artifacts = [resultArtifact({ error: err, usage: { llmCalls: records }, logs: logs.slice(-40) })];
      setStatus(entry, 'failed', `${err.code}: ${err.message}`.slice(0, 1000));
      log(`task ${entry.task.id} failed in ${Date.now() - t0} ms — ${err.code}`);
    }
  }

  // Retention sweep.
  const retentionMs = opts.retentionMs ?? 2 * 60 * 60 * 1000;
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, e] of tasks) if (e.finishedAt && now - e.finishedAt > retentionMs) tasks.delete(id);
  }, 60_000);
  sweeper.unref();

  // ------------------------------------------------------------------ listen + registry
  const host = process.env.AGENT_HOST || 'localhost';
  const address = await app.listen({ port: env.port, host });
  const port = Number(new URL(address).port);
  if (!opts.env?.agentUrl && env.port === 0) env.agentUrl = `http://127.0.0.1:${port}`;
  card.url = `${env.agentUrl}/a2a`;
  log(`A2A agent listening on ${address} (card url ${card.url}, LLM ${provider?.id ?? 'none'})`);

  let closed = false;
  let registered = false;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  const stopSignal = new AbortController();

  async function registerLoop() {
    let attempt = 0;
    while (!closed) {
      try {
        const view = await nexus.register(env.agentUrl);
        if (view && Array.isArray(view.effectivePermissions)) {
          effective = profile.permissions.filter((p) => view.effectivePermissions.includes(p));
          if (view.deniedPermissions?.length) log(`permissions denied by policy: ${view.deniedPermissions.join(', ')}`);
        }
        registered = true;
        log(`registered with NEXUS at ${env.nexusUrl} (effective: ${effective.join(', ')})`);
        return;
      } catch (e) {
        attempt++;
        if (attempt === 1 || attempt % 10 === 0) log(`registration failed (attempt ${attempt}): ${(e as Error).message}`);
        try {
          await sleep(Math.min(10_000, 500 * 2 ** Math.min(attempt, 5)), stopSignal.signal);
        } catch {
          return;
        }
      }
    }
  }

  let lastCpu = process.cpuUsage();
  let lastWall = process.hrtime.bigint();
  function resources() {
    const cpu = process.cpuUsage();
    const wall = process.hrtime.bigint();
    const usedUs = cpu.user - lastCpu.user + (cpu.system - lastCpu.system);
    const wallUs = Number(wall - lastWall) / 1000;
    lastCpu = cpu;
    lastWall = wall;
    return {
      rssMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10,
      cpuPct: wallUs > 0 ? Math.round((usedUs / wallUs) * 1000) / 10 : 0,
      uptimeSec: Math.round(process.uptime()),
    };
  }

  async function heartbeat() {
    if (closed) return;
    if (!registered) return;
    try {
      await nexus.heartbeat(agentId, { status: running > 0 ? 'busy' : 'online', resources: resources() });
    } catch (e) {
      if (e instanceof NexusApiError && (e.status === 404 || e.status === 401 || e.status === 403)) {
        registered = false;
        log('core does not know this agent anymore — re-registering');
        void registerLoop();
      }
    }
  }

  if (opts.register !== false) {
    void registerLoop();
    heartbeatTimer = setInterval(() => void heartbeat(), 10_000);
    heartbeatTimer.unref();
  }

  const agent: NexusAgent = {
    app,
    card,
    profile,
    env,
    url: card.url,
    tasks,
    effectivePermissions: () => effective,
    async close() {
      if (closed) return;
      closed = true;
      stopSignal.abort();
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      clearInterval(sweeper);
      for (const e of tasks.values()) if (!TERMINAL.includes(e.task.status.state)) e.controller.abort();
      await app.close();
    },
  };

  if (opts.handleSignals !== false) {
    const shutdown = (sig: string) => {
      log(`${sig} received — shutting down`);
      void agent.close().finally(() => process.exit(0));
    };
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  }
  return agent;
}

// ---------------------------------------------------------------------- helpers
class RpcFault extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

function rpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0' as const, id, result };
}
function rpcError(id: string | number | null, code: number, message: string, data?: unknown) {
  return { jsonrpc: '2.0' as const, id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function checkAuth(header: string | undefined, token: string) {
  if (!token) return false;
  const m = header?.match(/^Bearer\s+(.+)$/i);
  if (!m) return false;
  const a = Buffer.from(m[1]!.trim());
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function statusMsg(taskId: string, contextId: string, text: string, waiting = false): A2AMessage {
  return {
    kind: 'message',
    role: 'agent',
    messageId: randomUUID(),
    taskId,
    contextId,
    parts: [{ kind: 'text', text, ...(waiting ? { metadata: { 'nexus/waiting': true } } : {}) }],
    metadata: { 'nexus/waiting': waiting },
  };
}

function resultArtifact(data: unknown) {
  return { artifactId: randomUUID(), name: NEXUS_RESULT_ARTIFACT, parts: [{ kind: 'data' as const, data }] };
}

function buildCard(raw: Record<string, unknown>, env: AgentEnv, io: Record<string, SkillSchemas>): AgentCard {
  const card = structuredClone(raw) as unknown as AgentCard;
  card.url = `${env.agentUrl}/a2a`;
  const exts = (card.capabilities.extensions ?? []) as Array<{ uri: string; params?: Record<string, unknown> }>;
  const ext = exts.find((e) => e.uri === NEXUS_PROFILE_EXT_URI);
  if (ext?.params) {
    const ioOut: Record<string, { input: unknown; output: unknown }> = { ...((ext.params.io as Record<string, { input: unknown; output: unknown }>) ?? {}) };
    for (const [skill, s] of Object.entries(io)) {
      ioOut[skill] = { input: toJsonSchema(s.input, 'input'), output: toJsonSchema(s.output, 'output') };
    }
    ext.params.io = ioOut;
  }
  return card;
}

function toJsonSchema(schema: z.ZodType, io: 'input' | 'output') {
  try {
    return z.toJSONSchema(schema, { io, unrepresentable: 'any' });
  } catch {
    return {};
  }
}
