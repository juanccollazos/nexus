/**
 * Observability event catalog — persisted (append-only `events` table) and streamed over SSE.
 *
 * GET /api/stream[?runId=…]  (text/event-stream)
 *   each SSE frame: `id: <seq>\nevent: <type>\ndata: <JSON NexusEvent>\n\n`
 *   supports `Last-Event-ID` header / `?after=<seq>` for replay. Heartbeat comment every 15s.
 * GET /api/runs/:id/events?after=<seq> → NexusEvent[] (used by the Execution History replay scrubber).
 */
import type { AgentView } from './agent.ts';
import type { WorkflowSummary } from './api.ts';
import type { DraftSummary, RevisionOrigin, RevisionStatus, WorkflowProvenance } from './builder.ts';
import type { ChangeSet } from './brain.ts';
import type { IncidentView } from './incident.ts';
import type { Envelope } from './message.ts';
import type { Approval, NodeRunView, RunSummary } from './workflow.ts';

export interface EventBase<T extends string, P> {
  seq: number;
  type: T;
  ts: string;
  runId: string | null;
  payload: P;
}

export type NexusEvent =
  | EventBase<'run.created', { run: RunSummary }>
  | EventBase<'run.updated', { run: RunSummary }>
  | EventBase<'node.updated', { node: NodeRunView }>
  | EventBase<'node.progress', { nodeId: string; agentId: string | null; iteration: number; text: string }>
  | EventBase<
      'loop.iteration',
      { loopId: string; from: string; to: string; iteration: number; maxIterations: number; reason: string; exhausted: boolean }
    >
  | EventBase<'message.created', { message: Envelope }>
  | EventBase<'message.updated', { messageId: string; status: Envelope['status']; at: string }>
  | EventBase<'agent.updated', { agent: AgentView }>
  | EventBase<
      'context.injected',
      { nodeId: string; agentId: string; packetId: string; iteration: number; stats: { nodes: number; edges: number; similarIncidents: number; approxTokens: number } }
    >
  | EventBase<'approval.created', { approval: Approval }>
  | EventBase<'gate.evaluated', { nodeId: string; gate: string; allowed: boolean; reason: string }>
  | EventBase<'incident.created', { incident: IncidentView }>
  | EventBase<'incident.updated', { incident: IncidentView }>
  | EventBase<'brain.changeset', { changeset: ChangeSet }>
  | EventBase<
      'llm.call',
      { nodeId: string | null; agentId: string; model: string; purpose: string; inputTokens: number; outputTokens: number; costUsd: number; durationMs: number; ok: boolean }
    >
  | EventBase<'log', { level: 'debug' | 'info' | 'warn' | 'error'; source: string; message: string; nodeId?: string }>
  | EventBase<
      'workflow.draft.updated',
      { draft: DraftSummary; revision: { revision: number; origin: RevisionOrigin; status: RevisionStatus; runId: string | null; error: string | null } }
    >
  | EventBase<'workflow.published', { workflow: WorkflowSummary; version: number; provenance: WorkflowProvenance }>;

export type NexusEventType = NexusEvent['type'];
