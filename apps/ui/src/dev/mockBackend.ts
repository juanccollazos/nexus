/**
 * In-browser simulator for mock mode (`?mock=1`): a tiny engine that walks the autonomous-maintenance
 * workflow emitting the same NexusEvents core would (node transitions, progress, messages, context
 * injection, LLM calls, the QA-failure loop, the release subworkflow, GREEN's Brain change set) and
 * answers the REST API from its own state. One finished run is pre-generated as history.
 */
import type {
  AgentView,
  Approval,
  ChangeSet,
  ContextPacket,
  Envelope,
  GraphNode,
  IncidentView,
  KGEdge,
  KGNode,
  KGNodeType,
  MessageType,
  NexusEvent,
  NexusSettings,
  NodeRunView,
  RunDetail,
  RunSummary,
  WorkflowView,
} from '@nexus/contracts';
import type { AnalyzeOutput, ImplementOutput, LearnOutput, MergeOutput, QAOutput, SecurityReviewOutput } from '@nexus/contracts/skills/maintenance';
import {
  DEFAULT_SETTINGS,
  SCENARIOS,
  WORKFLOW_SUMMARIES,
  buildAgents,
  buildBrainSeed,
  kgEdge,
  kgNode,
  maintenanceGraph,
  releaseGraph,
} from './fixtures';
import { ApiRequestError } from '../lib/api';

type Listener = (ev: NexusEvent) => void;
type EvType = NexusEvent['type'];
type PayloadOf<T extends EvType> = Extract<NexusEvent, { type: T }>['payload'];

const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join('');
const rid = (p: string) => `${p}_${hex(16)}`;
const clone = <T,>(v: T): T => structuredClone(v);

// ---------------------------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------------------------
interface RunState {
  detail: RunDetail; // root runs only (flattened); for child runs we keep summaries in `summaries`
  incident: IncidentView | null;
}

const S = {
  seq: 0,
  listeners: new Set<Listener>(),
  events: [] as NexusEvent[],
  agents: {} as Record<string, AgentView>,
  runs: {} as Record<string, RunState>,
  summaries: {} as Record<string, RunSummary>,
  messages: [] as Envelope[],
  approvals: [] as Approval[],
  incidents: {} as Record<string, IncidentView>,
  packets: {} as Record<string, ContextPacket>,
  brainNodes: [] as KGNode[],
  brainEdges: [] as KGEdge[],
  changesets: [] as ChangeSet[],
  settings: { ...DEFAULT_SETTINGS } as NexusSettings,
  clock: Date.now(),
  instant: false,
  started: false,
  prCounter: 11,
};

function now() {
  return S.instant ? S.clock : Date.now();
}
const iso = (t = now()) => new Date(t).toISOString();

function emit<T extends EvType>(type: T, runId: string | null, payload: PayloadOf<T>) {
  S.seq += 1;
  const ev = { seq: S.seq, type, ts: iso(), runId, payload: clone(payload) } as unknown as NexusEvent;
  S.events.push(ev);
  for (const l of S.listeners) l(ev);
}

const SPEED = 1;
function wait(ms: number): Promise<void> {
  if (S.instant) {
    S.clock += ms;
    return Promise.resolve();
  }
  return new Promise((r) => setTimeout(r, ms / SPEED));
}

// ---------------------------------------------------------------------------------------------
// brain
// ---------------------------------------------------------------------------------------------
function initBrain() {
  const ts = iso(Date.now() - 1000 * 60 * 60 * 24 * 3);
  const seedCs = 'cs_seed000000000001';
  const seed = buildBrainSeed(ts, seedCs);
  S.brainNodes = seed.nodes;
  S.brainEdges = seed.edges;
  S.changesets.push({
    id: seedCs,
    seq: 1,
    author: 'seed',
    runId: null,
    summary: 'Semilla inicial del Company Brain: organización, aplicación, componentes, reglas y decisiones.',
    ops: [],
    status: 'applied',
    issues: [],
    stats: { nodesCreated: seed.nodes.length, nodesUpdated: 0, edgesCreated: seed.edges.length, retracted: 0, superseded: 0 },
    touchedNodeIds: seed.nodes.map((n) => n.id),
    touchedEdgeIds: seed.edges.map((e) => e.id),
    provenance: { source: 'seed', evidence: [] },
    createdAt: ts,
  });
}
const byKey = (key: string) => S.brainNodes.find((n) => n.key === key && n.status === 'active');
const brainVersion = () => S.changesets.filter((c) => c.status === 'applied').length;

function buildPacket(runId: string, nodeId: string, agentId: string, iteration: number, skill: string, components: string[], files: string[]): ContextPacket {
  const agent = S.agents[agentId];
  const scope = agent.profile.knowledgeScope;
  const seeds = [...components.map((c) => `component:${c}`), ...files.map((f) => `file:${f}`)];
  const seedNodes = seeds.map(byKey).filter((x): x is KGNode => !!x);
  const ids = new Set(seedNodes.map((n) => n.id));
  for (let hop = 0; hop < scope.maxHops; hop++) {
    for (const e of S.brainEdges) {
      if (e.validTo) continue;
      if (ids.has(e.from)) ids.add(e.to);
      else if (ids.has(e.to)) ids.add(e.from);
    }
  }
  const all = S.brainNodes.filter((n) => ids.has(n.id) && n.status === 'active');
  const allowed = all.filter((n) => scope.nodeTypes.includes(n.type)).slice(0, scope.maxNodes);
  const allowedIds = new Set(allowed.map((n) => n.id));
  const edges = S.brainEdges.filter((e) => allowedIds.has(e.from) && allowedIds.has(e.to));
  const incidents = scope.includeSimilarIncidents ? S.brainNodes.filter((n) => n.type === 'Incident' && n.status === 'active') : [];
  const similar = incidents.map((inc) => ({
    node: inc,
    score: 0.82,
    reason: 'mismo componente',
    solutions: S.brainEdges
      .filter((e) => e.from === inc.id && e.type === 'RESOLVED_BY')
      .map((e) => S.brainNodes.find((n) => n.id === e.to)!)
      .filter(Boolean),
    patterns: S.brainEdges
      .filter((e) => e.from === inc.id && e.type === 'INSTANCE_OF')
      .map((e) => S.brainNodes.find((n) => n.id === e.to)!)
      .filter(Boolean),
  }));
  const byType = new Map<string, KGNode[]>();
  for (const n of allowed) (byType.get(n.type) ?? byType.set(n.type, []).get(n.type)!).push(n);
  const digest = [
    `# Contexto para ${agent.profile.displayName} · ${skill} (iter ${iteration})`,
    '',
    ...[...byType.entries()].flatMap(([t, ns]) => [`## ${t}`, ...ns.map((n) => `- **${n.label}** (\`${n.key}\`)`), '']),
    similar.length ? '## Incidentes similares' : '',
    ...similar.map((s) => `- ${s.node.label} — score ${s.score} (${s.reason})`),
  ].join('\n');
  const packet: ContextPacket = {
    id: rid('ctx'),
    agentId,
    runId,
    nodeId,
    iteration,
    skill,
    scope,
    seeds: { components, files },
    brainVersion: brainVersion(),
    nodes: allowed,
    edges,
    similarIncidents: similar,
    digest,
    trace: [
      `seeds → ${seedNodes.map((n) => n.key).join(', ') || '∅'}`,
      `expansión BFS ${scope.maxHops} saltos → ${all.length} nodos`,
      `filtro por scope (${scope.nodeTypes.length} tipos) → ${allowed.length} nodos, ${all.length - allowed.length} excluidos`,
      scope.includeSimilarIncidents ? `incidentes similares → ${similar.length}` : 'incidentes similares: deshabilitado por scope',
      `brainVersion=${brainVersion()}`,
    ],
    stats: {
      nodes: allowed.length,
      edges: edges.length,
      similarIncidents: similar.length,
      approxTokens: Math.round(digest.length / 3.6),
      excludedByScope: all.length - allowed.length,
    },
    createdAt: iso(),
  };
  S.packets[packet.id] = packet;
  return packet;
}

