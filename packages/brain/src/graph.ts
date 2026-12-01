/** Synchronous read model over the SQLite graph, shared by the Gatekeeper, ContextEngine and similarity search. */
import type { DatabaseSync } from 'node:sqlite';
import type { ChangeSet, KGEdge, KGEdgeType, KGNode, KGNodeType, Provenance } from '@nexus/contracts';
import { ftsQuery } from './text.ts';

type Row = Record<string, unknown>;

export const NODE_SELECT = `SELECT n.id AS id, n.type AS type, n.key AS key, v.version AS version, v.label AS label,
  v.properties AS properties, v.status AS status, v.valid_from AS valid_from, v.valid_to AS valid_to,
  v.changeset_id AS changeset_id, v.provenance AS provenance
  FROM kg_nodes n JOIN kg_node_versions v ON v.node_id = n.id AND v.version = n.current_version`;

const EDGE_SELECT = `SELECT id, type, from_id, to_id, properties, valid_from, valid_to, changeset_id, provenance FROM kg_edges`;

const parse = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== 'string') return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
};

export function rowToNode(r: Row): KGNode {
  return {
    id: String(r.id),
    type: r.type as KGNodeType,
    key: String(r.key),
    label: String(r.label),
    properties: parse<Record<string, unknown>>(r.properties, {}),
    version: Number(r.version),
    status: r.status as KGNode['status'],
    validFrom: String(r.valid_from),
    validTo: (r.valid_to as string | null) ?? null,
    changesetId: (r.changeset_id as string | null) ?? null,
    provenance: parse<Provenance>(r.provenance, { source: 'seed', evidence: [] }),
  };
}

export function rowToEdge(r: Row): KGEdge {
  return {
    id: String(r.id),
    type: r.type as KGEdgeType,
    from: String(r.from_id),
    to: String(r.to_id),
    properties: parse<Record<string, unknown>>(r.properties, {}),
    validFrom: String(r.valid_from),
    validTo: (r.valid_to as string | null) ?? null,
    changesetId: (r.changeset_id as string | null) ?? null,
    provenance: parse<Provenance>(r.provenance, { source: 'seed', evidence: [] }),
  };
}

export function rowToChangeSet(r: Row): ChangeSet {
  const touched = parse<{ nodes?: string[]; edges?: string[] }>(r.touched, {});
  return {
    id: String(r.id),
    seq: Number(r.seq),
    author: String(r.author),
    runId: (r.run_id as string | null) ?? null,
    summary: String(r.summary),
    ops: parse(r.ops, []),
    status: r.status as ChangeSet['status'],
    issues: parse(r.issues, []),
    stats: parse(r.stats, { nodesCreated: 0, nodesUpdated: 0, edgesCreated: 0, retracted: 0, superseded: 0 }),
    touchedNodeIds: touched.nodes ?? [],
    touchedEdgeIds: touched.edges ?? [],
    provenance: parse<Provenance>(r.provenance, { source: 'seed', evidence: [] }),
    createdAt: String(r.created_at),
  };
}

export interface FtsHit {
  nodeId: string;
  rank: number; // positive, higher = better
  snippet: string;
}

export type Direction = 'out' | 'in' | 'both';

/** Read helpers. All methods are synchronous (node:sqlite) and see uncommitted writes of the current transaction. */
export class GraphReader {
  constructor(protected readonly db: DatabaseSync) {}

  brainVersion(): number {
    const r = this.db.prepare(`SELECT COALESCE(MAX(seq), 0) AS v FROM kg_changesets WHERE status = 'applied'`).get() as Row;
    return Number(r.v);
  }

  nodeById(id: string): KGNode | null {
    const r = this.db.prepare(`${NODE_SELECT} WHERE n.id = ?`).get(id) as Row | undefined;
    return r ? rowToNode(r) : null;
  }

  nodeByTypeKey(type: KGNodeType, key: string): KGNode | null {
    const r = this.db.prepare(`${NODE_SELECT} WHERE n.type = ? AND n.key = ?`).get(type, key) as Row | undefined;
    return r ? rowToNode(r) : null;
  }

  /** Nodes with this key (any type), active ones first. */
  nodesByKey(key: string): KGNode[] {
    const rows = this.db.prepare(`${NODE_SELECT} WHERE n.key = ? ORDER BY (n.status = 'active') DESC`).all(key) as Row[];
    return rows.map(rowToNode);
  }

  nodesByIds(ids: string[]): KGNode[] {
    return ids.map((id) => this.nodeById(id)).filter((n): n is KGNode => n !== null);
  }

  nodesByType(type: KGNodeType, opts: { activeOnly?: boolean } = {}): KGNode[] {
    const rows = this.db
      .prepare(`${NODE_SELECT} WHERE n.type = ? ${opts.activeOnly === false ? '' : `AND n.status = 'active'`} ORDER BY n.key`)
      .all(type) as Row[];
    return rows.map(rowToNode);
  }

  allNodes(opts: { includeInactive?: boolean; types?: KGNodeType[]; limit?: number } = {}): KGNode[] {
    const where: string[] = [];
    const params: string[] = [];
    if (!opts.includeInactive) where.push(`n.status = 'active'`);
    if (opts.types?.length) {
      where.push(`n.type IN (${opts.types.map(() => '?').join(',')})`);
      params.push(...opts.types);
    }
    const sql = `${NODE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY n.type, n.key LIMIT ${Math.max(
      1,
      Math.min(opts.limit ?? 2000, 10000),
    )}`;
    return (this.db.prepare(sql).all(...params) as Row[]).map(rowToNode);
  }

