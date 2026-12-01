/** RED — code.implement: apply the plan on branch nexus/<runId>, commit, push, open/update the PR. */
import { z } from 'zod';
import { AgentError, clip, normalizeRepoPath, packFiles, type HandlerContext, type HandlerResult } from '@nexus/agent-sdk';
import { type ImplementOutput, type Plan } from '@nexus/contracts/skills/maintenance';
import { CHAOS_INSTRUCTION, RED_SYSTEM } from './prompts.ts';
import { checkEditPath, codeEditsSchemaFor } from './validate.ts';

const LoosePlan = z.looseObject({
  version: z.number().int().default(1),
  title: z.string(),
  problem: z.string().default(''),
  rootCause: z.string().default(''),
  strategy: z.string().default('patch'),
  filesInvolved: z.array(z.string()).default([]),
  steps: z.array(z.string()).default([]),
  expectedChanges: z.array(z.object({ file: z.string(), change: z.string() })).default([]),
  acceptanceCriteria: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  revisionNotes: z.string().nullish(),
  recurrence: z.looseObject({ isRecurring: z.boolean().default(false), relatedIncidentKeys: z.array(z.string()).default([]), explanation: z.string().default('') }).nullish(),
});

export type ImplementPlan = z.infer<typeof LoosePlan>;

export const ImplementInputSchema = z.looseObject({
  plan: LoosePlan,
  repo: z.string().min(3),
  incidentId: z.string().nullish(),
  iteration: z.coerce.number().int().min(1).nullish(),
  chaos: z.boolean().nullish(),
});
export type ImplementInput = z.infer<typeof ImplementInputSchema>;

export const BASE_BRANCH = 'main';

export function prTitle(plan: Pick<Plan, 'title'>) {
  return `[NEXUS] ${plan.title}`.slice(0, 250);
}

export function prBody(o: { plan: ImplementPlan; incidentId: string | null | undefined; runId: string; iteration: number; chaos: boolean; uiBase: string }) {
  const p = o.plan;
  const lines = [
    `> Pull Request generado por **NEXUS** (agente RED) — mantenimiento autónomo.`,
    '',
    `## Incidente`,
    `${o.incidentId ? `\`${o.incidentId}\` — ` : ''}${p.problem || p.title}`,
    '',
    `## Causa raíz`,
    p.rootCause || '—',
    '',
    `## Estrategia: ${p.strategy === 'structural' ? 'estructural' : 'parche'}`,
    p.recurrence?.isRecurring
      ? `Incidente recurrente (${p.recurrence.relatedIncidentKeys.join(', ') || 'historial'}). ${p.recurrence.explanation}`
      : 'Sin recurrencia conocida.',
    '',
    `## Pasos del plan (v${p.version})`,
    ...p.steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    `## Criterios de aceptación`,
    ...p.acceptanceCriteria.map((c) => `- [ ] ${c}`),
    ...(p.revisionNotes ? ['', `## Revisión del plan`, p.revisionNotes] : []),
    ...(o.chaos ? ['', '> ⚠️ **Simulacro de caos** activo en esta iteración: parche literal mínimo (se espera que QA lo rechace).'] : []),
    '',
    `## Ejecución NEXUS`,
    `Run: ${o.uiBase}/runs/${o.runId} · iteración ${o.iteration}`,
  ];
  return lines.join('\n');
}