// ---------------------------------------------------------------------------------------------
// run helpers
// ---------------------------------------------------------------------------------------------
function emptyNode(g: GraphNode): NodeRunView {
  return {
    nodeId: g.id,
    parentNodeId: g.parentId ?? null,
    kind: g.kind,
    name: g.name,
    agentId: g.agentId ?? null,
    skill: g.skill ?? null,
    status: 'pending',
    iteration: 1,
    attempt: 1,
    taskId: null,
    startedAt: null,
    endedAt: null,
    durationMs: null,
    input: null,
    output: null,
    summary: null,
    error: null,
    progress: null,
    contextPacketId: null,
    messageIds: [],
    llm: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    history: [],
  };
}

function summary(runId: string): RunSummary {
  return S.summaries[runId];
}

function updateRun(runId: string, patch: Partial<RunSummary>) {
  const r = { ...S.summaries[runId], ...patch };
  S.summaries[runId] = r;
  const st = S.runs[runId];
  if (st) st.detail.run = r;
  else {
    // child run: refresh it inside the root detail
    const root = r.parentRunId ? S.runs[r.parentRunId] : null;
    if (root) root.detail.children = root.detail.children.map((c) => (c.id === r.id ? r : c));
  }
  emit('run.updated', runId, { run: r });
}

function recomputeStats(rootId: string) {
  const st = S.runs[rootId];
  const nodes = st.detail.nodes;
  const msgs = S.messages.filter((m) => m.runId === rootId || st.detail.children.some((c) => c.id === m.runId));
  const s = st.detail.run.stats;
  s.nodes = nodes.length;
  s.completed = nodes.filter((n) => n.status === 'completed').length;
  s.failed = nodes.filter((n) => n.status === 'failed').length;
  s.messages = msgs.length;
  s.llmCostUsd = +nodes.reduce((a, n) => a + n.llm.costUsd, 0).toFixed(4);
  S.summaries[rootId] = st.detail.run;
}

interface Ctx {
  rootId: string;
  childId: string | null;
  chaos: boolean;
  scenario: (typeof SCENARIOS)[number];
  version: 1 | 2;
  prNumber: number;
  repo: string;
  branch: string;
  incident: IncidentView;
}

/** Applies a node patch, emits node.updated with the run id that owns it (child run for "release/…"). */
function setNode(ctx: Ctx, nodeId: string, patch: Partial<NodeRunView>) {
  const st = S.runs[ctx.rootId];
  const idx = st.detail.nodes.findIndex((n) => n.nodeId === nodeId);
  const cur = st.detail.nodes[idx];
  const next: NodeRunView = { ...cur, ...patch };
  if (next.startedAt && next.endedAt) next.durationMs = Date.parse(next.endedAt) - Date.parse(next.startedAt);
  // keep history in sync for the current attempt
  if (patch.status && next.taskId) {
    const h = next.history.slice();
    const hi = h.findIndex((a) => a.taskId === next.taskId);
    const att = { taskId: next.taskId, iteration: next.iteration, attempt: next.attempt, status: next.status, startedAt: next.startedAt, endedAt: next.endedAt, error: next.error };
    if (hi >= 0) h[hi] = att;
    else h.push(att);
    next.history = h;
  }
  st.detail.nodes[idx] = next;
  recomputeStats(ctx.rootId);
  const isChild = nodeId.includes('/');
  const runId = isChild && ctx.childId ? ctx.childId : ctx.rootId;
  emit('node.updated', runId, { node: isChild ? { ...next, nodeId: nodeId.split('/').pop()! } : next });
}
const getNode = (ctx: Ctx, nodeId: string) => S.runs[ctx.rootId].detail.nodes.find((n) => n.nodeId === nodeId)!;

function progress(ctx: Ctx, nodeId: string, text: string) {
  const node = getNode(ctx, nodeId);
  node.progress = text;
  const isChild = nodeId.includes('/');
  emit('node.progress', isChild && ctx.childId ? ctx.childId : ctx.rootId, {
    nodeId: isChild ? nodeId.split('/').pop()! : nodeId,
    agentId: node.agentId,
    iteration: node.iteration,
    text,
  });
  if (node.agentId) {
    const a = S.agents[node.agentId];
    if (a.currentTask) {
      a.currentTask = { ...a.currentTask, progress: text };
      a.lastActivity = text;
      a.lastActivityAt = iso();
      emit('agent.updated', null, { agent: a });
    }
  }
}

function message(
  ctx: Ctx,
  from: string,
  to: string,
  type: MessageType,
  summaryText: string,
  opts: { nodeId?: string | null; data?: unknown; artifacts?: Envelope['artifacts']; status?: Envelope['status']; child?: boolean } = {},
): Envelope {
  const node = opts.nodeId ? getNode(ctx, opts.nodeId) : null;
  const m: Envelope = {
    id: rid('msg'),
    traceId: S.runs[ctx.rootId].detail.run.id.slice(4).padEnd(32, '0').slice(0, 32),
    spanId: hex(16),
    parentSpanId: null,
    workflowId: opts.child ? 'release' : 'autonomous-maintenance',
    runId: opts.child && ctx.childId ? ctx.childId : ctx.rootId,
    taskId: node?.taskId ?? null,
    nodeId: opts.nodeId ? opts.nodeId.split('/').pop()! : null,
    iteration: node?.iteration ?? S.runs[ctx.rootId].detail.run.iteration,
    from,
    to,
    type,
    content: { summary: summaryText, data: opts.data },
    artifacts: opts.artifacts ?? [],
    status: opts.status ?? 'queued',
    attempt: 1,
    inReplyTo: null,
    createdAt: iso(),
    deliveredAt: null,
    acknowledgedAt: null,
    error: null,
  };
  S.messages.push(m);
  if (node && !node.messageIds.includes(m.id)) node.messageIds = [...node.messageIds, m.id];
  emit('message.created', m.runId, { message: m });
  for (const id of [from, to]) {
    const a = S.agents[id];
    if (!a) continue;
    if (id === from) a.stats.messagesSent += 1;
    else a.stats.messagesReceived += 1;
  }
  return m;
}
function msgStatus(m: Envelope, status: Envelope['status']) {
  m.status = status;
  const at = iso();
  if (status === 'delivered') m.deliveredAt = at;
  if (status === 'acknowledged') {
    m.deliveredAt ??= at;
    m.acknowledgedAt = at;
  }
  emit('message.updated', m.runId, { messageId: m.id, status, at });
}

function agentBusy(ctx: Ctx, agentId: string, nodeId: string, skill: string, iteration: number) {
  const a = S.agents[agentId];
  a.status = 'busy';
  a.currentTask = { runId: ctx.rootId, nodeId, skill, iteration, startedAt: iso() };
  a.lastActivityAt = iso();
  a.lastActivity = `Inició ${skill}`;
  if (a.resources) a.resources = { ...a.resources, cpuPct: 35 + Math.round(Math.random() * 40) };
  emit('agent.updated', null, { agent: a });
}
function agentIdle(agentId: string, ok: boolean, text: string) {
  const a = S.agents[agentId];
  a.status = 'online';
  a.currentTask = null;
  if (ok) a.stats.tasksCompleted += 1;
  else a.stats.tasksFailed += 1;
  a.lastActivity = text;
  a.lastActivityAt = iso();
  if (a.resources) a.resources = { ...a.resources, cpuPct: 1 + Math.round(Math.random() * 3) };
  emit('agent.updated', null, { agent: a });
}

function llm(ctx: Ctx, nodeId: string, agentId: string, purpose: string, inTok: number, outTok: number, durationMs: number) {
  const cost = +(inTok * 0.000003 + outTok * 0.000015).toFixed(4);
  const node = getNode(ctx, nodeId);
  node.llm = {
    calls: node.llm.calls + 1,
    inputTokens: node.llm.inputTokens + inTok,
    outputTokens: node.llm.outputTokens + outTok,
    costUsd: +(node.llm.costUsd + cost).toFixed(4),
  };
  const a = S.agents[agentId];
  a.stats.llmCalls += 1;
  a.stats.llmCostUsd = +(a.stats.llmCostUsd + cost).toFixed(4);
  a.stats.llmInputTokens += inTok;
  a.stats.llmOutputTokens += outTok;
  emit('llm.call', nodeId.includes('/') && ctx.childId ? ctx.childId : ctx.rootId, {
    nodeId: nodeId.split('/').pop()!,
    agentId,
    model: 'claude-sonnet-4-6',
    purpose,
    inputTokens: inTok,
    outputTokens: outTok,
    costUsd: cost,
    durationMs,
    ok: true,
  });
}