  versions(nodeId: string): KGNode[] {
    const rows = this.db
      .prepare(
        `SELECT n.id AS id, n.type AS type, n.key AS key, v.version AS version, v.label AS label, v.properties AS properties,
          v.status AS status, v.valid_from AS valid_from, v.valid_to AS valid_to, v.changeset_id AS changeset_id, v.provenance AS provenance
         FROM kg_node_versions v JOIN kg_nodes n ON n.id = v.node_id WHERE v.node_id = ? ORDER BY v.version DESC`,
      )
      .all(nodeId) as Row[];
    return rows.map(rowToNode);
  }

  edgeById(id: string): KGEdge | null {
    const r = this.db.prepare(`${EDGE_SELECT} WHERE id = ?`).get(id) as Row | undefined;
    return r ? rowToEdge(r) : null;
  }

  edgesOf(nodeId: string, opts: { direction?: Direction; activeOnly?: boolean; types?: readonly KGEdgeType[] } = {}): KGEdge[] {
    const dir = opts.direction ?? 'both';
    const active = opts.activeOnly === false ? '' : 'AND valid_to IS NULL';
    const typeFilter = opts.types?.length ? `AND type IN (${opts.types.map(() => '?').join(',')})` : '';
    const types = (opts.types ?? []) as string[];
    const out: Row[] = [];
    if (dir !== 'in')
      out.push(...(this.db.prepare(`${EDGE_SELECT} WHERE from_id = ? ${active} ${typeFilter} ORDER BY valid_from`).all(nodeId, ...types) as Row[]));
    if (dir !== 'out')
      out.push(...(this.db.prepare(`${EDGE_SELECT} WHERE to_id = ? ${active} ${typeFilter} ORDER BY valid_from`).all(nodeId, ...types) as Row[]));
    return out.map(rowToEdge);
  }

  activeEdge(type: KGEdgeType, fromId: string, toId: string): KGEdge | null {
    const r = this.db
      .prepare(`${EDGE_SELECT} WHERE type = ? AND from_id = ? AND to_id = ? AND valid_to IS NULL LIMIT 1`)
      .get(type, fromId, toId) as Row | undefined;
    return r ? rowToEdge(r) : null;
  }

  activeEdges(limit = 20000): KGEdge[] {
    return (this.db.prepare(`${EDGE_SELECT} WHERE valid_to IS NULL ORDER BY valid_from LIMIT ?`).all(limit) as Row[]).map(rowToEdge);
  }

  allEdges(limit = 20000): KGEdge[] {
    return (this.db.prepare(`${EDGE_SELECT} ORDER BY valid_from LIMIT ?`).all(limit) as Row[]).map(rowToEdge);
  }

  /** Active incidents whose current version has `properties.signature === signature`. */
  incidentsBySignature(signature: string): KGNode[] {
    const rows = this.db
      .prepare(`${NODE_SELECT} WHERE n.type = 'Incident' AND n.status != 'retracted' AND json_extract(v.properties, '$.signature') = ?`)
      .all(signature) as Row[];
    return rows.map(rowToNode);
  }

  /** FTS5 search over active nodes. `text` is free text (sanitized into an OR query). */
  fts(text: string, opts: { types?: readonly KGNodeType[]; limit?: number; prefix?: boolean } = {}): FtsHit[] {
    const q = ftsQuery(text, { prefix: opts.prefix });
    if (!q) return [];
    const types = (opts.types ?? []) as string[];
    const typeFilter = types.length ? `AND type IN (${types.map(() => '?').join(',')})` : '';
    const rows = this.db
      .prepare(
        `SELECT node_id, bm25(kg_fts, 0.0, 0.0, 4.0, 3.0, 1.0) AS score,
           snippet(kg_fts, 4, '«', '»', '…', 14) AS snip_body, snippet(kg_fts, 3, '«', '»', '…', 14) AS snip_label
         FROM kg_fts WHERE kg_fts MATCH ? ${typeFilter} ORDER BY score LIMIT ?`,
      )
      .all(q, ...types, Math.max(1, Math.min(opts.limit ?? 20, 200))) as Row[];
    return rows.map((r) => {
      const body = String(r.snip_body ?? '');
      return {
        nodeId: String(r.node_id),
        rank: -Number(r.score),
        snippet: body.includes('«') ? body : String(r.snip_label ?? body),
      };
    });
  }

  changeSetById(id: string): ChangeSet | null {
    const r = this.db.prepare(`SELECT * FROM kg_changesets WHERE id = ?`).get(id) as Row | undefined;
    return r ? rowToChangeSet(r) : null;
  }

  /** Change sets that touched a node (directly, or through its edges), newest first. */
  changeSetsForNode(nodeId: string): ChangeSet[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM kg_changesets c WHERE c.status = 'applied' AND (
           EXISTS (SELECT 1 FROM json_each(c.touched, '$.nodes') WHERE value = ?)
           OR c.id IN (SELECT changeset_id FROM kg_edges WHERE (from_id = ? OR to_id = ?) AND changeset_id IS NOT NULL)
         ) ORDER BY c.seq DESC LIMIT 100`,
      )
      .all(nodeId, nodeId, nodeId) as Row[];
    return rows.map(rowToChangeSet);
  }
}
