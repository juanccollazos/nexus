/**
 * Central Knowledge System — Company Brain contracts.
 *
 * A bitemporal property graph. Nodes are identified by (type, key) and versioned append-only:
 * every change creates a new version; previous versions get `validTo` set and status "superseded".
 * Only principals with `brain:write` may submit change sets, which go through the Gatekeeper
 * (schema, referential integrity, optimistic concurrency, contradiction rules, provenance).
 *
 * Consumers (core, MCP server, UI) depend ONLY on `BrainService`, never on the storage engine.
 */
import { z } from 'zod';

export const KG_NODE_TYPES = [
  'Company',
  'Project',
  'Application',
  'Repository',
  'Service',
  'Component',
  'File',
  'Agent',
  'User',
  'Process',
  'BusinessRule',
  'Decision',
  'Incident',
  'KnownIssue',
  'Solution',
  'Pattern',
  'TestCase',
  'Deployment',
  'Library',
] as const;
export type KGNodeType = (typeof KG_NODE_TYPES)[number];
export const KGNodeTypeSchema = z.enum(KG_NODE_TYPES);

export const KG_EDGE_TYPES = [
  'OWNS', // Company→Project, User→Component
  'HAS_APPLICATION', // Project→Application
  'HAS_REPOSITORY', // Application→Repository
  'CONTAINS', // Repository→Component, Component→File
  'DEPENDS_ON', // Component→Component, Component→Library, Service→Service
  'EXPOSES', // Application→Service
  'GOVERNS', // BusinessRule→Component
  'DECIDED_FOR', // Decision→Component|Project
  'AFFECTS', // Incident→Component|File
  'CAUSED_BY', // Incident→Pattern|KnownIssue
  'RESOLVED_BY', // Incident→Solution
  'MODIFIES', // Solution→File
  'VALIDATED_BY', // Solution→TestCase
  'TESTS', // TestCase→File|Component
  'RECURRENCE_OF', // Incident→Incident
  'INSTANCE_OF', // Incident→Pattern
  'DEPLOYED_AS', // Solution→Deployment
  'PRODUCED_BY', // Solution|Decision|... →Agent
  'MAINTAINED_BY', // Component→Agent|User
  'SUPERSEDES', // Node→Node (new version of a fact replacing another)
  'RELATES_TO',
] as const;
export type KGEdgeType = (typeof KG_EDGE_TYPES)[number];
export const KGEdgeTypeSchema = z.enum(KG_EDGE_TYPES);

export const ProvenanceSchema = z.object({
  source: z.enum(['seed', 'agent', 'human', 'connector']),
  agentId: z.string().optional(),
  runId: z.string().optional(),
  /** References backing the fact: message ids, PR/commit URLs, test report ids, incident ids… */
  evidence: z.array(z.string()).default([]),
  note: z.string().optional(),
});
export type Provenance = z.infer<typeof ProvenanceSchema>;

export type KGNodeStatus = 'active' | 'superseded' | 'retracted';

export interface KGNode {
  id: string; // stable across versions, e.g. "node_<uuid>"
  type: KGNodeType;
  key: string; // unique per type, e.g. "component:pricing", "incident:inc_123"
  label: string;
  properties: Record<string, unknown>;
  version: number;
  status: KGNodeStatus;
  validFrom: string;
  validTo: string | null;
  changesetId: string | null;
  provenance: Provenance;
}

export interface KGEdge {
  id: string;
  type: KGEdgeType;
  from: string; // node id
  to: string; // node id
  properties: Record<string, unknown>;
  validFrom: string;
  validTo: string | null;
  changesetId: string | null;
  provenance: Provenance;
}

/** Reference to a node in a change set: by id, or by (type, key) — the latter may point to a node created in the same change set. */
export const NodeRefSchema = z.union([
  z.object({ id: z.string() }),
  z.object({ type: KGNodeTypeSchema, key: z.string() }),
]);
export type NodeRef = z.infer<typeof NodeRefSchema>;

