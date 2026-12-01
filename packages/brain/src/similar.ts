/**
 * Similar-incident search (recurrence detection).
 *
 * score = max of
 *   1.0  "misma firma"       same `signature` property
 *   0.6  "mismo componente"  Incident AFFECTS one of the requested components (edge or `components` property)
 *  ≤0.4  "texto similar"     FTS candidates scored by query-token coverage
 * Solutions come from RESOLVED_BY edges, patterns from INSTANCE_OF / CAUSED_BY edges.
 */
import type { KGNode, SimilarIncident } from '@nexus/contracts';
import type { GraphReader } from './graph.ts';
import { flattenProperties, uniqueTokens } from './text.ts';

export interface SimilarInput {
  signature?: string;
  components?: string[];
  text?: string;
  excludeKeys?: string[];
  limit?: number;
}

export const REASON_SIGNATURE = 'misma firma';
export const REASON_COMPONENT = 'mismo componente';
export const REASON_TEXT = 'texto similar';

const MIN_TEXT_COVERAGE = 0.25;

const componentName = (c: string) => c.trim().replace(/^component:/, '');

export function findSimilarIncidents(r: GraphReader, input: SimilarInput): SimilarIncident[] {
  const limit = Math.max(1, Math.min(input.limit ?? 5, 50));
  const exclude = new Set(input.excludeKeys ?? []);
  const best = new Map<string, { node: KGNode; score: number; reason: string }>();

  const consider = (node: KGNode | null, score: number, reason: string) => {
    if (!node || node.type !== 'Incident' || node.status === 'retracted' || exclude.has(node.key)) return;
    const cur = best.get(node.id);
    if (!cur || score > cur.score) best.set(node.id, { node, score, reason });
  };

  // 1. same signature
  if (input.signature) for (const n of r.incidentsBySignature(input.signature)) consider(n, 1, REASON_SIGNATURE);

  // 2. same component (AFFECTS edge, or the `components` property written by GREEN)
  const comps = [...new Set((input.components ?? []).map(componentName).filter(Boolean))];
  if (comps.length) {
    for (const c of comps) {
      const comp = r.nodeByTypeKey('Component', `component:${c}`);
      if (!comp) continue;
      for (const e of r.edgesOf(comp.id, { direction: 'in', activeOnly: true, types: ['AFFECTS'] })) consider(r.nodeById(e.from), 0.6, REASON_COMPONENT);
    }
    const wanted = new Set(comps);
    for (const inc of r.nodesByType('Incident', { activeOnly: false })) {
      const list = inc.properties.components;
      if (Array.isArray(list) && list.some((x) => typeof x === 'string' && wanted.has(componentName(x)))) consider(inc, 0.6, REASON_COMPONENT);
    }
  }

  // 3. text similarity (FTS candidates, scored by token coverage of the query)
  if (input.text && input.text.trim()) {
    const q = uniqueTokens(input.text, 24);
    if (q.length) {
      for (const hit of r.fts(input.text, { types: ['Incident'], limit: 30 })) {
        const node = r.nodeById(hit.nodeId);
        if (!node) continue;
        const doc = new Set(uniqueTokens(`${node.label} ${flattenProperties(node.properties)}`, 400));
        const coverage = q.filter((t) => doc.has(t)).length / q.length;
        if (coverage >= MIN_TEXT_COVERAGE) consider(node, Math.round(0.4 * Math.min(1, coverage) * 1000) / 1000, REASON_TEXT);
      }
    }
  }

  const occurred = (n: KGNode) => String(n.properties.occurredAt ?? n.validFrom);
  const ranked = [...best.values()].sort((a, b) => b.score - a.score || occurred(b.node).localeCompare(occurred(a.node))).slice(0, limit);

  return ranked.map(({ node, score, reason }) => ({
    node,
    score,
    reason,
    solutions: linked(r, node.id, ['RESOLVED_BY']),
    patterns: linked(r, node.id, ['INSTANCE_OF', 'CAUSED_BY']),
  }));
}

function linked(r: GraphReader, fromId: string, types: Array<'RESOLVED_BY' | 'INSTANCE_OF' | 'CAUSED_BY'>): KGNode[] {
  const seen = new Set<string>();
  const out: KGNode[] = [];
  for (const e of r.edgesOf(fromId, { direction: 'out', activeOnly: true, types })) {
    if (seen.has(e.to)) continue;
    seen.add(e.to);
    const n = r.nodeById(e.to);
    if (n && n.status !== 'retracted') out.push(n);
  }
  return out;
}
