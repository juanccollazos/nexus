/**
 * Workflow Orchestrator contracts ("NEXUS Flow").
 *
 * A workflow = nodes + dependency DAG + control loops.
 *  - The dependency DAG comes from explicit `dependsOn` AND from references inside templates
 *    (`{{ nodes.<id>.output... }}` in `input`, `when`, `condition`, `context.seeds`). It must be acyclic.
 *  - Feedback cycles are modeled separately as `loops` (control back-edges). They are NOT part of the DAG.
 *    When a loop fires, every node reachable from `loop.to` (inclusive) is reset to `pending` with
 *    iteration+1; stale results from older iterations are discarded.
 *
 * Templates: a string that is exactly `{{ expr }}` evaluates to the raw value; otherwise the string is interpolated.
 * `expr` is a JSONata expression evaluated against the scope:
 *   { inputs, nodes: { <id>: { status, output, iteration } }, run: { id, iteration, options },
 *     loop: { iteration, feedback, previous: { <id>: { output } } } }
 * Conditions (`when`, `condition`, loop `when`) are JSONata expressions WITHOUT braces, e.g.
 *   nodes.qa.output.verdict = 'pass' and nodes.scope_check.output.ok
 */
import { z } from 'zod';

export const NODE_KINDS = ['agent', 'system', 'condition', 'gate', 'subworkflow'] as const;
export type NodeKind = (typeof NODE_KINDS)[number];

export const TRIGGER_RULES = ['all_success', 'all_done', 'none_failed_min_one_success'] as const;
export type TriggerRule = (typeof TRIGGER_RULES)[number];

export const RetryPolicySchema = z.object({
  max: z.number().int().min(0).max(5).default(0), // extra attempts after the first
  backoffSec: z.number().min(0).default(5), // exponential: backoffSec * 2^(attempt-1)
});

const BaseNode = {
  id: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/),
  name: z.string(),
  description: z.string().optional(),
  dependsOn: z.array(z.string()).default([]),
  trigger: z.enum(TRIGGER_RULES).default('all_success'),
  /** JSONata condition; false ⇒ node is `skipped`. */
  when: z.string().optional(),
  input: z.record(z.string(), z.unknown()).default({}),
  retry: RetryPolicySchema.default({ max: 0, backoffSec: 5 }),
  timeoutSec: z.number().int().positive().default(600),
  /**
   * Type of the message NEXUS routes when this node completes: from this node's agent (or "nexus" for
   * system/gate/condition/subworkflow nodes) to the agent of every dependent agent node.
   * Default type: "task.result".
   */
  message: z.object({ type: z.string() }).optional(),
};

export const AgentNodeSchema = z.object({
  ...BaseNode,
  kind: z.literal('agent'),
  /** Capability to execute; the registry resolves which agent provides it. */
  skill: z.string(),
  /** Optional pin to a specific agent id. */
  agent: z.string().optional(),
  /** Seeds for the ContextEngine (templates). The agent's knowledge scope bounds the result. */
  context: z.object({ seeds: z.record(z.string(), z.unknown()).default({}) }).optional(),
});

export const SystemNodeSchema = z.object({
  ...BaseNode,
  kind: z.literal('system'),
  /** Built-in connector id registered in core, e.g. "incident.triage", "http.replay", "deploy.verify". */
  uses: z.string(),
});

export const ConditionNodeSchema = z.object({
  ...BaseNode,
  kind: z.literal('condition'),
  /** JSONata expression → output { result: boolean, value }. */
  condition: z.string(),
});

export const GateNodeSchema = z.object({
  ...BaseNode,
  kind: z.literal('gate'),
  /** Policy gate id registered in core, e.g. "merge.authorize". Denied ⇒ node `blocked`. */
  gate: z.string(),
  /** How long to keep re-evaluating (status `waiting`) before blocking. */
  waitSec: z.number().int().min(0).default(0),
});

export const SubworkflowNodeSchema = z.object({
  ...BaseNode,
  kind: z.literal('subworkflow'),
  workflow: z.string(),
  version: z.number().int().optional(),
});

export const WorkflowNodeSchema = z.discriminatedUnion('kind', [
  AgentNodeSchema,
  SystemNodeSchema,
  ConditionNodeSchema,
  GateNodeSchema,
  SubworkflowNodeSchema,
]);
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

export const LoopSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  /** Node after whose completion the loop condition is evaluated. */
  from: z.string(),
  /** Node to re-execute (must be an ancestor of `from` in the DAG). */
  to: z.string(),
  /** JSONata condition; true ⇒ loop back. */
  when: z.string(),
  maxIterations: z.number().int().min(1).max(10).default(3),
  /** Feedback routed to the `to` node's agent as a message (and available as `loop.feedback`). */
  feedback: z
    .object({
      /** Node whose output is the feedback (e.g. "qa"). */
      node: z.string(),
      messageType: z.string().default('qa.report'),
    })
    .optional(),
});
export type LoopDef = z.infer<typeof LoopSchema>;

