/**
 * ELK layered layout (left → right) for a CompiledGraph. Subworkflow nodes become compound groups whose
 * children are laid out top → bottom inside them. Loop back-edges are excluded from the layout and drawn
 * as arcs above the graph.
 */
import type { ELK as ElkInstance, ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { CompiledGraph, GraphEdge, GraphNode } from '@nexus/contracts';

// elkjs (~1.4 MB) is code-split: loaded on first layout (or preloaded by the Workflow view).
let elkPromise: Promise<ElkInstance> | null = null;
export function loadElk(): Promise<ElkInstance> {
  elkPromise ??= import('elkjs/lib/elk.bundled.js')
    .then(({ default: ELK }) => new ELK() as ElkInstance)
    .catch((e) => {
      elkPromise = null; // allow a retry (e.g. chunk fetch failed while the dev server restarted)
      throw e;
    });
  return elkPromise;
}

export const NODE_SIZE: Record<GraphNode['kind'], { w: number; h: number }> = {
  agent: { w: 218, h: 112 },
  system: { w: 186, h: 76 },
  condition: { w: 132, h: 112 },
  gate: { w: 200, h: 84 },
  subworkflow: { w: 260, h: 120 }, // only used when the group has no children
};

export interface LaidOutNode {
  id: string;
  x: number; // relative to parent (React Flow semantics)
  y: number;
  absX: number;
  absY: number;
  w: number;
  h: number;
  parentId?: string;
  isGroup: boolean;
}

export interface Layout {
  nodes: Map<string, LaidOutNode>;
  edges: GraphEdge[]; // visible non-loop edges
  hiddenInferred: number;
  loops: GraphEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

/** Hide inferred edges that are implied by another path (transitive reduction of inferred edges only). */
export function visibleEdges(graph: CompiledGraph, showAllInferred: boolean): { edges: GraphEdge[]; hidden: number } {
  const dag = graph.edges.filter((e) => e.kind !== 'loop');
  if (showAllInferred) return { edges: dag, hidden: 0 };
  const out = new Map<string, GraphEdge[]>();
  for (const e of dag) (out.get(e.source) ?? out.set(e.source, []).get(e.source)!).push(e);
  const reachableWithout = (from: string, to: string, skip: GraphEdge) => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const n = stack.pop()!;
      for (const e of out.get(n) ?? []) {
        if (e === skip) continue;
        if (e.target === to) return true;
        if (!seen.has(e.target)) {
          seen.add(e.target);
          stack.push(e.target);
        }
      }
    }
    return false;
  };
  const kept: GraphEdge[] = [];
  let hidden = 0;
  for (const e of dag) {
    if (e.kind === 'inferred' && !(e.conditional && e.label) && reachableWithout(e.source, e.target, e)) hidden++;
    else kept.push(e);
  }
  return { edges: kept, hidden };
}

/** Layouts depend only on the graph structure: cache them (the same DAG is re-laid out on every run switch). */
const layoutCache = new Map<string, Promise<Layout>>();
/** Already-resolved layouts, readable synchronously (no spinner flash when switching between runs). */
const resolvedLayouts = new Map<string, Layout>();
const LAYOUT_CACHE_MAX = 40;

export function peekLayout(key: string): Layout | undefined {
  return resolvedLayouts.get(key);
}

export function layoutKey(graph: CompiledGraph, showAllInferred: boolean): string {
  return `${graph.workflowId}@${graph.version}|${graph.nodes.map((n) => `${n.id}:${n.kind}:${n.parentId ?? ''}`).join(',')}|${graph.edges.map((e) => e.id).join(',')}|${showAllInferred}`;
}

export function layoutGraph(graph: CompiledGraph, showAllInferred = false): Promise<Layout> {
  const key = layoutKey(graph, showAllInferred);
  const hit = layoutCache.get(key);
  if (hit) return hit;
  const p = computeLayout(graph, showAllInferred).then(
    (l) => {
      resolvedLayouts.set(key, l);
      return l;
    },
    (e) => {
      layoutCache.delete(key);
      throw e;
    },
  );
  layoutCache.set(key, p);
  if (layoutCache.size > LAYOUT_CACHE_MAX) {
    const oldest = layoutCache.keys().next().value as string;
    layoutCache.delete(oldest);
    resolvedLayouts.delete(oldest);
  }
  return p;
}

