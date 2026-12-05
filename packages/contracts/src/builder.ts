/**
 * Workflow Builder contracts — workflows built by prompt with AI (ARQUITECTO) and edited by hand.
 *
 * Flow (ADR-0008): a draft holds revisions of a workflow YAML. A prompt starts a run of the builder
 * workflow (`workflow-builder`: catalog → design (agent, skill `workflow.design`) → validate, with a loop
 * back to design while the YAML is invalid). Manual edits (YAML text or node edit operations) create new
 * revisions too. Publishing a revision registers it as a new version `id@N+1` with its provenance.
 *
 * The YAML TEXT is the source of truth everywhere (never the parsed `definition`: API responses mask keys
 * named token/secret, so a parsed definition would lose e.g. `mergeToken: "{{ … }}"` templates).
 */
import { z } from 'zod';
import type { CompiledGraph } from './workflow.ts';

export const BUILDER_WORKFLOW_ID = 'workflow-builder';
export const WORKFLOW_DESIGN_SKILL = 'workflow.design';
/** Workflow ids that cannot be created or modified through the builder. */
export const RESERVED_WORKFLOW_IDS: readonly string[] = [BUILDER_WORKFLOW_ID];
/** Trigger events NEXUS emits today (a workflow with another `trigger.event` would never start by itself). */
export const KNOWN_TRIGGER_EVENTS: readonly string[] = ['incident.created'];

export const BUILDER_LIMITS = {
  maxNodes: 60,
  maxYamlBytes: 64 * 1024,
  maxPromptChars: 4000,
  maxHistory: 8,
} as const;

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/**
 * error   → the YAML cannot be published (and the builder loop asks the Arquitecto to fix it);
 * blocker → valid YAML, but it uses a capability declared as missing (placeholder): cannot be published yet;
 * warning → publishable, but worth a look.
 */
export const VALIDATION_SEVERITIES = ['error', 'blocker', 'warning'] as const;
export type ValidationSeverity = (typeof VALIDATION_SEVERITIES)[number];

export const ValidationIssueSchema = z.object({
  code: z.string(),
  severity: z.enum(VALIDATION_SEVERITIES),
  /** Spanish, human readable. */
  message: z.string(),
  nodeId: z.string().nullable().default(null),
  /** Dotted path inside the definition, e.g. "nodes.3.input.plan". */
  path: z.string().nullable().default(null),
  /** 1-based line/column in the YAML text (when known). */
  line: z.number().int().nullable().default(null),
  col: z.number().int().nullable().default(null),
});
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export interface WorkflowValidationReport {
  /** No `error` issues (blockers allowed). */
  ok: boolean;
  /** No `error` and no `blocker` issues. */
  publishable: boolean;
  issues: ValidationIssue[];
  /** Workflow id/version/name read from the YAML (null if it could not be parsed). */
  workflowId: string | null;
  version: number | null;
  name: string | null;
  nodeCount: number;
  /** Graph for the preview (null when the YAML does not compile). */
  graph: CompiledGraph | null;
}

// ---------------------------------------------------------------------------------------------
// Catalog: what the Arquitecto may use (built by core from the registry, connectors, gates, workflows)
// ---------------------------------------------------------------------------------------------

export const CatalogSkillSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  agents: z.array(z.object({ id: z.string(), displayName: z.string(), status: z.string() })),
  /** At least one providing agent is online right now. */
  online: z.boolean(),
  /** JSON Schemas (trimmed) of the skill input/output, when the agent publishes them. */
  input: z.unknown().nullable().default(null),
  output: z.unknown().nullable().default(null),
});
export const CatalogConnectorSchema = z.object({
  id: z.string(),
  description: z.string(),
  /** Short description of the expected input / produced output fields. */
  input: z.string().nullable().default(null),
  output: z.string().nullable().default(null),
});
export const CatalogGateSchema = z.object({ id: z.string(), description: z.string(), input: z.string().nullable().default(null) });
export const CatalogTriggerSchema = z.object({ event: z.string(), description: z.string() });
export const CatalogWorkflowSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  name: z.string(),
  description: z.string(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  outputs: z.array(z.string()).default([]),
  trigger: z.string().nullable().default(null),
});

