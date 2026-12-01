/**
 * Communication System — every message is an Envelope, persisted, emitted as `message.created`, and its
 * status transitions (queued → delivered → acknowledged | failed | expired) emitted as `message.updated`.
 * Agents never talk directly: NEXUS routes (hub-and-spoke).
 */
import {
  newId,
  newSpanId,
  newTraceId,
  type ArtifactRef,
  type Envelope,
  type MessageStatus,
  type MessageType,
} from '@nexus/contracts';
import type { Db } from '../db.ts';
import { nextSeq } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { Registry } from '../registry/registry.ts';
import { parseJson, redact } from '../util.ts';

export interface CreateMessageInput {
  /** Root run of the run tree (outward-facing run id). */
  rootRunId: string | null;
  /** Actual run (root or child) the message belongs to. */
  runId?: string | null;
  workflowId?: string | null;
  taskId?: string | null;
  /** Display node id ("release/merge"). */
  nodeId?: string | null;
  iteration?: number | null;
  from: string;
  to: string;
  type: MessageType | string;
  summary: string;
  data?: unknown;
  artifacts?: ArtifactRef[];
  status?: MessageStatus;
  inReplyTo?: string | null;
  traceId?: string | null;
  parentSpanId?: string | null;
  /** For DAG-routed / feedback messages: the node whose dispatch will deliver it. */
  target?: { runId: string; nodeId: string } | null;
  /** Node that produced the content (used to expire stale messages on loop resets). */
  source?: { runId: string; nodeId: string } | null;
  /** Error recorded on the envelope (e.g. a message created already `failed`). */
  error?: string | null;
}

interface Row {
  id: string;
  envelope: string;
}

export class Bus {
  constructor(
    private db: Db,
    private events: EventStore,
    private registry: Registry,
  ) {}

  /** "role:<skill>" → agent id providing it (or unchanged if none is available). */
  resolveAddress(to: string): string {
    if (!to.startsWith('role:')) return to;
    const agent = this.registry.anyProviderOf(to.slice(5));
    return agent ? agent.id : to;
  }

