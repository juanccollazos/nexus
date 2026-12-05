/**
 * NEXUS Flow engine — event-driven scheduler over the compiled DAG with trigger rules, `when`, parallel
 * execution, retries with exponential backoff, timeouts, control loops (region reset + iteration + stale-result
 * discard + feedback messages), subworkflow child runs, run completion/outcome. Every transition is persisted
 * and emitted. Contains zero agent- or domain-specific logic: agents are resolved by skill, message types and
 * connectors come from the workflow YAML.
 */
import {
  newId,
  newTraceId,
  TERMINAL_NODE_STATUSES,
  type BrainService,
  type ContextPacket,
  type ContextSeeds,
  type LoopDef,
  type NodeRunView,
  type NodeStatus,
  type RunOutcome,
  type RunSummary,
  type LLMCallRecord,
  type TaskDispatch,
  type TaskError,
} from '@nexus/contracts';
import type { Db } from '../db.ts';
import { nextSeq } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { Registry } from '../registry/registry.ts';
import type { Bus, CreateMessageInput } from '../bus/bus.ts';
import type { WorkflowStore } from '../workflows/store.ts';
import type { CompiledWorkflow } from '../workflows/compiler.ts';
import type { Authenticator } from '../auth.ts';
import { A2AClient, A2AError, interpretTask } from '../a2a/client.ts';
import { ConnectorError, type ConnectorConfig, type ConnectorRegistry, type LogLevel } from '../connectors/types.ts';
import type { GateRegistry } from '../gates/merge.ts';
import { evaluateCondition, resolveTemplates, TemplateError } from './templates.ts';
import type { AttemptResult, NodeRt, RunRt } from './types.ts';
import { errorMessage, redact, sleep, toJson, truncate, HttpError } from '../util.ts';

export interface EngineOptions {
  pollIntervalMs?: number;
  gatePollMs?: number;
  agentWaitPollMs?: number;
  /** Consecutive tasks/get failures tolerated before failing the attempt. */
  maxPollFailures?: number;
  /**
   * Grace period (s) an agent node waits for an online provider of its skill before failing with the
   * non-retryable NO_AGENT error (NEXUS_AGENT_WAIT_SEC, default 60). The node timeout still applies.
   */
  agentWaitSec?: number;
}

export interface EngineDeps {
  db: Db;
  events: EventStore;
  registry: Registry;
  bus: Bus;
  workflows: WorkflowStore;
  brain: BrainService;
  connectors: ConnectorRegistry;
  gates: GateRegistry;
  auth: Authenticator;
  a2a: A2AClient;
  nexusUrl: string;
  connectorConfig: ConnectorConfig;
  fetch: typeof fetch;
}

export interface StartRunInput {
  workflowId: string;
  version?: number | null;
  inputs: Record<string, unknown>;
  options?: Record<string, unknown>;
  title?: string;
  trigger?: RunSummary['trigger'];
  incidentId?: string | null;
}

const isTerminal = (s: NodeStatus) => TERMINAL_NODE_STATUSES.includes(s);
const FAILED_LIKE: NodeStatus[] = ['failed', 'upstream_failed', 'blocked', 'cancelled'];
const VALID_OUTCOMES = ['resolved', 'unresolved', 'exhausted', 'error'];
const INTERRUPTED = 'Interrumpido por reinicio de NEXUS core';
/** Max nesting of subworkflow runs (same bound as buildGraph's expansion). */
const MAX_SUBWORKFLOW_DEPTH = 5;

export class Engine {
  private runs = new Map<string, RunRt>();
  private finishListeners = new Set<(run: RunSummary, rt: RunRt) => void>();
  private pollMs: number;
  private gatePollMs: number;
  private agentWaitMs: number;
  private agentGraceMs: number;
  private maxPollFailures: number;
  /** In-flight A2A tasks/cancel calls (awaited, capped, on shutdown). */
  private pendingCancels = new Set<Promise<unknown>>();

  constructor(
    private d: EngineDeps,
    opts: EngineOptions = {},
  ) {
    this.pollMs = opts.pollIntervalMs ?? 1000;
    this.gatePollMs = opts.gatePollMs ?? 3000;
    this.agentWaitMs = opts.agentWaitPollMs ?? 1000;
    this.agentGraceMs = Math.max(0, opts.agentWaitSec ?? 60) * 1000;
    this.maxPollFailures = opts.maxPollFailures ?? 15;
  }

  /** Fire-and-forget tasks/cancel, tracked so shutdown can wait for it. */
  private cancelRemote(url: string, token: string, a2aTaskId: string) {
    const p = this.d.a2a.cancelTask(url, token, a2aTaskId).catch(() => null);
    this.pendingCancels.add(p);
    void p.finally(() => this.pendingCancels.delete(p));
  }