const clean = (p: string) => p.trim().replace(/^\.\//, '').replace(/^\/+/, '');

/** Plan paths RED may touch (filesInvolved ∪ expectedChanges), normalized; invalid ones are ignored. */
export function planPaths(plan: Pick<ImplementPlan, 'filesInvolved' | 'expectedChanges'>): string[] {
  const out = new Set<string>();
  for (const f of [...plan.filesInvolved, ...plan.expectedChanges.map((c) => c.file)]) {
    const n = normalizeRepoPath(f);
    if (n.ok) out.add(n.path);
  }
  return [...out];
}

export async function handleImplement(ctx: HandlerContext): Promise<HandlerResult> {
  const input = ctx.input as ImplementInput;
  const plan = input.plan;
  const iteration = input.iteration ?? ctx.run.iteration;
  const chaos = input.chaos === true;
  const runId = ctx.run.runId;
  const branch = `nexus/${runId}`;

  ctx.progress('Clonando el repositorio con credenciales de escritura…');
  const repo = ctx.repo(input.repo);
  await repo.clone({ auth: true });
  const { created } = await repo.checkoutBranch(branch, BASE_BRANCH);
  ctx.log(created ? `branch ${branch} created from origin/${BASE_BRANCH}` : `branch ${branch} reused (iteration ${iteration})`);

  // Files to read: plan files + expected changes; plus QA tests already in the branch (read-only context).
  const planFiles = planPaths(plan);
  const current = planFiles.map((p) => ({ path: p, content: repo.readFile(p) }));
  const qaTests = (await repo.listFiles('tests/nexus')).slice(0, 4).map((p) => ({ path: p, content: repo.readFile(p) ?? '' }));
  const existingTests = (await repo.listFiles('tests'))
    .filter((t) => !t.startsWith('tests/nexus/') && planFiles.some((f) => t.includes(f.split('/').pop()!.replace(/\.(ts|js)$/, ''))))
    .slice(0, 3)
    .map((p) => ({ path: p, content: repo.readFile(p) ?? '' }));

  const sections = [
    `# Plan v${plan.version} — ${plan.title}\n\`\`\`json\n${clip(JSON.stringify(plan, null, 2), 14_000)}\n\`\`\``,
    `# Archivos del plan (contenido actual en la rama ${branch})\n` +
      packFiles(
        current.map((f) => ({ path: f.path, content: f.content ?? '(archivo nuevo: no existe todavía)' })),
        45_000,
      ),
  ];
  if (existingTests.length) sections.push(`# Pruebas existentes relacionadas (solo lectura)\n${packFiles(existingTests, 10_000)}`);
  if (qaTests.length)
    sections.push(
      `# Pruebas de regresión de QA ya presentes en la rama (NO las modifiques; tu código debe hacerlas pasar)\n${packFiles(qaTests, 12_000)}`,
    );
  if (ctx.context?.digest) sections.push(`# Contexto del Company Brain\n${clip(ctx.context.digest, 8000)}`);
  if (iteration > 1)
    sections.push(
      `# Iteración ${iteration}\nLa rama ya contiene tu intento anterior (y las pruebas de QA). El plan fue revisado tras el fallo de QA${plan.revisionNotes ? `: ${plan.revisionNotes}` : ''}. Aplica el plan revisado sobre el contenido actual.`,
    );
  if (chaos) sections.push(`# Instrucción especial\n${CHAOS_INSTRUCTION}.`);
  sections.push('Devuelve las ediciones (contenido completo por archivo), el mensaje de commit, outOfScope y notes.');

  ctx.progress(chaos ? 'Generando el parche (simulacro de caos)…' : `Implementando el plan v${plan.version}…`);
  // Edit policy as a schema refinement: path/elision/shrink/syntax violations trigger the SDK repair attempt.
  const allowed = new Set(planFiles);
  const edits = await ctx.llm.generate({
    system: RED_SYSTEM,
    prompt: sections.join('\n\n'),
    schema: codeEditsSchemaFor({ planFiles, readCurrent: (p) => repo.readFile(p) }),
    purpose: chaos ? 'edits-chaos' : 'edits',
  });

  // Apply through RepoTool guards (writablePaths, .git/.github, permissions).
  ctx.progress(`Aplicando ${edits.edits.length} edición(es)…`);
  const written: string[] = [];
  for (const e of edits.edits) {
    const pc = checkEditPath(e.path, allowed);
    if (!pc.ok) throw new AgentError('INVALID_OUTPUT', pc.error, { retryable: true }); // unreachable: validated above
    if (pc.skip) {
      ctx.log(`skipping edit to ${pc.path}: ${pc.skip}`);
      continue;
    }
    const p = pc.path;
    if (repo.readFile(p) === e.content) continue;
    written.push(repo.writeFile(p, e.content.endsWith('\n') ? e.content : e.content + '\n'));
  }

  const commitMessage = `${edits.commitMessage.trim() || `fix: ${plan.title}`}\n\nPlan v${plan.version} · NEXUS run ${runId} · iteración ${iteration}${chaos ? ' · simulacro de caos' : ''}`;
  const sha = written.length ? await repo.commit(commitMessage, written, 'RED') : null;
  if (!sha) {
    const ahead = await repo.log_(`origin/${BASE_BRANCH}..HEAD`);
    if (!ahead.length) throw new AgentError('TOOL_FAILED', 'El LLM no produjo cambios sobre main; no hay nada que proponer', { retryable: true });
    ctx.log('no new changes in this iteration; keeping the existing branch head');
  }

  ctx.progress(`Publicando la rama ${branch}…`);
  const headSha = sha ? await repo.push(branch) : await repo.headSha();

  ctx.progress('Abriendo/actualizando el Pull Request…');
  const title = prTitle(plan);
  const body = prBody({ plan, incidentId: input.incidentId, runId, iteration, chaos, uiBase: ctx.env.uiBaseUrl });
  let pr = await repo.findOpenPr(branch);
  if (pr) pr = await repo.updatePr(pr.number, { title, body });
  else pr = await repo.createPr({ title, body, head: branch, base: BASE_BRANCH });

  const range = `origin/${BASE_BRANCH}...HEAD`;
  const changedFiles = await repo.diffNames(range);
  const output: ImplementOutput = {
    repo: input.repo,
    branch,
    baseBranch: BASE_BRANCH,
    prNumber: pr.number,
    prUrl: pr.html_url,
    headSha,
    commits: await repo.log_(`origin/${BASE_BRANCH}..HEAD`),
    changedFiles,
    diffStat: await repo.diffStat(range),
    outOfScope: edits.outOfScope.map((o) => ({ file: clean(o.file), justification: o.justification })).filter((o) => changedFiles.includes(o.file)),
    notes: edits.notes,
    chaosApplied: chaos,
  };
  return {
    output,
    summary: `PR #${pr.number} ${created ? 'abierto' : 'actualizado'}: ${written.length} archivo(s) en ${branch} @ ${headSha.slice(0, 8)}${chaos ? ' (simulacro de caos)' : ''}`,
    artifacts: [
      { id: `pr-${pr.number}`, kind: 'pull_request', name: title, uri: pr.html_url, sha: headSha },
      ...(sha ? [{ id: `commit-${sha.slice(0, 12)}`, kind: 'commit', name: edits.commitMessage.split('\n')[0]!, uri: `${pr.html_url}/commits/${sha}`, sha }] : []),
    ],
  };
}
