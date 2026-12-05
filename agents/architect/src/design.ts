/** ARQUITECTO — skill workflow.design: one structured LLM call (no tools) that writes or modifies a workflow YAML. */
import type { HandlerContext, HandlerResult } from '@nexus/agent-sdk';
import {
  WorkflowDesignInputSchema,
  WorkflowDesignOutputSchema,
  type ValidationIssue,
  type WorkflowCatalog,
  type WorkflowDesignInput,
  type WorkflowDesignOutput,
} from '@nexus/contracts';
import { ARCHITECT_SYSTEM } from './prompts.ts';

export { WorkflowDesignInputSchema as DesignInputSchema, WorkflowDesignOutputSchema as DesignOutputSchema };

/** Below MAX_PROMPT_CHARS (100k) of the SDK: room for the system prompt and the JSON schema. */
export const PROMPT_BUDGET = 85_000;

export async function handleDesign(ctx: HandlerContext): Promise<HandlerResult> {
  const input = WorkflowDesignInputSchema.parse(ctx.input);
  const issues = feedbackIssues(input.feedback);
  ctx.progress(
    input.iteration > 1
      ? `Corrigiendo ${issues.filter((i) => i.severity === 'error').length} error(es) de validación (intento ${input.iteration})`
      : input.mode === 'modify'
        ? `Modificando ${input.targetId ?? 'el workflow'}…`
        : 'Diseñando un workflow nuevo…',
  );
  const { prompt, dropped } = buildDesignPrompt(input);
  if (dropped.length) ctx.log(`prompt recortado: ${dropped.join(', ')}`);
  const raw = await ctx.llm.generate({
    system: ARCHITECT_SYSTEM,
    prompt,
    schema: WorkflowDesignOutputSchema,
    purpose: input.iteration > 1 ? 'workflow-fix' : 'workflow',
  });
  const design = normalizeDesign(raw);
  const nodes = (design.yaml.match(/^\s*-\s+id:/gm) ?? []).length;
  return {
    output: design,
    summary: `${design.summary.slice(0, 160)}${nodes ? ` (${nodes} nodos)` : ''}`,
  };
}