export const ChangeOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('upsert_node'),
    type: KGNodeTypeSchema,
    key: z.string().min(1),
    label: z.string().min(1),
    properties: z.record(z.string(), z.unknown()).default({}),
    /** Optimistic concurrency: required when updating an existing node; must equal its current version. */
    baseVersion: z.number().int().optional(),
  }),
  z.object({
    op: z.literal('add_edge'),
    type: KGEdgeTypeSchema,
    from: NodeRefSchema,
    to: NodeRefSchema,
    properties: z.record(z.string(), z.unknown()).default({}),
  }),
  z.object({
    op: z.literal('supersede_node'),
    /** Old fact being replaced. */
    target: NodeRefSchema,
    /** New fact replacing it (may be created in the same change set). */
    by: NodeRefSchema,
    reason: z.string().min(1),
  }),
  z.object({ op: z.literal('retract_node'), target: NodeRefSchema, reason: z.string().min(1) }),
  z.object({
    op: z.literal('retract_edge'),
    type: KGEdgeTypeSchema,
    from: NodeRefSchema,
    to: NodeRefSchema,
    reason: z.string().min(1),
  }),
]);
export type ChangeOp = z.infer<typeof ChangeOpSchema>;

export const ChangeSetInputSchema = z.object({
  summary: z.string().min(1),
  runId: z.string().optional(),
  ops: z.array(ChangeOpSchema).min(1).max(200),
  provenance: ProvenanceSchema,
});
export type ChangeSetInput = z.infer<typeof ChangeSetInputSchema>;

export interface ChangeSetValidationIssue {
  opIndex: number | null;
  code:
    | 'SCHEMA'
    | 'UNKNOWN_REF'
    | 'VERSION_CONFLICT'
    | 'CONTRADICTION'
    | 'MISSING_PROVENANCE'
    | 'FORBIDDEN'
    | 'DUPLICATE'
    | 'INVALID';
  message: string;
}

export interface ChangeSet {
  id: string; // cs_<uuid>
  seq: number; // monotonic; the Brain "version" after applying it
  author: string; // agent id (or "seed" / "human:<name>")
  runId: string | null;
  summary: string;
  ops: ChangeOp[];
  status: 'applied' | 'rejected';
  issues: ChangeSetValidationIssue[];
  stats: { nodesCreated: number; nodesUpdated: number; edgesCreated: number; retracted: number; superseded: number };
  /** Node ids touched by this change set (for diff highlighting in the UI). */
  touchedNodeIds: string[];
  touchedEdgeIds: string[];
  provenance: Provenance;
  createdAt: string;
}

export type ChangeSetResult =
  | { ok: true; changeset: ChangeSet }
  | { ok: false; changeset: ChangeSet; issues: ChangeSetValidationIssue[] };

/** Who is calling the Brain. Built by core from the authenticated agent + policy. */
export interface Principal {
  kind: 'agent' | 'system' | 'human';
  id: string;
  permissions: string[];
}

/** Per-agent knowledge scope (declared in the agent card, narrowed by policy). */
export const ContextScopeSchema = z.object({
  /** Node types the agent may receive. */
  nodeTypes: z.array(KGNodeTypeSchema).min(1),
  /** Edge types traversed when expanding from seeds (empty = all). */
  edgeTypes: z.array(KGEdgeTypeSchema).default([]),
  /** Max graph distance from the seed nodes. */
  maxHops: z.number().int().min(0).max(4).default(2),
  /** Hard cap on nodes in a context packet. */
  maxNodes: z.number().int().min(1).max(200).default(40),
  /** Optional property allow-list per node type (others are redacted). */
  fields: z.record(z.string(), z.array(z.string())).default({}),
  /** Include similar past incidents (+ their solutions) when the seed has an error signature/text. */
  includeSimilarIncidents: z.boolean().default(false),
  /** Include historical (superseded) versions — normally only GREEN. */
  includeHistory: z.boolean().default(false),
});
export type ContextScope = z.infer<typeof ContextScopeSchema>;

/** Seeds come from the workflow node definition (`context.seeds` templates) — core stays domain-agnostic. */
export interface ContextSeeds {
  nodeIds?: string[];
  keys?: string[]; // e.g. ["component:pricing"]
  files?: string[]; // repo-relative paths → File nodes (key "file:<path>")
  components?: string[]; // component names → key "component:<name>"
  text?: string; // free text for FTS (error message, plan summary…)
  signature?: string; // normalized error signature for recurrence detection
}

