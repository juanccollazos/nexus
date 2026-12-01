/**
 * Gatekeeper: the ONLY write path into the Company Brain.
 *
 * proposeChangeSet(principal, input):
 *   1. FORBIDDEN           principal lacks `brain:write`
 *   2. SCHEMA              input fails ChangeSetInputSchema (zod)
 *   3. MISSING_PROVENANCE  source "agent" without evidence; INVALID when an agent spoofs another identity/source
 *   4. ops are applied in order inside ONE transaction (BEGIN IMMEDIATE) while validating:
 *        UNKNOWN_REF       NodeRef not found (and not created earlier in the same change set)
 *        VERSION_CONFLICT  updating an existing node without baseVersion / with a stale one (identical ⇒ no-op)
 *        CONTRADICTION     (a) BusinessRule statement changed in place (b) two active Decisions with the same topic
 *                          (c) resolved Incident without RESOLVED_BY → Solution
 *        INVALID           self-loops, linking retracted nodes, superseding inactive nodes…
 *      duplicate active edges are skipped silently.
 *   5. any issue ⇒ ROLLBACK (nothing applied) and the change set is recorded as `rejected` with its issues;
 *      otherwise it gets the next seq (= new brainVersion) and is committed. Listeners are notified either way.
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  ChangeSetInputSchema,
  newId,
  nowIso,
  type ChangeOp,
  type ChangeSet,
  type ChangeSetInput,
  type ChangeSetResult,
  type ChangeSetValidationIssue,
  type KGNode,
  type NodeRef,
  type Principal,
  type Provenance,
} from '@nexus/contracts';
import type { GraphReader } from './graph.ts';
import { flattenProperties, jsonEqual } from './text.ts';

type Stats = ChangeSet['stats'];
const emptyStats = (): Stats => ({ nodesCreated: 0, nodesUpdated: 0, edgesCreated: 0, retracted: 0, superseded: 0 });

interface OpCtx {
  csId: string;
  now: string;
  provenance: Provenance;
  issues: ChangeSetValidationIssue[];
  stats: Stats;
  touchedNodes: Set<string>;
  touchedEdges: Set<string>;
  /** node id → index of the op that created/updated it in this change set */
  writtenInCs: Map<string, number>;
}

const refLabel = (ref: NodeRef) => ('id' in ref ? `id:${ref.id}` : `${ref.type} ${ref.key}`);

