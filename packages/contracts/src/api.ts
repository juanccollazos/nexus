/**
 * NEXUS core REST API (base: NEXUS_URL, default http://localhost:4000). JSON everywhere.
 * Auth:
 *  - UI: no auth (local demo). Mutating UI endpoints: POST /api/runs, PUT /api/settings, POST /api/demo/trigger, POST /api/runs/:id/cancel.
 *  - Agents: `Authorization: Bearer <agentToken>`; core resolves the agent id + effective permissions.
 *  - Monitored app: `x-nexus-ingest-token`.
 * Errors: HTTP 4xx/5xx with body ApiError.
 */
import type { AgentView } from './agent.ts';
import type { ContextPacket, ContextSeeds, ChangeSetInput, ChangeSetResult } from './brain.ts';
import type { IncidentView } from './incident.ts';
import type { Envelope, OutboundMessage } from './message.ts';
import type { Approval, CompiledGraph, RunDetail, RunRecord, RunSummary, WorkflowDefinition } from './workflow.ts';
import type { WorkflowProvenance } from './builder.ts';

export interface ApiError {
  error: string; // machine code, e.g. "FORBIDDEN", "NOT_FOUND", "VALIDATION"
  message: string;
  details?: unknown;
}

export const DEFAULT_PORTS = {
  core: 4000,
  ui: 5173,
  agents: { blue: 4101, red: 4102, yellow: 4103, green: 4104, violet: 4105, architect: 4106 } as Record<string, number>,
} as const;

/** Endpoint catalog (method + path). Keep in sync with apps/core routes. */
export const API = {
  health: 'GET /api/health',
  // registry
  listAgents: 'GET /api/agents', // → AgentView[]
  getAgent: 'GET /api/agents/:id', // → AgentView
  registerAgent: 'POST /api/agents/register', // agent auth; body RegisterAgentRequest → AgentView
  heartbeat: 'POST /api/agents/:id/heartbeat', // agent auth; body HeartbeatRequest → { ok }
  // workflows
  listWorkflows: 'GET /api/workflows', // → WorkflowSummary[]
  getWorkflow: 'GET /api/workflows/:id', // ?version= → WorkflowView
  workflowYaml: 'GET /api/workflows/:id/yaml', // ?version= → text/yaml (exact published text)
  validateWorkflow: 'POST /api/workflows/validate', // body { yaml, mode?, targetId? } → WorkflowValidationReport
  workflowCatalog: 'GET /api/workflow-catalog', // → WorkflowCatalog (what the Arquitecto may use)
  // workflow builder (drafts built by prompt with AI + manual edits) — ADR-0008
  createDraft: 'POST /api/workflow-drafts', // body CreateDraftRequest → { draft: DraftView, runId: string | null }
  listDrafts: 'GET /api/workflow-drafts', // ?status= → DraftSummary[]
  getDraft: 'GET /api/workflow-drafts/:id', // → DraftView
  getDraftRevision: 'GET /api/workflow-drafts/:id/revisions/:rev', // → DraftRevision
  promptDraft: 'POST /api/workflow-drafts/:id/prompt', // body { prompt, author? } → { revision, runId }
  saveDraft: 'PUT /api/workflow-drafts/:id', // body { yaml, baseRevision, author? } → DraftRevision
  editDraft: 'POST /api/workflow-drafts/:id/edits', // body { baseRevision, ops: NodeEditOp[], author? } → DraftRevision
  draftDiff: 'GET /api/workflow-drafts/:id/diff', // ?from=base|<rev>&to=<rev> → WorkflowDiff
  publishDraft: 'POST /api/workflow-drafts/:id/publish', // body { revision, author?, note?, force? } → { workflowId, version, hash }
  discardDraft: 'POST /api/workflow-drafts/:id/discard', // → { ok }
  // runs
  startRun: 'POST /api/runs', // body StartRunRequest → { runId }
  listRuns: 'GET /api/runs', // ?limit&status&workflowId → RunSummary[]
  getRun: 'GET /api/runs/:id', // → RunDetail
  runEvents: 'GET /api/runs/:id/events', // ?after=<seq> → NexusEvent[]
  runMessages: 'GET /api/runs/:id/messages', // → Envelope[]
  runRecord: 'GET /api/runs/:id/record', // agent auth (runs:read) or UI → RunRecord
  cancelRun: 'POST /api/runs/:id/cancel', // → { ok }
  // bus
  listMessages: 'GET /api/messages', // ?runId&agentId&limit → Envelope[]
  sendMessage: 'POST /api/bus/send', // agent auth (bus:send); body OutboundMessage & { runId? } → Envelope
  // incidents
  ingestIncident: 'POST /api/incidents', // ingest token; body IncidentReport → IngestResponse
  listIncidents: 'GET /api/incidents', // → IncidentView[]
  // approvals & gates
  createApproval: 'POST /api/approvals', // agent auth (qa:approve); body CreateApprovalRequest → Approval
  listApprovals: 'GET /api/approvals', // ?runId → Approval[]
  redeemMergeToken: 'POST /api/gates/merge/redeem', // agent auth (repo:merge); body RedeemMergeTokenRequest → RedeemMergeTokenResponse
  // context / brain
  getContextPacket: 'GET /api/context-packets/:id', // → ContextPacket
  queryContext: 'POST /api/context', // agent auth (brain:read); body AgentContextQuery → ContextPacket (bounded by the agent's scope)
  brainGraph: 'GET /api/brain/graph', // ?types=A,B&around=<id>&depth=&changesetId= → GraphSnapshot
  brainNode: 'GET /api/brain/nodes/:id', // → NodeDetail
  brainSearch: 'GET /api/brain/search', // ?q=&types= → SearchHit[]
  brainStats: 'GET /api/brain/stats', // → BrainStats
  listChangeSets: 'GET /api/brain/changesets', // ?limit&runId → ChangeSet[]
  getChangeSet: 'GET /api/brain/changesets/:id', // → ChangeSet
  proposeChangeSet: 'POST /api/brain/changesets', // agent auth (brain:write); body ChangeSetInput → ChangeSetResult
  // settings & demo
  getSettings: 'GET /api/settings', // → NexusSettings
  putSettings: 'PUT /api/settings', // body Partial<NexusSettings> → NexusSettings
  demoScenarios: 'GET /api/demo/scenarios', // → DemoScenario[]
  demoTrigger: 'POST /api/demo/trigger', // body { scenarioId } → { status, body } (performs a REAL request against the deployed app)
  // stream
  stream: 'GET /api/stream', // SSE, ?runId=&after=
} as const;