  create(input: CreateMessageInput): Envelope {
    const now = new Date().toISOString();
    const status = input.status ?? 'queued';
    const env: Envelope = {
      id: newId('msg'),
      traceId: input.traceId ?? newTraceId(),
      spanId: newSpanId(),
      parentSpanId: input.parentSpanId ?? null,
      workflowId: input.workflowId ?? null,
      runId: input.rootRunId,
      taskId: input.taskId ?? null,
      nodeId: input.nodeId ?? null,
      iteration: input.iteration ?? null,
      from: input.from,
      to: input.to,
      type: input.type as MessageType,
      content: { summary: input.summary, data: input.data === undefined ? undefined : redact(input.data) },
      artifacts: input.artifacts ?? [],
      status,
      attempt: 1,
      inReplyTo: input.inReplyTo ?? null,
      createdAt: now,
      deliveredAt: status === 'delivered' || status === 'acknowledged' ? now : null,
      acknowledgedAt: status === 'acknowledged' ? now : null,
      error: input.error ?? null,
    };
    this.db
      .prepare(
        `INSERT INTO messages(id, root_run_id, run_id, to_agent, from_agent, status, target_run_id, target_node_id,
          source_run_id, source_node_id, envelope, created_at, seq) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        env.id,
        input.rootRunId,
        input.runId ?? input.rootRunId,
        env.to,
        env.from,
        status,
        input.target?.runId ?? null,
        input.target?.nodeId ?? null,
        input.source?.runId ?? null,
        input.source?.nodeId ?? null,
        JSON.stringify(env),
        now,
        nextSeq(),
      );
    this.events.emit('message.created', input.rootRunId, { message: env });
    if (status !== 'failed' && this.registry.get(env.from)) this.registry.addStats(env.from, { messagesSent: 1 });
    if (status !== 'queued' && status !== 'failed' && this.registry.get(env.to)) this.registry.addStats(env.to, { messagesReceived: 1 });
    return env;
  }

  get(id: string): Envelope | null {
    const r = this.db.prepare('SELECT envelope FROM messages WHERE id = ?').get(id) as Row | undefined;
    return r ? parseJson<Envelope | null>(r.envelope, null) : null;
  }

  setStatus(id: string, status: MessageStatus, opts: { error?: string; to?: string } = {}): Envelope | null {
    const env = this.get(id);
    if (!env || env.status === status) return env;
    const now = new Date().toISOString();
    const wasQueued = env.status === 'queued';
    env.status = status;
    if (opts.to) env.to = opts.to;
    if (status === 'delivered') env.deliveredAt = now;
    if (status === 'acknowledged') {
      env.deliveredAt ??= now;
      env.acknowledgedAt = now;
    }
    if (opts.error) env.error = opts.error;
    this.db
      .prepare('UPDATE messages SET status = ?, to_agent = ?, envelope = ? WHERE id = ?')
      .run(status, env.to, JSON.stringify(env), id);
    this.events.emit('message.updated', env.runId, { messageId: id, status, at: now });
    if (wasQueued && (status === 'delivered' || status === 'acknowledged') && this.registry.get(env.to)) {
      this.registry.addStats(env.to, { messagesReceived: 1 });
    }
    return env;
  }

  /**
   * Queued messages to deliver with a dispatch of node (targetRunId, targetNodeId) to `agentId`:
   * messages routed to that node + ad-hoc messages for the agent (or role:<skill> it provides)
   * within the same root run (or without run). Marks them delivered.
   */
  takeInbox(rootRunId: string, targetRunId: string, targetNodeId: string, agentId: string, capabilities: string[]): Envelope[] {
    const roles = capabilities.map((c) => `role:${c}`);
    const addrs = [agentId, ...roles];
    const rows = this.db
      .prepare(
        `SELECT id, envelope FROM messages WHERE status = 'queued' AND json_extract(envelope, '$.type') != 'task.request' AND (
           (target_run_id = ? AND target_node_id = ?)
           OR (target_node_id IS NULL AND (root_run_id = ? OR root_run_id IS NULL)
               AND to_agent IN (${addrs.map(() => '?').join(',')}))
         ) ORDER BY seq ASC`,
      )
      .all(targetRunId, targetNodeId, rootRunId, ...addrs) as unknown as Row[];
    const out: Envelope[] = [];
    for (const r of rows) {
      const env = this.setStatus(r.id, 'delivered', { to: agentId });
      if (env) out.push(env);
    }
    return out;
  }

  /** Loop reset: queued messages produced by nodes of the reset region are stale. */
  expireFromSources(sourceRunId: string, nodeIds: string[], reason: string) {
    if (!nodeIds.length) return;
    const rows = this.db
      .prepare(
        `SELECT id FROM messages WHERE status = 'queued' AND source_run_id = ? AND source_node_id IN (${nodeIds.map(() => '?').join(',')})`,
      )
      .all(sourceRunId, ...nodeIds) as Array<{ id: string }>;
    for (const r of rows) this.setStatus(r.id, 'expired', { error: reason });
  }

  /** Root run finished: whatever is still queued for it will never be delivered. */
  expireRun(rootRunId: string, reason: string) {
    const rows = this.db
      .prepare(`SELECT id FROM messages WHERE status = 'queued' AND root_run_id = ?`)
      .all(rootRunId) as Array<{ id: string }>;
    for (const r of rows) this.setStatus(r.id, 'expired', { error: reason });
  }

  list(opts: { rootRunId?: string; agentId?: string; limit?: number } = {}): Envelope[] {
    const where: string[] = [];
    const args: string[] = [];
    if (opts.rootRunId) {
      where.push('root_run_id = ?');
      args.push(opts.rootRunId);
    }
    if (opts.agentId) {
      where.push('(to_agent = ? OR from_agent = ?)');
      args.push(opts.agentId, opts.agentId);
    }
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
    const sql = `SELECT id, envelope FROM (SELECT id, envelope, seq FROM messages ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY seq DESC LIMIT ${limit}) ORDER BY seq ASC`;
    return (this.db.prepare(sql).all(...args) as unknown as Row[]).map((r) => parseJson<Envelope>(r.envelope, null as never));
  }

  /** Message ids related to a node (display id) of a root run. */
  idsForNode(rootRunId: string, displayNodeId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT id FROM messages WHERE root_run_id = ? AND json_extract(envelope, '$.nodeId') = ? ORDER BY seq ASC`,
        )
        .all(rootRunId, displayNodeId) as Array<{ id: string }>
    ).map((r) => r.id);
  }
}