/** Shallow merge; `null` deletes a property. */
function mergeProps(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

/** Decision considered "active" for contradiction rule (b). */
const isActiveDecision = (n: KGNode) => n.type === 'Decision' && n.status === 'active' && n.properties.status !== 'superseded';

export class Gatekeeper {
  constructor(
    private readonly db: DatabaseSync,
    private readonly reader: GraphReader,
  ) {}

  propose(principal: Principal, rawInput: unknown): ChangeSetResult {
    const csId = newId('cs');
    const now = nowIso();
    const author = principal?.kind === 'human' ? `human:${principal.id}` : String(principal?.id ?? 'unknown');

    // 1. permission
    if (!principal || !Array.isArray(principal.permissions) || !principal.permissions.includes('brain:write')) {
      return this.reject(csId, now, author, rawInput, [
        { opIndex: null, code: 'FORBIDDEN', message: `Principal "${principal?.id ?? '?'}" lacks permission brain:write` },
      ]);
    }

    // 2. schema
    const parsed = ChangeSetInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const issues: ChangeSetValidationIssue[] = parsed.error.issues.slice(0, 50).map((iss) => ({
        opIndex: iss.path[0] === 'ops' && typeof iss.path[1] === 'number' ? iss.path[1] : null,
        code: 'SCHEMA',
        message: `${iss.path.join('.') || '(root)'}: ${iss.message}`,
      }));
      return this.reject(csId, now, author, rawInput, issues);
    }
    const input = parsed.data;

    // 3. provenance
    const issues: ChangeSetValidationIssue[] = [];
    const prov = input.provenance;
    if (prov.source === 'agent' && prov.evidence.length === 0) {
      issues.push({ opIndex: null, code: 'MISSING_PROVENANCE', message: 'provenance.evidence is required when source is "agent"' });
    }
    if (principal.kind === 'agent') {
      if (prov.agentId && prov.agentId !== principal.id) {
        issues.push({ opIndex: null, code: 'INVALID', message: `provenance.agentId "${prov.agentId}" does not match principal "${principal.id}"` });
      }
      if (prov.source === 'seed' || prov.source === 'human') {
        issues.push({ opIndex: null, code: 'INVALID', message: `agent principals cannot claim provenance.source "${prov.source}"` });
      }
    }
    if (issues.length) return this.reject(csId, now, author, input, issues);

    const provenance: Provenance = {
      ...prov,
      ...(prov.agentId || principal.kind !== 'agent' ? {} : { agentId: principal.id }),
      ...(prov.runId || !input.runId ? {} : { runId: input.runId }),
    };
    const ctx: OpCtx = {
      csId,
      now,
      provenance,
      issues,
      stats: emptyStats(),
      touchedNodes: new Set(),
      touchedEdges: new Set(),
      writtenInCs: new Map(),
    };

    // 4. validate + apply atomically
    this.db.exec('BEGIN IMMEDIATE');
    let committed: ChangeSet | null = null;
    try {
      input.ops.forEach((op, i) => this.applyOp(op, i, ctx));
      this.checkInvariants(ctx);
      if (ctx.issues.length === 0) {
        const seq = this.nextSeq();
        committed = {
          id: csId,
          seq,
          author,
          runId: input.runId ?? prov.runId ?? null,
          summary: input.summary,
          ops: input.ops,
          status: 'applied',
          issues: [],
          stats: ctx.stats,
          touchedNodeIds: [...ctx.touchedNodes],
          touchedEdgeIds: [...ctx.touchedEdges],
          provenance,
          createdAt: now,
        };
        this.insertChangeSet(committed);
        this.db.exec('COMMIT');
      } else {
        this.db.exec('ROLLBACK');
      }
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      ctx.issues.push({ opIndex: null, code: 'INVALID', message: `Internal error while applying change set: ${(err as Error).message}` });
      committed = null;
    }
    if (committed) return { ok: true, changeset: committed };
    ctx.issues.sort((a, b) => (a.opIndex ?? -1) - (b.opIndex ?? -1));
    return this.reject(csId, now, author, input, ctx.issues);
  }

  // ---------------------------------------------------------------------------------------------

  private nextSeq(): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM kg_changesets').get() as { s: number };
    return Number(r.s);
  }

  private insertChangeSet(cs: ChangeSet) {
    this.db
      .prepare(
        `INSERT INTO kg_changesets (id, seq, author, run_id, summary, ops, status, issues, stats, touched, provenance, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cs.id,
        cs.seq,
        cs.author,
        cs.runId,
        cs.summary,
        JSON.stringify(cs.ops),
        cs.status,
        JSON.stringify(cs.issues),
        JSON.stringify(cs.stats),
        JSON.stringify({ nodes: cs.touchedNodeIds, edges: cs.touchedEdgeIds }),
        JSON.stringify(cs.provenance),
        cs.createdAt,
      );
  }

  /** Records a rejected change set (its own small transaction) and returns the failure result. */
  private reject(csId: string, now: string, author: string, input: unknown, issues: ChangeSetValidationIssue[]): ChangeSetResult {
    const raw = (input ?? {}) as Partial<ChangeSetInput> & Record<string, unknown>;
    const prov = (raw.provenance && typeof raw.provenance === 'object' ? raw.provenance : { source: 'agent', evidence: [] }) as Provenance;
    this.db.exec('BEGIN IMMEDIATE');
    let cs: ChangeSet;
    try {
      cs = {
        id: csId,
        seq: this.nextSeq(),
        author,
        runId: typeof raw.runId === 'string' ? raw.runId : typeof prov.runId === 'string' ? prov.runId : null,
        summary: typeof raw.summary === 'string' && raw.summary ? raw.summary : '(sin resumen)',
        ops: (Array.isArray(raw.ops) ? raw.ops : []) as ChangeOp[],
        status: 'rejected',
        issues,
        stats: emptyStats(),
        touchedNodeIds: [],
        touchedEdgeIds: [],
        provenance: { ...prov, evidence: Array.isArray(prov.evidence) ? prov.evidence : [] },
        createdAt: now,
      };
      this.insertChangeSet(cs);
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
    return { ok: false, changeset: cs, issues };
  }

  private issue(ctx: OpCtx, opIndex: number | null, code: ChangeSetValidationIssue['code'], message: string) {
    ctx.issues.push({ opIndex, code, message });
  }

  private resolve(ref: NodeRef): KGNode | null {
    return 'id' in ref ? this.reader.nodeById(ref.id) : this.reader.nodeByTypeKey(ref.type, ref.key);
  }

  private resolveOrIssue(ref: NodeRef, i: number, ctx: OpCtx, role: string): KGNode | null {
    const n = this.resolve(ref);
    if (!n) this.issue(ctx, i, 'UNKNOWN_REF', `${role} ${refLabel(ref)} does not exist (nor was it created earlier in this change set)`);
    return n;
  }

  private applyOp(op: ChangeOp, i: number, ctx: OpCtx) {
    switch (op.op) {
      case 'upsert_node':
        return this.upsertNode(op, i, ctx);
      case 'add_edge':
        return this.addEdge(op, i, ctx);
      case 'supersede_node':
        return this.supersedeNode(op, i, ctx);
      case 'retract_node':
        return this.retractNode(op, i, ctx);
      case 'retract_edge':
        return this.retractEdge(op, i, ctx);
    }
  }

  private upsertNode(op: Extract<ChangeOp, { op: 'upsert_node' }>, i: number, ctx: OpCtx) {
    const existing = this.reader.nodeByTypeKey(op.type, op.key);
    if (!existing) {
      if (op.baseVersion !== undefined && op.baseVersion !== 0) {
        this.issue(ctx, i, 'VERSION_CONFLICT', `${op.key} does not exist (baseVersion ${op.baseVersion} given)`);
        return;
      }
      const id = newId('node');
      const props = mergeProps({}, op.properties);
      this.db
        .prepare(`INSERT INTO kg_nodes (id, type, key, current_version, status, created_at, updated_at) VALUES (?, ?, ?, 1, 'active', ?, ?)`)
        .run(id, op.type, op.key, ctx.now, ctx.now);
      this.insertVersion(id, 1, op.label, props, 'active', ctx);
      this.ftsIndex(id, op.type, op.key, op.label, props);
      ctx.stats.nodesCreated++;
      ctx.touchedNodes.add(id);
      ctx.writtenInCs.set(id, i);
      return;
    }

    const merged = mergeProps(existing.properties, op.properties);
    if (op.label === existing.label && jsonEqual(merged, existing.properties)) return; // identical ⇒ no-op

    // Contradiction (a): the statement of an active BusinessRule is immutable — create a new rule and supersede.
    if (
      existing.type === 'BusinessRule' &&
      existing.status === 'active' &&
      existing.properties.statement !== undefined &&
      !jsonEqual(merged.statement, existing.properties.statement) &&
      !this.createdInThisCs(existing, ctx) // a rule created in this same change set can still be amended
    ) {
      this.issue(
        ctx,
        i,
        'CONTRADICTION',
        `Cannot change the statement of active business rule ${existing.key} in place: create a new BusinessRule node and supersede_node the old one`,
      );
      return;
    }

    if (ctx.writtenInCs.has(existing.id)) {
      // Already written in this change set ⇒ amend that version instead of creating another one.
      this.db
        .prepare(`UPDATE kg_node_versions SET label = ?, properties = ? WHERE node_id = ? AND version = ?`)
        .run(op.label, JSON.stringify(merged), existing.id, existing.version);
      if (existing.status === 'active') this.ftsIndex(existing.id, existing.type, existing.key, op.label, merged);
      ctx.writtenInCs.set(existing.id, i);
      return;
    }

    if (op.baseVersion === undefined) {
      this.issue(ctx, i, 'VERSION_CONFLICT', `${existing.key} already exists (version ${existing.version}): baseVersion is required to update it`);
      return;
    }
    if (op.baseVersion !== existing.version) {
      this.issue(ctx, i, 'VERSION_CONFLICT', `${existing.key}: stale baseVersion ${op.baseVersion}, current version is ${existing.version}`);
      return;
    }

    const next = existing.version + 1;
    // Non-active nodes keep their status (updating facts about an obsolete node does not resurrect it).
    const status = existing.status;
    this.db
      .prepare(`UPDATE kg_node_versions SET valid_to = COALESCE(valid_to, ?), status = 'superseded' WHERE node_id = ? AND version = ?`)
      .run(ctx.now, existing.id, existing.version);
    this.insertVersion(existing.id, next, op.label, merged, status, ctx);
    if (status !== 'active') this.db.prepare(`UPDATE kg_node_versions SET valid_to = ? WHERE node_id = ? AND version = ?`).run(ctx.now, existing.id, next);
    this.db.prepare(`UPDATE kg_nodes SET current_version = ?, updated_at = ? WHERE id = ?`).run(next, ctx.now, existing.id);
    if (status === 'active') this.ftsIndex(existing.id, existing.type, existing.key, op.label, merged);
    ctx.stats.nodesUpdated++;
    ctx.touchedNodes.add(existing.id);
    ctx.writtenInCs.set(existing.id, i);
  }

  private createdInThisCs(n: KGNode, ctx: OpCtx): boolean {
    return n.changesetId === ctx.csId && n.version === 1;
  }

  private addEdge(op: Extract<ChangeOp, { op: 'add_edge' }>, i: number, ctx: OpCtx) {
    const from = this.resolveOrIssue(op.from, i, ctx, 'from');
    const to = this.resolveOrIssue(op.to, i, ctx, 'to');
    if (!from || !to) return;
    if (from.id === to.id) return this.issue(ctx, i, 'INVALID', `self-referencing ${op.type} edge on ${from.key}`);
    for (const n of [from, to]) {
      if (n.status === 'retracted') return this.issue(ctx, i, 'INVALID', `cannot link retracted node ${n.key}`);
    }
    if (this.reader.activeEdge(op.type, from.id, to.id)) return; // duplicate ⇒ silently skipped
    this.insertEdge(op.type, from.id, to.id, op.properties, ctx);
  }

  private insertEdge(type: string, fromId: string, toId: string, props: Record<string, unknown>, ctx: OpCtx): string {
    const id = newId('edge');
    this.db
      .prepare(
        `INSERT INTO kg_edges (id, type, from_id, to_id, properties, valid_from, valid_to, changeset_id, provenance) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(id, type, fromId, toId, JSON.stringify(props ?? {}), ctx.now, ctx.csId, JSON.stringify(ctx.provenance));
    ctx.stats.edgesCreated++;
    ctx.touchedEdges.add(id);
    return id;
  }

  private supersedeNode(op: Extract<ChangeOp, { op: 'supersede_node' }>, i: number, ctx: OpCtx) {
    const target = this.resolveOrIssue(op.target, i, ctx, 'target');
    const by = this.resolveOrIssue(op.by, i, ctx, 'by');
    if (!target || !by) return;
    if (target.id === by.id) return this.issue(ctx, i, 'INVALID', `a node cannot supersede itself (${target.key})`);
    if (target.status !== 'active') return this.issue(ctx, i, 'INVALID', `${target.key} is already ${target.status}`);
    if (by.status !== 'active') return this.issue(ctx, i, 'INVALID', `replacement ${by.key} is ${by.status}`);
    this.closeCurrentVersion(target, 'superseded', ctx);
    if (!this.reader.activeEdge('SUPERSEDES', by.id, target.id)) {
      this.insertEdge('SUPERSEDES', by.id, target.id, { reason: op.reason }, ctx);
    }
    ctx.stats.superseded++;
    ctx.touchedNodes.add(target.id);
    ctx.touchedNodes.add(by.id);
  }

  private retractNode(op: Extract<ChangeOp, { op: 'retract_node' }>, i: number, ctx: OpCtx) {
    const target = this.resolveOrIssue(op.target, i, ctx, 'target');
    if (!target || target.status === 'retracted') return; // already retracted ⇒ no-op
    this.closeCurrentVersion(target, 'retracted', ctx);
    for (const e of this.reader.edgesOf(target.id, { direction: 'both', activeOnly: true })) {
      this.db.prepare(`UPDATE kg_edges SET valid_to = ? WHERE id = ?`).run(ctx.now, e.id);
      ctx.touchedEdges.add(e.id);
    }
    ctx.stats.retracted++;
    ctx.touchedNodes.add(target.id);
  }

  private retractEdge(op: Extract<ChangeOp, { op: 'retract_edge' }>, i: number, ctx: OpCtx) {
    const from = this.resolveOrIssue(op.from, i, ctx, 'from');
    const to = this.resolveOrIssue(op.to, i, ctx, 'to');
    if (!from || !to) return;
    const e = this.reader.activeEdge(op.type, from.id, to.id);
    if (!e) return this.issue(ctx, i, 'UNKNOWN_REF', `no active ${op.type} edge ${from.key} → ${to.key}`);
    this.db.prepare(`UPDATE kg_edges SET valid_to = ? WHERE id = ?`).run(ctx.now, e.id);
    ctx.stats.retracted++;
    ctx.touchedEdges.add(e.id);
  }

  private closeCurrentVersion(n: KGNode, status: 'superseded' | 'retracted', ctx: OpCtx) {
    this.db
      .prepare(`UPDATE kg_node_versions SET status = ?, valid_to = COALESCE(valid_to, ?) WHERE node_id = ? AND version = ?`)
      .run(status, ctx.now, n.id, n.version);
    this.db.prepare(`UPDATE kg_nodes SET status = ?, updated_at = ? WHERE id = ?`).run(status, ctx.now, n.id);
    this.db.prepare(`DELETE FROM kg_fts WHERE node_id = ?`).run(n.id);
  }

  private insertVersion(nodeId: string, version: number, label: string, props: Record<string, unknown>, status: string, ctx: OpCtx) {
    this.db
      .prepare(
        `INSERT INTO kg_node_versions (node_id, version, label, properties, status, valid_from, valid_to, changeset_id, provenance)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(nodeId, version, label, JSON.stringify(props), status, ctx.now, ctx.csId, JSON.stringify(ctx.provenance));
  }

  private ftsIndex(nodeId: string, type: string, key: string, label: string, props: Record<string, unknown>) {
    this.db.prepare(`DELETE FROM kg_fts WHERE node_id = ?`).run(nodeId);
    this.db.prepare(`INSERT INTO kg_fts (node_id, type, key, label, body) VALUES (?, ?, ?, ?, ?)`).run(nodeId, type, key, label, flattenProperties(props));
  }

  /** End-of-change-set invariants evaluated on the resulting state (inside the transaction). */
  private checkInvariants(ctx: OpCtx) {
    for (const [nodeId, opIndex] of ctx.writtenInCs) {
      const n = this.reader.nodeById(nodeId);
      if (!n) continue;

      // (b) at most one active Decision per topic
      if (isActiveDecision(n) && typeof n.properties.topic === 'string' && n.properties.topic) {
        const clash = this.reader
          .nodesByType('Decision')
          .find((d) => d.id !== n.id && isActiveDecision(d) && d.properties.topic === n.properties.topic);
        if (clash) {
          this.issue(
            ctx,
            opIndex,
            'CONTRADICTION',
            `Decision ${n.key} and ${clash.key} are both active for topic "${String(n.properties.topic)}": supersede_node the old decision in the same change set`,
          );
        }
      }

      // (c) a resolved Incident must be RESOLVED_BY a Solution
      if (n.type === 'Incident' && n.status === 'active' && n.properties.status === 'resolved') {
        const hasSolution = this.reader
          .edgesOf(n.id, { direction: 'out', activeOnly: true, types: ['RESOLVED_BY'] })
          .some((e) => {
            const s = this.reader.nodeById(e.to);
            return s?.type === 'Solution' && s.status !== 'retracted';
          });
        if (!hasSolution) {
          this.issue(ctx, opIndex, 'CONTRADICTION', `Incident ${n.key} is marked resolved but has no RESOLVED_BY edge to a Solution`);
        }
      }
    }
  }
}
