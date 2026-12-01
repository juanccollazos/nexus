/**
 * GREEN — knowledge.update handler.
 * RunRecord → deterministic change set (+ LLM enrichment) → Brain Gatekeeper, repairing from issues.
 */
import { z } from 'zod';
import { AgentError, clip, type HandlerContext, type HandlerResult } from '@nexus/agent-sdk';
import type { ChangeSet, ChangeSetInput, ChangeSetValidationIssue, ContextPacket, KGNode, RunRecord } from '@nexus/contracts';
import { LearnOutputSchema, type LearnOutput } from '@nexus/contracts/skills/maintenance';
import {
  buildChangeSet,
  existingPatternFor,
  extractFacts,
  flattenTasks,
  mergeLink,
  patternCandidates,
  referencedKeys,
  repairChangeSet,
  similarLinks,
  typeOfKey,
  type Enrichment,
  type IncidentPatternLinks,
  type KnownNode,
  type KnownNodes,
  type RunFacts,
} from './changeset.ts';

// ------------------------------------------------------------------------------------------ schemas
export const LearnInputSchema = z.looseObject({
  runId: z.string().min(1),
  incident: z
    .looseObject({
      incidentId: z.string().optional(),
      incidentKey: z.string().optional(),
      title: z.string().optional(),
      signature: z.string().nullable().optional(),
      signatureText: z.string().nullable().optional(),
      components: z.array(z.string()).nullable().optional(),
      files: z.array(z.string()).nullable().optional(),
      error: z.looseObject({ name: z.string().optional(), message: z.string().optional() }).nullable().optional(),
      severity: z.string().nullable().optional(),
      occurredAt: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  outcome: z.enum(['resolved', 'unresolved']).nullable().optional(),
});
export type LearnInput = z.infer<typeof LearnInputSchema>;

/** What the LLM returns to GREEN (local contract — not part of skills/maintenance.ts). */
export const EnrichmentSchema = z.object({
  rootCause: z.string(),
  solutionSummary: z.string(),
  pattern: z
    .object({
      reuseKey: z.string().nullable(),
      slug: z.string(),
      name: z.string(),
      description: z.string(),
    })
    .nullable(),
  lessons: z.array(z.string()).max(6),
  decision: z.object({ slug: z.string(), topic: z.string(), rationale: z.string() }).nullable(),
});

const MAX_SUBMISSIONS = 3; // 1 + 2 repairs

// ------------------------------------------------------------------------------------------ handler
export async function handleLearn(ctx: HandlerContext): Promise<HandlerResult> {
  const input = ctx.input as LearnInput;

  ctx.progress('Leyendo el registro completo de la ejecución…');
  let record: RunRecord | null = null;
  try {
    record = await ctx.nexus.getRunRecord(input.runId, ctx.signal);
  } catch (e) {
    const status = (e as { status?: number }).status ?? 0;
    if (ctx.signal.aborted) throw e;
    if (status === 0 || status >= 500) throw e; // transient: let NEXUS retry
    ctx.log(`run record unavailable (${(e as Error).message}); using the workflow input only`);
  }

  const facts = extractFacts(record, {
    runId: input.runId,
    incident: (input.incident ?? null) as never,
    outcome: input.outcome ?? 'unresolved',
  });
  if (!facts.incidentId) {
    const output: LearnOutput = {
      changesetId: null,
      status: 'skipped',
      attempts: 0,
      stats: { nodesCreated: 0, nodesUpdated: 0, edgesCreated: 0 },
      incidentKey: 'incident:unknown',
      patternKey: null,
      lessons: [],
    };
    return { output, summary: 'Sin incidente identificable: no se actualizó el Company Brain' };
  }

  // --- what already exists in the Brain (+ incident→pattern links of similar incidents)
  ctx.progress('Verificando nodos existentes en el Company Brain…');
  const known: KnownNodes = new Map();
  const links = similarLinks(facts);
  addPacket(known, ctx.context, links);
  let lookupComplete = false;
  try {
    const packet = await ctx.nexus.queryContext(
      { runId: ctx.run.runId || input.runId, nodeId: ctx.run.nodeId, seeds: referencedKeys(facts), purpose: 'knowledge.update: verificar nodos existentes' },
      ctx.signal,
    );
    addPacket(known, packet, links);
    lookupComplete = true;
  } catch (e) {
    if (ctx.signal.aborted) throw e;
    ctx.log(`context lookup failed (${(e as Error).message}); edges to unverified nodes will be repaired if rejected`);
  }
  // Exact lookups by key for everything the change set references but the packets did not contain.
  if (await lookupByKey(ctx, referencedKeys(facts), known)) lookupComplete = true;

  const existingPattern = existingPatternFor(facts, known, links);
  if (existingPattern) ctx.log(`deterministic pattern reuse: ${existingPattern.key} (v${existingPattern.version})`);

  // --- LLM enrichment (optional: degrade to the deterministic core on failure)
  let enrichment: Enrichment | null = null;
  try {
    ctx.progress('Sintetizando causa raíz, patrón y lecciones…');
    enrichment = await ctx.llm.generate({
      system: SYSTEM_PROMPT,
      prompt: buildPrompt(facts, known, ctx.context, record, existingPattern ?? null),
      schema: EnrichmentSchema,
      purpose: 'knowledge',
    });
  } catch (e) {
    if (ctx.signal.aborted || (e instanceof AgentError && e.code === 'CANCELLED')) throw e;
    ctx.log(`LLM enrichment failed (${(e as Error).message}); submitting the deterministic change set only`);
  }

  // --- build + submit with repair
  const built = buildChangeSet(facts, known, enrichment, lookupComplete, links);
  ctx.log(`change set built: ${built.input.ops.length} ops (incident ${built.incidentKey}, pattern ${built.patternKey ?? '—'})`);
  let cs: ChangeSetInput | null = built.input;
  let attempts = 0;
  let last: { ok: boolean; changeset: ChangeSet | null; issues: ChangeSetValidationIssue[] } | null = null;
  const repairNotes: string[] = [];

  while (cs && attempts < MAX_SUBMISSIONS) {
    attempts++;
    ctx.progress(`Enviando change set al Gatekeeper (intento ${attempts})…`);
    last = await submitChangeSet(ctx, cs);
    if (last.ok) break;
    ctx.log(`change set rejected (attempt ${attempts}): ${last.issues.map((i) => `${i.code}@${i.opIndex ?? '-'} ${i.message}`).join(' | ').slice(0, 1500)}`);
    if (attempts >= MAX_SUBMISSIONS) break;
    let rep = repairChangeSet(cs, last.issues, { ensureKeys: built.ensureKeys });
    if (rep.needsVersion.length) {
      // VERSION_CONFLICT: re-read the nodes (version + properties) and retry; occurrence counters are recomputed.
      const fresh = await lookupFresh(ctx, rep.needsVersion, known, input.runId);
      for (const [k, n] of fresh) known.set(k, n);
      rep = repairChangeSet(cs, last.issues, { ensureKeys: built.ensureKeys, fresh, occurrenceKeys: built.occurrenceKeys });
    }
    repairNotes.push(...rep.notes);
    if (rep.notes.length) ctx.log(`repair: ${rep.notes.join('; ')}`);
    if (!rep.input || JSON.stringify(rep.input) === JSON.stringify(cs)) {
      ctx.log('change set not repairable');
      break;
    }
    cs = rep.input;
  }

  const changeset = last?.changeset ?? null;
  const applied = !!last?.ok;
  const output: LearnOutput = {
    changesetId: changeset?.id ?? null,
    status: applied ? 'applied' : 'rejected',
    attempts,
    stats: {
      nodesCreated: changeset?.stats.nodesCreated ?? 0,
      nodesUpdated: changeset?.stats.nodesUpdated ?? 0,
      edgesCreated: changeset?.stats.edgesCreated ?? 0,
    },
    incidentKey: built.incidentKey,
    patternKey: built.patternKey,
    lessons: built.lessons,
  };
  const summary = applied
    ? `Brain actualizado: ${built.incidentKey} (${facts.outcome === 'resolved' ? 'resuelto' : 'no resuelto'}), +${output.stats.nodesCreated} nodos, ${output.stats.nodesUpdated} actualizados, +${output.stats.edgesCreated} relaciones${built.patternKey ? `, patrón ${built.patternKey}` : ''}`
    : `Change set rechazado por el Gatekeeper tras ${attempts} intento(s): ${(last?.issues ?? []).map((i) => i.code).join(', ') || 'sin detalle'}`;
  return {
    output,
    summary,
    artifacts: changeset
      ? [{ id: changeset.id, kind: 'changeset', name: `Change set ${changeset.id}`, uri: `nexus://changesets/${changeset.id}`, inline: { status: changeset.status, stats: changeset.stats } }]
      : [],
    logs: repairNotes.map((n) => `repair: ${n}`),
  };
}

// ------------------------------------------------------------------------------------------ Brain I/O
function toKnown(n: KGNode): KnownNode {
  return { id: n.id, type: n.type, key: n.key, version: n.version, label: n.label, status: n.status, properties: n.properties ?? {} };
}

/** Adds the packet's nodes to `known`; with `links`, also keeps each similar incident → patterns link (and its score). */
export function addPacket(known: KnownNodes, packet: ContextPacket | null | undefined, links?: IncidentPatternLinks) {
  if (!packet) return;
  const add = (n: KGNode | undefined | null) => {
    if (!n || !n.key) return;
    // Packets only carry current versions; keep the highest version seen.
    const cur = known.get(n.key);
    if (!cur || n.version >= cur.version) known.set(n.key, toKnown(n));
  };
  for (const n of packet.nodes ?? []) if (n.status !== 'superseded' || !known.has(n.key)) add(n);
  for (const s of packet.similarIncidents ?? []) {
    add(s.node);
    for (const x of s.solutions ?? []) add(x);
    for (const x of s.patterns ?? []) add(x);
    if (links && s.node?.key)
      mergeLink(links, {
        key: s.node.key,
        score: typeof s.score === 'number' ? s.score : 0,
        patternKeys: (s.patterns ?? []).filter((x) => x?.type === 'Pattern' && x.key).map((x) => x.key),
      });
  }
}

/**
 * GET /api/brain/nodes/by-key for referenced keys missing from `known`. Returns true when every lookup
 * answered (found or definitively absent), i.e. `known` is now complete for this change set.
 */
async function lookupByKey(ctx: HandlerContext, ref: { keys: string[]; files: string[]; components: string[] }, known: KnownNodes): Promise<boolean> {
  const keys = [...new Set([...ref.keys, ...ref.files.map((f) => `file:${f}`), ...ref.components.map((c) => `component:${c}`)])];
  let complete = true;
  for (const k of keys) {
    if (known.has(k)) continue;
    const type = typeOfKey(k);
    if (!type) continue;
    try {
      const detail = await ctx.nexus.getNodeByKey(type, k, ctx.signal);
      if (detail?.node && detail.node.status !== 'retracted') known.set(k, toKnown(detail.node));
    } catch (e) {
      if (ctx.signal.aborted) throw e;
      complete = false;
      ctx.log(`by-key lookup failed for ${k}: ${(e as Error).message}`);
      break;
    }
  }
  return complete;
}

/** Re-reads nodes (current version + properties): by id, else GET /api/brain/nodes/by-key, else a context query. */
export async function lookupFresh(
  ctx: Pick<HandlerContext, 'nexus' | 'signal' | 'run'>,
  keys: string[],
  known: KnownNodes,
  runId: string,
): Promise<Map<string, KnownNode>> {
  const fresh = new Map<string, KnownNode>();
  for (const k of keys) {
    const id = known.get(k)?.id;
    const type = typeOfKey(k);
    try {
      const detail = id ? await ctx.nexus.getNode(id, ctx.signal) : type ? await ctx.nexus.getNodeByKey(type, k, ctx.signal) : null;
      if (detail?.node) fresh.set(k, toKnown(detail.node));
    } catch {}
    if (!fresh.has(k) && id && type) {
      try {
        const detail = await ctx.nexus.getNodeByKey(type, k, ctx.signal);
        if (detail?.node) fresh.set(k, toKnown(detail.node));
      } catch {}
    }
  }
  const missing = keys.filter((k) => !fresh.has(k));
  if (missing.length) {
    try {
      const packet = await ctx.nexus.queryContext({ runId, nodeId: ctx.run.nodeId, seeds: { keys: missing }, purpose: 'knowledge.update: versiones actuales' }, ctx.signal);
      for (const n of packet.nodes ?? []) if (missing.includes(n.key)) fresh.set(n.key, toKnown(n));
    } catch {}
  }
  return fresh;
}

/**
 * POST /api/brain/changesets. Reads the body even on HTTP errors (core may answer 4xx with a ChangeSetResult
 * or an ApiError whose details carry the issues) — NexusClient.request throws away the body, hence local fetch.
 */
export async function submitChangeSet(
  ctx: Pick<HandlerContext, 'env' | 'signal'>,
  input: ChangeSetInput,
): Promise<{ ok: boolean; changeset: ChangeSet | null; issues: ChangeSetValidationIssue[] }> {
  let res: Response;
  try {
    res = await fetch(`${ctx.env.nexusUrl}/api/brain/changesets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ctx.env.agentToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(60_000)]),
    });
  } catch (e) {
    if (ctx.signal.aborted) throw new AgentError('CANCELLED', 'Task cancelled', { retryable: false });
    throw new AgentError('TOOL_FAILED', `NEXUS unreachable while submitting the change set: ${(e as Error).message}`, { retryable: true });
  }
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {}
  if (typeof body.ok === 'boolean') {
    const changeset = (body.changeset as ChangeSet | undefined) ?? null;
    const issues = (body.issues as ChangeSetValidationIssue[] | undefined) ?? changeset?.issues ?? [];
    return { ok: body.ok && res.ok, changeset, issues };
  }
  if (res.status === 401 || res.status === 403)
    throw new AgentError('PERMISSION_DENIED', `Gatekeeper refused GREEN (${res.status}): ${String(body.message ?? text).slice(0, 300)}`, { retryable: false });
  if (res.status >= 500 || res.status === 0)
    throw new AgentError('TOOL_FAILED', `NEXUS error ${res.status} submitting the change set: ${String(body.message ?? text).slice(0, 300)}`, { retryable: true });
  const details = body.details as unknown;
  const issues = Array.isArray(details)
    ? (details as ChangeSetValidationIssue[])
    : Array.isArray((details as { issues?: unknown })?.issues)
      ? ((details as { issues: ChangeSetValidationIssue[] }).issues)
      : [{ opIndex: null, code: 'SCHEMA' as const, message: String(body.message ?? text).slice(0, 500) }];
  const changeset = ((details as { changeset?: ChangeSet })?.changeset ?? null) as ChangeSet | null;
  return { ok: false, changeset, issues };
}

// ------------------------------------------------------------------------------------------ prompt
const SYSTEM_PROMPT = `Eres GREEN, el Knowledge Engineer de NEXUS (FunnelChat). Tu trabajo es destilar conocimiento
reutilizable de una ejecución de mantenimiento autónomo para el Company Brain (grafo de conocimiento).

Reglas:
- Basa todo SOLO en los hechos entregados (registro de ejecución, plan, resultados de QA, PR, despliegue). No inventes.
- rootCause: una o dos frases técnicas y precisas (archivo/función y por qué falla), en español.
- solutionSummary: qué se cambió y cómo protege contra el error (1–2 frases), en español.
- pattern: el patrón general del defecto, nombrado a nivel de componente/clase de defecto y nunca por el valor concreto
  ni por una función puntual (p. ej. "Entrada de usuario sin validar en el componente pricing", no "Cupón NOEXISTE en applyCoupon").
  Si se indica un PATRÓN DE INCIDENTES RELACIONADOS, el incidente se vincula a él automáticamente: pon su clave en reuseKey,
  o propone uno nuevo (reuseKey = null) SOLO si es una especialización más específica de ese patrón (se enlazará con RELATES_TO).
  Si no, y uno de los PATRONES EXISTENTES describe el mismo tipo de defecto, REUTILÍZALO poniendo su clave exacta en
  reuseKey (y copia su nombre). Si no, reuseKey = null y propone slug (kebab-case, ascii), name y description.
  Usa null solo si no hay ningún patrón identificable.
- lessons: 2–5 lecciones accionables y concretas para futuros incidentes (en español), incluyendo lo que enseñaron
  las iteraciones fallidas de QA si las hubo.
- decision: SOLO si la estrategia fue "structural": la decisión de arquitectura adoptada (slug kebab-case, topic corto y
  específico que no choque con las decisiones existentes salvo que realmente la reemplace, rationale). Si no, null.`;

export function buildPrompt(f: RunFacts, known: KnownNodes, context: ContextPacket | null, record: RunRecord | null, existingPattern: KnownNode | null = null): string {
  const patterns = patternCandidates(known).map((p) => ({
    key: p.key,
    name: p.properties.name ?? p.label,
    description: p.properties.description ?? '',
    occurrences: p.properties.occurrences ?? 1,
  }));
  const decisions = [...known.values()]
    .filter((n) => n.type === 'Decision' && n.status === 'active')
    .map((d) => ({ key: d.key, topic: d.properties.topic ?? d.label }));
  const qaHistory = record
    ? flattenTasks(record)
        .filter((t) => t.nodeId.split('/').pop() === 'qa' && t.status === 'completed')
        .map((t) => {
          const o = (t.output ?? {}) as Record<string, unknown>;
          return {
            iteration: t.iteration,
            verdict: o.verdict,
            suspectedCause: o.suspectedCause ?? null,
            recommendation: o.recommendation ?? null,
            failures: Array.isArray(o.failures) ? (o.failures as Array<Record<string, unknown>>).slice(0, 5).map((x) => `${x.test}: ${String(x.message ?? '').slice(0, 200)}`) : [],
          };
        })
    : [];
  const facts = {
    incidente: { key: f.incidentKey, titulo: f.title, error: `${f.errorName ?? ''}: ${f.errorMessage ?? ''}`, componentes: f.components, archivos: f.files, severidad: f.severity },
    resultado: f.outcome,
    iteraciones: f.iterations,
    plan: f.plan,
    pr: f.implement,
    qa: { veredictoFinal: f.qa?.verdict ?? null, pruebasAgregadas: f.qa?.testsAdded ?? [], historial: qaHistory },
    merge: f.merge,
    despliegue: f.deploy,
  };
  return clip(
    [
      '## HECHOS DE LA EJECUCIÓN',
      '```json',
      JSON.stringify(facts, null, 2),
      '```',
      ...(existingPattern
        ? [
            '## PATRÓN DE INCIDENTES RELACIONADOS (se reutiliza automáticamente)',
            JSON.stringify(
              { key: existingPattern.key, name: existingPattern.properties.name ?? existingPattern.label, description: existingPattern.properties.description ?? '', occurrences: existingPattern.properties.occurrences ?? 1 },
              null,
              2,
            ),
          ]
        : []),
      '## PATRONES EXISTENTES EN EL BRAIN',
      patterns.length ? JSON.stringify(patterns, null, 2) : '(ninguno)',
      '## DECISIONES ACTIVAS EN EL BRAIN',
      decisions.length ? JSON.stringify(decisions, null, 2) : '(ninguna)',
      '## CONTEXTO DEL COMPANY BRAIN',
      context?.digest ? clip(context.digest, 8000) : '(sin contexto)',
    ].join('\n'),
    60_000,
  );
}