function log(ctx: Ctx, level: 'info' | 'warn' | 'error' | 'debug', source: string, text: string, nodeId?: string) {
  emit('log', ctx.rootId, { level, source, message: text, nodeId });
}

async function startNode(ctx: Ctx, nodeId: string, input: unknown) {
  const node = getNode(ctx, nodeId);
  setNode(ctx, nodeId, { status: 'ready', input });
  await wait(250);
  setNode(ctx, nodeId, {
    status: 'running',
    taskId: rid('task'),
    startedAt: iso(),
    endedAt: null,
    durationMs: null,
    output: null,
    error: null,
    summary: null,
    progress: null,
    attempt: node.attempt,
  });
}
function completeNode(ctx: Ctx, nodeId: string, output: unknown, summaryText: string, status: NodeRunView['status'] = 'completed', error: string | null = null) {
  setNode(ctx, nodeId, { status, output, summary: summaryText, endedAt: iso(), progress: null, error });
}

/** Routing rule §5.3: N completes ⇒ message from N.agent ?? nexus to agent of each dependent agent node. */
function route(ctx: Ctx, from: string, nodeId: string, type: MessageType, summaryText: string, data: unknown) {
  const g = S.runs[ctx.rootId].detail.graph;
  const deps = g.edges.filter((e) => e.kind !== 'loop' && e.source === nodeId).map((e) => g.nodes.find((n) => n.id === e.target)!);
  for (const d of deps) {
    if (d?.kind !== 'agent' || !d.agentId) continue;
    message(ctx, from, d.agentId, type, summaryText, { nodeId: d.id, data, child: d.id.includes('/') });
  }
}

/** Dispatch: queued inbox → delivered, task.request nexus → agent, context injection, ack. */
async function dispatch(ctx: Ctx, nodeId: string, agentId: string, skill: string, input: unknown, ctxSeeds?: { components: string[]; files: string[] }) {
  await startNode(ctx, nodeId, input);
  const node = getNode(ctx, nodeId);
  const inbox = S.messages.filter((m) => m.to === agentId && m.status === 'queued' && (m.runId === ctx.rootId || m.runId === ctx.childId));
  for (const m of inbox) msgStatus(m, 'delivered');
  const req = message(ctx, 'nexus', agentId, 'task.request', `Despacho ${skill} · iter ${node.iteration}`, {
    nodeId,
    data: { skill, inbox: inbox.map((m) => m.id) },
    child: nodeId.includes('/'),
  });
  msgStatus(req, 'delivered');
  if (ctxSeeds) {
    const p = buildPacket(ctx.rootId, nodeId, agentId, node.iteration, skill, ctxSeeds.components, ctxSeeds.files);
    setNode(ctx, nodeId, { contextPacketId: p.id });
    emit('context.injected', nodeId.includes('/') && ctx.childId ? ctx.childId : ctx.rootId, {
      nodeId: nodeId.split('/').pop()!,
      agentId,
      packetId: p.id,
      iteration: node.iteration,
      stats: { nodes: p.stats.nodes, edges: p.stats.edges, similarIncidents: p.stats.similarIncidents, approxTokens: p.stats.approxTokens },
    });
  }
  agentBusy(ctx, agentId, nodeId, skill, node.iteration);
  await wait(500);
  msgStatus(req, 'acknowledged');
  for (const m of inbox) msgStatus(m, 'acknowledged');
}

async function finishAgent(ctx: Ctx, nodeId: string, agentId: string, output: unknown, summaryText: string, msgType?: MessageType) {
  completeNode(ctx, nodeId, output, summaryText);
  const res = message(ctx, agentId, 'nexus', 'task.result', summaryText, { nodeId, data: output, child: nodeId.includes('/') });
  msgStatus(res, 'delivered');
  agentIdle(agentId, true, summaryText);
  if (msgType) route(ctx, agentId, nodeId, msgType, summaryText, output);
  else route(ctx, agentId, nodeId, 'task.result', summaryText, output);
}

// ---------------------------------------------------------------------------------------------
// the scripted run
// ---------------------------------------------------------------------------------------------
function triageOutput(ctx: Ctx) {
  const sc = ctx.scenario;
  const comp = sc.id === 'b3-currency' ? 'currency' : 'pricing';
  const file = sc.id === 'b3-currency' ? 'src/currency.ts' : 'src/pricing.ts';
  const errName = sc.id === 'b2-quantity' ? 'RangeError' : 'TypeError';
  const errMsg =
    sc.id === 'b1-coupon'
      ? "Cannot read properties of undefined (reading 'percent')"
      : sc.id === 'b2-quantity'
        ? 'Invalid total: NaN'
        : "Cannot read properties of undefined (reading 'symbol')";
  const fn = sc.id === 'b1-coupon' ? 'applyCoupon' : sc.id === 'b2-quantity' ? 'computeTotals' : 'formatMoney';
  return {
    incidentId: ctx.incident.id,
    incidentKey: `incident:${ctx.incident.id}`,
    title: ctx.incident.title,
    signature: ctx.incident.signature,
    signatureText: `${errName.toLowerCase()}|${errMsg.toLowerCase().replace(/'[^']*'/g, '#')}|${file}#${fn}`,
    components: [comp, 'checkout-endpoint'],
    files: [file, 'api/checkout.ts'],
    repo: ctx.repo,
    baseUrl: 'https://nexus-demo-shop.vercel.app',
    request: sc.request,
    error: { name: errName, message: errMsg, stack: `${errName}: ${errMsg}\n    at ${fn} (/var/task/${file.replace('.ts', '.js')}:41:23)\n    at handler (/var/task/api/checkout.js:18:12)` },
    severity: 'high',
    occurredAt: ctx.incident.createdAt,
    commitSha: 'a41c9e2f0b7d3c5e8f1a2b3c4d5e6f7081920abc',
  };
}

function planFor(ctx: Ctx, version: number, recurring: boolean): AnalyzeOutput {
  const tri = triageOutput(ctx);
  const file = tri.files[0];
  const b1 = ctx.scenario.id === 'b1-coupon';
  return {
    plan: {
      version,
      title: b1 ? 'Ignorar cupones desconocidos en applyCoupon' : ctx.scenario.id === 'b2-quantity' ? 'Validar cantidades enteras 1–99 en el checkout' : 'Rechazar monedas no soportadas con HTTP 400',
      problem: `${tri.error.name}: ${tri.error.message} en ${file}.`,
      rootCause: b1
        ? 'applyCoupon accede a COUPONS[code].percent sin verificar que el cupón exista.'
        : ctx.scenario.id === 'b2-quantity'
          ? 'parseQuantity acepta decimales con coma y negativos, produciendo NaN en computeTotals.'
          : 'formatMoney asume que toda moneda existe en CURRENCIES.',
      confidence: version > 1 ? 0.93 : 0.81,
      recurrence: {
        isRecurring: recurring,
        relatedIncidentKeys: recurring ? S.brainNodes.filter((n) => n.type === 'Incident').map((n) => n.key) : [],
        pattern: recurring ? 'Entrada de usuario sin validar en el módulo pricing' : null,
        explanation: recurring ? 'Segundo incidente en component:pricing por entrada sin validar ⇒ solución estructural.' : 'Primer incidente con esta firma.',
      },
      strategy: recurring || version > 1 ? 'structural' : 'patch',
      filesInvolved: [file, 'api/checkout.ts'],
      steps:
        version > 1
          ? [
              'Validar el código del cupón contra COUPONS antes de leer sus propiedades.',
              'Devolver una advertencia "Cupón desconocido" en warnings[] y continuar sin descuento.',
              'Normalizar el código (trim + mayúsculas) antes de buscarlo.',
              'Cubrir con pruebas el cupón desconocido, vacío y en minúsculas.',
            ]
          : ['Agregar guarda para cupones inexistentes en applyCoupon.', 'Agregar advertencia en la respuesta.'],
      expectedChanges: [
        { file, change: b1 ? 'Guarda + advertencia para cupones desconocidos' : 'Validación de entrada' },
        { file: 'api/checkout.ts', change: 'Propagar warnings[] en la respuesta' },
      ],
      risks: ['Cambiar el contrato de warnings[] podría afectar la UI del checkout.'],
      acceptanceCriteria: [
        'POST /api/checkout con un cupón inexistente responde 200 con una advertencia.',
        'El total sin cupón válido es igual al subtotal.',
        'El descuento nunca supera el 50 %.',
      ],
      testHints: ['tests/pricing.test.ts: cupón NOEXISTE', 'cupón en minúsculas "promo10"'],
      revisionNotes:
        version > 1
          ? 'QA detectó que el parche no cubría códigos en minúsculas ni la propagación de warnings[]; el plan v2 normaliza el código y agrega la advertencia al contrato.'
          : null,
      knowledgeUsed: ['component:pricing', 'rule:unknown-coupons-ignored', 'rule:max-discount-50', ...(recurring ? ['pattern:unvalidated-input-pricing'] : [])],
    },
  };
}