export const WorkflowCatalogSchema = z.looseObject({
  skills: z.array(CatalogSkillSchema).default([]),
  connectors: z.array(CatalogConnectorSchema).default([]),
  gates: z.array(CatalogGateSchema).default([]),
  triggers: z.array(CatalogTriggerSchema).default([]),
  workflows: z.array(CatalogWorkflowSchema).default([]),
  /** Message types a node may declare in `message.type` / loop `feedback.messageType`. */
  messageTypes: z.array(z.string()).default([]),
  /** JSON Schema of the workflow DSL (may be dropped by the Arquitecto when the prompt is too big). */
  dslSchema: z.unknown().nullable().default(null),
  /** Few-shot examples: existing workflows as YAML text. */
  examples: z.array(z.object({ ref: z.string(), yaml: z.string() })).default([]),
});
export type WorkflowCatalog = z.infer<typeof WorkflowCatalogSchema>;
export type CatalogSkill = z.infer<typeof CatalogSkillSchema>;
export type CatalogConnector = z.infer<typeof CatalogConnectorSchema>;
export type CatalogGate = z.infer<typeof CatalogGateSchema>;

// ---------------------------------------------------------------------------------------------
// workflow.design (ARQUITECTO) — skill I/O
// ---------------------------------------------------------------------------------------------

export const MISSING_CAPABILITY_KINDS = ['skill', 'connector', 'gate', 'event'] as const;

export const MissingCapabilitySchema = z.object({
  kind: z.enum(MISSING_CAPABILITY_KINDS),
  /** Proposed id, e.g. "human.approval" or "sentry.events". */
  id: z.string(),
  /** What it should do (Spanish). */
  description: z.string(),
  /** For skills: the agent the library is missing. */
  suggestedAgent: z
    .object({ id: z.string(), role: z.string(), responsibility: z.string(), permissions: z.array(z.string()) })
    .nullable(),
  /** Placeholder node in the YAML that uses this capability (if any). */
  placeholderNodeId: z.string().nullable(),
});
export type MissingCapability = z.infer<typeof MissingCapabilitySchema>;

export const DesignChangeSchema = z.object({
  kind: z.enum(['add', 'remove', 'modify']),
  /** Node id, loop id or top-level field ("trigger", "outputs", …). */
  target: z.string(),
  description: z.string(),
});
export type DesignChange = z.infer<typeof DesignChangeSchema>;

/** What the Arquitecto returns (also the LLM structured-output schema). */
export const WorkflowDesignOutputSchema = z.object({
  /** The complete workflow definition as YAML text (no code fences). */
  yaml: z.string().min(1).max(BUILDER_LIMITS.maxYamlBytes),
  /** One or two sentences in Spanish: what the workflow does / what changed. */
  summary: z.string(),
  changes: z.array(DesignChangeSchema),
  assumptions: z.array(z.string()),
  missingCapabilities: z.array(MissingCapabilitySchema),
  /** Open questions for the person (they never block the draft). */
  questions: z.array(z.string()),
});
export type WorkflowDesignOutput = z.infer<typeof WorkflowDesignOutputSchema>;

export const BuilderHistoryEntrySchema = z.object({
  prompt: z.string().nullable(),
  summary: z.string().nullable(),
  origin: z.string(),
});

export const WorkflowDesignInputSchema = z.object({
  mode: z.enum(['create', 'modify']),
  prompt: z.string().min(1).max(BUILDER_LIMITS.maxPromptChars),
  /** Previous turns of this draft (oldest first). */
  history: z.array(BuilderHistoryEntrySchema).max(BUILDER_LIMITS.maxHistory).default([]),
  /** Published version the draft started from (modify mode). */
  baseYaml: z.string().nullable().default(null),
  /** Current head of the draft (may include manual edits). Null on the first prompt of a create draft. */
  currentYaml: z.string().nullable().default(null),
  /** Workflow id that must be kept (modify mode). */
  targetId: z.string().nullable().default(null),
  catalog: WorkflowCatalogSchema,
  /** Builder loop iteration (1 = first attempt). */
  iteration: z.number().int().min(1).default(1),
  /** Validation report of the previous attempt (iteration ≥ 2). */
  feedback: z.unknown().nullable().default(null),
  /** YAML of the previous attempt (iteration ≥ 2). */
  previousYaml: z.string().nullable().default(null),
});
export type WorkflowDesignInput = z.infer<typeof WorkflowDesignInputSchema>;

