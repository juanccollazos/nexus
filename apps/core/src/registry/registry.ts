/**
 * Agent Registry — registration from A2A cards, heartbeats, offline sweeper, skill resolution, stats.
 * Contains zero agent-specific logic: everything comes from the card + config/policies.yaml.
 */
import {
  AgentCardSchema,
  getNexusProfile,
  type AgentCurrentTask,
  type AgentStatus,
  type AgentView,
  type ContextScope,
  type HeartbeatRequest,
  type Permission,
} from '@nexus/contracts';
import type { Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { Authenticator, AgentPrincipal } from '../auth.ts';
import { computePermissions, narrowScope, policyFor, type Policies } from './policies.ts';
import { HttpError, errorMessage, parseJson } from '../util.ts';
import { isLoopbackUrl } from '../api/guard.ts';

export interface RegistryOptions {
  fetch?: typeof fetch;
  offlineAfterMs?: number;
  sweepIntervalMs?: number;
  /** Min interval between agent.updated events caused only by heartbeats. */
  heartbeatEventMs?: number;
  /** At most one agent.updated event per agent per window (coalesced, latest state wins). Default 500 ms. */
  agentEventThrottleMs?: number;
  /** Accept agent URLs that are not loopback (NEXUS_ALLOW_REMOTE_AGENTS=1). Default false. */
  allowRemoteAgents?: boolean;
}

type StatsDelta = Partial<AgentView['stats']>;

export class Registry {
  private agents = new Map<string, AgentView>();
  private activeTasks = new Map<string, Map<string, AgentCurrentTask>>();
  private lastHeartbeatEvent = new Map<string, number>();
  private lastAgentEvent = new Map<string, number>();
  private pendingAgentEvent = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  private sweeper: NodeJS.Timeout | null = null;
  private listeners = new Set<(a: AgentView) => void>();
  private fetchImpl: typeof fetch;
  private offlineAfterMs: number;

  constructor(
    private db: Db,
    private events: EventStore,
    private auth: Authenticator,
    public policies: Policies,
    private opts: RegistryOptions = {},
  ) {
    this.fetchImpl = opts.fetch ?? fetch;
    this.offlineAfterMs = opts.offlineAfterMs ?? 30_000;
    // Restore previously registered agents as offline until they heartbeat/register again.
    for (const row of db.prepare('SELECT view FROM agents').all() as Array<{ view: string }>) {
      const v = parseJson<AgentView | null>(row.view, null);
      if (!v) continue;
      v.status = 'offline';
      v.currentTask = null;
      // policies may have changed since last boot
      const perms = computePermissions(v.profile.permissions, policyFor(policies, v.id));
      v.effectivePermissions = perms.effective;
      v.deniedPermissions = perms.denied;
      this.agents.set(v.id, v);
    }
  }

  start() {
    this.stopped = false;
    if (this.sweeper) return;
    this.sweeper = setInterval(() => this.sweep(), this.opts.sweepIntervalMs ?? 5000);
    this.sweeper.unref();
  }
  /** Stops the sweeper and flushes coalesced agent.updated events (later changes are emitted immediately). */
  stop() {
    if (this.sweeper) clearInterval(this.sweeper);
    this.sweeper = null;
    this.stopped = true;
    for (const [id, timer] of this.pendingAgentEvent) {
      clearTimeout(timer);
      this.pendingAgentEvent.delete(id);
      this.emitAgent(id);
    }
  }

  /** Called on every agent change (engine uses it to wake nodes waiting for an agent). */
  onChange(l: (a: AgentView) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  list(): AgentView[] {
    return [...this.agents.values()].sort((a, b) => a.id.localeCompare(b.id));
  }
  get(id: string): AgentView | undefined {
    return this.agents.get(id);
  }
  ids(): string[] {
    return [...this.agents.keys()];
  }

  /** Resolves the bearer token to a registered agent principal (constant-time compare against every id). */
  principalFromToken(token: string): AgentPrincipal | null {
    const id = this.auth.identify(token, this.ids());
    if (!id) return null;
    return this.principal(id);
  }
  principal(id: string): AgentPrincipal | null {
    const a = this.agents.get(id);
    if (!a) return null;
    return { kind: 'agent', id, permissions: [...a.effectivePermissions] };
  }
  hasPermission(id: string, p: Permission | string): boolean {
    return !!this.agents.get(id)?.effectivePermissions.includes(p as Permission);
  }

  /** Card knowledge scope narrowed by policy. */
  scopeFor(id: string): ContextScope | null {
    const a = this.agents.get(id);
    if (!a) return null;
    return narrowScope(a.profile.knowledgeScope, policyFor(this.policies, id).knowledgeScope);
  }

  async register(url: string, bearer: string): Promise<AgentView> {
    const base = url.replace(/\/+$/, '');
    // Checked before fetching anything: an unauthenticated caller must not make core request arbitrary hosts.
    if (!this.opts.allowRemoteAgents && !isLoopbackUrl(base)) {
      throw new HttpError(403, 'FORBIDDEN', `Agent URL ${base} is not loopback (set NEXUS_ALLOW_REMOTE_AGENTS=1 to allow remote agents)`);
    }
    let cardJson: unknown;
    try {
      const res = await this.fetchImpl(`${base}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      cardJson = await res.json();
    } catch (e) {
      throw new HttpError(400, 'CARD_UNREACHABLE', `Could not fetch agent card from ${base}: ${errorMessage(e)}`);
    }
    const parsed = AgentCardSchema.safeParse(cardJson);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION', 'Invalid agent card', parsed.error.issues);
    const card = parsed.data;
    // Dispatches (carrying the agent token) go to card.url: it must be loopback too.
    if (!this.opts.allowRemoteAgents && !isLoopbackUrl(card.url)) {
      throw new HttpError(403, 'FORBIDDEN', `Agent card url ${card.url} is not loopback (set NEXUS_ALLOW_REMOTE_AGENTS=1 to allow remote agents)`);
    }
    let profile;
    try {
      profile = getNexusProfile(card);
    } catch (e) {
      throw new HttpError(400, 'VALIDATION', errorMessage(e));
    }
    if (!this.auth.matches(bearer, profile.id)) {
      throw new HttpError(403, 'FORBIDDEN', `Bearer token does not belong to agent "${profile.id}"`);
    }
    const skillIds = new Set(card.skills.map((s) => s.id));
    const missing = profile.capabilities.filter((c) => !skillIds.has(c));
    if (missing.length) throw new HttpError(400, 'VALIDATION', `Capabilities not declared as card skills: ${missing.join(', ')}`);

    const perms = computePermissions(profile.permissions, policyFor(this.policies, profile.id));
    const prev = this.agents.get(profile.id);
    const now = new Date().toISOString();
    const view: AgentView = {
      id: profile.id,
      card,
      profile,
      effectivePermissions: perms.effective,
      deniedPermissions: perms.denied,
      status: 'online',
      currentTask: this.currentTaskOf(profile.id),
      registeredAt: now,
      lastSeenAt: now,
      lastActivityAt: prev?.lastActivityAt ?? now,
      lastActivity: prev?.lastActivity ?? 'Registrado en NEXUS',
      stats: prev?.stats ?? {
        tasksCompleted: 0,
        tasksFailed: 0,
        messagesSent: 0,
        messagesReceived: 0,
        llmCalls: 0,
        llmCostUsd: 0,
        llmInputTokens: 0,
        llmOutputTokens: 0,
      },
      resources: prev?.resources ?? null,
    };
    if (view.currentTask) view.status = 'busy';
    this.agents.set(view.id, view);
    this.save(view, base);
    this.events.emit('log', null, { level: 'info', source: 'registry', message: `Agent ${view.id} registered (${base})` });
    return view;
  }

  heartbeat(id: string, body: Partial<HeartbeatRequest>): AgentView {
    const a = this.agents.get(id);
    if (!a) throw new HttpError(404, 'NOT_FOUND', `Agent ${id} is not registered`);
    const prevStatus = a.status;
    a.lastSeenAt = new Date().toISOString();
    if (body.resources) a.resources = body.resources;
    const reported: AgentStatus = body.status === 'busy' ? 'busy' : 'online';
    a.status = this.currentTaskOf(id) ? 'busy' : reported;
    const now = Date.now();
    const last = this.lastHeartbeatEvent.get(id) ?? 0;
    const statusChanged = prevStatus !== a.status;
    if (statusChanged || now - last >= (this.opts.heartbeatEventMs ?? 30_000)) {
      this.lastHeartbeatEvent.set(id, now);
      this.save(a);
    } else {
      this.persist(a);
    }
    return a;
  }

  sweep() {
    const cutoff = Date.now() - this.offlineAfterMs;
    for (const a of this.agents.values()) {
      if (a.status === 'offline') continue;
      const seen = a.lastSeenAt ? Date.parse(a.lastSeenAt) : 0;
      if (seen < cutoff) {
        a.status = 'offline';
        this.save(a);
        this.events.emit('log', null, { level: 'warn', source: 'registry', message: `Agent ${a.id} is offline (no heartbeat)` });
      }
    }
  }

  isAvailable(a: AgentView) {
    return a.status === 'online' || a.status === 'busy';
  }

  /** Online agent whose profile.capabilities contains `skill` (optionally pinned). Least loaded first. */
  resolve(skill: string, pinned?: string | null): AgentView | null {
    const candidates = this.list().filter(
      (a) => this.isAvailable(a) && a.profile.capabilities.includes(skill) && (!pinned || a.id === pinned),
    );
    if (!candidates.length) return null;
    candidates.sort((x, y) => (this.activeTasks.get(x.id)?.size ?? 0) - (this.activeTasks.get(y.id)?.size ?? 0));
    return candidates[0]!;
  }

  /** Any registered agent (online or not) providing the skill — used for display/feedback addressing. */
  anyProviderOf(skill: string, pinned?: string | null): AgentView | null {
    return this.resolve(skill, pinned) ?? this.list().find((a) => a.profile.capabilities.includes(skill) && (!pinned || a.id === pinned)) ?? null;
  }

  // ---- activity & stats (driven by the engine/bus) -------------------------------------------
  taskStarted(id: string, taskId: string, task: AgentCurrentTask) {
    const a = this.agents.get(id);
    if (!a) return;
    if (!this.activeTasks.has(id)) this.activeTasks.set(id, new Map());
    this.activeTasks.get(id)!.set(taskId, task);
    a.currentTask = task;
    if (a.status !== 'offline') a.status = 'busy';
    a.lastActivityAt = new Date().toISOString();
    a.lastActivity = `Ejecutando ${task.skill} (${task.nodeId}, iteración ${task.iteration})`;
    this.save(a);
  }

  taskProgress(id: string, taskId: string, text: string) {
    const a = this.agents.get(id);
    const t = this.activeTasks.get(id)?.get(taskId);
    if (!a || !t) return;
    t.progress = text;
    a.currentTask = t;
    a.lastActivityAt = new Date().toISOString();
    a.lastActivity = text;
    this.save(a);
  }

  taskEnded(id: string, taskId: string, outcome: 'completed' | 'failed' | 'cancelled', text: string) {
    const a = this.agents.get(id);
    if (!a) return;
    this.activeTasks.get(id)?.delete(taskId);
    a.currentTask = this.currentTaskOf(id);
    if (a.status !== 'offline') a.status = a.currentTask ? 'busy' : 'online';
    if (outcome === 'completed') a.stats.tasksCompleted++;
    if (outcome === 'failed') a.stats.tasksFailed++;
    a.lastActivityAt = new Date().toISOString();
    a.lastActivity = text;
    this.save(a);
  }

  addStats(id: string, delta: StatsDelta, activity?: string) {
    const a = this.agents.get(id);
    if (!a) return;
    for (const [k, v] of Object.entries(delta) as Array<[keyof AgentView['stats'], number]>) a.stats[k] += v;
    if (activity) {
      a.lastActivity = activity;
      a.lastActivityAt = new Date().toISOString();
    }
    this.save(a);
  }

  private currentTaskOf(id: string): AgentCurrentTask | null {
    const m = this.activeTasks.get(id);
    if (!m || m.size === 0) return null;
    return [...m.values()].at(-1) ?? null;
  }

  private persist(a: AgentView, url?: string) {
    const existingUrl = url ?? (this.db.prepare('SELECT url FROM agents WHERE id = ?').get(a.id) as { url?: string } | undefined)?.url ?? a.card.url;
    this.db
      .prepare('INSERT OR REPLACE INTO agents(id, url, view, updated_at) VALUES (?, ?, ?, ?)')
      .run(a.id, existingUrl, JSON.stringify(a), new Date().toISOString());
  }

  private save(a: AgentView, url?: string) {
    this.persist(a, url);
    this.emitThrottled(a.id);
    for (const l of this.listeners) l(a);
  }

  /** agent.updated at most once per agent per window; a burst is coalesced into one trailing event (latest state). */
  private emitThrottled(id: string) {
    if (this.pendingAgentEvent.has(id)) return; // the pending timer will emit the latest state
    const windowMs = this.opts.agentEventThrottleMs ?? 500;
    const wait = (this.lastAgentEvent.get(id) ?? Number.NEGATIVE_INFINITY) + windowMs - Date.now();
    if (wait <= 0 || this.stopped) {
      this.emitAgent(id);
      return;
    }
    const timer = setTimeout(() => {
      this.pendingAgentEvent.delete(id);
      this.emitAgent(id);
    }, wait);
    timer.unref();
    this.pendingAgentEvent.set(id, timer);
  }

  private emitAgent(id: string) {
    const a = this.agents.get(id);
    if (!a) return;
    this.lastAgentEvent.set(id, Date.now());
    try {
      this.events.emit('agent.updated', null, { agent: a });
    } catch {
      /* DB closed during shutdown: the agent row is persisted anyway */
    }
  }
}