export interface ContextRequest {
  agentId: string;
  scope: ContextScope;
  runId: string;
  nodeId: string;
  iteration: number;
  skill: string;
  seeds: ContextSeeds;
}

export interface SimilarIncident {
  node: KGNode; // Incident
  score: number; // 0..1
  reason: string; // "same signature" | "same component" | "text similarity"
  solutions: KGNode[]; // via RESOLVED_BY
  patterns: KGNode[]; // via INSTANCE_OF / CAUSED_BY
}

export interface ContextPacket {
  id: string; // ctx_<uuid>
  agentId: string;
  runId: string;
  nodeId: string;
  iteration: number;
  skill: string;
  scope: ContextScope;
  seeds: ContextSeeds;
  /** Brain version (last applied change set seq) the packet was built from — detects stale context. */
  brainVersion: number;
  nodes: KGNode[]; // properties already redacted per scope.fields
  edges: KGEdge[];
  similarIncidents: SimilarIncident[];
  /** Compact markdown digest of the packet, ready to embed in prompts. */
  digest: string;
  /** How the packet was assembled (for observability). */
  trace: string[];
  stats: { nodes: number; edges: number; similarIncidents: number; approxTokens: number; excludedByScope: number };
  createdAt: string;
}

export interface GraphQuery {
  types?: KGNodeType[];
  /** Center node id: return its neighbourhood up to `depth`. */
  around?: string;
  depth?: number;
  /** Only nodes/edges touched by this change set. */
  changesetId?: string;
  includeInactive?: boolean;
  limit?: number;
}

export interface GraphSnapshot {
  brainVersion: number;
  nodes: KGNode[];
  edges: KGEdge[];
}

export interface NodeDetail {
  node: KGNode;
  versions: KGNode[]; // all versions, newest first
  outgoing: Array<{ edge: KGEdge; node: KGNode }>;
  incoming: Array<{ edge: KGEdge; node: KGNode }>;
  changesets: ChangeSet[]; // change sets that touched this node
}

export interface SearchHit {
  node: KGNode;
  score: number;
  snippet: string;
}

export interface BrainStats {
  brainVersion: number;
  nodes: number;
  edges: number;
  byType: Record<string, number>;
  changesets: { applied: number; rejected: number };
  lastChangeAt: string | null;
}

/**
 * The only interface core / MCP / anything else uses to talk to the Company Brain.
 * Implementations: SqliteBrain (MVP). Future: Neo4jBrain, PostgresBrain (+pgvector).
 */
export interface BrainService {
  // ---- read ----
  stats(): Promise<BrainStats>;
  getGraph(q?: GraphQuery): Promise<GraphSnapshot>;
  getNode(id: string): Promise<NodeDetail | null>;
  getNodeByKey(type: KGNodeType, key: string): Promise<KGNode | null>;
  search(text: string, opts?: { types?: KGNodeType[]; limit?: number }): Promise<SearchHit[]>;
  findSimilarIncidents(input: {
    signature?: string;
    components?: string[];
    text?: string;
    excludeKeys?: string[];
    limit?: number;
  }): Promise<SimilarIncident[]>;
  /** Builds a scoped context packet (ContextEngine). Never returns data outside `req.scope`. */
  buildContext(req: ContextRequest): Promise<ContextPacket>;

  // ---- write (Gatekeeper) ----
  /** Validates and atomically applies a change set. Rejects if principal lacks `brain:write`. Rejected sets are recorded too. */
  proposeChangeSet(principal: Principal, input: ChangeSetInput): Promise<ChangeSetResult>;
  listChangeSets(opts?: { limit?: number; runId?: string; status?: 'applied' | 'rejected' }): Promise<ChangeSet[]>;
  getChangeSet(id: string): Promise<ChangeSet | null>;

  /** Subscribe to applied/rejected change sets (core relays them as SSE `brain.changeset`). Returns unsubscribe. */
  onChangeSet(listener: (cs: ChangeSet) => void): () => void;
  close(): Promise<void>;
}

/** Factory signature exported by @nexus/brain. */
export type CreateBrainService = (opts: { dbPath: string; seed?: boolean }) => Promise<BrainService>;