function implementOutput(ctx: Ctx, iteration: number): ImplementOutput {
  const file = triageOutput(ctx).files[0];
  const minimal = ctx.chaos && iteration === 1;
  const sha = hex(40);
  return {
    repo: ctx.repo,
    branch: ctx.branch,
    baseBranch: 'main',
    prNumber: ctx.prNumber,
    prUrl: `https://github.com/${ctx.repo}/pull/${ctx.prNumber}`,
    headSha: sha,
    commits: [
      { sha: hex(40), message: `fix(pricing): ${minimal ? 'guarda mínima para cupón desconocido' : 'ignorar cupones desconocidos con advertencia'} [NEXUS iter ${iteration}]` },
    ],
    changedFiles: minimal ? [file] : [file, 'api/checkout.ts'],
    diffStat: minimal ? ` ${file} | 3 ++-\n 1 file changed, 2 insertions(+), 1 deletion(-)` : ` ${file}       | 14 ++++++++----\n api/checkout.ts      |  4 +++-\n 2 files changed, 13 insertions(+), 5 deletions(-)`,
    outOfScope: [],
    notes: minimal ? 'Simulacro de caos activo: parche mínimo en la iteración 1.' : 'Implementación completa del plan v2.',
    chaosApplied: minimal,
  };
}

function qaOutput(ctx: Ctx, iteration: number, headSha: string, pass: boolean): QAOutput {
  return {
    verdict: pass ? 'pass' : 'fail',
    repo: ctx.repo,
    prNumber: ctx.prNumber,
    headSha,
    approvalId: pass ? rid('apr') : null,
    summary: pass ? { total: 27, passed: 27, failed: 0, durationMs: 4120 } : { total: 26, passed: 23, failed: 3, durationMs: 3870 },
    failures: pass
      ? []
      : [
          {
            test: 'pricing › ignora cupones desconocidos en minúsculas',
            file: 'tests/nexus-regression.test.ts',
            line: 18,
            message: 'expected 200 to be 200 but warnings[] is empty',
            expected: '["Cupón desconocido: promo10"]',
            actual: '[]',
          },
          {
            test: 'checkout › propaga advertencias en la respuesta',
            file: 'tests/nexus-regression.test.ts',
            line: 31,
            message: 'warnings is undefined',
            expected: 'Array(1)',
            actual: 'undefined',
          },
          {
            test: 'pricing › el total sin cupón válido es igual al subtotal',
            file: 'tests/nexus-regression.test.ts',
            line: 44,
            message: 'expected 57000 to equal 60000',
            expected: '60000',
            actual: '57000',
          },
        ],
    criteria: [
      { criterion: 'POST /api/checkout con un cupón inexistente responde 200 con una advertencia.', met: pass, evidence: pass ? 'nexus-regression.test.ts:12 ✓' : 'warnings[] vacío' },
      { criterion: 'El total sin cupón válido es igual al subtotal.', met: pass, evidence: pass ? 'nexus-regression.test.ts:40 ✓' : '57000 ≠ 60000' },
      { criterion: 'El descuento nunca supera el 50 %.', met: true, evidence: 'pricing.test.ts:22 ✓' },
    ],
    testsAdded: [{ path: 'tests/nexus-regression.test.ts', cases: ['cupón NOEXISTE', 'cupón en minúsculas', 'propagación de warnings', 'total sin cupón'] }],
    logsExcerpt: pass
      ? ' ✓ tests/pricing.test.ts (9)\n ✓ tests/currency.test.ts (6)\n ✓ tests/nexus-regression.test.ts (4)\n Test Files  4 passed (4)\n      Tests  27 passed (27)'
      : ' ✓ tests/pricing.test.ts (9)\n ✓ tests/currency.test.ts (6)\n ❯ tests/nexus-regression.test.ts (4)\n   × ignora cupones desconocidos en minúsculas\n   × propaga advertencias en la respuesta\n   × el total sin cupón válido es igual al subtotal\n      Tests  3 failed | 23 passed (26)',
    suspectedCause: pass ? null : 'El parche solo evita el TypeError; no normaliza el código ni propaga warnings[].',
    recommendation: pass ? 'Aprobar: todos los criterios de aceptación se cumplen sobre el SHA final.' : 'Revisar el plan: normalizar el código del cupón y agregar warnings[] al contrato de respuesta.',
  };
}

