/**
 * Agent Communication System — the standard message envelope.
 *
 * Agents never talk to each other directly: every message is persisted and routed by NEXUS
 * (hub-and-spoke / mediator). Messages are correlated with workflow runs and tasks, and carry
 * W3C trace context ids so a whole execution can be reconstructed.
 */
import { z } from 'zod';

export const MESSAGE_TYPES = [
  'incident', // monitoring → nexus
  'task.request', // nexus → agent (dispatch)
  'task.result', // agent → nexus (generic result)
  'task.error', // agent → nexus (failure)
  'plan', // BLUE → RED: solution plan
  'changes', // RED → YELLOW: implemented changes (branch/PR/diff)
  'qa.report', // YELLOW → BLUE: failing tests report (feedback loop)
  'qa.approval', // YELLOW → RED: QA approval, authorizes deploy
  'merge.authorization', // nexus → RED: one-time merge token issued by the gate
  'merge.result', // RED → nexus
  'deploy.result', // nexus → GREEN
  'knowledge.update', // GREEN → nexus (Brain change set)
  'info.request', // any → any (ad-hoc question)
  'info.response',
  'notification',
  'workflow.draft', // ARQUITECTO → nexus: proposed workflow YAML (workflow builder)
  'workflow.validation', // nexus → ARQUITECTO: validation report of the previous attempt (builder loop)
] as const;
export type MessageType = (typeof MESSAGE_TYPES)[number];
export const MessageTypeSchema = z.enum(MESSAGE_TYPES);

export const MESSAGE_STATUSES = ['queued', 'delivered', 'acknowledged', 'failed', 'expired'] as const;
export type MessageStatus = (typeof MESSAGE_STATUSES)[number];

export const ArtifactRefSchema = z.object({
  id: z.string(),
  /** e.g. "pull_request", "commit", "diff", "test_report", "log", "plan", "context_packet", "changeset", "deployment" */
  kind: z.string(),
  name: z.string(),
  /** URL (https://github.com/...), or nexus://artifacts/<id> for content stored in NEXUS. */
  uri: z.string(),
  mediaType: z.string().optional(),
  sha: z.string().optional(),
  /** Small inline payloads (< 64KB) may be embedded. */
  inline: z.unknown().optional(),
});
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

export const EnvelopeSchema = z.object({
  id: z.string(), // msg_<uuid>
  traceId: z.string(), // 32 hex (W3C)
  spanId: z.string(), // 16 hex
  parentSpanId: z.string().nullable().default(null),
  workflowId: z.string().nullable(),
  runId: z.string().nullable(),
  /** Node-run id (task) the message relates to. */
  taskId: z.string().nullable(),
  nodeId: z.string().nullable(),
  iteration: z.number().int().nullable(),
  /** Agent id, or "nexus" (the platform), or "monitor" (external monitoring). */
  from: z.string(),
  to: z.string(),
  type: MessageTypeSchema,
  content: z.object({
    /** One-line human readable summary (shown in the Communication Monitor). */
    summary: z.string(),
    data: z.unknown().optional(),
  }),
  artifacts: z.array(ArtifactRefSchema).default([]),
  status: z.enum(MESSAGE_STATUSES),
  attempt: z.number().int().default(1),
  inReplyTo: z.string().nullable().default(null),
  createdAt: z.string(),
  deliveredAt: z.string().nullable().default(null),
  acknowledgedAt: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
});
export type Envelope = z.infer<typeof EnvelopeSchema>;

/** What an agent can ask NEXUS to route (inside a TaskResult or via POST /api/bus/send). */
export const OutboundMessageSchema = z.object({
  /** Target agent id, or "role:<skill>" to let NEXUS resolve it via the registry. */
  to: z.string(),
  type: MessageTypeSchema,
  summary: z.string(),
  data: z.unknown().optional(),
  artifacts: z.array(ArtifactRefSchema).default([]),
  inReplyTo: z.string().optional(),
});
export type OutboundMessage = z.infer<typeof OutboundMessageSchema>;
