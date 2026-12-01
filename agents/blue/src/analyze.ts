/** BLUE — incident.analyze: read-only analysis → structured Plan. */
import { z } from 'zod';
import { AgentError, clip, packFiles, type HandlerContext, type HandlerResult } from '@nexus/agent-sdk';
import { PlanSchema, type Plan } from '@nexus/contracts/skills/maintenance';
import type { ContextPacket, Envelope } from '@nexus/contracts';
import { BLUE_SYSTEM, PLAN_FORMAT_NOTES } from './prompts.ts';

export const AnalyzeInputSchema = z.looseObject({
  incident: z.looseObject({
    incidentId: z.string(),
    incidentKey: z.string().nullish(),
    title: z.string().default('Incidente'),
    signature: z.string().nullish(),
    signatureText: z.string().nullish(),
    components: z.array(z.string()).nullish(),
    files: z.array(z.string()).nullish(),
    repo: z.string().nullish(),
    baseUrl: z.string().nullish(),
    request: z.unknown().optional(),
    error: z.looseObject({ name: z.string().nullish(), message: z.string().nullish(), stack: z.string().nullish() }).nullish(),
    severity: z.string().nullish(),
    occurredAt: z.string().nullish(),
    commitSha: z.string().nullish(),
  }),
  reproduction: z.unknown().optional(),
  similarIncidents: z.unknown().optional(),
  repo: z.string().nullish(),
  iteration: z.coerce.number().int().min(1).nullish(),
  feedback: z.unknown().optional(),
  previousPlan: z.unknown().optional(),
});
export type AnalyzeInput = z.infer<typeof AnalyzeInputSchema>;