async function runScenario(ctx: Ctx) {
  const root = S.runs[ctx.rootId];
  const tri = triageOutput(ctx);
  const recurring = S.brainNodes.some((n) => n.type === 'Incident' && n.status === 'active');

  // detection
  message(ctx, 'monitor', 'nexus', 'incident', ctx.incident.title, { data: { incidentId: ctx.incident.id, error: tri.error }, status: 'acknowledged' });
  updateRun(ctx.rootId, { status: 'running', startedAt: iso() });
  log(ctx, 'info', 'engine', `Run iniciado para ${ctx.incident.id} (${root.detail.run.workflowId}@${root.detail.run.workflowVersion})`);
  await wait(700);

  // triage
  await startNode(ctx, 'triage', { incident: { id: ctx.incident.id, title: ctx.incident.title } });
  await wait(900);
  completeNode(ctx, 'triage', tri, `Firma ${tri.signature} · componentes ${tri.components.join(', ')}`);
  await wait(300);

  // reproduce ‖ similar_incidents
  await Promise.all([
    (async () => {
      await startNode(ctx, 'reproduce', { baseUrl: tri.baseUrl, request: tri.request, expect: 'failure' });
      progress(ctx, 'reproduce', `Repitiendo ${tri.request.method} ${tri.request.path} contra producción…`);
      await wait(1600);
      completeNode(ctx, 'reproduce', { reproduced: true, status: 500, bodyExcerpt: `{"error":"${tri.error.name}","incidentId":"${ctx.incident.id}"}`, durationMs: 412 }, 'Reproducido: HTTP 500');
      route(ctx, 'nexus', 'reproduce', 'task.result', 'Error reproducido en producción (HTTP 500)', { reproduced: true });
    })(),
    (async () => {
      await startNode(ctx, 'similar_incidents', { signature: tri.signature, components: tri.components, text: tri.title });
      progress(ctx, 'similar_incidents', 'Consultando el Company Brain…');
      await wait(1100);
      const matches = S.brainNodes
        .filter((n) => n.type === 'Incident')
        .map((n) => ({ key: n.key, title: n.label, score: 0.82, reason: 'mismo componente', solutions: [], patterns: [] }));
      completeNode(ctx, 'similar_incidents', { matches, count: matches.length, recurring: matches.length > 0 }, matches.length ? `${matches.length} incidente(s) similar(es)` : 'Sin incidentes previos');
      route(ctx, 'nexus', 'similar_incidents', 'task.result', matches.length ? `${matches.length} incidentes similares` : 'Sin historial', { count: matches.length });
    })(),
  ]);

  let iteration = 1;
  let lastImpl: ImplementOutput | null = null;
  let qa = null as QAOutput | null;
  for (; iteration <= 3; iteration++) {
    // analyze (BLUE)
    await wait(400);
    await dispatch(ctx, 'analyze', 'blue', 'incident.analyze', { incident: { title: tri.title }, iteration, feedback: qa && qa.verdict === 'fail' ? { verdict: 'fail', failures: qa.failures.length } : null }, { components: tri.components, files: tri.files });
    const steps =
      iteration === 1
        ? ['Clonando repositorio (solo lectura)…', `Leyendo ${tri.files[0]} y el stack trace…`, 'Revisando contexto del Company Brain…', 'Generando plan con el LLM…']
        : ['Leyendo informe de QA (3 fallos)…', 'Comparando con el plan v1…', 'Revisando el plan con el LLM…'];
    for (const t of steps) {
      progress(ctx, 'analyze', t);
      await wait(1100);
    }
    llm(ctx, 'analyze', 'blue', iteration === 1 ? 'plan' : 'plan.revision', 6800 + iteration * 900, 1450, 14200);
    const plan = planFor(ctx, iteration, recurring);
    await finishAgent(ctx, 'analyze', 'blue', plan, `Plan v${iteration}: ${plan.plan.title} (${plan.plan.strategy})`, 'plan');
    await wait(400);

    // implement (RED)
    await dispatch(ctx, 'implement', 'red', 'code.implement', { plan: { title: plan.plan.title, version: iteration }, repo: ctx.repo, iteration, chaos: ctx.chaos && iteration === 1 }, { components: tri.components, files: plan.plan.filesInvolved });
    for (const t of [`Preparando rama ${ctx.branch}…`, 'Generando cambios con el LLM…', `git push --force-with-lease origin ${ctx.branch}`, iteration === 1 ? `Abriendo PR #${ctx.prNumber}…` : `Actualizando PR #${ctx.prNumber}…`]) {
      progress(ctx, 'implement', t);
      await wait(1000);
    }
    llm(ctx, 'implement', 'red', 'code.edits', 9100, 2600, 18300);
    lastImpl = implementOutput(ctx, iteration);
    await finishAgent(ctx, 'implement', 'red', lastImpl, `PR #${ctx.prNumber} @ ${lastImpl.headSha.slice(0, 7)} · ${lastImpl.changedFiles.length} archivo(s)`, 'changes');
    await wait(300);

    // qa ‖ scope_check (‖ security in v2)
    const pass = !(ctx.chaos && iteration === 1);
    const impl = lastImpl;
    const branches: Promise<void>[] = [
      (async () => {
        await dispatch(ctx, 'qa', 'yellow', 'qa.validate', { changes: { prNumber: ctx.prNumber, headSha: impl.headSha }, iteration }, { components: tri.components, files: impl.changedFiles });
        for (const t of [`Checkout del PR #${ctx.prNumber}…`, 'Ejecutando vitest (suite existente)…', 'Generando pruebas de regresión desde los criterios…', 'Ejecutando pruebas generadas…']) {
          progress(ctx, 'qa', t);
          await wait(1200);
        }
        llm(ctx, 'qa', 'yellow', 'tests.generate', 7400, 2100, 15800);
        qa = qaOutput(ctx, iteration, hex(40), pass);
        if (pass) {
          const approval: Approval = {
            id: qa.approvalId!,
            runId: ctx.rootId,
            nodeId: 'qa',
            approver: 'yellow',
            decision: 'approved',
            subject: { kind: 'pull_request', repo: ctx.repo, prNumber: ctx.prNumber, headSha: qa.headSha },
            evidence: { tests: qa.summary, statusCheck: 'nexus/qa=success' },
            createdAt: iso(),
          };
          S.approvals.push(approval);
          emit('approval.created', ctx.rootId, { approval });
          message(ctx, 'yellow', 'red', 'qa.approval', `QA aprobado para PR #${ctx.prNumber} @ ${qa.headSha.slice(0, 7)}`, {
            data: { approvalId: approval.id, headSha: qa.headSha },
            artifacts: [{ id: rid('art'), kind: 'test_report', name: 'nexus-regression', uri: `nexus://artifacts/${hex(8)}` }],
          });
        }
        completeNode(ctx, 'qa', qa, pass ? `QA aprobado · ${qa.summary.passed}/${qa.summary.total} tests` : `QA falló · ${qa.summary.failed} fallos`);
        const res = message(ctx, 'yellow', 'nexus', 'task.result', pass ? 'Veredicto: pass' : 'Veredicto: fail', { nodeId: 'qa', data: { verdict: qa.verdict } });
        msgStatus(res, 'delivered');
        agentIdle('yellow', true, pass ? `QA aprobado PR #${ctx.prNumber}` : `QA rechazó PR #${ctx.prNumber}`);
      })(),
      (async () => {
        await startNode(ctx, 'scope_check', { allowed: impl.changedFiles, changed: impl.changedFiles });
        await wait(800);
        completeNode(ctx, 'scope_check', { ok: true, checked: impl.changedFiles.length, outOfScope: [] }, `Alcance OK · ${impl.changedFiles.length} archivo(s)`);
      })(),
    ];
    if (ctx.version === 2) {
      branches.push(
        (async () => {
          await dispatch(ctx, 'security', 'violet', 'security.review', { prNumber: ctx.prNumber, headSha: impl.headSha }, { components: tri.components, files: impl.changedFiles });
          for (const t of [`Descargando diff del PR #${ctx.prNumber}…`, 'Revisando el diff con el LLM (Go)…']) {
            progress(ctx, 'security', t);
            await wait(1400);
          }
          llm(ctx, 'security', 'violet', 'security.review', 4200, 700, 9800);
          const out: SecurityReviewOutput = {
            verdict: 'pass',
            findings: [{ severity: 'low', file: impl.changedFiles[0], issue: 'El código de cupón se refleja en warnings[] sin sanitizar.', recommendation: 'Limitar longitud y caracteres del código.' }],
            summary: 'Sin vulnerabilidades bloqueantes.',
            reviewedFiles: impl.changedFiles,
            headSha: impl.headSha,
          };
          await finishAgent(ctx, 'security', 'violet', out, 'Seguridad: pass (1 hallazgo bajo)');
        })(),
      );
    }
    await Promise.all(branches);
    await wait(400);

    // decide
    await startNode(ctx, 'decide', null);
    await wait(500);
    completeNode(ctx, 'decide', { result: pass, value: pass }, pass ? 'Criterios cumplidos' : 'Criterios NO cumplidos');
    if (pass) break;

    // loop back-edge decide → analyze
    await wait(500);
    const next = iteration + 1;
    updateRun(ctx.rootId, { iteration: next });
    const region = ['analyze', 'implement', 'qa', 'scope_check', ...(ctx.version === 2 ? ['security'] : []), 'decide', 'release', 'release/authorize', 'release/merge', 'release/verify_deploy', 'learn'];
    for (const id of region) {
      const cur = getNode(ctx, id);
      setNode(ctx, id, { status: 'pending', iteration: next, attempt: 1, taskId: null, startedAt: null, endedAt: null, durationMs: null, output: null, summary: null, progress: null, error: null, contextPacketId: null, history: cur.history });
    }
    emit('loop.iteration', ctx.rootId, { loopId: 'qa_feedback', from: 'decide', to: 'analyze', iteration: next, maxIterations: 3, reason: 'QA falla → reanalizar', exhausted: false });
    message(ctx, 'yellow', 'blue', 'qa.report', `Informe QA: ${qa!.failures.length} fallos en PR #${ctx.prNumber}`, { nodeId: 'analyze', data: qa });
    log(ctx, 'warn', 'engine', `Loop qa_feedback: iteración ${next}/3 — QA falla → reanalizar`);
  }

  // release subworkflow
  await wait(400);
  const q = qa as unknown as QAOutput;
  await startNode(ctx, 'release', { repo: ctx.repo, prNumber: ctx.prNumber, headSha: q.headSha });
  const childId = rid('run');
  ctx.childId = childId;
  const child: RunSummary = {
    ...root.detail.run,
    id: childId,
    workflowId: 'release',
    workflowVersion: 1,
    workflowName: 'Release protegido',
    parentRunId: ctx.rootId,
    parentNodeId: 'release',
    status: 'running',
    outcome: null,
    iteration: 1,
    trigger: { kind: 'subworkflow' },
    createdAt: iso(),
    startedAt: iso(),
    endedAt: null,
    durationMs: null,
    stats: { nodes: 3, completed: 0, failed: 0, retries: 0, messages: 0, llmCostUsd: 0 },
  };
  S.summaries[childId] = child;
  root.detail.children.push(child);
  emit('run.created', childId, { run: child });
  await wait(300);

  // authorize (gate)
  await startNode(ctx, 'release/authorize', { repo: ctx.repo, prNumber: ctx.prNumber, headSha: q.headSha, requiredPermission: 'qa:approve', grantToSkill: 'code.merge' });
  progress(ctx, 'release/authorize', 'Verificando aprobación de QA ligada al SHA…');
  await wait(1200);
  emit('gate.evaluated', childId, { nodeId: 'authorize', gate: 'merge.authorize', allowed: true, reason: `Aprobación ${q.approvalId} de yellow (qa:approve) para PR #${ctx.prNumber} @ ${q.headSha.slice(0, 7)}` });
  completeNode(ctx, 'release/authorize', { allowed: true, approvalId: q.approvalId, token: '•••', expiresAt: iso(now() + 900_000), grantedTo: 'red' }, 'Merge autorizado · token de un solo uso emitido');
  route(ctx, 'nexus', 'release/authorize', 'merge.authorization', `Token de merge para PR #${ctx.prNumber} (expira en 15 min)`, { token: '•••', grantedTo: 'red' });

  // merge (RED)
  await wait(300);
  await dispatch(ctx, 'release/merge', 'red', 'code.merge', { repo: ctx.repo, prNumber: ctx.prNumber, headSha: q.headSha, mergeToken: '•••' });
  for (const t of ['Canjeando token de merge en NEXUS…', `Merge squash de PR #${ctx.prNumber} con sha=${q.headSha.slice(0, 7)}…`]) {
    progress(ctx, 'release/merge', t);
    await wait(1100);
  }
  const mergeSha = hex(40);
  const mergeOut: MergeOutput = { repo: ctx.repo, prNumber: ctx.prNumber, merged: true, mergeSha, mergedAt: iso() };
  await finishAgent(ctx, 'release/merge', 'red', mergeOut, `PR #${ctx.prNumber} mergeado → ${mergeSha.slice(0, 7)}`, 'merge.result');

  // verify deploy
  await wait(300);
  await startNode(ctx, 'release/verify_deploy', { baseUrl: tri.baseUrl, expectedSha: mergeSha, replay: tri.request });
  for (const t of [`Esperando que /api/version sirva ${mergeSha.slice(0, 7)}…`, 'Deploy detectado en producción', 'Repitiendo la petición del incidente…']) {
    progress(ctx, 'release/verify_deploy', t);
    await wait(1300);
  }
  const deployment = { verified: true, deployedSha: mergeSha, url: tri.baseUrl, waitedMs: 31800, replay: { status: 200, ok: true, bodyExcerpt: '{"subtotal":60000,"discount":0,"total":60000,"warnings":["Cupón desconocido: NOEXISTE"]}' } };
  completeNode(ctx, 'release/verify_deploy', deployment, 'Deploy verificado · replay HTTP 200');
  updateRun(childId, { status: 'completed', endedAt: iso(), durationMs: now() - Date.parse(child.startedAt!), outcome: null });
  completeNode(ctx, 'release', { mergeSha, deployment }, `Release completado · ${mergeSha.slice(0, 7)} en producción`);
  ctx.childId = null;
  route(ctx, 'nexus', 'release', 'deploy.result', `Deploy verificado: ${mergeSha.slice(0, 7)} en producción`, deployment);

  // learn (GREEN)
  await wait(400);
  await dispatch(ctx, 'learn', 'green', 'knowledge.update', { runId: ctx.rootId, outcome: 'resolved' }, { components: tri.components, files: [] });
  for (const t of ['Leyendo el registro completo de la ejecución…', 'Destilando lecciones con el LLM…', 'Proponiendo change set al Gatekeeper…']) {
    progress(ctx, 'learn', t);
    await wait(1200);
  }
  llm(ctx, 'learn', 'green', 'knowledge.distill', 11200, 1900, 16900);
  const cs = applyGreenChangeset(ctx, tri, lastImpl!, mergeSha, recurring);
  const learnOut: LearnOutput = {
    changesetId: cs.id,
    status: 'applied',
    attempts: 1,
    stats: { nodesCreated: cs.stats.nodesCreated, nodesUpdated: cs.stats.nodesUpdated, edgesCreated: cs.stats.edgesCreated },
    incidentKey: tri.incidentKey,
    patternKey: 'pattern:unvalidated-input-pricing',
    lessons: [
      'Las entradas del usuario en pricing deben validarse en el borde (cupones, cantidades).',
      'Un parche mínimo que solo evita la excepción no cumple las reglas de negocio: QA lo detectó.',
      'Los cupones desconocidos se ignoran con advertencia (rule:unknown-coupons-ignored).',
    ],
  };
  await finishAgent(ctx, 'learn', 'green', learnOut, `Change set ${cs.id.slice(0, 10)} aplicado · +${cs.stats.nodesCreated} nodos`, 'knowledge.update');
  const ku = S.messages.filter((m) => m.type === 'knowledge.update' && m.runId === ctx.rootId).pop();
  if (!ku) message(ctx, 'green', 'nexus', 'knowledge.update', `Change set aplicado: ${cs.summary}`, { data: { changesetId: cs.id }, artifacts: [{ id: rid('art'), kind: 'changeset', name: cs.id, uri: `nexus://changesets/${cs.id}` }] });

  // done
  await wait(300);
  const start = Date.parse(root.detail.run.startedAt ?? root.detail.run.createdAt);
  root.detail.output = { outcome: 'resolved', prUrl: lastImpl!.prUrl, mergeSha, changesetId: cs.id };
  updateRun(ctx.rootId, { status: 'completed', outcome: 'resolved', endedAt: iso(), durationMs: now() - start });
  ctx.incident.status = 'resolved';
  ctx.incident.updatedAt = iso();
  emit('incident.updated', null, { incident: ctx.incident });
  log(ctx, 'info', 'engine', `Run completado: resuelto en ${iteration} iteración(es)`);
}

