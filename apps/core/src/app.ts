/** Wires core services + Fastify app. Used by main.ts and by tests (with injected brain/connectors/fetch). */
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import type { BrainService } from '@nexus/contracts';
import { openDb, type Db } from './db.ts';
import { EventStore } from './events.ts';
import { Authenticator } from './auth.ts';
import { Registry, type RegistryOptions } from './registry/registry.ts';
import { loadPolicies, type Policies } from './registry/policies.ts';
import { Bus } from './bus/bus.ts';
import { WorkflowStore } from './workflows/store.ts';
import { Engine, type EngineOptions } from './engine/engine.ts';
import { A2AClient } from './a2a/client.ts';
import { createDefaultConnectors } from './connectors/index.ts';
import type { ConnectorConfig, ConnectorRegistry } from './connectors/types.ts';
import { ApprovalService, GateRegistry, MergeGate } from './gates/merge.ts';
import { SettingsStore } from './settings.ts';
import { IncidentService } from './incidents/incidents.ts';
import { RunViews } from './api/views.ts';
import { registerRoutes } from './api/routes.ts';
import { registerStream, type StreamOptions } from './api/stream.ts';
import { registerTunnelGuard } from './api/guard.ts';
import { ReplayLedger } from './connectors/replay-ledger.ts';
import { registerBuilderConnectors } from './connectors/builder.ts';
import { DraftService } from './workflows/drafts.ts';
import { registerBuilderRoutes } from './api/builder-routes.ts';
import { HttpError, redact } from './util.ts';

export interface NexusConfig {
  nexusUrl: string;
  dataDir: string;
  rootDir: string;
  masterSecret: string;
  ingestToken: string;
  demoRepo?: string;
  demoAppUrl?: string;
  /** Defaults to <dataDir>/nexus.db (":memory:" allowed). */
  dbFile?: string;
  workflowsDir?: string;
  /** Extra browser origins allowed by CORS (NEXUS_CORS_ORIGINS). */
  corsOrigins?: string[];
  /** Disable the tunnel guard: every endpoint reachable through public hosts (env NEXUS_PUBLIC_API=1). */
  publicApi?: boolean;
  /** Repos accepted by incident ingest (env NEXUS_ALLOWED_REPOS, comma-separated; default [demoRepo]). */
  allowedRepos?: string[];
  /** Accept agents registering from non-loopback URLs (env NEXUS_ALLOW_REMOTE_AGENTS=1). */
  allowRemoteAgents?: boolean;
  /** Grace period (s) agent nodes wait for a provider before NO_AGENT (env NEXUS_AGENT_WAIT_SEC, default 60). */
  agentWaitSec?: number;
}