// ---------------------------------------------------------------------------------------------
// Provenance, drafts and revisions
// ---------------------------------------------------------------------------------------------

export const WORKFLOW_ORIGINS = ['seed', 'ai', 'manual', 'mixed'] as const;
export type WorkflowOrigin = (typeof WORKFLOW_ORIGINS)[number];

export interface WorkflowProvenance {
  origin: WorkflowOrigin;
  draftId: string | null;
  revision: number | null;
  /** Prompts that produced the published revision (oldest first). */
  prompts: string[];
  author: string | null;
  parentVersion: number | null;
  note: string | null;
  publishedAt: string;
}

export type DraftMode = 'create' | 'modify';
export type DraftStatus = 'open' | 'published' | 'discarded';
/** base = the published version a modify draft starts from (revision 0). */
export type RevisionOrigin = 'base' | 'ai' | 'manual';
export type RevisionStatus = 'generating' | 'ready' | 'invalid' | 'failed';

export interface DraftSummary {
  id: string; // wfd_<uuid>
  mode: DraftMode;
  /** Target workflow id (modify) or the id read from the latest valid revision (create; null until then). */
  workflowId: string | null;
  baseVersion: number | null;
  status: DraftStatus;
  headRevision: number;
  publishedVersion: number | null;
  author: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface DraftRevision {
  draftId: string;
  revision: number;
  origin: RevisionOrigin;
  status: RevisionStatus;
  prompt: string | null;
  yaml: string | null;
  hash: string | null;
  design: WorkflowDesignOutput | null;
  validation: WorkflowValidationReport | null;
  /** Builder run that produced it (AI revisions). */
  runId: string | null;
  error: string | null;
  author: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DraftView {
  draft: DraftSummary;
  revisions: DraftRevision[];
  /** Latest revision (head). */
  head: DraftRevision | null;
  /** YAML of the base version (modify) — null for create drafts. */
  baseYaml: string | null;
  /** Head vs base (or vs empty for create drafts). */
  diff: WorkflowDiff | null;
  /** Version pinned for triggers in settings (`triggerVersions`), if any: publishing will not change what triggers start. */
  pinnedTriggerVersion: number | null;
}

// ---------------------------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------------------------

export interface DiffLine {
  op: 'eq' | 'add' | 'del';
  text: string;
  /** 1-based line in the old text (eq/del). */
  a: number | null;
  /** 1-based line in the new text (eq/add). */
  b: number | null;
}

export interface StructuralDiff {
  nodesAdded: string[];
  nodesRemoved: string[];
  nodesChanged: Array<{ id: string; fields: string[] }>;
  loopsAdded: string[];
  loopsRemoved: string[];
  loopsChanged: Array<{ id: string; fields: string[] }>;
  /** Top-level fields that changed (name, description, trigger, inputs, outputs). */
  topLevelChanged: string[];
}

export interface WorkflowDiff {
  lines: DiffLine[];
  structural: StructuralDiff | null;
  stats: { added: number; removed: number };
}

// ---------------------------------------------------------------------------------------------
// Manual node edits (form editing in the UI) — mirrors Nova's `edit_flow_steps` operations
// ---------------------------------------------------------------------------------------------

export const NODE_EDIT_FIELDS = [
  'name',
  'description',
  'when',
  'trigger',
  'timeoutSec',
  'retry.max',
  'skill',
  'uses',
  'gate',
  'condition',
  'waitSec',
] as const;
export type NodeEditField = (typeof NODE_EDIT_FIELDS)[number];

export const NodeEditOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('set'),
    nodeId: z.string(),
    field: z.enum(NODE_EDIT_FIELDS),
    /** null/'' removes optional fields (description, when). */
    value: z.union([z.string(), z.number(), z.null()]),
  }),
  z.object({ op: z.literal('remove_node'), nodeId: z.string() }),
  z.object({
    op: z.literal('set_loop'),
    loopId: z.string(),
    field: z.enum(['maxIterations', 'when']),
    value: z.union([z.string(), z.number()]),
  }),
]);
export type NodeEditOp = z.infer<typeof NodeEditOpSchema>;