/** Function names from a JS stack trace (repo frames only). */
export function parseStackFunctions(stack: string | null | undefined): Array<{ fn: string; file: string | null }> {
  if (!stack) return [];
  const out: Array<{ fn: string; file: string | null }> = [];
  for (const line of stack.split('\n')) {
    const m = line.match(/^\s*at\s+(?:async\s+)?([^\s(]+)\s+\((.+?):\d+:\d+\)\s*$/);
    if (!m) continue;
    const file = m[2]!;
    if (/node_modules|^node:|internal\//.test(file)) continue;
    let fn = m[1]!.replace(/^(?:Object|Module|exports|Function)\./, '');
    if (fn.includes('.')) fn = fn.split('.').pop()!;
    if (!/^[A-Za-z_$][\w$]*$/.test(fn) || ['<anonymous>', 'anonymous', 'default', 'handler', 'processTicksAndRejections'].includes(fn)) continue;
    const rel = file.replace(/^file:\/\//, '').replace(/^\/var\/task\//, '').replace(/^.*?\/(src|api|lib)\//, '$1/');
    if (!out.some((o) => o.fn === fn)) out.push({ fn, file: rel });
  }
  return out.slice(0, 8);
}

interface SimilarLine {
  key: string;
  title: string;
  score?: number;
  reason?: string;
  solutions: string[];
  patterns: string[];
  details?: string;
}

/** Merges similar incidents from the workflow input and the injected context packet. */
export function collectSimilar(similarInput: unknown, context: ContextPacket | null): SimilarLine[] {
  const out = new Map<string, SimilarLine>();
  const matches = (similarInput as { matches?: unknown[] } | null)?.matches;
  if (Array.isArray(matches)) {
    for (const m of matches as Array<Record<string, unknown>>) {
      const key = String(m.key ?? '');
      if (!key) continue;
      out.set(key, {
        key,
        title: String(m.title ?? key),
        score: typeof m.score === 'number' ? m.score : undefined,
        reason: m.reason ? String(m.reason) : undefined,
        solutions: Array.isArray(m.solutions) ? (m.solutions as Array<{ key?: string; label?: string }>).map((s) => `${s.key ?? ''} ${s.label ?? ''}`.trim()) : [],
        patterns: Array.isArray(m.patterns) ? (m.patterns as Array<{ key?: string; label?: string }>).map((s) => `${s.key ?? ''} ${s.label ?? ''}`.trim()) : [],
      });
    }
  }
  for (const s of context?.similarIncidents ?? []) {
    const key = s.node.key;
    const prev = out.get(key);
    const p = s.node.properties ?? {};
    const details = ['rootCause', 'status', 'components', 'signatureText', 'errorMessage']
      .filter((k) => p[k] != null && p[k] !== '')
      .map((k) => `${k}: ${typeof p[k] === 'string' ? p[k] : JSON.stringify(p[k])}`)
      .join('; ');
    out.set(key, {
      key,
      title: prev?.title ?? s.node.label,
      score: prev?.score ?? s.score,
      reason: prev?.reason ?? s.reason,
      solutions: prev?.solutions.length
        ? prev.solutions
        : s.solutions.map((n) => `${n.key} ${n.label}${n.properties?.strategy ? ` (${String(n.properties.strategy)})` : ''}`),
      patterns: prev?.patterns.length ? prev.patterns : s.patterns.map((n) => `${n.key} ${n.label}`),
      details,
    });
  }
  return [...out.values()];
}

/** QA reports addressed to BLUE (loop feedback input + inbox qa.report messages), newest last. */
export function collectQaFeedback(feedback: unknown, inbox: Envelope[]): unknown[] {
  const items: unknown[] = [];
  if (feedback && typeof feedback === 'object') items.push(feedback);
  for (const m of inbox) {
    if (m.type !== 'qa.report') continue;
    const data = m.content?.data;
    if (data && !items.some((i) => JSON.stringify(i) === JSON.stringify(data))) items.push(data);
  }
  return items;
}

function summarizeQa(report: unknown): string {
  const r = report as Record<string, unknown>;
  const pick = {
    verdict: r.verdict,
    headSha: r.headSha,
    summary: r.summary,
    failures: Array.isArray(r.failures) ? (r.failures as unknown[]).slice(0, 12) : r.failures,
    criteria: r.criteria,
    suspectedCause: r.suspectedCause,
    recommendation: r.recommendation,
    logsExcerpt: typeof r.logsExcerpt === 'string' ? clip(r.logsExcerpt, 2500) : undefined,
  };
  return clip(JSON.stringify(pick, null, 2), 12_000);
}

export async function handleAnalyze(ctx: HandlerContext): Promise<HandlerResult> {
  const input = ctx.input as AnalyzeInput;
  const inc = input.incident;
  const iteration = input.iteration ?? ctx.run.iteration ?? 1;
  const repoName = input.repo || inc.repo || ctx.env.demoRepo;
  if (!repoName) throw new AgentError('INVALID_INPUT', 'No repository in input (repo / incident.repo)', { retryable: false });

  // 1) Fresh read-only clone of main.
  ctx.progress('Clonando el repositorio (solo lectura)…');
  const repo = ctx.repo(repoName);
  await repo.clone();
  const sha = await repo.checkoutRemote('main');
  ctx.log(`main @ ${sha.slice(0, 8)}`);

  // 2) Collect relevant files: incident files, stack functions (grep), Brain File nodes.
  ctx.progress('Localizando el código implicado en el stack trace…');
  const wanted = new Set<string>();
  for (const f of inc.files ?? []) if (repo.exists(f)) wanted.add(f);
  const fns = parseStackFunctions(inc.error?.stack);
  for (const { fn } of fns) {
    const hits = await repo.grep(`(function\\s+${fn}\\b|\\b${fn}\\s*[=:]|\\b${fn}\\s*\\()`, { max: 40 });
    for (const h of hits) if (/\.(ts|js|mjs|cjs)$/.test(h.file) && !h.file.startsWith('tests/nexus/')) wanted.add(h.file);
  }
  for (const n of ctx.context?.nodes ?? []) {
    if (n.type === 'File' && n.key.startsWith('file:')) {
      const p = n.key.slice(5);
      if (!p.startsWith('tests/') && repo.exists(p)) wanted.add(p);
    }
  }
  const allFiles = await repo.listFiles();
  const ordered = [...wanted].sort((a, b) => score(b, inc.files ?? []) - score(a, inc.files ?? [])).slice(0, 10);
  const files = ordered.map((p) => ({ path: p, content: repo.readFile(p) ?? '' }));
  ctx.log(`files for analysis: ${ordered.join(', ') || '(none)'}`);

  // 3) Knowledge: similar incidents + Brain digest; QA feedback on later iterations.
  const similar = collectSimilar(input.similarIncidents, ctx.context);
  const qaReports = iteration > 1 ? collectQaFeedback(input.feedback, ctx.inbox) : [];
  const knownKeys = new Set<string>([...similar.map((s) => s.key), ...(ctx.context?.nodes ?? []).map((n) => n.key)]);

  const sections: string[] = [];
  sections.push(`# Iteración ${iteration}\nGenera el plan con version = ${iteration}.`);
  sections.push(
    `# Incidente ${inc.incidentId}\n` +
      [
        `Título: ${inc.title}`,
        inc.severity && `Severidad: ${inc.severity}`,
        inc.occurredAt && `Ocurrió: ${inc.occurredAt}`,
        `Componentes: ${(inc.components ?? []).join(', ') || 'desconocido'}`,
        `Archivos del stack: ${(inc.files ?? []).join(', ') || '—'}`,
        inc.signatureText && `Firma: ${inc.signatureText} (${inc.signature ?? ''})`,
        `Error: ${inc.error?.name ?? 'Error'}: ${inc.error?.message ?? ''}`,
        inc.request ? `Petición que falló: ${clip(JSON.stringify(inc.request), 1500)}` : null,
        inc.commitSha && `Commit desplegado: ${inc.commitSha}`,
      ]
        .filter(Boolean)
        .join('\n') +
      (inc.error?.stack ? `\n\nStack trace:\n\`\`\`\n${clip(inc.error.stack, 3000)}\n\`\`\`` : ''),
  );
  if (input.reproduction) sections.push(`# Reproducción en producción\n${clip(JSON.stringify(input.reproduction, null, 2), 2000)}`);
  sections.push(
    similar.length
      ? `# Incidentes similares del historial (${similar.length})\n` +
          similar
            .map(
              (s) =>
                `- ${s.key} — ${s.title}${s.score != null ? ` (score ${s.score.toFixed(2)})` : ''}${s.reason ? ` [${s.reason}]` : ''}` +
                (s.details ? `\n  ${clip(s.details, 600)}` : '') +
                (s.solutions.length ? `\n  Soluciones: ${s.solutions.join('; ')}` : '') +
                (s.patterns.length ? `\n  Patrones: ${s.patterns.join('; ')}` : ''),
            )
            .join('\n')
      : '# Incidentes similares del historial\nNinguno: no hay incidentes previos relacionados en el Company Brain.',
  );
  if (ctx.context?.digest) sections.push(`# Conocimiento del Company Brain (contexto inyectado por NEXUS)\n${clip(ctx.context.digest, 14_000)}`);
  sections.push(`# Archivos del repositorio ${repoName}\n${clip(allFiles.filter((f) => !f.startsWith('public/')).join('\n'), 4000)}`);
  sections.push(`# Código relevante\n${packFiles(files, 48_000)}`);
  if (iteration > 1) {
    if (input.previousPlan) sections.push(`# Plan anterior (versión ${iteration - 1})\n${clip(JSON.stringify(input.previousPlan, null, 2), 10_000)}`);
    sections.push(
      qaReports.length
        ? `# Informe de QA de la iteración anterior (YELLOW)\nLa implementación del plan anterior NO pasó QA. Revisa el plan para resolver estos fallos.\n${qaReports.map(summarizeQa).join('\n\n')}`
        : '# Informe de QA\nLa iteración anterior no cumplió los criterios (sin informe detallado). Revisa el plan con más rigor.',
    );
  }
  sections.push(PLAN_FORMAT_NOTES);

  ctx.progress(iteration > 1 ? `Revisando el plan con el informe de QA (iteración ${iteration})…` : 'Analizando la causa raíz y el historial…');
  const plan = await ctx.llm.generate({ system: BLUE_SYSTEM, prompt: sections.join('\n\n'), schema: PlanSchema, purpose: iteration > 1 ? 'plan-revision' : 'plan' });

  const final = normalizePlan(plan, { iteration, similarKeys: similar.map((s) => s.key), knownKeys });
  const summary = `Plan v${final.version} (${final.strategy === 'structural' ? 'estructural' : 'parche'}${final.recurrence.isRecurring ? ', recurrente' : ''}): ${final.title}`;
  return {
    output: { plan: final },
    summary,
    artifacts: [
      {
        id: `plan-${ctx.run.runId}-v${final.version}`,
        kind: 'plan',
        name: `Plan v${final.version}`,
        uri: `nexus://artifacts/plan-${ctx.run.runId}-v${final.version}`,
        mediaType: 'application/json',
      },
    ],
  };
}

function score(file: string, incidentFiles: string[]) {
  if (incidentFiles.includes(file)) return 3;
  if (file.startsWith('src/')) return 2;
  if (file.startsWith('api/')) return 1;
  return 0;
}

/** Enforces invariants the LLM may miss (version, revision notes, related keys, path hygiene). */
export function normalizePlan(plan: Plan, o: { iteration: number; similarKeys: string[]; knownKeys: Set<string> }): Plan {
  const clean = (p: string) => p.trim().replace(/^\.\//, '').replace(/^\/+/, '');
  const p: Plan = structuredClone(plan);
  p.version = o.iteration;
  p.filesInvolved = [...new Set(p.filesInvolved.map(clean).filter((f) => f && !f.startsWith('.github/') && !f.startsWith('.git/')))];
  p.expectedChanges = p.expectedChanges.map((c) => ({ ...c, file: clean(c.file) }));
  for (const c of p.expectedChanges) if (!p.filesInvolved.includes(c.file) && !c.file.startsWith('tests/')) p.filesInvolved.push(c.file);
  if (o.iteration === 1) p.revisionNotes = null;
  else if (!p.revisionNotes) p.revisionNotes = 'Plan revisado tras el informe de QA de la iteración anterior.';
  const related = p.recurrence.relatedIncidentKeys.filter((k) => o.similarKeys.includes(k) || o.knownKeys.has(k));
  if (p.recurrence.isRecurring && related.length === 0 && o.similarKeys.length) related.push(...o.similarKeys.slice(0, 3));
  p.recurrence.relatedIncidentKeys = [...new Set(related)];
  if (p.recurrence.relatedIncidentKeys.length && !p.recurrence.isRecurring) p.recurrence.isRecurring = true;
  p.confidence = Math.min(1, Math.max(0, p.confidence));
  p.knowledgeUsed = [...new Set(p.knowledgeUsed.map((k) => k.trim()).filter(Boolean))];
  return p;
}