  /** Waits for in-flight tasks/cancel calls, at most `capMs`. Resolves true when all settled in time. */
  async drainCancels(capMs = 2000): Promise<boolean> {
    if (this.pendingCancels.size === 0) return true;
    let timer: NodeJS.Timeout | undefined;
    const capped = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), capMs);
    });
    try {
      return await Promise.race([Promise.allSettled([...this.pendingCancels]).then(() => true), capped]);
    } finally {
      clearTimeout(timer);
    }
  }

  onRunFinished(l: (run: RunSummary, rt: RunRt) => void): () => void {
    this.finishListeners.add(l);
    return () => this.finishListeners.delete(l);
  }

  getRuntime(id: string): RunRt | undefined {
    return this.runs.get(id);
  }

  activeRunIds(): string[] {
    return [...this.runs.keys()];
  }

  /** Marks runs left running by a previous process as failed (no durable resume in the MVP). */
  recoverInterrupted() {
    const rows = this.d.db
      .prepare(`SELECT id, root_run_id, summary FROM runs WHERE status IN ('pending','running')`)
      .all() as Array<{ id: string; root_run_id: string; summary: string }>;
    for (const r of rows) {
      const summary = JSON.parse(r.summary) as RunSummary;
      const now = new Date().toISOString();
      summary.status = 'failed';
      summary.outcome = 'error';
      summary.endedAt = now;
      this.d.db.prepare('UPDATE runs SET status = ?, summary = ? WHERE id = ?').run('failed', JSON.stringify(summary), r.id);
      const nodes = this.d.db.prepare('SELECT node_id, view FROM node_states WHERE run_id = ?').all(r.id) as Array<{ node_id: string; view: string }>;
      for (const n of nodes) {
        const v = JSON.parse(n.view) as NodeRunView;
        if (isTerminal(v.status)) continue;
        v.status = 'cancelled';
        v.error = INTERRUPTED;
        v.endedAt = now;
        for (const h of v.history ?? []) {
          if (isTerminal(h.status)) continue;
          Object.assign(h, { status: 'cancelled', endedAt: now, error: INTERRUPTED });
        }
        this.d.db.prepare('UPDATE node_states SET view = ?, updated_at = ? WHERE run_id = ? AND node_id = ?').run(JSON.stringify(v), now, r.id, n.node_id);
      }
      // attempts still "running" (same status as their node: cancelled by the restart)
      this.d.db
        .prepare(`UPDATE node_tasks SET status = 'cancelled', error = ?, ended_at = ? WHERE run_id = ? AND status IN ('pending','ready','running','waiting')`)
        .run(INTERRUPTED, now, r.id);
      // messages that will never be delivered (queued) or answered (delivered)
      const msgs = this.d.db
        .prepare(`SELECT id, status FROM messages WHERE run_id = ? AND status IN ('queued','delivered')`)
        .all(r.id) as Array<{ id: string; status: string }>;
      for (const m of msgs) this.d.bus.setStatus(m.id, m.status === 'queued' ? 'expired' : 'failed', { error: INTERRUPTED });
      this.d.events.emit('run.updated', r.root_run_id, { run: summary });
      this.d.events.emit('log', r.root_run_id, { level: 'warn', source: 'engine', message: `Run ${r.id} interrupted by a core restart` });
    }
  }

  // ------------------------------------------------------------------------------------------
  // Runs
  // ------------------------------------------------------------------------------------------

  startRun(input: StartRunInput): RunRt {
    const wf = this.d.workflows.get(input.workflowId, input.version ?? undefined);
    if (!wf) {
      throw new HttpError(404, 'NOT_FOUND', `Workflow ${input.workflowId}${input.version ? `@${input.version}` : ''} not found`);
    }
    return this.createRun(wf, {
      inputs: input.inputs ?? {},
      options: input.options ?? {},
      title: input.title ?? wf.def.name,
      trigger: input.trigger ?? { kind: 'manual' },
      incidentId: input.incidentId ?? null,
      parent: null,
      parentNodeId: null,
      prefix: '',
    });
  }

  private createRun(
    wf: CompiledWorkflow,
    o: {
      inputs: Record<string, unknown>;
      options: Record<string, unknown>;
      title: string;
      trigger: RunSummary['trigger'];
      incidentId: string | null;
      parent: RunRt | null;
      parentNodeId: string | null;
      prefix: string;
    },
  ): RunRt {
    const id = newId('run');
    const now = new Date().toISOString();
    let resolveDone!: (r: RunRt) => void;
    const done = new Promise<RunRt>((r) => (resolveDone = r));
    const run: RunRt = {
      id,
      rootId: o.parent ? o.parent.rootId : id,
      parent: o.parent,
      parentNodeId: o.parentNodeId,
      prefix: o.prefix,
      wf,
      inputs: o.inputs,
      options: o.options,
      title: o.title,
      trigger: o.trigger,
      traceId: o.parent?.traceId ?? newTraceId(),
      status: 'running',
      outcome: null,
      outcomeHint: null,
      iteration: 1,
      createdAt: now,
      startedAt: now,
      endedAt: null,
      output: null,
      nodes: new Map(),
      loopPrevious: {},
      loopFeedback: null,
      incidentId: o.incidentId,
      retries: 0,
      finished: false,
      dirty: false,
      scheduling: null,
      done,
      resolveDone,
    };
    for (const id2 of wf.order) {
      const def = wf.nodes.get(id2)!;
      run.nodes.set(id2, {
        id: id2,
        displayId: `${o.prefix}${id2}`,
        def,
        status: 'pending',
        iteration: 1,
        attempt: 0,
        taskId: null,
        agentId: def.kind === 'agent' ? (this.d.registry.anyProviderOf(def.skill, def.agent)?.id ?? null) : null,
        startedAt: null,
        endedAt: null,
        input: null,
        output: null,
        summary: null,
        error: null,
        progress: null,
        contextPacketId: null,
        messageIds: [],
        llm: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
        history: [],
        gen: 0,
        ctrl: null,
        childRunId: null,
        remote: null,
        evaluatingLoops: false,
      });
    }
    this.runs.set(id, run);
    const summary = this.summary(run);
    this.d.db
      .prepare(
        `INSERT INTO runs(id, root_run_id, parent_run_id, parent_node_id, workflow_id, workflow_version, status, incident_id, summary, inputs, output, created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        run.rootId,
        run.parent?.id ?? null,
        summary.parentNodeId,
        wf.def.id,
        wf.def.version,
        run.status,
        run.incidentId,
        JSON.stringify(summary),
        JSON.stringify(redact(run.inputs)),
        null,
        now,
      );
    for (const n of run.nodes.values()) this.persistNode(run, n, false);
    this.d.events.emit('run.created', run.rootId, { run: summary });
    this.log(run, 'info', `Run ${id} started: ${wf.def.id}@${wf.def.version}${run.parent ? ` (child of ${run.parent.id})` : ''}`);
    this.kick(run);
    return run;
  }

  cancelRun(runId: string, reason = 'Cancelado por el usuario'): boolean {
    const run = this.runs.get(runId);
    if (!run || run.finished) return false;
    for (const n of run.nodes.values()) {
      if (isTerminal(n.status)) continue;
      this.abortNodeWork(run, n, reason);
      n.status = 'cancelled';
      n.error = reason;
      n.endedAt = new Date().toISOString();
      this.persistNode(run, n);
    }
    this.finishRun(run, true);
    return true;
  }

  // ------------------------------------------------------------------------------------------
  // Scheduling
  // ------------------------------------------------------------------------------------------

  private kick(run: RunRt) {
    run.dirty = true;
    if (run.scheduling || run.finished) return;
    run.scheduling = (async () => {
      try {
        while (run.dirty && !run.finished) {
          run.dirty = false;
          await this.scheduleOnce(run);
        }
      } catch (e) {
        this.log(run, 'error', `Scheduler error: ${errorMessage(e)}`);
      } finally {
        run.scheduling = null;
      }
    })();
  }

  private triggerDecision(run: RunRt, n: NodeRt): 'wait' | 'ready' | 'skipped' | 'upstream_failed' {
    const deps = run.wf.deps.get(n.id)!.map((d) => run.nodes.get(d)!);
    if (deps.length === 0) return 'ready';
    const states = deps.map((d) => (d.evaluatingLoops ? ('running' as NodeStatus) : d.status));
    const allTerminal = states.every(isTerminal);
    switch (n.def.trigger) {
      case 'all_done':
        return allTerminal ? 'ready' : 'wait';
      case 'none_failed_min_one_success':
        if (states.some((s) => s === 'failed' || s === 'upstream_failed' || s === 'blocked')) return 'upstream_failed';
        if (!allTerminal) return 'wait';
        return states.some((s) => s === 'completed') ? 'ready' : 'skipped';
      case 'all_success':
      default:
        if (states.some((s) => FAILED_LIKE.includes(s))) return 'upstream_failed';
        if (states.every((s) => s === 'completed')) return 'ready';
        if (allTerminal && states.some((s) => s === 'skipped')) return 'skipped';
        return 'wait';
    }
  }

  private async scheduleOnce(run: RunRt) {
    let changed = true;
    while (changed && !run.finished) {
      changed = false;
      for (const id of run.wf.order) {
        const n = run.nodes.get(id)!;
        if (n.status !== 'pending') continue;
        const decision = this.triggerDecision(run, n);
        if (decision === 'wait') continue;
        if (decision === 'skipped' || decision === 'upstream_failed') {
          n.status = decision;
          n.endedAt = new Date().toISOString();
          n.error = decision === 'upstream_failed' ? 'Una dependencia falló o fue bloqueada' : null;
          n.summary = decision === 'skipped' ? 'Omitido (dependencias omitidas)' : null;
          this.persistNode(run, n);
          changed = true;
          continue;
        }
        const gen = n.gen;
        if (n.def.when) {
          let ok = false;
          try {
            ok = (await evaluateCondition(n.def.when, this.scope(run))).result;
          } catch (e) {
            if (n.gen !== gen || n.status !== 'pending') continue;
            n.status = 'failed';
            n.error = `TEMPLATE_ERROR: ${errorMessage(e)}`;
            n.endedAt = new Date().toISOString();
            this.persistNode(run, n);
            changed = true;
            continue;
          }
          if (n.gen !== gen || n.status !== 'pending' || run.finished) continue;
          if (!ok) {
            n.status = 'skipped';
            n.summary = `Omitido: condición falsa (${n.def.when})`;
            n.endedAt = new Date().toISOString();
            this.persistNode(run, n);
            changed = true;
            continue;
          }
        }
        n.status = 'ready';
        n.ctrl = new AbortController();
        this.persistNode(run, n);
        void this.runNode(run, n, n.gen);
      }
    }
    this.maybeFinish(run);
  }

  private maybeFinish(run: RunRt) {
    if (run.finished) return;
    for (const n of run.nodes.values()) if (!isTerminal(n.status) || n.evaluatingLoops) return;
    void this.finishRun(run, false);
  }

  // ------------------------------------------------------------------------------------------
  // Node execution (attempts, retries, backoff)
  // ------------------------------------------------------------------------------------------

  private stale(run: RunRt, n: NodeRt, gen: number) {
    return n.gen !== gen || run.finished;
  }

  private async runNode(run: RunRt, n: NodeRt, gen: number) {
    try {
      n.attempt = Math.max(1, n.attempt);
      for (;;) {
        if (this.stale(run, n, gen)) return;
        const res = await this.runAttempt(run, n, gen);
        if (res.kind === 'stale' || this.stale(run, n, gen)) {
          if (res.kind !== 'stale') this.log(run, 'info', `Ignored stale result of ${n.displayId} (task ${n.history.at(-1)?.taskId})`, n.displayId);
          return;
        }
        const now = new Date().toISOString();
        const last = n.history.at(-1);
        if (res.kind === 'ok') {
          if (last) Object.assign(last, { status: 'completed', endedAt: now });
          this.updateTask(n, 'completed', res.output, res.summary, null);
          n.output = res.output;
          n.summary = res.summary;
          n.error = null;
          n.progress = null;
          await this.completeNode(run, n, gen);
          return;
        }
        if (res.kind === 'blocked') {
          if (last) Object.assign(last, { status: 'blocked', endedAt: now, error: res.reason });
          this.updateTask(n, 'blocked', null, null, res.reason);
          n.status = 'blocked';
          n.error = res.reason;
          n.endedAt = now;
          n.progress = null;
          this.persistNode(run, n);
          this.afterTerminal(run);
          return;
        }
        const err = res.error;
        const msg = `${err.code}: ${err.message}`;
        if (last) Object.assign(last, { status: 'failed', endedAt: now, error: msg });
        this.updateTask(n, 'failed', null, null, msg);
        if (err.retryable !== false && n.attempt <= n.def.retry.max) {
          const delayMs = n.def.retry.backoffSec * 2 ** (n.attempt - 1) * 1000;
          n.status = 'waiting';
          n.error = msg;
          n.progress = `Reintento ${n.attempt + 1}/${n.def.retry.max + 1} en ${Math.round(delayMs / 100) / 10}s — ${truncate(err.message, 160)}`;
          this.persistNode(run, n);
          this.progressEvent(run, n, n.progress);
          await sleep(delayMs, n.ctrl?.signal);
          if (this.stale(run, n, gen)) return;
          n.attempt++;
          run.retries++;
          continue;
        }
        n.status = 'failed';
        n.error = msg;
        n.endedAt = now;
        n.progress = null;
        this.persistNode(run, n);
        this.log(run, 'warn', `Node ${n.displayId} failed: ${msg}`, n.displayId);
        this.afterTerminal(run);
        return;
      }
    } catch (e) {
      if (this.stale(run, n, gen)) return;
      n.status = 'failed';
      n.error = `INTERNAL: ${errorMessage(e)}`;
      n.endedAt = new Date().toISOString();
      this.persistNode(run, n);
      this.log(run, 'error', `Node ${n.displayId} crashed: ${errorMessage(e)}`, n.displayId);
      this.afterTerminal(run);
    }
  }

  private afterTerminal(run: RunRt) {
    this.emitRunUpdated(run);
    this.kick(run);
  }

  private async runAttempt(run: RunRt, n: NodeRt, gen: number): Promise<AttemptResult> {
    const taskId = newId('task');
    const startedAt = new Date().toISOString();
    n.taskId = taskId;
    n.status = 'running';
    n.startedAt ??= startedAt;
    n.endedAt = null;
    n.progress = null;
    n.remote = null;
    n.history.push({ taskId, iteration: n.iteration, attempt: n.attempt, status: 'running', startedAt, endedAt: null, error: null });

    const timeoutMs = n.def.timeoutSec * 1000;
    const deadline = new Date(Date.now() + timeoutMs).toISOString();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const nodeSignal = n.ctrl?.signal ?? new AbortController().signal;
    const signal = AbortSignal.any([nodeSignal, timeoutSignal]);

    let input: Record<string, unknown>;
    try {
      input = ((await resolveTemplates(n.def.input, this.scope(run))) ?? {}) as Record<string, unknown>;
    } catch (e) {
      this.insertTask(run, n, taskId, null, startedAt);
      return { kind: 'error', error: { code: 'TEMPLATE_ERROR', message: errorMessage(e), retryable: false } };
    }
    if (this.stale(run, n, gen)) return { kind: 'stale' };
    n.input = input;
    this.insertTask(run, n, taskId, input, startedAt);
    this.persistNode(run, n);

    const timedOut = (): AttemptResult =>
      this.stale(run, n, gen)
        ? { kind: 'stale' }
        : { kind: 'error', error: { code: 'TIMEOUT', message: `Node timed out after ${n.def.timeoutSec}s`, retryable: true } };

    try {
      switch (n.def.kind) {
        case 'agent':
          return await this.execAgent(run, n, gen, input, { taskId, deadline, signal, timedOut });
        case 'system':
          return await this.execSystem(run, n, gen, input, signal, timedOut);
        case 'condition':
          return await this.execCondition(run, n);
        case 'gate':
          return await this.execGate(run, n, gen, input, signal, timedOut);
        case 'subworkflow':
          return await this.execSubworkflow(run, n, gen, input, signal, timedOut);
      }
    } catch (e) {
      if (signal.aborted) return timedOut();
      return { kind: 'error', error: { code: 'INTERNAL', message: errorMessage(e), retryable: true } };
    }
  }

  // ---- agent ---------------------------------------------------------------------------------

  private async execAgent(
    run: RunRt,
    n: NodeRt,
    gen: number,
    input: Record<string, unknown>,
    a: { taskId: string; deadline: string; signal: AbortSignal; timedOut: () => AttemptResult },
  ): Promise<AttemptResult> {
    if (n.def.kind !== 'agent') throw new Error('not an agent node');
    const def = n.def;
    const { registry, bus } = this.d;

    // 1. resolve an online agent by skill (optionally pinned)
    let agent = registry.resolve(def.skill, def.agent);
    if (!agent) {
      const noAgent = `Sin agente disponible para ${def.skill}`;
      n.status = 'waiting';
      n.progress = noAgent;
      this.persistNode(run, n);
      this.progressEvent(run, n, n.progress);
      // Wait a grace period for a provider to (re)appear, then fail fast and non-retryably instead of
      // holding the run until the node timeout.
      const giveUpAt = Date.now() + this.agentGraceMs;
      while (!agent) {
        const remaining = giveUpAt - Date.now();
        if (remaining <= 0) {
          this.log(run, 'warn', `Node ${n.displayId}: no online agent provides ${def.skill} after ${this.agentGraceMs / 1000}s`, n.displayId);
          return { kind: 'error', error: { code: 'NO_AGENT', message: noAgent, retryable: false } };
        }
        await sleep(Math.min(this.agentWaitMs, remaining), a.signal);
        if (a.signal.aborted || this.stale(run, n, gen)) return a.timedOut();
        agent = registry.resolve(def.skill, def.agent);
      }
      n.status = 'running';
      n.progress = null;
    }
    n.agentId = agent.id;
    const token = this.d.auth.tokenFor(agent.id);

    // 2. context injection (never fails the node)
    let packet: ContextPacket | null = null;
    try {
      const seeds = def.context ? await resolveTemplates(def.context.seeds, this.scope(run)) : {};
      const scope = registry.scopeFor(agent.id)!;
      packet = await this.d.brain.buildContext({
        agentId: agent.id,
        scope,
        runId: run.rootId,
        nodeId: n.displayId,
        iteration: n.iteration,
        skill: def.skill,
        seeds: cleanSeeds(seeds),
      });
      if (this.stale(run, n, gen)) return { kind: 'stale' };
      this.saveContextPacket(run.rootId, n.displayId, agent.id, packet);
      n.contextPacketId = packet.id;
    } catch (e) {
      if (this.stale(run, n, gen)) return { kind: 'stale' };
      packet = null;
      this.log(run, 'warn', `Context injection failed for ${n.displayId}: ${errorMessage(e)}`, n.displayId);
    }

    // 3. task.request envelope + inbox
    const env = this.message(run, [n], {
      taskId: a.taskId,
      nodeId: n.displayId,
      iteration: n.iteration,
      from: 'nexus',
      to: agent.id,
      type: 'task.request',
      summary: `${def.name} → ${agent.id} (${def.skill}, iteración ${n.iteration}, intento ${n.attempt})`,
      data: { skill: def.skill, input },
      status: 'queued',
    });
    const inbox = bus.takeInbox(run.rootId, run.id, n.id, agent.id, agent.profile.capabilities);
    for (const m of inbox) if (!n.messageIds.includes(m.id)) n.messageIds.push(m.id);

    const dispatch: TaskDispatch = {
      envelope: env,
      skill: def.skill,
      run: {
        runId: run.rootId,
        workflowId: run.wf.def.id,
        workflowVersion: run.wf.def.version,
        nodeId: n.displayId,
        taskId: a.taskId,
        iteration: n.iteration,
        attempt: n.attempt,
        traceId: run.traceId,
        spanId: env.spanId,
        deadline: a.deadline,
        options: run.options,
      },
      input,
      context: packet,
      inbox,
      nexusUrl: this.d.nexusUrl,
    };

    // 4. dispatch (message/send, non-blocking)
    let task;
    try {
      task = await this.d.a2a.sendMessage(agent.card.url, token, dispatch, a.signal);
    } catch (e) {
      bus.setStatus(env.id, 'failed', { error: errorMessage(e) });
      if (a.signal.aborted) return a.timedOut();
      const err = e instanceof A2AError ? e : new A2AError(errorMessage(e), 'AGENT_UNREACHABLE');
      return { kind: 'error', error: { code: err.code, message: err.message, retryable: err.retryable } };
    }
    if (this.stale(run, n, gen)) {
      this.cancelRemote(agent.card.url, token, task.id);
      return { kind: 'stale' };
    }
    bus.setStatus(env.id, 'delivered');
    n.remote = { url: agent.card.url, token, a2aTaskId: task.id, agentId: agent.id, taskId: a.taskId };
    registry.taskStarted(agent.id, a.taskId, {
      runId: run.rootId,
      nodeId: n.displayId,
      skill: def.skill,
      iteration: n.iteration,
      startedAt: new Date().toISOString(),
    });
    this.persistNode(run, n);

    // 5. poll tasks/get
    let acked = false;
    const ack = () => {
      if (acked) return;
      acked = true;
      bus.setStatus(env.id, 'acknowledged');
      for (const m of inbox) bus.setStatus(m.id, 'acknowledged');
    };
    let lastProgress: string | null = null;
    let waiting = false;
    let failures = 0;
    let outcome = interpretTask(task);
    const endTask = (o: 'completed' | 'failed' | 'cancelled', text: string) => registry.taskEnded(agent!.id, a.taskId, o, text);

    while (outcome.kind === 'pending') {
      if (outcome.state !== 'submitted') ack();
      if (outcome.progress && outcome.progress !== lastProgress) {
        lastProgress = outcome.progress;
        n.progress = outcome.progress;
        this.progressEvent(run, n, outcome.progress);
        registry.taskProgress(agent.id, a.taskId, outcome.progress);
        this.persistNode(run, n);
      }
      if (outcome.waiting !== waiting) {
        waiting = outcome.waiting;
        n.status = waiting ? 'waiting' : 'running';
        this.persistNode(run, n);
      }
      await sleep(this.pollMs, a.signal);
      if (a.signal.aborted || this.stale(run, n, gen)) break;
      try {
        task = await this.d.a2a.getTask(agent.card.url, token, task.id, a.signal);
        failures = 0;
        outcome = interpretTask(task);
      } catch (e) {
        if (a.signal.aborted || this.stale(run, n, gen)) break;
        // task not found (agent restarted) / unsupported skill / unauthorized: no point in polling again
        if (e instanceof A2AError && ['TASK_NOT_FOUND', 'UNSUPPORTED_SKILL', 'AGENT_AUTH'].includes(e.code)) {
          endTask('failed', `${e.code} en ${agent.id}`);
          return { kind: 'error', error: { code: e.code, message: e.message, retryable: e.retryable } };
        }
        failures++;
        if (failures >= this.maxPollFailures) {
          endTask('failed', `Sin respuesta de ${agent.id}`);
          return { kind: 'error', error: { code: 'AGENT_UNREACHABLE', message: errorMessage(e), retryable: true } };
        }
      }
    }
    if (outcome.kind === 'pending') {
      // aborted: loop reset / cancel (stale) or timeout
      if (this.stale(run, n, gen)) return { kind: 'stale' };
      this.cancelRemote(agent.card.url, token, task.id);
      endTask('cancelled', `Tiempo agotado en ${def.skill}`);
      this.log(run, 'warn', `Node ${n.displayId} timed out; tasks/cancel sent to ${agent.id}`, n.displayId);
      return a.timedOut();
    }
    if (this.stale(run, n, gen)) return { kind: 'stale' };
    ack();

    if (outcome.kind === 'failed') {
      const err = outcome.error;
      this.recordUsage(run, n, agent.id, outcome.llmCalls, outcome.logs);
      this.message(run, [n], {
        taskId: a.taskId,
        nodeId: n.displayId,
        iteration: n.iteration,
        from: agent.id,
        to: 'nexus',
        type: 'task.error',
        summary: `${err.code}: ${truncate(err.message, 200)}`,
        data: { error: err },
        status: 'acknowledged',
        inReplyTo: env.id,
      });
      endTask('failed', `Falló ${def.skill}: ${truncate(err.message, 120)}`);
      return { kind: 'error', error: err };
    }

    // completed
    const result = outcome.result;
    this.recordUsage(run, n, agent.id, result.usage.llmCalls, result.logs);
    this.message(run, [n], {
      taskId: a.taskId,
      nodeId: n.displayId,
      iteration: n.iteration,
      from: agent.id,
      to: 'nexus',
      type: 'task.result',
      summary: result.summary,
      data: result.output,
      artifacts: result.artifacts,
      status: 'acknowledged',
      inReplyTo: env.id,
    });
    // Outbound messages need the same effective permission as POST /api/bus/send: without bus:send they are
    // recorded as failed (visible in the bus, never delivered).
    const canSend = registry.hasPermission(agent.id, 'bus:send');
    for (const m of result.messages) {
      const to = bus.resolveAddress(m.to);
      const denied = canSend ? null : `PERMISSION_DENIED: ${agent.id} lacks bus:send`;
      this.message(run, [n], {
        taskId: a.taskId,
        nodeId: n.displayId,
        iteration: n.iteration,
        from: agent.id,
        to,
        type: m.type,
        summary: m.summary,
        data: m.data,
        artifacts: m.artifacts,
        status: denied ? 'failed' : 'queued',
        error: denied,
        inReplyTo: m.inReplyTo ?? null,
        source: { runId: run.id, nodeId: n.id },
      });
      if (denied) this.log(run, 'warn', `Dropped ${m.type} message ${agent.id} → ${to}: ${denied}`, n.displayId);
    }
    endTask('completed', result.summary);
    return { kind: 'ok', output: result.output, summary: result.summary };
  }

  /** LLM usage (→ node/agent stats + `llm.call` events) and agent logs of an attempt (completed or failed). */
  private recordUsage(run: RunRt, n: NodeRt, agentId: string, calls: LLMCallRecord[], logs: string[]) {
    for (const call of calls) {
      n.llm.calls++;
      n.llm.inputTokens += call.inputTokens;
      n.llm.outputTokens += call.outputTokens;
      n.llm.costUsd += call.costUsd;
      this.d.registry.addStats(agentId, {
        llmCalls: 1,
        llmCostUsd: call.costUsd,
        llmInputTokens: call.inputTokens,
        llmOutputTokens: call.outputTokens,
      });
      this.d.events.emit('llm.call', run.rootId, {
        nodeId: n.displayId,
        agentId,
        model: call.model,
        purpose: call.purpose,
        inputTokens: call.inputTokens,
        outputTokens: call.outputTokens,
        costUsd: call.costUsd,
        durationMs: call.durationMs,
        ok: call.ok,
      });
    }
    for (const line of logs.slice(0, 50)) {
      this.d.events.emit('log', run.rootId, { level: 'info', source: agentId, message: truncate(line, 2000), nodeId: n.displayId });
    }
  }

  // ---- system / condition / gate / subworkflow ----------------------------------------------

  private async execSystem(
    run: RunRt,
    n: NodeRt,
    gen: number,
    input: Record<string, unknown>,
    signal: AbortSignal,
    timedOut: () => AttemptResult,
  ): Promise<AttemptResult> {
    if (n.def.kind !== 'system') throw new Error('not a system node');
    const uses = n.def.uses;
    const connector = this.d.connectors.get(uses);
    if (!connector) return { kind: 'error', error: { code: 'UNKNOWN_CONNECTOR', message: `No connector registered for "${uses}"`, retryable: false } };
    try {
      // Race against the signal: a connector that ignores abort must not hang the node past its timeout/reset.
      const output = await raceAbort(connector(input, {
        brain: this.d.brain,
        signal,
        runId: run.rootId,
        nodeId: n.displayId,
        iteration: n.iteration,
        progress: (text) => {
          if (this.stale(run, n, gen) || text === n.progress) return;
          n.progress = text;
          this.persistNode(run, n);
          this.progressEvent(run, n, text);
        },
        log: (level: LogLevel, message: string) => this.log(run, level, message, n.displayId, uses),
        config: this.d.connectorConfig,
        fetch: this.d.fetch,
      }), signal);
      if (this.stale(run, n, gen)) return { kind: 'stale' };
      if (signal.aborted) return timedOut();
      const out = output && typeof output === 'object' && !Array.isArray(output) ? output : { value: output };
      const summary = typeof out.summary === 'string' ? out.summary : `${n.def.name}: completado (${uses})`;
      return { kind: 'ok', output: out, summary };
    } catch (e) {
      if (this.stale(run, n, gen)) return { kind: 'stale' };
      if (signal.aborted && !(e instanceof ConnectorError && !e.retryable)) return timedOut();
      if (e instanceof ConnectorError) return { kind: 'error', error: { code: e.code, message: e.message, retryable: e.retryable, details: e.details } };
      return { kind: 'error', error: { code: 'CONNECTOR_FAILED', message: errorMessage(e), retryable: true } };
    }
  }

  private async execCondition(run: RunRt, n: NodeRt): Promise<AttemptResult> {
    if (n.def.kind !== 'condition') throw new Error('not a condition node');
    try {
      const { result, value } = await evaluateCondition(n.def.condition, this.scope(run));
      return { kind: 'ok', output: { result, value }, summary: result ? 'Condición verdadera' : 'Condición falsa' };
    } catch (e) {
      return { kind: 'error', error: { code: e instanceof TemplateError ? 'TEMPLATE_ERROR' : 'CONDITION_ERROR', message: errorMessage(e), retryable: false } };
    }
  }

  private async execGate(
    run: RunRt,
    n: NodeRt,
    gen: number,
    input: Record<string, unknown>,
    signal: AbortSignal,
    timedOut: () => AttemptResult,
  ): Promise<AttemptResult> {
    if (n.def.kind !== 'gate') throw new Error('not a gate node');
    const gateId = n.def.gate;
    const gate = this.d.gates.get(gateId);
    if (!gate) return { kind: 'error', error: { code: 'UNKNOWN_GATE', message: `No gate registered for "${gateId}"`, retryable: false } };
    const started = Date.now();
    let lastReason: string | null = null;
    for (;;) {
      const res = await gate(input, { rootRunId: run.rootId, runId: run.id, nodeId: n.displayId });
      if (this.stale(run, n, gen)) return { kind: 'stale' };
      if (res.allowed) {
        this.d.events.emit('gate.evaluated', run.rootId, { nodeId: n.displayId, gate: gateId, allowed: true, reason: res.reason });
        return { kind: 'ok', output: res.output, summary: res.reason };
      }
      const expired = Date.now() - started >= n.def.waitSec * 1000;
      if (res.reason !== lastReason || expired) {
        this.d.events.emit('gate.evaluated', run.rootId, { nodeId: n.displayId, gate: gateId, allowed: false, reason: res.reason });
        lastReason = res.reason;
      }
      if (expired) return { kind: 'blocked', reason: res.reason };
      if (n.status !== 'waiting' || n.progress !== res.reason) {
        n.status = 'waiting';
        n.progress = res.reason;
        this.persistNode(run, n);
        this.progressEvent(run, n, res.reason);
      }
      const remaining = n.def.waitSec * 1000 - (Date.now() - started);
      await sleep(Math.max(1, Math.min(this.gatePollMs, remaining)), signal);
      if (signal.aborted) return timedOut();
    }
  }

  private async execSubworkflow(
    run: RunRt,
    n: NodeRt,
    gen: number,
    input: Record<string, unknown>,
    signal: AbortSignal,
    timedOut: () => AttemptResult,
  ): Promise<AttemptResult> {
    if (n.def.kind !== 'subworkflow') throw new Error('not a subworkflow node');
    const wf = this.d.workflows.get(n.def.workflow, n.def.version);
    if (!wf) {
      return {
        kind: 'error',
        error: { code: 'UNKNOWN_WORKFLOW', message: `Subworkflow ${n.def.workflow}@${n.def.version ?? 'latest'} not found`, retryable: false },
      };
    }
    // Defense in depth against subworkflow cycles (a → b → a): the validator rejects them, the engine caps nesting.
    let depth = 0;
    for (let p: RunRt | null = run; p; p = p.parent) depth++;
    if (depth > MAX_SUBWORKFLOW_DEPTH) {
      return {
        kind: 'error',
        error: { code: 'SUBWORKFLOW_DEPTH', message: `Too many nested subworkflows (> ${MAX_SUBWORKFLOW_DEPTH}): cycle between workflows?`, retryable: false },
      };
    }
    const child = this.createRun(wf, {
      inputs: input,
      options: run.options,
      title: run.title,
      trigger: { kind: 'subworkflow' },
      incidentId: null,
      parent: run,
      parentNodeId: n.id,
      prefix: `${n.displayId}/`,
    });
    n.childRunId = child.id;
    this.persistNode(run, n);
    const onAbort = () => this.cancelRun(child.id, this.stale(run, n, gen) ? 'Reiniciado por el bucle' : 'Tiempo agotado del subworkflow');
    signal.addEventListener('abort', onAbort, { once: true });
    const finished = await child.done;
    signal.removeEventListener('abort', onAbort);
    if (this.stale(run, n, gen)) return { kind: 'stale' };
    if (signal.aborted) return timedOut();
    if (finished.status === 'completed') {
      return { kind: 'ok', output: finished.output ?? {}, summary: `Subworkflow ${wf.def.id}@${wf.def.version} completado` };
    }
    const failedNode = [...finished.nodes.values()].find((x) => x.status === 'failed' || x.status === 'blocked');
    return {
      kind: 'error',
      error: {
        code: finished.status === 'cancelled' ? 'CANCELLED' : 'SUBWORKFLOW_FAILED',
        message: failedNode ? `${failedNode.displayId} ${failedNode.status}: ${failedNode.error ?? ''}`.trim() : `Subworkflow ${finished.status}`,
        retryable: false,
      },
    };
  }

  // ------------------------------------------------------------------------------------------
  // Completion, loops, routing
  // ------------------------------------------------------------------------------------------

  private async completeNode(run: RunRt, n: NodeRt, gen: number) {
    n.status = 'completed';
    n.endedAt = new Date().toISOString();
    const loops = run.wf.def.loops.filter((l) => l.from === n.id);
    n.evaluatingLoops = loops.length > 0;
    this.persistNode(run, n);
    let looped = false;
    try {
      for (const loop of loops) {
        let fire = false;
        try {
          fire = (await evaluateCondition(loop.when, this.scope(run))).result;
        } catch (e) {
          this.log(run, 'error', `Loop ${loop.id} condition failed: ${errorMessage(e)}`, n.displayId);
        }
        if (this.stale(run, n, gen)) return;
        if (!fire) continue;
        const max = this.maxIterations(run, loop);
        if (run.iteration < max) {
          this.fireLoop(run, loop, max);
          looped = true;
          break;
        }
        run.outcomeHint = 'exhausted';
        this.d.events.emit('loop.iteration', run.rootId, {
          loopId: `${run.prefix}${loop.id}`,
          from: `${run.prefix}${loop.from}`,
          to: `${run.prefix}${loop.to}`,
          iteration: run.iteration,
          maxIterations: max,
          reason: `Iteraciones agotadas (${run.iteration}/${max}): ${loop.when}`,
          exhausted: true,
        });
        this.log(run, 'warn', `Loop ${loop.id} exhausted after ${run.iteration} iterations`, n.displayId);
      }
    } finally {
      if (!this.stale(run, n, gen)) n.evaluatingLoops = false;
    }
    if (!looped && !this.stale(run, n, gen)) this.routeMessages(run, n);
    this.afterTerminal(run);
  }

  /**
   * Effective iteration limit of a loop: the workflow's `maxIterations`, capped by the run option (settings).
   * The option is a CEILING, never an override: a workflow that asks for 2 iterations gets 2 even when the
   * global setting says 3 (INTEGRATION §5).
   */
  private maxIterations(run: RunRt, loop: LoopDef): number {
    const o = run.options.maxIterations;
    if (typeof o === 'number' && Number.isInteger(o) && o >= 1 && o <= 10) return Math.min(o, loop.maxIterations);
    return loop.maxIterations;
  }

  private fireLoop(run: RunRt, loop: LoopDef, max: number) {
    const prevIteration = run.iteration;
    run.iteration += 1;
    const region = [loop.to, ...run.wf.descendants.get(loop.to)!];
    const fbNode = loop.feedback ? run.nodes.get(loop.feedback.node)! : null;
    const feedback = fbNode?.output ?? null;
    const fbSnapshot = fbNode ? { agentId: fbNode.agentId, summary: fbNode.summary, taskId: fbNode.taskId } : null;
    for (const id of region) run.loopPrevious[id] = { output: run.nodes.get(id)!.output ?? null };
    run.loopFeedback = feedback;
    const reason = `Bucle ${loop.id}: ${loop.when} → reintentar desde ${loop.to} (iteración ${run.iteration}/${max})`;
    for (const id of region) this.resetNode(run, run.nodes.get(id)!, `Reiniciado por el bucle ${loop.id}`);
    this.d.bus.expireFromSources(run.id, region, `Iteración ${prevIteration} descartada por el bucle ${loop.id}`);

    const toNode = run.nodes.get(loop.to)!;
    if (loop.feedback && fbNode && fbSnapshot) {
      const toAgent =
        toNode.agentId ??
        (toNode.def.kind === 'agent' ? (this.d.registry.anyProviderOf(toNode.def.skill, toNode.def.agent)?.id ?? `role:${toNode.def.skill}`) : 'nexus');
      this.message(run, [toNode], {
        taskId: fbSnapshot.taskId,
        nodeId: toNode.displayId,
        iteration: run.iteration,
        from: fbSnapshot.agentId ?? 'nexus',
        to: toAgent,
        type: loop.feedback.messageType,
        summary: fbSnapshot.summary ?? `Retroalimentación de ${fbNode.displayId}`,
        data: feedback,
        status: 'queued',
        target: { runId: run.id, nodeId: toNode.id },
      });
    }
    this.d.events.emit('loop.iteration', run.rootId, {
      loopId: `${run.prefix}${loop.id}`,
      from: `${run.prefix}${loop.from}`,
      to: `${run.prefix}${loop.to}`,
      iteration: run.iteration,
      maxIterations: max,
      reason,
      exhausted: false,
    });
    this.log(run, 'info', reason, toNode.displayId);
    this.emitRunUpdated(run);
  }

  /** Cancels in-flight work of a node (A2A task, child run, timers) and bumps its generation. */
  private abortNodeWork(run: RunRt, n: NodeRt, reason: string) {
    n.gen++;
    n.evaluatingLoops = false;
    n.ctrl?.abort();
    n.ctrl = null;
    if (n.remote && (n.status === 'running' || n.status === 'waiting')) {
      const r = n.remote;
      this.cancelRemote(r.url, r.token, r.a2aTaskId);
      this.d.registry.taskEnded(r.agentId, r.taskId, 'cancelled', reason);
    }
    n.remote = null;
    if (n.childRunId) this.cancelRun(n.childRunId, reason);
    const last = n.history.at(-1);
    if (last && !isTerminal(last.status)) {
      Object.assign(last, { status: 'cancelled', endedAt: new Date().toISOString(), error: reason });
      this.updateTask(n, 'cancelled', null, null, reason);
    }
  }

  private resetNode(run: RunRt, n: NodeRt, reason: string) {
    this.abortNodeWork(run, n, reason);
    Object.assign(n, {
      status: 'pending',
      iteration: run.iteration,
      attempt: 0,
      taskId: null,
      startedAt: null,
      endedAt: null,
      input: null,
      output: null,
      summary: null,
      error: null,
      progress: null,
      contextPacketId: null,
      childRunId: null,
    });
    this.persistNode(run, n);
  }

  /** When N completes, route its result to the agent of every dependent agent node (§5 Communication). */
  private routeMessages(run: RunRt, n: NodeRt) {
    for (const depId of run.wf.dependents.get(n.id) ?? []) {
      const d = run.nodes.get(depId)!;
      if (d.def.kind !== 'agent') continue;
      const to = this.d.registry.anyProviderOf(d.def.skill, d.def.agent)?.id ?? `role:${d.def.skill}`;
      this.message(run, [n, d], {
        taskId: n.taskId,
        nodeId: d.displayId,
        iteration: n.iteration,
        from: n.def.kind === 'agent' ? (n.agentId ?? 'nexus') : 'nexus',
        to,
        type: n.def.message?.type ?? 'task.result',
        summary: n.summary ?? `${n.def.name} completado`,
        data: n.output,
        status: 'queued',
        target: { runId: run.id, nodeId: d.id },
        source: { runId: run.id, nodeId: n.id },
      });
    }
  }

  private async finishRun(run: RunRt, cancelled: boolean) {
    if (run.finished) return;
    run.finished = true;
    let output: Record<string, unknown> = {};
    if (!cancelled) {
      const scope = this.scope(run);
      for (const [k, v] of Object.entries(run.wf.def.outputs)) {
        try {
          output[k] = await resolveTemplates(v, scope);
        } catch (e) {
          output[k] = null;
          this.log(run, 'warn', `Output "${k}" failed: ${errorMessage(e)}`);
        }
      }
    } else output = {};
    const nodes = [...run.nodes.values()];
    run.status = cancelled ? 'cancelled' : nodes.some((x) => x.status === 'failed' || x.status === 'blocked') ? 'failed' : 'completed';
    const declared = typeof output.outcome === 'string' && VALID_OUTCOMES.includes(output.outcome) ? (output.outcome as RunOutcome) : null;
    let outcome: RunOutcome = declared;
    if (run.outcomeHint === 'exhausted' && outcome !== 'resolved') outcome = 'exhausted';
    if (cancelled) outcome = null;
    run.outcome = outcome;
    run.output = output;
    run.endedAt = new Date().toISOString();
    const summary = this.summary(run);
    this.d.db
      .prepare('UPDATE runs SET status = ?, summary = ?, output = ? WHERE id = ?')
      .run(run.status, JSON.stringify(summary), JSON.stringify(redact(output)), run.id);
    this.d.events.emit('run.updated', run.rootId, { run: summary });
    this.log(run, run.status === 'completed' ? 'info' : 'warn', `Run ${run.id} ${run.status}${outcome ? ` (outcome: ${outcome})` : ''}`);
    if (!run.parent) this.d.bus.expireRun(run.rootId, `Run ${run.status}`);
    this.runs.delete(run.id);
    for (const l of this.finishListeners) {
      try {
        l(summary, run);
      } catch {
        /* ignore */
      }
    }
    run.resolveDone(run);
  }

  // ------------------------------------------------------------------------------------------
  // Scope, views, persistence helpers
  // ------------------------------------------------------------------------------------------

  scope(run: RunRt) {
    const nodes: Record<string, unknown> = {};
    for (const [id, n] of run.nodes) {
      nodes[id] = { status: n.status, output: n.output, iteration: n.iteration, summary: n.summary };
    }
    return {
      inputs: run.inputs,
      nodes,
      run: { id: run.rootId, runId: run.id, iteration: run.iteration, options: run.options },
      loop: { iteration: run.iteration, feedback: run.loopFeedback ?? null, previous: run.loopPrevious },
    };
  }

  summary(run: RunRt): RunSummary {
    const nodes = [...run.nodes.values()];
    const childCost = this.childCost(run.id);
    const msgCount = run.parent
      ? 0
      : Number(
          (this.d.db.prepare('SELECT COUNT(*) AS c FROM messages WHERE root_run_id = ?').get(run.rootId) as { c: number }).c,
        );
    const ended = run.endedAt ? Date.parse(run.endedAt) : null;
    return {
      id: run.id,
      workflowId: run.wf.def.id,
      workflowVersion: run.wf.def.version,
      workflowName: run.wf.def.name,
      parentRunId: run.parent?.id ?? null,
      parentNodeId: run.parent && run.parentNodeId ? run.parent.nodes.get(run.parentNodeId)!.displayId : null,
      status: run.status,
      outcome: run.outcome,
      iteration: run.iteration,
      trigger: run.trigger,
      title: run.title,
      options: run.options,
      createdAt: run.createdAt,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      durationMs: ended && run.startedAt ? ended - Date.parse(run.startedAt) : null,
      stats: {
        nodes: nodes.length,
        completed: nodes.filter((x) => x.status === 'completed').length,
        failed: nodes.filter((x) => x.status === 'failed' || x.status === 'blocked').length,
        retries: run.retries,
        messages: msgCount,
        llmCostUsd: Math.round((nodes.reduce((s, x) => s + x.llm.costUsd, 0) + childCost) * 1e6) / 1e6,
      },
    };
  }

  private childCost(runId: string): number {
    let cost = 0;
    for (const r of this.runs.values()) {
      if (r.parent?.id === runId) cost += [...r.nodes.values()].reduce((s, x) => s + x.llm.costUsd, 0);
    }
    const rows = this.d.db.prepare('SELECT summary FROM runs WHERE parent_run_id = ? AND status NOT IN (?, ?)').all(runId, 'running', 'pending') as Array<{
      summary: string;
    }>;
    for (const row of rows) cost += (JSON.parse(row.summary) as RunSummary).stats.llmCostUsd;
    return cost;
  }

  private emitRunUpdated(run: RunRt) {
    if (run.finished) return;
    const summary = this.summary(run);
    this.d.db.prepare('UPDATE runs SET summary = ? WHERE id = ?').run(JSON.stringify(summary), run.id);
    this.d.events.emit('run.updated', run.rootId, { run: summary });
  }

  nodeView(run: RunRt, n: NodeRt): NodeRunView {
    const start = n.startedAt ? Date.parse(n.startedAt) : null;
    const end = n.endedAt ? Date.parse(n.endedAt) : null;
    return {
      nodeId: n.displayId,
      parentNodeId: run.parent && run.parentNodeId ? run.parent.nodes.get(run.parentNodeId)!.displayId : null,
      kind: n.def.kind,
      name: n.def.name,
      agentId: n.agentId,
      skill: n.def.kind === 'agent' ? n.def.skill : null,
      status: n.status,
      iteration: n.iteration,
      attempt: n.attempt,
      taskId: n.taskId,
      startedAt: n.startedAt,
      endedAt: n.endedAt,
      durationMs: start && end ? end - start : null,
      input: n.input,
      output: n.output,
      summary: n.summary,
      error: n.error,
      progress: n.progress,
      contextPacketId: n.contextPacketId,
      messageIds: [...n.messageIds],
      llm: { ...n.llm },
      history: n.history.map((h) => ({ ...h })),
    };
  }

  private persistNode(run: RunRt, n: NodeRt, emit = true) {
    const view = redact(this.nodeView(run, n));
    const now = new Date().toISOString();
    this.d.db
      .prepare('INSERT OR REPLACE INTO node_states(run_id, node_id, view, child_run_id, updated_at) VALUES (?,?,?,?,?)')
      .run(run.id, n.id, JSON.stringify(view), n.childRunId, now);
    if (emit) this.d.events.emit('node.updated', run.rootId, { node: view });
  }

  private progressEvent(run: RunRt, n: NodeRt, text: string) {
    this.d.events.emit('node.progress', run.rootId, { nodeId: n.displayId, agentId: n.agentId, iteration: n.iteration, text });
  }

  private insertTask(run: RunRt, n: NodeRt, taskId: string, input: unknown, startedAt: string) {
    this.d.db
      .prepare(
        `INSERT OR REPLACE INTO node_tasks(task_id, run_id, root_run_id, node_id, agent_id, iteration, attempt, status, input, output, summary, error, llm, started_at, ended_at, seq)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(taskId, run.id, run.rootId, n.displayId, n.agentId, n.iteration, n.attempt, 'running', toJson(redact(input)), null, null, null, null, startedAt, null, nextSeq());
  }

  private updateTask(n: NodeRt, status: NodeStatus, output: unknown, summary: string | null, error: string | null) {
    const taskId = n.history.at(-1)?.taskId;
    if (!taskId) return;
    this.d.db
      .prepare('UPDATE node_tasks SET status = ?, output = ?, summary = ?, error = ?, llm = ?, agent_id = ?, ended_at = ? WHERE task_id = ?')
      .run(status, toJson(redact(output)), summary, error, JSON.stringify(n.llm), n.agentId, new Date().toISOString(), taskId);
  }

  private saveContextPacket(rootRunId: string | null, nodeId: string | null, agentId: string, packet: ContextPacket) {
    saveContextPacket(this.d, rootRunId, nodeId, agentId, packet);
  }

  private message(run: RunRt, related: NodeRt[], input: Omit<CreateMessageInput, 'rootRunId' | 'runId' | 'workflowId' | 'traceId'>) {
    const env = this.d.bus.create({ ...input, rootRunId: run.rootId, runId: run.id, workflowId: run.wf.def.id, traceId: run.traceId });
    for (const n of related) if (!n.messageIds.includes(env.id)) n.messageIds.push(env.id);
    return env;
  }

  log(run: RunRt | null, level: LogLevel, message: string, nodeId?: string, source = 'engine') {
    const payload: { level: LogLevel; source: string; message: string; nodeId?: string } = { level, source, message };
    if (nodeId) payload.nodeId = nodeId;
    this.d.events.emit('log', run?.rootId ?? null, payload);
  }
}

