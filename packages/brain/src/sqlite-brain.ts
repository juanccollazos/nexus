/** SqliteBrain — BrainService implementation over node:sqlite (MVP adapter; Neo4j/Postgres can implement the same interface). */
import type { DatabaseSync } from 'node:sqlite';
import type {
  BrainService,
  BrainStats,
  ChangeSet,
  ChangeSetInput,
  ChangeSetResult,
  ContextPacket,
  ContextRequest,
  GraphQuery,
  GraphSnapshot,
  KGEdge,
  KGNode,
  KGNodeType,
  NodeDetail,
  Principal,
  SearchHit,
  SimilarIncident,
} from '@nexus/contracts';
import { buildContextPacket } from './context.ts';
import { openDatabase } from './db.ts';
import { Gatekeeper } from './gatekeeper.ts';
import { GraphReader, rowToChangeSet } from './graph.ts';
import { findSimilarIncidents, type SimilarInput } from './similar.ts';

export class SqliteBrain implements BrainService {
  readonly db: DatabaseSync;
  readonly reader: GraphReader;
  private readonly gatekeeper: Gatekeeper;
  private readonly listeners = new Set<(cs: ChangeSet) => void>();
  private closed = false;

  constructor(readonly dbPath: string) {
    this.db = openDatabase(dbPath);
    this.reader = new GraphReader(this.db);
    this.gatekeeper = new Gatekeeper(this.db, this.reader);
  }

  /** True when nothing was ever written (no nodes and no change sets). */
  isEmpty(): boolean {
    const r = this.db.prepare(`SELECT (SELECT COUNT(*) FROM kg_nodes) + (SELECT COUNT(*) FROM kg_changesets WHERE status = 'applied') AS c`).get() as {
      c: number;
    };
    return Number(r.c) === 0;
  }

  // ---- read ----------------------------------------------------------------------------------------

  async stats(): Promise<BrainStats> {
    const byType: Record<string, number> = {};
    for (const r of this.db.prepare(`SELECT type, COUNT(*) AS c FROM kg_nodes WHERE status = 'active' GROUP BY type ORDER BY type`).all() as Array<{
      type: string;
      c: number;
    }>)
      byType[r.type] = Number(r.c);
    const count = (sql: string) => Number((this.db.prepare(sql).get() as { c: number }).c);
    const last = this.db.prepare(`SELECT created_at FROM kg_changesets WHERE status = 'applied' ORDER BY seq DESC LIMIT 1`).get() as
      | { created_at: string }
      | undefined;
    return {
      brainVersion: this.reader.brainVersion(),
      nodes: Object.values(byType).reduce((a, b) => a + b, 0),
      edges: count(`SELECT COUNT(*) AS c FROM kg_edges WHERE valid_to IS NULL`),
      byType,
      changesets: {
        applied: count(`SELECT COUNT(*) AS c FROM kg_changesets WHERE status = 'applied'`),
        rejected: count(`SELECT COUNT(*) AS c FROM kg_changesets WHERE status = 'rejected'`),
      },
      lastChangeAt: last?.created_at ?? null,
    };
  }

  async getGraph(q: GraphQuery = {}): Promise<GraphSnapshot> {
    const r = this.reader;
    const brainVersion = r.brainVersion();
    const includeInactive = !!q.includeInactive;
    const limit = Math.max(1, Math.min(q.limit ?? 2000, 10000));
    const typeOk = (n: KGNode) => !q.types?.length || q.types.includes(n.type);

    if (q.changesetId) {
      const cs = r.changeSetById(q.changesetId);
      if (!cs) return { brainVersion, nodes: [], edges: [] };
      const edges = cs.touchedEdgeIds.map((id) => r.edgeById(id)).filter((e): e is KGEdge => e !== null);
      const ids = new Set([...cs.touchedNodeIds, ...edges.flatMap((e) => [e.from, e.to])]);
      const nodes = r.nodesByIds([...ids]).filter(typeOk).slice(0, limit);
      return { brainVersion, nodes, edges };
    }

    if (q.around) {
      const center = r.nodeById(q.around);
      if (!center) return { brainVersion, nodes: [], edges: [] };
      const depth = Math.max(0, Math.min(q.depth ?? 1, 4));
      const nodes = new Map<string, KGNode>([[center.id, center]]);
      const edges = new Map<string, KGEdge>();
      let frontier = [center.id];
      for (let d = 0; d < depth && frontier.length && nodes.size < limit; d++) {
        const next: string[] = [];
        for (const id of frontier) {
          for (const e of r.edgesOf(id, { direction: 'both', activeOnly: !includeInactive })) {
            const other = e.from === id ? e.to : e.from;
            const n = nodes.get(other) ?? r.nodeById(other);
            if (!n || (!includeInactive && n.status !== 'active') || !typeOk(n)) continue;
            edges.set(e.id, e);
            if (!nodes.has(other)) {
              if (nodes.size >= limit) continue;
              nodes.set(other, n);
              next.push(other);
            }
          }
        }
        frontier = next;
      }
      return { brainVersion, nodes: [...nodes.values()], edges: [...edges.values()].filter((e) => nodes.has(e.from) && nodes.has(e.to)) };
    }

    const nodes = r.allNodes({ includeInactive, types: q.types, limit });
    const ids = new Set(nodes.map((n) => n.id));
    const edges = (includeInactive ? r.allEdges() : r.activeEdges()).filter((e) => ids.has(e.from) && ids.has(e.to));
    return { brainVersion, nodes, edges };
  }