function applyGreenChangeset(ctx: Ctx, tri: ReturnType<typeof triageOutput>, impl: ImplementOutput, mergeSha: string, recurring: boolean): ChangeSet {
  const csId = rid('cs');
  const ts = iso();
  const prov = { source: 'agent' as const, agentId: 'green', runId: ctx.rootId, evidence: [impl.prUrl, `incident:${ctx.incident.id}`] };
  const N = (type: KGNodeType, key: string, label: string, props: Record<string, unknown>) => kgNode(type, key, label, props, ts, csId, prov);
  const comp = byKey(`component:${tri.components[0]}`)!;
  const file = byKey(`file:${tri.files[0]}`)!;
  const created: KGNode[] = [];
  const inc = N('Incident', tri.incidentKey, ctx.incident.title, { signature: tri.signature, severity: 'high', error: `${tri.error.name}: ${tri.error.message}`, occurredAt: tri.occurredAt });
  const sol = N('Solution', `solution:${ctx.rootId}`, `Solución: ${impl.commits[0].message.split(':')[1]?.trim() ?? 'fix'}`, { prUrl: impl.prUrl, strategy: 'structural', iterations: S.runs[ctx.rootId].detail.run.iteration });
  const test = N('TestCase', 'testcase:tests/nexus-regression.test.ts#' + ctx.scenario.id, `regresión › ${ctx.scenario.title.split('·')[1]?.trim() ?? ctx.scenario.id}`, { file: 'tests/nexus-regression.test.ts' });
  const dep = N('Deployment', `deployment:${mergeSha}`, `Deploy ${mergeSha.slice(0, 7)}`, { sha: mergeSha, env: 'production', verified: true });
  created.push(inc, sol, test, dep);
  let pattern = byKey('pattern:unvalidated-input-pricing');
  let updated: KGNode | null = null;
  if (!pattern) {
    pattern = N('Pattern', 'pattern:unvalidated-input-pricing', 'Entrada de usuario sin validar en pricing', { occurrences: 1, recommendation: 'Validar en el borde y cubrir con pruebas de regresión.' });
    created.push(pattern);
  } else {
    const old = pattern;
    old.status = 'superseded';
    old.validTo = ts;
    updated = { ...old, version: old.version + 1, status: 'active', validFrom: ts, validTo: null, changesetId: csId, properties: { ...old.properties, occurrences: Number(old.properties.occurrences ?? 1) + 1 }, provenance: prov };
    S.brainNodes = S.brainNodes.concat(updated); // keep the superseded version for history
    pattern = updated;
  }
  const ki = N('KnownIssue', `knownissue:${ctx.scenario.id}`, ctx.scenario.title.split('·')[1]?.trim() ?? ctx.scenario.id, { status: 'resuelto', component: tri.components[0] });
  created.push(ki);
  S.brainNodes.push(...created);
  const E = (type: Parameters<typeof kgEdge>[0], a: KGNode, b: KGNode) => kgEdge(type, a, b, ts, csId, prov);
  const greenAgent = byKey('agent:green')!;
  const edges = [
    E('AFFECTS', inc, comp),
    E('AFFECTS', inc, file),
    E('RESOLVED_BY', inc, sol),
    E('INSTANCE_OF', inc, pattern),
    E('CAUSED_BY', inc, ki),
    E('MODIFIES', sol, file),
    E('VALIDATED_BY', sol, test),
    E('TESTS', test, file),
    E('DEPLOYED_AS', sol, dep),
    E('PRODUCED_BY', sol, greenAgent),
  ];
  if (recurring) {
    const prev = S.brainNodes.find((n) => n.type === 'Incident' && n.id !== inc.id);
    if (prev) edges.push(E('RECURRENCE_OF', inc, prev));
  }
  S.brainEdges.push(...edges);
  const cs: ChangeSet = {
    id: csId,
    seq: S.changesets.length + 1,
    author: 'green',
    runId: ctx.rootId,
    summary: `Incidente ${ctx.incident.id}: causa raíz, solución (PR #${ctx.prNumber}), prueba de regresión, despliegue ${mergeSha.slice(0, 7)} y patrón ${recurring ? 'actualizado' : 'nuevo'}.`,
    ops: [
      ...created.map((nd) => ({ op: 'upsert_node' as const, type: nd.type, key: nd.key, label: nd.label, properties: nd.properties })),
      ...(updated ? [{ op: 'upsert_node' as const, type: updated.type, key: updated.key, label: updated.label, properties: updated.properties, baseVersion: updated.version - 1 }] : []),
      ...edges.map((ed) => ({ op: 'add_edge' as const, type: ed.type, from: { id: ed.from }, to: { id: ed.to }, properties: {} })),
    ],
    status: 'applied',
    issues: [],
    stats: { nodesCreated: created.length, nodesUpdated: updated ? 1 : 0, edgesCreated: edges.length, retracted: 0, superseded: updated ? 1 : 0 },
    touchedNodeIds: [...created.map((x) => x.id), ...(updated ? [updated.id] : []), comp.id, file.id],
    touchedEdgeIds: edges.map((x) => x.id),
    provenance: prov,
    createdAt: ts,
  };
  S.changesets.unshift(cs);
  emit('brain.changeset', ctx.rootId, { changeset: cs });
  return cs;
}