async function computeLayout(graph: CompiledGraph, showAllInferred: boolean): Promise<Layout> {
  const elk = await loadElk();
  const { edges, hidden } = visibleEdges(graph, showAllInferred);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const childrenOf = new Map<string, GraphNode[]>();
  for (const n of graph.nodes) if (n.parentId) (childrenOf.get(n.parentId) ?? childrenOf.set(n.parentId, []).get(n.parentId)!).push(n);

  const elkEdge = (e: GraphEdge): ElkExtendedEdge => ({ id: e.id, sources: [e.source], targets: [e.target] });
  const toElk = (n: GraphNode): ElkNode => {
    const kids = childrenOf.get(n.id);
    if (n.kind === 'subworkflow' && kids?.length) {
      const kidIds = new Set(kids.map((k) => k.id));
      return {
        id: n.id,
        layoutOptions: {
          'elk.algorithm': 'layered',
          'elk.direction': 'DOWN',
          'elk.padding': '[top=56,left=16,bottom=16,right=16]',
          'elk.spacing.nodeNode': '28',
          'elk.layered.spacing.nodeNodeBetweenLayers': '34',
        },
        children: kids.map(toElk),
        edges: edges.filter((e) => kidIds.has(e.source) && kidIds.has(e.target)).map(elkEdge),
      };
    }
    const s = NODE_SIZE[n.kind] ?? NODE_SIZE.system;
    return { id: n.id, width: s.w, height: s.h };
  };

  const top = graph.nodes.filter((n) => !n.parentId || !byId.has(n.parentId));
  const topIds = new Set(top.map((n) => n.id));
  const root: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.spacing.nodeNode': '30',
      'elk.layered.spacing.nodeNodeBetweenLayers': '52',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.alignment': 'CENTER',
      'elk.padding': '[top=90,left=24,bottom=24,right=24]',
    },
    children: top.map(toElk),
    edges: edges.filter((e) => topIds.has(e.source) && topIds.has(e.target)).map(elkEdge),
  };

  const res = await elk.layout(root);
  const nodes = new Map<string, LaidOutNode>();
  const walk = (en: ElkNode, parent: LaidOutNode | null) => {
    for (const c of en.children ?? []) {
      const ln: LaidOutNode = {
        id: c.id,
        x: c.x ?? 0,
        y: c.y ?? 0,
        absX: (parent?.absX ?? 0) + (c.x ?? 0),
        absY: (parent?.absY ?? 0) + (c.y ?? 0),
        w: c.width ?? 0,
        h: c.height ?? 0,
        parentId: parent?.id,
        isGroup: !!c.children?.length,
      };
      nodes.set(c.id, ln);
      walk(c, ln);
    }
  };
  walk(res, null);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes.values()) {
    minX = Math.min(minX, n.absX);
    minY = Math.min(minY, n.absY);
    maxX = Math.max(maxX, n.absX + n.w);
    maxY = Math.max(maxY, n.absY + n.h);
  }
  return { nodes, edges, hiddenInferred: hidden, loops: graph.edges.filter((e) => e.kind === 'loop'), bounds: { minX, minY, maxX, maxY } };
}

/** Topmost y among nodes laid out between `to` and `from` (inclusive) — used to route loop arcs above them. */
export function loopApexY(layout: Layout, from: string, to: string): number {
  const a = layout.nodes.get(from);
  const b = layout.nodes.get(to);
  if (!a || !b) return 0;
  const x0 = Math.min(a.absX, b.absX);
  const x1 = Math.max(a.absX + a.w, b.absX + b.w);
  let top = Math.min(a.absY, b.absY);
  for (const n of layout.nodes.values()) {
    if (n.parentId) continue;
    if (n.absX + n.w >= x0 && n.absX <= x1) top = Math.min(top, n.absY);
  }
  return top - 46;
}