export const WorkflowDefinitionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{1,60}$/),
  version: z.number().int().min(1),
  name: z.string(),
  description: z.string().default(''),
  trigger: z
    .object({ event: z.string(), filter: z.string().optional() })
    .optional(),
  inputs: z.record(z.string(), z.unknown()).default({}),
  nodes: z.array(WorkflowNodeSchema).min(1),
  loops: z.array(LoopSchema).default([]),
  /** Templates evaluated at the end → run output (used by parent when this is a subworkflow). */
  outputs: z.record(z.string(), z.unknown()).default({}),
});
export type WorkflowDefinition = z.infer<typeof WorkflowDefinitionSchema>;

// ---------------------------------------------------------------------------------------------
// Compiled graph (what the UI renders)
// ---------------------------------------------------------------------------------------------

export type GraphEdgeKind = 'dependency' | 'inferred' | 'loop';

export interface GraphNode {
  /** For subworkflow children: "<parentNodeId>/<childNodeId>". */
  id: string;
  kind: NodeKind;
  name: string;
  description?: string;
  skill?: string;
  /** Agent id resolved by the registry at compile time (may be null if no agent provides the skill). */
  agentId?: string | null;
  uses?: string;
  gate?: string;
  condition?: string;
  when?: string;
  trigger: TriggerRule;
  /** Subworkflow container id if this node belongs to a subworkflow group. */
  parentId?: string;
  /** For subworkflow nodes: the child workflow id@version. */
  workflowRef?: string;
  /** Topological level (0 = roots) within its own graph. */
  level: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: GraphEdgeKind;
  /** e.g. condition text for conditional entries, "máx 3" for loops. */
  label?: string;
  /** True when the target has a `when` condition (edge drawn as conditional). */
  conditional?: boolean;
  loopId?: string;
}

export interface CompiledGraph {
  workflowId: string;
  version: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
  loops: LoopDef[];
  /** Nodes grouped by topological level (top-level graph only). */
  levels: string[][];
  warnings: string[];
}

// ---------------------------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------------------------

export const NODE_STATUSES = [
  'pending',
  'ready',
  'running',
  'waiting', // waiting for an external condition: approval, deploy, LLM quota, agent input
  'completed',
  'failed',
  'skipped',
  'upstream_failed',
  'blocked', // a gate denied it
  'cancelled',
] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];
export const TERMINAL_NODE_STATUSES: NodeStatus[] = [
  'completed',
  'failed',
  'skipped',
  'upstream_failed',
  'blocked',
  'cancelled',
];

/** Spanish labels used by the UI. */
export const NODE_STATUS_LABELS_ES: Record<NodeStatus, string> = {
  pending: 'Pendiente',
  ready: 'Lista',
  running: 'Ejecutando',
  waiting: 'Esperando respuesta',
  completed: 'Completado',
  failed: 'Fallido',
  skipped: 'Omitido',
  upstream_failed: 'Bloqueado (dependencia)',
  blocked: 'Bloqueado',
  cancelled: 'Cancelado',
};

export type RunStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
/** Business outcome, independent from technical status. */
export type RunOutcome = 'resolved' | 'unresolved' | 'exhausted' | 'error' | null;

export interface NodeAttempt {
  taskId: string;
  iteration: number;
  attempt: number;
  status: NodeStatus;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
}

export interface NodeRunView {
  nodeId: string; // "release/merge" for subworkflow children
  parentNodeId: string | null;
  kind: NodeKind;
  name: string;
  agentId: string | null;
  skill: string | null;
  status: NodeStatus;
  iteration: number;
  attempt: number;
  taskId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  input: unknown;
  output: unknown;
  summary: string | null;
  error: string | null;
  progress: string | null;
  contextPacketId: string | null;
  messageIds: string[];
  llm: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  history: NodeAttempt[];
}

export interface RunSummary {
  id: string; // run_<uuid>
  workflowId: string;
  workflowVersion: number;
  workflowName: string;
  parentRunId: string | null;
  parentNodeId: string | null;
  status: RunStatus;
  outcome: RunOutcome;
  /** Current loop iteration (max across loops). */
  iteration: number;
  trigger: { kind: 'event' | 'manual' | 'subworkflow'; event?: string; incidentId?: string };
  title: string; // e.g. incident title
  options: Record<string, unknown>;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  stats: { nodes: number; completed: number; failed: number; retries: number; messages: number; llmCostUsd: number };
}

export interface RunDetail {
  run: RunSummary;
  inputs: Record<string, unknown>;
  output: Record<string, unknown> | null;
  graph: CompiledGraph;
  /** Flattened, including subworkflow children (nodeId "release/merge"). */
  nodes: NodeRunView[];
  children: RunSummary[];
}

/** Everything that happened in a run (GET /api/runs/:id/record) — consumed by GREEN. */
export interface RunRecord {
  run: RunSummary;
  inputs: Record<string, unknown>;
  output: Record<string, unknown> | null;
  /** Every node attempt across iterations, chronological, with input/output. */
  tasks: Array<NodeAttempt & { nodeId: string; agentId: string | null; input: unknown; output: unknown; summary: string | null }>;
  messages: import('./message.ts').Envelope[];
  approvals: Approval[];
  contextPacketIds: string[];
  changesetIds: string[];
  children: RunRecord[];
}

export interface Approval {
  id: string; // apr_<uuid>
  runId: string;
  nodeId: string | null;
  approver: string; // agent id
  decision: 'approved' | 'rejected';
  subject: { kind: 'pull_request'; repo: string; prNumber: number; headSha: string };
  evidence: Record<string, unknown>;
  createdAt: string;
}