// ---------------------------------------------------------------------------------------------
// run creation
// ---------------------------------------------------------------------------------------------
function createIncident(scenarioId: string): IncidentView {
  const sc = SCENARIOS.find((s) => s.id === scenarioId) ?? SCENARIOS[0];
  const id = `inc_${hex(10)}`;
  const inc: IncidentView = {
    id,
    title: sc.title.split('·')[1]?.trim() ?? sc.title,
    signature: `sig_${hex(12)}`,
    component: sc.id === 'b3-currency' ? 'currency' : 'pricing',
    status: 'processing',
    occurrences: 1,
    runId: null,
    report: {
      source: { app: 'nexus-demo-shop', service: 'web', environment: 'production', baseUrl: 'https://nexus-demo-shop.vercel.app', repo: 'juanccollazos/nexus-demo-shop' },
      occurredAt: iso(),
      error: { name: sc.id === 'b2-quantity' ? 'RangeError' : 'TypeError', message: sc.description },
      request: { method: sc.request.method, path: sc.request.path, body: sc.request.body },
      severity: 'high',
      tags: {},
    },
    createdAt: iso(),
    updatedAt: iso(),
  };
  S.incidents[id] = inc;
  emit('incident.created', null, { incident: inc });
  return inc;
}

function createRun(opts: { scenarioId: string; chaos: boolean; version: 1 | 2; manual?: boolean; runId?: string }): Ctx {
  const sc = SCENARIOS.find((s) => s.id === opts.scenarioId) ?? SCENARIOS[0];
  const incident = createIncident(sc.id);
  const runId = opts.runId ?? rid('run');
  incident.runId = runId;
  const graph = maintenanceGraph(opts.version);
  const run: RunSummary = {
    id: runId,
    workflowId: 'autonomous-maintenance',
    workflowVersion: opts.version,
    workflowName: 'Mantenimiento autónomo de software',
    parentRunId: null,
    parentNodeId: null,
    status: 'pending',
    outcome: null,
    iteration: 1,
    trigger: opts.manual ? { kind: 'manual' } : { kind: 'event', event: 'incident.created', incidentId: incident.id },
    title: incident.title,
    options: { chaos: opts.chaos },
    createdAt: iso(),
    startedAt: null,
    endedAt: null,
    durationMs: null,
    stats: { nodes: graph.nodes.length, completed: 0, failed: 0, retries: 0, messages: 0, llmCostUsd: 0 },
  };
  S.summaries[runId] = run;
  S.runs[runId] = {
    incident,
    detail: { run, inputs: { incident }, output: null, graph, nodes: graph.nodes.map(emptyNode), children: [] },
  };
  emit('run.created', runId, { run });
  // like the core: an incident-triggered run consumes the chaos switch, which resets WITHOUT an event
  if (!opts.manual && opts.chaos) S.settings.chaosNextIncident = false;
  S.prCounter += 1;
  return {
    rootId: runId,
    childId: null,
    chaos: opts.chaos,
    scenario: sc,
    version: opts.version,
    prNumber: S.prCounter,
    repo: 'juanccollazos/nexus-demo-shop',
    branch: `nexus/${runId}`,
    incident,
  };
}

// ---------------------------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------------------------
let initialized = false;
let historyReady: Promise<void> | null = null;

function init() {
  if (initialized) return historyReady!;
  initialized = true;
  const t0 = Date.now();
  for (const a of buildAgents(iso(t0 - 3600_000))) S.agents[a.id] = a;
  initBrain();
  // pre-generate one finished run (history) in virtual time, 40 minutes ago
  S.instant = true;
  S.clock = t0 - 40 * 60_000;
  const ctx = createRun({ scenarioId: 'b3-currency', chaos: false, version: 1, runId: 'run_7d1e0c9a4b2f8e31' });
  historyReady = runScenario(ctx).then(() => {
    S.instant = false;
    for (const a of Object.values(S.agents)) {
      a.status = 'online';
      a.currentTask = null;
    }
  });
  return historyReady;
}

/** Like GET /api/stream?after=<seq>: replays persisted events newer than `after`, then streams live ones. */
export function subscribe(l: Listener, after?: number) {
  if (after != null) for (const ev of S.events) if (ev.seq > after) l(ev);
  S.listeners.add(l);
  return () => S.listeners.delete(l);
}

export function startSimulation() {
  if (S.started) return;
  S.started = true;
  setTimeout(() => {
    const ctx = createRun({ scenarioId: 'b1-coupon', chaos: true, version: 1 });
    void runScenario(ctx);
  }, 2500);
  // agent heartbeats (resources jitter)
  setInterval(() => {
    for (const a of Object.values(S.agents)) {
      if (!a.resources) continue;
      a.resources = { ...a.resources, uptimeSec: a.resources.uptimeSec + 10, rssMb: Math.max(10, a.resources.rssMb + Math.round((Math.random() - 0.5) * 4)) };
      a.lastSeenAt = iso();
    }
  }, 10_000);
}

function notFound(): never {
  throw Object.assign(new Error('No encontrado (mock)'), { status: 404 });
}