/** Strips code fences and trims; dedupes missing capabilities and changes. */
export function normalizeDesign(d: WorkflowDesignOutput): WorkflowDesignOutput {
  const yaml = stripFences(d.yaml).replace(/\s+$/, '') + '\n';
  const seen = new Set<string>();
  const missing = d.missingCapabilities.filter((m) => {
    const k = `${m.kind}:${m.id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return {
    ...d,
    yaml,
    summary: d.summary.trim(),
    assumptions: d.assumptions.map((a) => a.trim()).filter(Boolean),
    questions: d.questions.map((q) => q.trim()).filter(Boolean),
    missingCapabilities: missing,
  };
}

/** Removes a ```yaml … ``` fence (linear time: no backtracking regex on model output). */
export function stripFences(text: string): string {
  const t = text.trim();
  if (!t.startsWith('```')) return text;
  const nl = t.indexOf('\n');
  const end = t.lastIndexOf('```');
  if (nl < 0 || end <= nl || t.slice(end + 3).trim() !== '') return text;
  if (!/^[a-zA-Z]*$/.test(t.slice(3, nl).trim())) return text;
  return t.slice(nl + 1, end);
}

/** Data placed between our delimiters must not be able to close them (`</pedido>` inside a prompt). */
const DELIMS = /<(\/?)(pedido|yaml_actual|yaml_anterior|yaml_publicado|ejemplo)>/gi;
export const asData = (text: string) => text.replace(DELIMS, '‹$1$2›');

export function feedbackIssues(feedback: unknown): ValidationIssue[] {
  const f = feedback as { issues?: unknown } | null;
  return Array.isArray(f?.issues) ? (f!.issues as ValidationIssue[]) : [];
}

interface Section {
  key: string;
  text: string;
}

/**
 * Prompt in priority order: request → validation feedback → current YAML → catalog (required);
 * previous attempt YAML → base YAML → history → DSL JSON Schema → examples (optional: each is added only while it
 * fits the budget, so the large YAML copies can never push the catalog out).
 */
export function buildDesignPrompt(input: WorkflowDesignInput, budget = PROMPT_BUDGET): { prompt: string; dropped: string[] } {
  const required: Section[] = [];
  const optional: Section[] = [];

  required.push({
    key: 'request',
    text: [
      `## Pedido (${input.mode === 'modify' ? `MODIFICAR el workflow "${input.targetId}"` : 'CREAR un workflow nuevo'})`,
      '<pedido>',
      asData(input.prompt.trim()),
      '</pedido>',
    ].join('\n'),
  });

  const issues = feedbackIssues(input.feedback);
  if (input.iteration > 1 && (issues.length || input.previousYaml)) {
    const lines = issues
      .filter((i) => i.severity !== 'warning')
      .map((i) => `- [${i.severity}] ${i.code}${i.line ? ` (línea ${i.line})` : ''}${i.nodeId ? ` nodo ${i.nodeId}` : ''}: ${i.message}`);
    const warnings = issues.filter((i) => i.severity === 'warning').map((i) => `- [aviso] ${i.code}: ${i.message}`);
    required.push({
      key: 'feedback',
      text: [
        `## Tu intento anterior (${input.iteration - 1}) NO pasó la validación: corrige TODOS los errores`,
        ...(lines.length ? lines : ['- (sin detalle de errores)']),
        ...(warnings.length ? ['Avisos (opcionales):', ...warnings] : []),
      ].join('\n'),
    });
  }

  if (input.currentYaml) {
    required.push({
      key: 'current',
      text: ['## YAML actual del borrador (parte de aquí; puede incluir ediciones manuales que debes conservar)', '<yaml_actual>', asData(input.currentYaml.trim()), '</yaml_actual>'].join('\n'),
    });
  }

  // the catalog is "the only thing you may use": it goes before the optional (and large) YAML copies
  required.push({ key: 'catalog', text: catalogSection(input.catalog, true) });

  if (input.iteration > 1 && input.previousYaml) {
    optional.push({ key: 'previousYaml', text: ['### YAML de tu intento anterior', '<yaml_anterior>', asData(input.previousYaml.trim()), '</yaml_anterior>'].join('\n') });
  }
  if (input.baseYaml && input.baseYaml.trim() !== input.currentYaml?.trim()) {
    optional.push({
      key: 'base',
      text: ['## Versión publicada de la que parte el borrador (referencia)', '<yaml_publicado>', asData(input.baseYaml.trim()), '</yaml_publicado>'].join('\n'),
    });
  }
  if (input.history.length) {
    optional.push({
      key: 'history',
      text: [
        '## Historial del borrador (turnos anteriores, el más reciente al final)',
        ...input.history.map((h, i) => `${i + 1}. [${h.origin}] ${h.prompt ? `pedido: «${asData(h.prompt)}»` : 'edición manual'}${h.summary ? ` → ${asData(h.summary)}` : ''}`),
      ].join('\n'),
    });
  }
  if (input.catalog.dslSchema) {
    optional.push({ key: 'dslSchema', text: `## Esquema JSON del DSL (referencia formal)\n${JSON.stringify(input.catalog.dslSchema)}` });
  }
  const sameAsBase = (y: string) => y.trim() === input.baseYaml?.trim() || y.trim() === input.currentYaml?.trim();
  for (const ex of input.catalog.examples) {
    if (sameAsBase(ex.yaml)) continue;
    optional.push({ key: `example:${ex.ref}`, text: [`## Ejemplo de workflow existente (${ex.ref})`, '<ejemplo>', asData(ex.yaml.trim()), '</ejemplo>'].join('\n') });
  }

  const dropped: string[] = [];
  let parts = required.map((s) => s.text);
  let size = parts.join('\n\n').length;
  if (size > budget) {
    // required parts too big: retry with a catalog without skill schemas
    const i = required.findIndex((s) => s.key === 'catalog');
    required[i] = { key: 'catalog', text: catalogSection(input.catalog, false) };
    dropped.push('esquemas de skills');
    parts = required.map((s) => s.text);
    size = parts.join('\n\n').length;
  }
  for (const s of optional) {
    if (size + s.text.length + 2 <= budget) {
      parts.push(s.text);
      size += s.text.length + 2;
    } else dropped.push(s.key);
  }
  let prompt = parts.join('\n\n');
  if (prompt.length > budget) {
    prompt = `${prompt.slice(0, budget - 60)}\n…[recortado por tamaño]`;
    dropped.push('recorte final');
  }
  return { prompt, dropped };
}

/** Compact JSON of what may be used; `withSchemas` = include the skill input/output JSON Schemas. */
export function catalogSection(c: WorkflowCatalog, withSchemas: boolean): string {
  const compact = {
    skills: c.skills.map((s) => ({
      id: s.id,
      name: s.name,
      description: s.description,
      agents: s.agents.map((a) => `${a.id} (${a.status})`),
      ...(withSchemas ? { input: s.input ?? undefined, output: s.output ?? undefined } : {}),
    })),
    connectors: c.connectors,
    gates: c.gates,
    triggers: c.triggers,
    workflows: c.workflows,
    messageTypes: c.messageTypes,
  };
  return ['## Catálogo (lo ÚNICO que puedes usar)', JSON.stringify(compact)].join('\n');
}