/** Persists a context packet and emits `context.injected`. */
export function saveContextPacket(
  d: Pick<EngineDeps, 'db' | 'events'>,
  rootRunId: string | null,
  nodeId: string | null,
  agentId: string,
  packet: ContextPacket,
) {
  d.db
    .prepare('INSERT OR REPLACE INTO context_packets(id, root_run_id, node_id, agent_id, packet, created_at) VALUES (?,?,?,?,?,?)')
    .run(packet.id, rootRunId, nodeId, agentId, JSON.stringify(redact(packet)), packet.createdAt ?? new Date().toISOString());
  d.events.emit('context.injected', rootRunId, {
    nodeId: nodeId ?? '',
    agentId,
    packetId: packet.id,
    iteration: packet.iteration,
    stats: {
      nodes: packet.stats?.nodes ?? packet.nodes.length,
      edges: packet.stats?.edges ?? packet.edges.length,
      similarIncidents: packet.stats?.similarIncidents ?? packet.similarIncidents.length,
      approxTokens: packet.stats?.approxTokens ?? 0,
    },
  });
}

/** Resolves/rejects with `p`, or rejects as soon as `signal` aborts (the late result is discarded). */
export function raceAbort<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.reject(new Error('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      p.catch(() => {});
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Keeps only ContextSeeds keys with the right shapes (single strings → arrays, nulls dropped). */
export function cleanSeeds(raw: unknown): ContextSeeds {
  const out: ContextSeeds = {};
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  const arr = (v: unknown): string[] | undefined => {
    if (v === null || v === undefined) return undefined;
    const a = (Array.isArray(v) ? v : [v]).filter((x): x is string => typeof x === 'string' && x.length > 0);
    return a.length ? a : undefined;
  };
  for (const k of ['nodeIds', 'keys', 'files', 'components'] as const) {
    const a = arr(r[k]);
    if (a) out[k] = a;
  }
  if (typeof r.text === 'string' && r.text) out.text = r.text;
  if (typeof r.signature === 'string' && r.signature) out.signature = r.signature;
  return out;
}

export type { TaskError };