  async getNode(id: string): Promise<NodeDetail | null> {
    const r = this.reader;
    const node = r.nodeById(id);
    if (!node) return null;
    const sortEdges = (a: { edge: KGEdge }, b: { edge: KGEdge }) => Number(a.edge.validTo !== null) - Number(b.edge.validTo !== null);
    const outgoing = r
      .edgesOf(id, { direction: 'out', activeOnly: false })
      .map((edge) => ({ edge, node: r.nodeById(edge.to) }))
      .filter((x): x is { edge: KGEdge; node: KGNode } => x.node !== null)
      .sort(sortEdges);
    const incoming = r
      .edgesOf(id, { direction: 'in', activeOnly: false })
      .map((edge) => ({ edge, node: r.nodeById(edge.from) }))
      .filter((x): x is { edge: KGEdge; node: KGNode } => x.node !== null)
      .sort(sortEdges);
    return { node, versions: r.versions(id), outgoing, incoming, changesets: r.changeSetsForNode(id) };
  }

  async getNodeByKey(type: KGNodeType, key: string): Promise<KGNode | null> {
    return this.reader.nodeByTypeKey(type, key);
  }

  async search(text: string, opts: { types?: KGNodeType[]; limit?: number } = {}): Promise<SearchHit[]> {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 200));
    const hits: SearchHit[] = [];
    const seen = new Set<string>();
    // Exact key match first (e.g. "component:pricing").
    const trimmed = text.trim();
    if (/^[a-z]+:\S+$/i.test(trimmed)) {
      for (const n of this.reader.nodesByKey(trimmed)) {
        if (n.status !== 'active' || (opts.types?.length && !opts.types.includes(n.type))) continue;
        hits.push({ node: n, score: 1, snippet: n.label });
        seen.add(n.id);
      }
    }
    const fts = this.reader.fts(text, { types: opts.types, limit: limit + seen.size, prefix: true });
    const top = fts[0]?.rank ?? 1;
    for (const h of fts) {
      if (seen.has(h.nodeId)) continue;
      const node = this.reader.nodeById(h.nodeId);
      if (!node || node.status !== 'active') continue;
      hits.push({ node, score: Math.round((h.rank / (top || 1)) * 1000) / 1000, snippet: h.snippet || node.label });
      seen.add(node.id);
    }
    return hits.slice(0, limit);
  }

  async findSimilarIncidents(input: SimilarInput): Promise<SimilarIncident[]> {
    return findSimilarIncidents(this.reader, input ?? {});
  }

  async buildContext(req: ContextRequest): Promise<ContextPacket> {
    return buildContextPacket(this.reader, req);
  }

  // ---- write ---------------------------------------------------------------------------------------

  async proposeChangeSet(principal: Principal, input: ChangeSetInput): Promise<ChangeSetResult> {
    const result = this.gatekeeper.propose(principal, input);
    for (const l of this.listeners) {
      try {
        l(result.changeset);
      } catch (err) {
        console.error('[brain] onChangeSet listener failed:', (err as Error).message);
      }
    }
    return result;
  }

  async listChangeSets(opts: { limit?: number; runId?: string; status?: 'applied' | 'rejected' } = {}): Promise<ChangeSet[]> {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.runId) {
      where.push('run_id = ?');
      params.push(opts.runId);
    }
    if (opts.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    params.push(Math.max(1, Math.min(opts.limit ?? 50, 1000)));
    const rows = this.db
      .prepare(`SELECT * FROM kg_changesets ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY seq DESC LIMIT ?`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToChangeSet);
  }

  async getChangeSet(id: string): Promise<ChangeSet | null> {
    return this.reader.changeSetById(id);
  }

  onChangeSet(listener: (cs: ChangeSet) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.db.close();
  }
}
