/** Read models built from the DB (work for live and finished runs). All outward data is already redacted. */
import type {
  BrainService,
  Envelope,
  NodeAttempt,
  NodeRunView,
  RunDetail,
  RunRecord,
  RunSummary,
} from '@nexus/contracts';
import type { Db } from '../db.ts';
import type { Bus } from '../bus/bus.ts';
import type { WorkflowStore } from '../workflows/store.ts';
import type { Registry } from '../registry/registry.ts';
import type { ApprovalService } from '../gates/merge.ts';
import { buildGraph } from '../workflows/compiler.ts';
import { parseJson } from '../util.ts';

interface RunRow {
  id: string;
  root_run_id: string;
  parent_run_id: string | null;
  workflow_id: string;
  workflow_version: number;
  summary: string;
  inputs: string;
  output: string | null;
}

export class RunViews {
  constructor(
    private db: Db,
    private bus: Bus,
    private workflows: WorkflowStore,
    private registry: Registry,
    private approvals: ApprovalService,
    private brain: BrainService,
  ) {}

  private row(id: string): RunRow | undefined {
    return this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRow | undefined;
  }

  rootOf(runId: string): string | null {
    return this.row(runId)?.root_run_id ?? null;
  }

  summary(id: string): RunSummary | null {
    const r = this.row(id);
    return r ? parseJson<RunSummary>(r.summary, null as never) : null;
  }

  list(opts: { limit?: number; status?: string; workflowId?: string; includeChildren?: boolean } = {}): RunSummary[] {
    const where: string[] = [];
    const args: string[] = [];
    if (!opts.includeChildren) where.push('parent_run_id IS NULL');
    if (opts.status) {
      where.push('status = ?');
      args.push(opts.status);
    }
    if (opts.workflowId) {
      where.push('workflow_id = ?');
      args.push(opts.workflowId);
    }
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    const rows = this.db
      .prepare(`SELECT summary FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ${limit}`)
      .all(...args) as Array<{ summary: string }>;
    return rows.map((r) => parseJson<RunSummary>(r.summary, null as never));
  }

  /** Node views of a run in topological order; subworkflow nodes are followed by their (latest) child run's nodes. */
  private flattenNodes(runId: string): NodeRunView[] {
    const r = this.row(runId);
    if (!r) return [];
    const rows = this.db.prepare('SELECT node_id, view, child_run_id FROM node_states WHERE run_id = ?').all(runId) as Array<{
      node_id: string;
      view: string;
      child_run_id: string | null;
    }>;
    const byId = new Map(rows.map((x) => [x.node_id, x]));
    const wf = this.workflows.get(r.workflow_id, r.workflow_version);
    const order = wf ? wf.order : rows.map((x) => x.node_id);
    const out: NodeRunView[] = [];
    for (const id of order) {
      const row = byId.get(id);
      if (!row) continue;
      out.push(parseJson<NodeRunView>(row.view, null as never));
      if (row.child_run_id) out.push(...this.flattenNodes(row.child_run_id));
    }
    return out;
  }

  detail(id: string): RunDetail | null {
    const r = this.row(id);
    if (!r) return null;
    const wf = this.workflows.get(r.workflow_id, r.workflow_version);
    const graph = wf
      ? buildGraph(wf, {
          resolveWorkflow: (wid, v) => this.workflows.get(wid, v),
          resolveAgent: (skill, pinned) => this.registry.anyProviderOf(skill, pinned)?.id ?? null,
        })
      : { workflowId: r.workflow_id, version: r.workflow_version, nodes: [], edges: [], loops: [], levels: [], warnings: ['Workflow definition missing'] };
    const children = (this.db.prepare('SELECT summary FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC').all(id) as Array<{ summary: string }>).map(
      (x) => parseJson<RunSummary>(x.summary, null as never),
    );
    return {
      run: parseJson<RunSummary>(r.summary, null as never),
      inputs: parseJson<Record<string, unknown>>(r.inputs, {}),
      output: parseJson<Record<string, unknown> | null>(r.output, null),
      graph,
      nodes: this.flattenNodes(id),
      children,
    };
  }

  messages(id: string): Envelope[] {
    const r = this.row(id);
    if (!r) return [];
    if (r.root_run_id === id) return this.bus.list({ rootRunId: id, limit: 5000 });
    return (
      this.db.prepare('SELECT envelope FROM messages WHERE run_id = ? ORDER BY seq ASC').all(id) as Array<{ envelope: string }>
    ).map((x) => parseJson<Envelope>(x.envelope, null as never));
  }

  async record(id: string): Promise<RunRecord | null> {
    const r = this.row(id);
    if (!r) return null;
    const isRoot = r.root_run_id === id;
    const tasks = (
      this.db.prepare('SELECT * FROM node_tasks WHERE run_id = ? ORDER BY seq ASC').all(id) as Array<{
        task_id: string;
        node_id: string;
        agent_id: string | null;
        iteration: number;
        attempt: number;
        status: string;
        input: string | null;
        output: string | null;
        summary: string | null;
        error: string | null;
        started_at: string | null;
        ended_at: string | null;
      }>
    ).map((t) => ({
      taskId: t.task_id,
      nodeId: t.node_id,
      agentId: t.agent_id,
      iteration: Number(t.iteration),
      attempt: Number(t.attempt),
      status: t.status as NodeAttempt['status'],
      startedAt: t.started_at,
      endedAt: t.ended_at,
      error: t.error,
      input: parseJson(t.input, null),
      output: parseJson(t.output, null),
      summary: t.summary,
    }));
    let changesetIds: string[] = [];
    if (isRoot) {
      try {
        changesetIds = (await this.brain.listChangeSets({ runId: id, limit: 200 })).map((c) => c.id);
      } catch {
        changesetIds = [];
      }
    }
    const childIds = (this.db.prepare('SELECT id FROM runs WHERE parent_run_id = ? ORDER BY created_at ASC').all(id) as Array<{ id: string }>).map((x) => x.id);
    const children: RunRecord[] = [];
    for (const c of childIds) {
      const rec = await this.record(c);
      if (rec) children.push(rec);
    }
    return {
      run: parseJson<RunSummary>(r.summary, null as never),
      inputs: parseJson<Record<string, unknown>>(r.inputs, {}),
      output: parseJson<Record<string, unknown> | null>(r.output, null),
      tasks,
      messages: this.messages(id),
      approvals: isRoot ? this.approvals.list(id) : [],
      contextPacketIds: isRoot
        ? (this.db.prepare('SELECT id FROM context_packets WHERE root_run_id = ? ORDER BY created_at ASC').all(id) as Array<{ id: string }>).map((x) => x.id)
        : [],
      changesetIds,
      children,
    };
  }
}