const envFlag = (name: string) => process.env[name] === '1' || process.env[name]?.toLowerCase() === 'true';
function envList(name: string): string[] | undefined {
  const list = (process.env[name] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}
function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Global events (logs, agent.updated) are pruned on boot after this age. */
const GLOBAL_EVENTS_MAX_AGE_MS = 24 * 3600 * 1000;

export interface CreateNexusOptions {
  brain: BrainService;
  connectors?: ConnectorRegistry;
  fetch?: typeof fetch;
  engine?: EngineOptions;
  registry?: RegistryOptions;
  connectorConfig?: ConnectorConfig;
  stream?: StreamOptions;
  policies?: Policies;
  logger?: boolean;
}

export interface Nexus {
  app: FastifyInstance;
  config: NexusConfig;
  db: Db;
  events: EventStore;
  auth: Authenticator;
  registry: Registry;
  bus: Bus;
  workflows: WorkflowStore;
  engine: Engine;
  connectors: ConnectorRegistry;
  gates: GateRegistry;
  approvals: ApprovalService;
  mergeGate: MergeGate;
  settings: SettingsStore;
  incidents: IncidentService;
  /** Workflow builder drafts (ADR-0008). */
  drafts: DraftService;
  views: RunViews;
  brain: BrainService;
  fetch: typeof fetch;
  listen(port: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

/**
 * Browser origins allowed to call core: local UI/dev servers, the monitored app (DEMO_APP_URL — its page
 * relays incident reports as a fallback) and NEXUS_CORS_ORIGINS (comma-separated). Non-browser clients
 * (agents, curl, the app's server-side reporter) send no Origin and are unaffected.
 */
function corsOrigins(config: NexusConfig): Array<string | RegExp> {
  const out: Array<string | RegExp> = [/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/];
  const add = (u: string | undefined) => {
    if (!u) return;
    try {
      out.push(new URL(u.trim()).origin);
    } catch {
      /* ignore invalid entries */
    }
  };
  add(config.demoAppUrl);
  for (const o of config.corsOrigins ?? []) add(o);
  return out;
}

export async function createNexus(config: NexusConfig, opts: CreateNexusOptions): Promise<Nexus> {
  const fetchImpl = opts.fetch ?? fetch;
  const db = openDb(config.dbFile ?? path.join(config.dataDir, 'nexus.db'));
  const events = new EventStore(db);
  events.pruneGlobal(GLOBAL_EVENTS_MAX_AGE_MS);
  const auth = new Authenticator(config.masterSecret);
  const policies = opts.policies ?? loadPolicies(config.rootDir);
  const registry = new Registry(db, events, auth, policies, {
    fetch: fetchImpl,
    allowRemoteAgents: config.allowRemoteAgents ?? envFlag('NEXUS_ALLOW_REMOTE_AGENTS'),
    ...opts.registry,
  });
  const bus = new Bus(db, events, registry);
  const workflows = new WorkflowStore(db);
  const load = workflows.loadDir(config.workflowsDir ?? path.join(config.rootDir, 'workflows'));
  for (const err of load.errors) events.emit('log', null, { level: 'error', source: 'workflows', message: `${err.file}: ${err.error}` });
  if (load.loaded.length) events.emit('log', null, { level: 'info', source: 'workflows', message: `Loaded ${load.loaded.join(', ')}` });

  const connectors = opts.connectors ?? createDefaultConnectors();
  const settings = new SettingsStore(db);
  const rootOf = (runId: string) =>
    (db.prepare('SELECT root_run_id FROM runs WHERE id = ?').get(runId) as { root_run_id: string } | undefined)?.root_run_id ?? null;
  const approvals = new ApprovalService(db, events, rootOf);
  const mergeGate = new MergeGate(db, events, registry, approvals);
  const gates = new GateRegistry().register('merge.authorize', mergeGate.authorize, {
    description:
      'Autoriza el merge de un PR solo si existe una aprobación de QA (principal con qa:approve) para el repo, PR y headSha exactos; emite un token de merge de un solo uso para el agente de la skill indicada.',
    input: '{ repo, prNumber, headSha, requiredPermission: "qa:approve", grantToSkill: "code.merge" } → output { token, approvalId, expiresAt, grantedTo }',
  });
  // Workflow builder connectors need live state (registry, store, gates): registered on whichever registry is used.
  registerBuilderConnectors(connectors, { registry, workflows, connectors, gates });
  const replayLedger = new ReplayLedger();

  const engine = new Engine(
    {
      db,
      events,
      registry,
      bus,
      workflows,
      brain: opts.brain,
      connectors,
      gates,
      auth,
      a2a: new A2AClient(fetchImpl),
      nexusUrl: config.nexusUrl,
      connectorConfig: { demoRepo: config.demoRepo, replayLedger, ...opts.connectorConfig },
      fetch: fetchImpl,
    },
    { agentWaitSec: config.agentWaitSec ?? envNumber('NEXUS_AGENT_WAIT_SEC'), ...opts.engine },
  );
  engine.recoverInterrupted();
  const drafts = new DraftService({ db, events, engine, settings, registry, workflows, connectors, gates });
  drafts.recover();
  const incidents = new IncidentService(db, events, engine, workflows, settings, opts.brain, {
    ingestToken: config.ingestToken,
    demoRepo: config.demoRepo,
    allowedRepos: config.allowedRepos ?? envList('NEXUS_ALLOWED_REPOS') ?? (config.demoRepo ? [config.demoRepo] : []),
    registry,
    replayLedger: opts.connectorConfig?.replayLedger ?? replayLedger,
  });
  const views = new RunViews(db, bus, workflows, registry, approvals, opts.brain);
  const unsubscribeBrain = opts.brain.onChangeSet((cs) => {
    events.emit('brain.changeset', cs.runId ? (rootOf(cs.runId) ?? cs.runId) : null, { changeset: cs });
  });

  // forceCloseConnections: open SSE streams must not block shutdown.
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 8 * 1024 * 1024, forceCloseConnections: true });
  // First hook (before CORS): requests arriving through the public tunnel only reach ingest + health.
  if (!(config.publicApi ?? envFlag('NEXUS_PUBLIC_API'))) registerTunnelGuard(app);
  await app.register(cors, {
    origin: corsOrigins(config),
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['content-type', 'authorization', 'x-nexus-ingest-token', 'ngrok-skip-browser-warning', 'last-event-id'],
    maxAge: 600,
  });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof HttpError) {
      reply.code(err.statusCode).send({ error: err.code, message: err.message, details: err.details });
      return;
    }
    const e = err as { statusCode?: number; code?: string; message?: string; validation?: unknown };
    const status = e.statusCode && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 500;
    reply.code(status).send({ error: status === 500 ? 'INTERNAL' : (e.code ?? 'BAD_REQUEST'), message: e.message ?? 'Error' });
  });
  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: 'NOT_FOUND', message: `Route ${req.method} ${req.url} not found` });
  });
  // Defense in depth: no outward JSON ever carries token/mergeToken/secret/authorization values.
  app.addHook('preSerialization', async (_req, _reply, payload) => redact(payload));

  const nx: Nexus = {
    app,
    config,
    db,
    events,
    auth,
    registry,
    bus,
    workflows,
    engine,
    connectors,
    gates,
    approvals,
    mergeGate,
    settings,
    incidents,
    drafts,
    views,
    brain: opts.brain,
    fetch: fetchImpl,
    async listen(port, host = 'localhost') {
      registry.start();
      return app.listen({ port, host });
    },
    async close() {
      unsubscribeBrain();
      for (const id of engine.activeRunIds()) engine.cancelRun(id, 'NEXUS core shutting down');
      // let agents hear about the cancellation (each call has its own timeout; never block shutdown > 2 s)
      await engine.drainCancels(2000);
      registry.stop();
      await app.close();
      db.close();
    },
  };
  registerStream(app, events, opts.stream);
  registerRoutes(app, nx);
  registerBuilderRoutes(app, nx);
  return nx;
}