export interface RegisterAgentRequest {
  /** Base URL of the agent; core fetches `${url}/.well-known/agent-card.json`. */
  url: string;
}

export interface HeartbeatRequest {
  status: 'online' | 'busy';
  resources?: { rssMb: number; cpuPct: number; uptimeSec: number };
}

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
  latestVersion: number;
  versions: number[];
  trigger?: { event: string; filter?: string };
  /** Who/what produced the latest version (seed file, AI builder, manual edit). */
  provenance?: WorkflowProvenance | null;
  /** Platform-internal workflow (e.g. the workflow builder itself). */
  internal?: boolean;
}

export interface WorkflowView {
  definition: WorkflowDefinition;
  hash: string;
  graph: CompiledGraph;
  provenance?: WorkflowProvenance | null;
}

export interface CreateDraftRequest {
  mode: 'create' | 'modify';
  /** modify: workflow to change. */
  workflowId?: string;
  /** modify: version to start from (default: latest). */
  baseVersion?: number;
  /** Optional first prompt (starts the Arquitecto right away). */
  prompt?: string;
  /** create: start from a YAML text instead of a prompt. */
  yaml?: string;
  author?: string;
}

export interface StartRunRequest {
  workflowId: string;
  version?: number;
  inputs: Record<string, unknown>;
  options?: Record<string, unknown>; // e.g. { chaos: true }
  title?: string;
}

export interface CreateApprovalRequest {
  runId: string;
  nodeId?: string;
  decision: 'approved' | 'rejected';
  subject: Approval['subject'];
  evidence?: Record<string, unknown>;
}

export interface RedeemMergeTokenRequest {
  token: string;
  repo: string;
  prNumber: number;
  headSha: string;
}
export interface RedeemMergeTokenResponse {
  ok: boolean;
  reason?: string;
}

export interface AgentContextQuery {
  runId: string;
  nodeId?: string;
  seeds: ContextSeeds;
  purpose: string;
}

export interface NexusSettings {
  /** Applies the chaos drill (RED minimal patch on iteration 1) to the NEXT incident-triggered run, then resets. */
  chaosNextIncident: boolean;
  /** Auto-start the maintenance workflow when incidents arrive. */
  autoTrigger: boolean;
  maxIterations: number;
}

export interface DemoScenario {
  id: string; // "b1-coupon"
  title: string;
  description: string;
  request: { method: string; path: string; body?: unknown };
}

export type {
  AgentView,
  ContextPacket,
  ChangeSetInput,
  ChangeSetResult,
  IncidentView,
  Envelope,
  OutboundMessage,
  RunDetail,
  RunRecord,
  RunSummary,
};
