/** Every endpoint of contracts/src/api.ts `API` (+ a few read helpers). */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ChangeSetInputSchema,
  KG_NODE_TYPES,
  MessageTypeSchema,
  OutboundMessageSchema,
  type GraphQuery,
  type KGNodeType,
  type Permission,
} from '@nexus/contracts';
import { bearerFrom, type AgentPrincipal } from '../auth.ts';
import { buildGraph } from '../workflows/compiler.ts';
import { saveContextPacket, cleanSeeds } from '../engine/engine.ts';
import { loadDemoScenarios, triggerDemoScenario } from '../demo.ts';
import { HttpError, errorMessage } from '../util.ts';
import type { Nexus } from '../app.ts';

const StartRunSchema = z.object({
  workflowId: z.string().min(1),
  version: z.coerce.number().int().positive().optional(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  options: z.record(z.string(), z.unknown()).optional(),
  title: z.string().optional(),
});

const RegisterSchema = z.object({ url: z.string().url() });
const HeartbeatSchema = z.object({
  status: z.enum(['online', 'busy']).default('online'),
  resources: z.object({ rssMb: z.number(), cpuPct: z.number(), uptimeSec: z.number() }).optional(),
});
const BusSendSchema = OutboundMessageSchema.extend({ runId: z.string().optional() });
const ContextQuerySchema = z.object({
  runId: z.string().min(1),
  nodeId: z.string().optional(),
  seeds: z.record(z.string(), z.unknown()).default({}),
  purpose: z.string().default('query'),
});

const intQ = (v: unknown, d: number) => (v !== undefined && Number.isFinite(Number(v)) ? Number(v) : d);
const listQ = (v: unknown) =>
  typeof v === 'string' && v.trim() ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
const boolQ = (v: unknown) => v === 'true' || v === '1';

export function parse<T extends z.ZodType>(schema: T, body: unknown, what: string): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new HttpError(400, 'VALIDATION', `Invalid ${what}`, r.error.issues);
  return r.data;
}

