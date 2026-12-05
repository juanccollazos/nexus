/**
 * Connectors of the workflow builder workflow (workflows/workflow-builder.v1.yaml, ADR-0008). They need live
 * platform state (registry, workflow store, connectors, gates), so they are closures created in app.ts — not
 * part of the default connector set. Both are `internal`: the Arquitecto never sees them in the catalog.
 */
import { MissingCapabilitySchema } from '@nexus/contracts';
import { z } from 'zod';
import { buildCatalog, platformValidationContext, type CatalogDeps } from '../workflows/catalog.ts';
import { validateWorkflowYaml } from '../workflows/validate.ts';
import type { ConnectorRegistry } from './types.ts';

const ValidateInputSchema = z.object({
  yaml: z.string().nullable().default(null),
  mode: z.enum(['create', 'modify']).nullable().default(null),
  targetId: z.string().nullable().default(null),
  declaredMissing: z.array(MissingCapabilitySchema.pick({ kind: true, id: true })).nullable().default(null),
});

/** Removes a ```yaml … ``` fence the model may have wrapped around the YAML (linear time: no backtracking regex). */
export function stripFences(text: string): string {
  const t = text.trim();
  if (!t.startsWith('```')) return text;
  const nl = t.indexOf('\n');
  const end = t.lastIndexOf('```');
  if (nl < 0 || end <= nl || t.slice(end + 3).trim() !== '') return text;
  if (!/^[a-zA-Z]*$/.test(t.slice(3, nl).trim())) return text;
  return t.slice(nl + 1, end).replace(/\n$/, '');
}

export function registerBuilderConnectors(connectors: ConnectorRegistry, deps: CatalogDeps): ConnectorRegistry {
  return connectors
    .register(
      'workflow.catalog',
      async () => {
        const catalog = buildCatalog(deps);
        return {
          catalog,
          summary: `Catálogo: ${catalog.skills.length} skills, ${catalog.connectors.length} conectores, ${catalog.gates.length} gates, ${catalog.workflows.length} workflows`,
        };
      },
      { description: 'Catálogo de capacidades para el Arquitecto (interno del constructor).', internal: true },
    )
    .register(
      'workflow.validate',
      async (input) => {
        // Never throws on a bad YAML: the loop back to the Arquitecto needs { ok:false, issues }.
        const parsed = ValidateInputSchema.safeParse(input);
        const args = parsed.success ? parsed.data : ValidateInputSchema.parse({});
        const report = validateWorkflowYaml(stripFences(args.yaml ?? ''), platformValidationContext(deps), {
          mode: args.mode,
          targetId: args.targetId,
          declaredMissing: args.declaredMissing ?? [],
          strict: true,
        });
        const errors = report.issues.filter((i) => i.severity === 'error').length;
        const blockers = report.issues.filter((i) => i.severity === 'blocker').length;
        const warnings = report.issues.length - errors - blockers;
        // the graph stays out of the node output: it is recomputed when the draft revision is stored
        const { graph: _graph, ...rest } = report;
        return {
          ...rest,
          summary: report.ok
            ? `YAML válido${blockers ? ` con ${blockers} capacidad(es) faltante(s)` : ''}${warnings ? ` · ${warnings} aviso(s)` : ''}`
            : `YAML inválido: ${errors} error(es) — vuelve al Arquitecto`,
        };
      },
      { description: 'Valida el YAML propuesto por el Arquitecto (interno del constructor).', internal: true },
    );
}
