import type {
  NodeAttempt,
  NodeStatus,
  RunOutcome,
  RunStatus,
  RunSummary,
  TaskError,
  WorkflowNode,
} from '@nexus/contracts';
import type { CompiledWorkflow } from '../workflows/compiler.ts';

export interface NodeRt {
  id: string;
  /** "<parentNodeId>/<id>" for subworkflow children. */
  displayId: string;
  def: WorkflowNode;
  status: NodeStatus;
  iteration: number;
  attempt: number;
  taskId: string | null;
  agentId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  input: unknown;
  output: Record<string, unknown> | null;
  summary: string | null;
  error: string | null;
  progress: string | null;
  contextPacketId: string | null;
  messageIds: string[];
  llm: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  history: NodeAttempt[];
  /** Generation token: bumped on loop reset / cancel; async work for an older generation is discarded. */
  gen: number;
  ctrl: AbortController | null;
  childRunId: string | null;
  remote: { url: string; token: string; a2aTaskId: string; agentId: string; taskId: string } | null;
  /** True while loops of this node are being evaluated (dependents must wait). */
  evaluatingLoops: boolean;
}

export interface RunRt {
  id: string;
  rootId: string;
  parent: RunRt | null;
  /** Raw id of the subworkflow node in the parent run. */
  parentNodeId: string | null;
  /** Display prefix for this run's nodes ("release/" for children). */
  prefix: string;
  wf: CompiledWorkflow;
  inputs: Record<string, unknown>;
  options: Record<string, unknown>;
  title: string;
  trigger: RunSummary['trigger'];
  traceId: string;
  status: RunStatus;
  outcome: RunOutcome;
  outcomeHint: 'exhausted' | null;
  iteration: number;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  output: Record<string, unknown> | null;
  nodes: Map<string, NodeRt>;
  loopPrevious: Record<string, { output: unknown }>;
  loopFeedback: unknown;
  incidentId: string | null;
  retries: number;
  finished: boolean;
  dirty: boolean;
  scheduling: Promise<void> | null;
  done: Promise<RunRt>;
  resolveDone: (r: RunRt) => void;
}

export type AttemptResult =
  | { kind: 'ok'; output: Record<string, unknown>; summary: string }
  | { kind: 'error'; error: TaskError }
  | { kind: 'blocked'; reason: string }
  | { kind: 'stale' };