export function registerRoutes(app: FastifyInstance, nx: Nexus) {
  const { registry, engine, workflows, bus, views, incidents, approvals, mergeGate, settings, brain, events, config } = nx;

  /** Authenticated agent principal (Bearer agentToken); optional permission check. */
  const agentAuth = (req: FastifyRequest, permission?: Permission): AgentPrincipal => {
    const token = bearerFrom(req.headers.authorization);
    if (!token) throw new HttpError(401, 'UNAUTHORIZED', 'Missing Bearer agent token');
    const p = registry.principalFromToken(token);
    if (!p) throw new HttpError(401, 'UNAUTHORIZED', 'Unknown agent token (is the agent registered?)');
    if (permission && !p.permissions.includes(permission)) {
      throw new HttpError(403, 'FORBIDDEN', `Agent ${p.id} lacks permission ${permission}`);
    }
    return p;
  };
  const mustRun = (id: string) => {
    const s = views.summary(id);
    if (!s) throw new HttpError(404, 'NOT_FOUND', `Run ${id} not found`);
    return s;
  };

  // ---- health ---------------------------------------------------------------------------------
  app.get('/api/health', async () => {
    let brainOk = true;
    let brainError: string | undefined;
    try {
      await brain.stats();
    } catch (e) {
      brainOk = false;
      brainError = errorMessage(e);
    }
    const agents = registry.list();
    return {
      ok: true,
      service: 'nexus-core',
      version: '0.1.0',
      uptimeSec: Math.round(process.uptime()),
      agents: { total: agents.length, online: agents.filter((a) => registry.isAvailable(a)).length },
      workflows: workflows.ids().length,
      activeRuns: engine.activeRunIds().length,
      connectors: nx.connectors.list(),
      gates: nx.gates.list(),
      brain: brainOk ? { ok: true } : { ok: false, error: brainError },
      lastEventSeq: events.lastSeq(),
    };
  });

  // ---- registry -------------------------------------------------------------------------------
  app.get('/api/agents', async () => registry.list());
  app.get('/api/agents/:id', async (req) => {
    const a = registry.get((req.params as { id: string }).id);
    if (!a) throw new HttpError(404, 'NOT_FOUND', 'Agent not found');
    return a;
  });
  app.post('/api/agents/register', async (req) => {
    const token = bearerFrom(req.headers.authorization);
    if (!token) throw new HttpError(401, 'UNAUTHORIZED', 'Missing Bearer agent token');
    const body = parse(RegisterSchema, req.body, 'registration');
    return registry.register(body.url, token);
  });
  app.post('/api/agents/:id/heartbeat', async (req) => {
    const id = (req.params as { id: string }).id;
    // Unknown agent (e.g. core started with a fresh DB) ⇒ 404 so the agent re-registers.
    if (!registry.get(id)) throw new HttpError(404, 'NOT_FOUND', `Agent ${id} is not registered`);
    const p = agentAuth(req);
    if (p.id !== id) throw new HttpError(403, 'FORBIDDEN', `Token belongs to ${p.id}, not ${id}`);
    registry.heartbeat(id, parse(HeartbeatSchema, req.body, 'heartbeat'));
    return { ok: true };
  });

  // ---- workflows ------------------------------------------------------------------------------
  app.get('/api/workflows', async () => workflows.list());
  app.get('/api/workflows/:id', async (req) => {
    const { id } = req.params as { id: string };
    const v = (req.query as { version?: string }).version;
    const cw = workflows.get(id, v ? Number(v) : undefined);
    if (!cw) throw new HttpError(404, 'NOT_FOUND', `Workflow ${id}${v ? `@${v}` : ''} not found`);
    return {
      definition: cw.def,
      hash: cw.hash,
      provenance: workflows.provenanceOf(cw.def.id, cw.def.version),
      graph: buildGraph(cw, {
        resolveWorkflow: (wid, ver) => workflows.get(wid, ver),
        resolveAgent: (skill, pinned) => registry.anyProviderOf(skill, pinned)?.id ?? null,
      }),
    };
  });

  // ---- runs -----------------------------------------------------------------------------------
  app.post('/api/runs', async (req, reply) => {
    const body = parse(StartRunSchema, req.body, 'run request');
    const run = engine.startRun({ ...body, trigger: { kind: 'manual' } });
    reply.code(201);
    return { runId: run.id };
  });
  app.get('/api/runs', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return views.list({ limit: intQ(q.limit, 50), status: q.status, workflowId: q.workflowId, includeChildren: boolQ(q.includeChildren) });
  });
  app.get('/api/runs/:id', async (req) => {
    const d = views.detail((req.params as { id: string }).id);
    if (!d) throw new HttpError(404, 'NOT_FOUND', 'Run not found');
    return d;
  });
  app.get('/api/runs/:id/events', async (req) => {
    const { id } = req.params as { id: string };
    mustRun(id);
    const root = views.rootOf(id)!;
    const q = req.query as Record<string, string | undefined>;
    return events.list({ after: intQ(q.after, 0), runId: root, limit: intQ(q.limit, 10000) });
  });
  app.get('/api/runs/:id/messages', async (req) => {
    const { id } = req.params as { id: string };
    mustRun(id);
    return views.messages(id);
  });
  app.get('/api/runs/:id/record', async (req) => {
    if (req.headers.authorization) agentAuth(req, 'runs:read'); // agents need runs:read; UI (no auth) is allowed
    const rec = await views.record((req.params as { id: string }).id);
    if (!rec) throw new HttpError(404, 'NOT_FOUND', 'Run not found');
    return rec;
  });
  app.post('/api/runs/:id/cancel', async (req) => {
    const { id } = req.params as { id: string };
    mustRun(id);
    return { ok: engine.cancelRun(id, (req.body as { reason?: string } | undefined)?.reason ?? 'Cancelado por el usuario') };
  });

  // ---- bus ------------------------------------------------------------------------------------
  app.get('/api/messages', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const rootRunId = q.runId ? (views.rootOf(q.runId) ?? q.runId) : undefined;
    return bus.list({ rootRunId, agentId: q.agentId, limit: intQ(q.limit, 500) });
  });
  app.post('/api/bus/send', async (req, reply) => {
    const p = agentAuth(req, 'bus:send');
    const body = parse(BusSendSchema, req.body, 'message');
    MessageTypeSchema.parse(body.type);
    let rootRunId: string | null = null;
    if (body.runId) {
      rootRunId = views.rootOf(body.runId);
      if (!rootRunId) throw new HttpError(404, 'NOT_FOUND', `Run ${body.runId} not found`);
    }
    const to = bus.resolveAddress(body.to);
    if (to !== 'nexus' && !to.startsWith('role:') && !registry.get(to)) {
      throw new HttpError(400, 'VALIDATION', `Unknown recipient "${body.to}"`);
    }
    const env = bus.create({
      rootRunId,
      runId: body.runId ?? null,
      from: p.id,
      to,
      type: body.type,
      summary: body.summary,
      data: body.data,
      artifacts: body.artifacts,
      inReplyTo: body.inReplyTo ?? null,
      status: to === 'nexus' ? 'acknowledged' : 'queued',
    });
    reply.code(201);
    return env;
  });

  // ---- incidents ------------------------------------------------------------------------------
  // Token checked before the body is parsed: unauthenticated callers (public tunnel) get 401 cheaply.
  const ingestAuth = async (req: FastifyRequest) => incidents.checkToken(req.headers['x-nexus-ingest-token']);
  app.post('/api/incidents', { onRequest: ingestAuth }, async (req, reply) => {
    const res = await incidents.ingest(req.body);
    reply.code(res.deduplicated ? 200 : 201);
    return res;
  });
  app.get('/api/incidents', async (req) => incidents.list(intQ((req.query as { limit?: string }).limit, 200)));
  app.get('/api/incidents/:id', async (req) => {
    const v = incidents.get((req.params as { id: string }).id);
    if (!v) throw new HttpError(404, 'NOT_FOUND', 'Incident not found');
    return v;
  });

  // ---- approvals & gates ----------------------------------------------------------------------
  app.post('/api/approvals', async (req, reply) => {
    const p = agentAuth(req, 'qa:approve');
    const a = approvals.create(p.id, req.body as never);
    reply.code(201);
    return a;
  });
  app.get('/api/approvals', async (req) => {
    const runId = (req.query as { runId?: string }).runId;
    return approvals.list(runId ? (views.rootOf(runId) ?? runId) : null);
  });
  app.post('/api/gates/merge/redeem', async (req, reply) => {
    const p = agentAuth(req, 'repo:merge');
    const res = mergeGate.redeem(p.id, req.body);
    if (!res.ok) {
      reply.code(403);
      return { ...res, error: 'FORBIDDEN', message: `Merge token rejected: ${res.reason}` };
    }
    return res;
  });

  // ---- context / brain ------------------------------------------------------------------------
  app.get('/api/context-packets/:id', async (req) => {
    const row = nx.db.prepare('SELECT packet FROM context_packets WHERE id = ?').get((req.params as { id: string }).id) as
      | { packet: string }
      | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', 'Context packet not found');
    return JSON.parse(row.packet);
  });
  app.get('/api/runs/:id/context-packets', async (req) => {
    const root = views.rootOf((req.params as { id: string }).id);
    if (!root) throw new HttpError(404, 'NOT_FOUND', 'Run not found');
    return (
      nx.db.prepare('SELECT packet FROM context_packets WHERE root_run_id = ? ORDER BY created_at ASC').all(root) as Array<{ packet: string }>
    ).map((r) => JSON.parse(r.packet));
  });
  app.post('/api/context', async (req) => {
    const p = agentAuth(req, 'brain:read');
    const body = parse(ContextQuerySchema, req.body, 'context query');
    const root = views.rootOf(body.runId);
    if (!root) throw new HttpError(404, 'NOT_FOUND', `Run ${body.runId} not found`);
    const scope = registry.scopeFor(p.id)!;
    const iteration = engine.getRuntime(root)?.iteration ?? 1;
    const nodeId = body.nodeId ?? `adhoc:${body.purpose}`;
    let packet;
    try {
      packet = await brain.buildContext({ agentId: p.id, scope, runId: root, nodeId, iteration, skill: body.purpose, seeds: cleanSeeds(body.seeds) });
    } catch (e) {
      throw new HttpError(503, 'BRAIN_UNAVAILABLE', errorMessage(e));
    }
    saveContextPacket(nx, root, nodeId, p.id, packet);
    return packet;
  });

  const brainCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(503, 'BRAIN_UNAVAILABLE', errorMessage(e));
    }
  };
  const nodeTypes = (v: unknown) => listQ(v)?.filter((t): t is KGNodeType => (KG_NODE_TYPES as readonly string[]).includes(t));

  app.get('/api/brain/graph', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const gq: GraphQuery = {};
    const types = nodeTypes(q.types);
    if (types?.length) gq.types = types;
    if (q.around) gq.around = q.around;
    if (q.depth) gq.depth = intQ(q.depth, 2);
    if (q.changesetId) gq.changesetId = q.changesetId;
    if (q.includeInactive) gq.includeInactive = boolQ(q.includeInactive);
    if (q.limit) gq.limit = intQ(q.limit, 500);
    return brainCall(() => brain.getGraph(gq));
  });
  // Registered before /api/brain/nodes/:id (static segment wins anyway). GREEN reads `version` for baseVersion.
  app.get('/api/brain/nodes/by-key', async (req) => {
    const q = req.query as { type?: string; key?: string };
    if (!q.type || !q.key) throw new HttpError(400, 'VALIDATION', 'type and key query parameters are required');
    if (!(KG_NODE_TYPES as readonly string[]).includes(q.type)) throw new HttpError(400, 'VALIDATION', `Unknown node type ${q.type}`);
    const node = await brainCall(() => brain.getNodeByKey(q.type as KGNodeType, q.key!));
    if (!node) throw new HttpError(404, 'NOT_FOUND', `Node ${q.type} ${q.key} not found`);
    const detail = await brainCall(() => brain.getNode(node.id));
    if (!detail) throw new HttpError(404, 'NOT_FOUND', `Node ${q.type} ${q.key} not found`);
    return detail;
  });
  app.get('/api/brain/nodes/:id', async (req) => {
    const d = await brainCall(() => brain.getNode((req.params as { id: string }).id));
    if (!d) throw new HttpError(404, 'NOT_FOUND', 'Node not found');
    return d;
  });
  app.get('/api/brain/search', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    if (!q.q) return [];
    const opts: { types?: KGNodeType[]; limit?: number } = { limit: intQ(q.limit, 20) };
    const types = nodeTypes(q.types);
    if (types?.length) opts.types = types;
    return brainCall(() => brain.search(q.q!, opts));
  });
  app.get('/api/brain/stats', async () => brainCall(() => brain.stats()));
  app.get('/api/brain/changesets', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const opts: { limit?: number; runId?: string; status?: 'applied' | 'rejected' } = { limit: intQ(q.limit, 50) };
    if (q.runId) opts.runId = q.runId;
    if (q.status === 'applied' || q.status === 'rejected') opts.status = q.status;
    return brainCall(() => brain.listChangeSets(opts));
  });
  app.get('/api/brain/changesets/:id', async (req) => {
    const cs = await brainCall(() => brain.getChangeSet((req.params as { id: string }).id));
    if (!cs) throw new HttpError(404, 'NOT_FOUND', 'Change set not found');
    return cs;
  });
  app.post('/api/brain/changesets', async (req) => {
    const p = agentAuth(req, 'brain:write');
    const input = parse(ChangeSetInputSchema, req.body, 'change set');
    return brainCall(() => brain.proposeChangeSet({ kind: 'agent', id: p.id, permissions: p.permissions }, input));
  });

  // ---- settings & demo ------------------------------------------------------------------------
  app.get('/api/settings', async () => settings.get());
  app.put('/api/settings', async (req) => {
    const next = settings.update(req.body);
    events.emit('log', null, { level: 'info', source: 'settings', message: `Settings updated: ${JSON.stringify(req.body)}` });
    return next;
  });
  app.get('/api/demo/scenarios', async () => loadDemoScenarios(config.rootDir));
  app.post('/api/demo/trigger', async (req) => {
    const { scenarioId } = parse(z.object({ scenarioId: z.string() }), req.body, 'demo trigger');
    const scenario = loadDemoScenarios(config.rootDir).find((s) => s.id === scenarioId);
    if (!scenario) throw new HttpError(404, 'NOT_FOUND', `Scenario ${scenarioId} not found`);
    if (!config.demoAppUrl) throw new HttpError(400, 'NOT_CONFIGURED', 'DEMO_APP_URL is not configured');
    let res;
    try {
      res = await triggerDemoScenario(scenario, config.demoAppUrl, nx.fetch);
    } catch (e) {
      throw new HttpError(502, 'DEMO_APP_UNREACHABLE', errorMessage(e));
    }
    events.emit('log', null, {
      level: 'info',
      source: 'demo',
      message: `Demo ${scenarioId}: ${scenario.request.method} ${res.url} → HTTP ${res.status}`,
    });
    // The app could not reach NEXUS (tunnel down / env not set): relay its report ourselves.
    // Idempotent by report id, so a late delivery from the app is deduplicated.
    const body = res.body as { reported?: unknown; report?: unknown; reportError?: unknown } | null;
    if (body && typeof body === 'object' && body.reported === false && body.report && typeof body.report === 'object') {
      try {
        const ingest = await incidents.ingest(body.report);
        events.emit('log', null, {
          level: 'warn',
          source: 'demo',
          message: `Demo ${scenarioId}: the app could not report the incident (${String(body.reportError ?? 'reported=false')}); relayed by core → ${ingest.incidentId}`,
        });
        return { ...res, relayed: true, ingest };
      } catch (e) {
        events.emit('log', null, { level: 'warn', source: 'demo', message: `Demo ${scenarioId}: relaying the app's report failed: ${errorMessage(e)}` });
        return { ...res, relayed: false, relayError: errorMessage(e) };
      }
    }
    return res;
  });

  // ---- misc read helpers ----------------------------------------------------------------------
  app.get('/api/connectors', async () => ({ connectors: nx.connectors.list(), gates: nx.gates.list() }));
}
