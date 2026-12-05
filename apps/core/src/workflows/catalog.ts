/**
 * Workflow catalog (ADR-0008): everything the Arquitecto may use to build a workflow — skills of the agent
 * library (from the registry, with their published JSON Schemas trimmed), system connectors and gates (with
 * their Spanish descriptions), trigger events, existing workflows (as subworkflows) and few-shot examples.
 * Also builds the `ValidationContext` the validator needs from the same live platform state.
 */
import { z } from 'zod';
import {
  KNOWN_TRIGGER_EVENTS,
  MESSAGE_TYPES,
  RESERVED_WORKFLOW_IDS,
  WORKFLOW_DESIGN_SKILL,
  WorkflowDefinitionSchema,
  type CatalogSkill,
  type WorkflowCatalog,
} from '@nexus/contracts';
import type { Registry } from '../registry/registry.ts';
import type { ConnectorRegistry } from '../connectors/types.ts';
import type { GateRegistry } from '../gates/merge.ts';
import type { WorkflowStore } from './store.ts';
import type { ValidationContext } from './validate.ts';

export interface CatalogDeps {
  registry: Registry;
  workflows: WorkflowStore;
  connectors: ConnectorRegistry;
  gates: GateRegistry;
}

const TRIGGER_DESCRIPTIONS: Record<string, string> = {
  'incident.created':
    'Llega un incidente de producción (POST /api/incidents, deduplicado por firma). El run recibe inputs.incident (IncidentView). Úsalo como entrada del conector incident.triage.',
};

/** Workflows offered as few-shot examples (the Arquitecto drops them when the prompt gets too big). */
const EXAMPLE_IDS = ['autonomous-maintenance', 'release'];

const MAX_SCHEMA_CHARS = 2500;

export function buildCatalog(d: CatalogDeps): WorkflowCatalog {
  const skills = new Map<string, CatalogSkill>();
  for (const a of d.registry.list()) {
    for (const skillId of a.profile.capabilities) {
      if (skillId === WORKFLOW_DESIGN_SKILL) continue;
      const cardSkill = a.card.skills.find((s) => s.id === skillId);
      const io = a.profile.io?.[skillId];
      const online = a.status === 'online' || a.status === 'busy';
      const entry = skills.get(skillId);
      if (entry) {
        entry.agents.push({ id: a.id, displayName: a.profile.displayName, status: a.status });
        entry.online ||= online;
        entry.input ??= trimSchema(io?.input);
        entry.output ??= trimSchema(io?.output);
      } else {
        skills.set(skillId, {
          id: skillId,
          name: cardSkill?.name ?? skillId,
          description: cardSkill?.description ?? a.profile.responsibility,
          agents: [{ id: a.id, displayName: a.profile.displayName, status: a.status }],
          online,
          input: trimSchema(io?.input),
          output: trimSchema(io?.output),
        });
      }
    }
  }

  const connectors = d.connectors
    .list()
    .map((id) => ({ id, meta: d.connectors.describe(id) }))
    .filter((c) => !c.meta?.internal)
    .map((c) => ({ id: c.id, description: c.meta?.description ?? 'Sin descripción', input: c.meta?.input ?? null, output: c.meta?.output ?? null }));

  const gates = d.gates.list().map((id) => {
    const meta = d.gates.describe(id);
    return { id, description: meta?.description ?? 'Sin descripción', input: meta?.input ?? null };
  });

  const workflows = d.workflows
    .latest()
    .filter((w) => !RESERVED_WORKFLOW_IDS.includes(w.def.id))
    .map((w) => ({
      id: w.def.id,
      version: w.def.version,
      name: w.def.name,
      description: w.def.description,
      inputs: w.def.inputs,
      outputs: Object.keys(w.def.outputs),
      trigger: w.def.trigger?.event ?? null,
    }));

  const examples: WorkflowCatalog['examples'] = [];
  for (const id of EXAMPLE_IDS) {
    const latest = d.workflows.get(id);
    const text = latest ? d.workflows.yamlOf(id, latest.def.version) : null;
    if (latest && text) examples.push({ ref: `${id}@${latest.def.version}`, yaml: text });
  }

  return {
    skills: [...skills.values()].sort((a, b) => a.id.localeCompare(b.id)),
    connectors,
    gates,
    triggers: KNOWN_TRIGGER_EVENTS.map((event) => ({ event, description: TRIGGER_DESCRIPTIONS[event] ?? event })),
    workflows,
    messageTypes: [...MESSAGE_TYPES],
    dslSchema: dslSchema(),
    examples,
  };
}

/**
 * Live `ValidationContext` backed by the registry, connectors, gates and workflow store. Platform-internal
 * capabilities (the builder's own connectors, the `workflow.design` skill) are not usable by authored workflows.
 */
export function platformValidationContext(d: CatalogDeps): ValidationContext {
  return {
    resolveWorkflow: (id, version) => d.workflows.get(id, version ?? undefined),
    agents: () =>
      d.registry.list().map((a) =>
        a.profile.capabilities.includes(WORKFLOW_DESIGN_SKILL)
          ? { ...a, profile: { ...a.profile, capabilities: a.profile.capabilities.filter((c) => c !== WORKFLOW_DESIGN_SKILL) } }
          : a,
      ),
    connectors: () => d.connectors.list().filter((id) => !d.connectors.describe(id)?.internal),
    gates: () => d.gates.list(),
    triggers: () => d.workflows.latest().flatMap((w) => (w.def.trigger ? [{ id: w.def.id, event: w.def.trigger.event }] : [])),
    workflowIds: () => d.workflows.ids(),
  };
}

let cachedDsl: unknown = null;
/** JSON Schema of the workflow DSL (input side: defaults are optional). */
export function dslSchema(): unknown {
  if (!cachedDsl) {
    try {
      cachedDsl = z.toJSONSchema(WorkflowDefinitionSchema, { io: 'input', unrepresentable: 'any' });
    } catch {
      cachedDsl = null;
    }
  }
  return cachedDsl;
}

/**
 * Shrinks a published JSON Schema for the prompt: keeps type/properties/required/enum/items/description,
 * drops the rest, and lowers the depth until it fits MAX_SCHEMA_CHARS.
 */
export function trimSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return null;
  for (let depth = 4; depth >= 1; depth--) {
    const t = trim(schema, depth);
    if (JSON.stringify(t).length <= MAX_SCHEMA_CHARS) return t;
  }
  return { type: (schema as { type?: unknown }).type ?? 'object', note: 'esquema recortado' };
}

const KEEP = new Set(['type', 'properties', 'required', 'enum', 'items', 'description', 'anyOf', 'const']);
function trim(v: unknown, depth: number): unknown {
  if (Array.isArray(v)) return v.map((x) => trim(x, depth));
  if (!v || typeof v !== 'object') return v;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (!KEEP.has(k)) continue;
    if (k === 'properties') {
      if (depth <= 1) {
        out.properties = Object.fromEntries(Object.keys(x as object).map((p) => [p, {}]));
        continue;
      }
      out.properties = Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([p, s]) => [p, trim(s, depth - 1)]));
    } else if (k === 'items' || k === 'anyOf') out[k] = depth <= 1 ? {} : trim(x, depth - 1);
    else out[k] = x;
  }
  return out;
}