/** The workflow builder needs the real core (ARQUITECTO + validation): the simulator only lists. */
function builderNeedsCore(): never {
  throw new ApiRequestError(501, 'MOCK', 'El Constructor necesita el core real: abre la UI sin ?mock=1 (pnpm dev)');
}

export async function mockRequest<T>(method: string, path: string, query: Record<string, unknown>, body: unknown): Promise<T> {
  await init();
  await new Promise((r) => setTimeout(r, 60 + Math.random() * 120));
  const parts = path.replace(/^\/api\//, '').split('/');
  const q = (k: string) => (query[k] == null ? undefined : String(query[k]));
  const R = (v: unknown) => clone(v) as T;
  const key = `${method} ${parts[0]}`;
  switch (key) {
    case 'GET health':
      return R({ ok: true, lastEventSeq: S.seq });
    case 'GET agents':
      return parts[1] ? R(S.agents[parts[1]] ?? notFound()) : R(Object.values(S.agents));
    case 'GET workflows': {
      if (!parts[1]) return R(WORKFLOW_SUMMARIES);
      const v = Number(q('version') ?? (parts[1] === 'release' ? 1 : 2));
      const graph = parts[1] === 'release' ? releaseGraph() : maintenanceGraph(v === 1 ? 1 : 2);
      const wf = WORKFLOW_SUMMARIES.find((w) => w.id === parts[1]) ?? notFound();
      const view: WorkflowView = {
        definition: { id: wf.id, version: graph.version, name: wf.name, description: wf.description, inputs: {}, nodes: [], loops: graph.loops, outputs: {} } as unknown as WorkflowView['definition'],
        hash: hex(64),
        graph,
      };
      return R(view);
    }
    case 'POST runs': {
      if (parts[1]) return R({ ok: true }); // POST /api/runs/:id/cancel
      const b = (body ?? {}) as { workflowId?: string; version?: number; options?: { chaos?: boolean }; inputs?: { scenarioId?: string } };
      const ctx = createRun({ scenarioId: b.inputs?.scenarioId ?? 'b1-coupon', chaos: !!b.options?.chaos, version: b.version === 1 ? 1 : 2, manual: true });
      void runScenario(ctx);
      return R({ runId: ctx.rootId });
    }
    case 'GET runs': {
      if (!parts[1]) {
        const list = Object.values(S.summaries).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        return R(list.slice(0, Number(q('limit') ?? 100)));
      }
      const st = S.runs[parts[1]];
      if (!st) notFound();
      const childIds = new Set(st.detail.children.map((c) => c.id));
      const inRun = (rid2: string | null) => rid2 === parts[1] || (rid2 != null && childIds.has(rid2));
      if (!parts[2]) return R(st.detail);
      if (parts[2] === 'events') return R(S.events.filter((e) => inRun(e.runId) && e.seq > Number(q('after') ?? 0)));
      if (parts[2] === 'messages') return R(S.messages.filter((m) => inRun(m.runId)));
      if (parts[2] === 'record') return R({ run: st.detail.run, inputs: st.detail.inputs, output: st.detail.output, tasks: [], messages: S.messages.filter((m) => inRun(m.runId)), approvals: [], contextPacketIds: [], changesetIds: [], children: [] });
      return notFound();
    }
    case 'GET messages': {
      let list = S.messages;
      if (q('runId')) list = list.filter((m) => m.runId === q('runId'));
      if (q('agentId')) list = list.filter((m) => m.from === q('agentId') || m.to === q('agentId'));
      return R(list.slice(-Number(q('limit') ?? 1000)));
    }
    case 'GET incidents':
      return R(Object.values(S.incidents));
    case 'GET approvals':
      return R(q('runId') ? S.approvals.filter((a) => a.runId === q('runId')) : S.approvals);
    case 'GET context-packets':
      return R(S.packets[parts[1]] ?? notFound());
    case 'GET brain': {
      const sub = parts[1];
      if (sub === 'graph') {
        const types = q('types')?.split(',').filter(Boolean);
        let nodes = S.brainNodes.filter((n) => n.status === 'active');
        if (types?.length) nodes = nodes.filter((n) => types.includes(n.type));
        const ids = new Set(nodes.map((n) => n.id));
        return R({ brainVersion: brainVersion(), nodes, edges: S.brainEdges.filter((e) => !e.validTo && ids.has(e.from) && ids.has(e.to)) });
      }
      if (sub === 'nodes') {
        const node = S.brainNodes.find((n) => n.id === parts[2] && n.status === 'active') ?? notFound();
        const versions = S.brainNodes.filter((n) => n.key === node.key).sort((a, b) => b.version - a.version);
        const nodeById = (id: string) => S.brainNodes.find((n) => n.id === id && n.status === 'active');
        return R({
          node,
          versions,
          outgoing: S.brainEdges.filter((e) => e.from === node.id).map((edge) => ({ edge, node: nodeById(edge.to)! })).filter((x) => x.node),
          incoming: S.brainEdges.filter((e) => e.to === node.id).map((edge) => ({ edge, node: nodeById(edge.from)! })).filter((x) => x.node),
          changesets: S.changesets.filter((c) => c.touchedNodeIds.includes(node.id)),
        });
      }
      if (sub === 'search') {
        const text = (q('q') ?? '').toLowerCase();
        const hits = S.brainNodes
          .filter((n) => n.status === 'active' && (n.label.toLowerCase().includes(text) || n.key.toLowerCase().includes(text) || JSON.stringify(n.properties).toLowerCase().includes(text)))
          .slice(0, 20)
          .map((node) => ({ node, score: node.label.toLowerCase().includes(text) ? 1 : 0.5, snippet: node.key }));
        return R(hits);
      }
      if (sub === 'stats') {
        const active = S.brainNodes.filter((n) => n.status === 'active');
        const byType: Record<string, number> = {};
        for (const n of active) byType[n.type] = (byType[n.type] ?? 0) + 1;
        return R({ brainVersion: brainVersion(), nodes: active.length, edges: S.brainEdges.length, byType, changesets: { applied: S.changesets.length, rejected: 0 }, lastChangeAt: S.changesets[0]?.createdAt ?? null });
      }
      if (sub === 'changesets') {
        if (parts[2]) return R(S.changesets.find((c) => c.id === parts[2]) ?? notFound());
        let list = S.changesets;
        if (q('runId')) list = list.filter((c) => c.runId === q('runId'));
        return R(list.slice(0, Number(q('limit') ?? 100)));
      }
      return notFound();
    }
    case 'GET workflow-drafts':
      return parts[1] ? builderNeedsCore() : R([]);
    case 'GET workflow-catalog': {
      const skills = Object.values(S.agents).flatMap((a) =>
        a.profile.capabilities.map((id) => ({
          id,
          name: a.card.skills.find((k) => k.id === id)?.name ?? id,
          description: a.card.skills.find((k) => k.id === id)?.description ?? a.profile.responsibility,
          agents: [{ id: a.id, displayName: a.profile.displayName, status: a.status }],
          online: a.status === 'online' || a.status === 'busy',
          input: null,
          output: null,
        })),
      );
      const connectors = ['incident.triage', 'http.replay', 'brain.similar_incidents', 'scope.check', 'deploy.verify'].map((id) => ({ id, description: id, input: null, output: null }));
      return R({ skills, connectors, gates: [{ id: 'merge.authorize', description: 'Gate de merge', input: null }], triggers: [], workflows: [], messageTypes: [], dslSchema: null, examples: [] });
    }
    case 'POST workflow-drafts':
    case 'PUT workflow-drafts':
    case 'POST workflows':
      return builderNeedsCore();
    case 'GET settings':
      return R(S.settings);
    case 'PUT settings':
      S.settings = { ...S.settings, ...(body as Partial<NexusSettings>) };
      return R(S.settings);
    case 'GET demo':
      return R(SCENARIOS);
    case 'POST demo': {
      const sid = (body as { scenarioId?: string })?.scenarioId ?? 'b1-coupon';
      const ctx = createRun({ scenarioId: sid, chaos: S.settings.chaosNextIncident, version: 2 });
      void runScenario(ctx);
      return R({ status: 500, body: { error: 'TypeError', incidentId: ctx.incident.id, reported: true } });
    }
    default:
      return notFound();
  }
}
