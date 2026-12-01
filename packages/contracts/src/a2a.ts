/**
 * A2A (Agent2Agent) wire contract between NEXUS core and agents — JSON-RPC 2.0 over HTTP.
 *
 * Endpoints exposed by every agent:
 *   GET  /.well-known/agent-card.json      → AgentCard (with NEXUS profile extension)
 *   POST <card.url>                         → JSON-RPC: "message/send" | "tasks/get" | "tasks/cancel"
 *
 * Dispatch (core → agent), method "message/send", params:
 *   { message: { kind:"message", role:"user", messageId:<envelope.id>, contextId:<runId>,
 *                parts:[{ kind:"data", data:{ nexus: TaskDispatch } }],
 *                metadata:{ "nexus/skill": <skill> } },
 *     configuration:{ blocking:false } }
 *   → result: A2ATask (status "submitted" | "working")
 *
 * Polling: "tasks/get" { id } → A2ATask. When status.state === "completed", the task has an artifact
 * named "nexus-result" whose single DataPart holds a TaskResult. When "failed", the artifact holds
 * { error: TaskError }. Progress is reported through status.message (TextPart), polled every ~1s.
 *
 * Auth: core sends `Authorization: Bearer <agentToken>` on dispatch; agents send the same token to core.
 * agentToken = hex(HMAC-SHA256(NEXUS_MASTER_SECRET, agentId)).
 */
import { z } from 'zod';
import type { ContextPacket } from './brain.ts';
import { EnvelopeSchema, OutboundMessageSchema, ArtifactRefSchema, type Envelope } from './message.ts';

export type A2ATaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'canceled'
  | 'failed'
  | 'rejected'
  | 'auth-required'
  | 'unknown';

export type A2APart =
  | { kind: 'text'; text: string; metadata?: Record<string, unknown> }
  | { kind: 'data'; data: unknown; metadata?: Record<string, unknown> }
  | { kind: 'file'; file: { name?: string; mimeType?: string; uri?: string; bytes?: string } };

export interface A2AMessage {
  kind: 'message';
  role: 'user' | 'agent';
  messageId: string;
  contextId?: string;
  taskId?: string;
  parts: A2APart[];
  metadata?: Record<string, unknown>;
}

export interface A2AArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: A2APart[];
}

export interface A2ATask {
  kind: 'task';
  id: string;
  contextId: string;
  status: { state: A2ATaskState; message?: A2AMessage; timestamp: string };
  artifacts?: A2AArtifact[];
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
}

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: '2.0';
  id: string | number;
  method: 'message/send' | 'tasks/get' | 'tasks/cancel' | string;
  params: P;
}
export interface JsonRpcResponse<R = unknown> {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: R;
  error?: { code: number; message: string; data?: unknown };
}

export const NEXUS_RESULT_ARTIFACT = 'nexus-result';

/** Run metadata attached to every dispatch. */
export const DispatchRunInfoSchema = z.object({
  runId: z.string(),
  workflowId: z.string(),
  workflowVersion: z.number().int(),
  nodeId: z.string(),
  /** Node-run id (unique per node × iteration × attempt). */
  taskId: z.string(),
  iteration: z.number().int().min(1),
  attempt: z.number().int().min(1),
  traceId: z.string(),
  spanId: z.string(),
  /** ISO timestamp after which NEXUS will consider the task timed out. */
  deadline: z.string(),
  /** Free-form run options set by the trigger (e.g. { chaos: true }). */
  options: z.record(z.string(), z.unknown()).default({}),
});
export type DispatchRunInfo = z.infer<typeof DispatchRunInfoSchema>;

/** The DataPart payload `{ nexus: TaskDispatch }` of a message/send. */
export interface TaskDispatch {
  /** The task.request envelope persisted on the bus for this dispatch. */
  envelope: Envelope;
  skill: string;
  run: DispatchRunInfo;
  /** Input resolved from the workflow node's `input` templates. */
  input: Record<string, unknown>;
  /** Scoped knowledge injected by NEXUS (ContextEngine) — the ONLY Brain data pushed to the agent. */
  context: ContextPacket | null;
  /** Messages routed to this agent for this task (e.g. BLUE's plan for RED, YELLOW's report for BLUE). */
  inbox: Envelope[];
  /** Base URL of NEXUS core for callbacks (brain queries, approvals, bus). */
  nexusUrl: string;
}

export const LLMCallRecordSchema = z.object({
  provider: z.string(),
  model: z.string(),
  purpose: z.string(),
  inputTokens: z.number().default(0),
  outputTokens: z.number().default(0),
  cacheReadTokens: z.number().default(0),
  costUsd: z.number().default(0),
  durationMs: z.number().default(0),
  ok: z.boolean().default(true),
  error: z.string().optional(),
});
export type LLMCallRecord = z.infer<typeof LLMCallRecordSchema>;

export const TaskErrorSchema = z.object({
  code: z.string(), // e.g. "LLM_QUOTA_UNAVAILABLE", "LLM_INVALID_OUTPUT", "PERMISSION_DENIED", "TOOL_FAILED", "TIMEOUT"
  message: z.string(),
  retryable: z.boolean().default(true),
  details: z.unknown().optional(),
});
export type TaskError = z.infer<typeof TaskErrorSchema>;

/** Content of the "nexus-result" artifact when a task completes. */
export const TaskResultSchema = z.object({
  /** Skill-specific output; becomes `nodes.<id>.output` in the workflow scope. */
  output: z.record(z.string(), z.unknown()),
  /** One-line summary shown in the UI and used as the summary of the routed message. */
  summary: z.string(),
  artifacts: z.array(ArtifactRefSchema).default([]),
  /** Extra messages the agent asks NEXUS to route (e.g. YELLOW → RED qa.approval). */
  messages: z.array(OutboundMessageSchema).default([]),
  usage: z.object({ llmCalls: z.array(LLMCallRecordSchema).default([]) }).default({ llmCalls: [] }),
  logs: z.array(z.string()).default([]),
});
export type TaskResult = z.infer<typeof TaskResultSchema>;

export { EnvelopeSchema };
