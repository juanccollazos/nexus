/** Live DAG canvas (React Flow + ELK). Reused by the Workflow view and the run detail (mini DAG / replay). */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  getViewportForBounds,
  useReactFlow,
  type Edge,
  type Node,
} from '@xyflow/react';
import { Eye, EyeOff, Loader } from 'lucide-react';
import type { CompiledGraph, NodeRunView } from '@nexus/contracts';
import { identityOf, statusMeta } from '../../lib/meta';
import { useNexus, type GateInfo, type LoopInfo } from '../../store/store';
import { layoutGraph, layoutKey, loopApexY, peekLayout, type Layout } from './layout';
import { ActiveSteps, activeItems } from './ActiveSteps';
import { nodeTypes, type FlowNode, type NodeFlag } from './nodes';
import { EDGE_COLORS, edgeTypes, type EdgeState, type FlowEdgeT, type LoopEdgeT } from './edges';

export interface WorkflowCanvasProps {
  graph: CompiledGraph;
  /** Runtime node states; null = definition mode (no statuses). */
  nodes: NodeRunView[] | null;
  runIteration?: number;
  loop?: LoopInfo | null;
  gates?: GateInfo[];
  selectedNodeId?: string | null;
  onSelectNode?: (id: string | null) => void;
  compact?: boolean;
  className?: string;
  /** Live Workflow view: show the «En curso» overlay (running / waiting steps). */
  activeOverlay?: boolean;
  /** Changing it re-enables auto-fit (e.g. the selected run id). */
  fitKey?: string;
  /** Workflow builder preview: per-node flags (nuevo / modificado / faltante / error). */
  flags?: Record<string, NodeFlag>;
}

function edgeState(src?: NodeRunView, tgt?: NodeRunView): EdgeState {
  if (!src || !tgt) return 'idle';
  if (tgt.status === 'skipped') return 'skipped';
  if (src.status === 'failed' || src.status === 'blocked' || tgt.status === 'upstream_failed') return 'failed';
  if (src.status === 'completed' && (tgt.status === 'running' || tgt.status === 'waiting' || tgt.status === 'ready')) return 'active';
  if (src.status === 'completed') return 'done';
  return 'idle';
}

function loopLabel(graph: CompiledGraph, loopId: string | undefined, iteration: number, live: boolean, info?: LoopInfo | null): string {
  const def = graph.loops.find((l) => l.id === loopId) ?? graph.loops[0];
  const max = info?.maxIterations ?? def?.maxIterations ?? 3;
  const isQa = !!def && (def.feedback?.node === 'qa' || /qa/i.test(def.id));
  const what = isQa ? 'QA falla → reanalizar' : (def?.name ?? 'Loop');
  if (info?.exhausted) return `${what} · agotado ${max}/${max}`;
  if (!live || iteration <= 1) return `Si ${isQa ? 'QA falla' : 'se cumple'} → ${isQa ? 'reanalizar' : 'repetir'} · máx ${max}`;
  return `${what} · iter ${iteration}/${max}`;
}

/**
 * Deterministic fit from the ELK bounds (React Flow's queued fitView never resolves in read-only controlled
 * mode). Re-fits on container resize ONLY while the user has not zoomed/panned by hand; `userMoved` is reset
 * when the graph structure (or `fitKey`) changes and by the fit-view control.
 */
function useAutoFit(layout: Layout | null, key: string, compact: boolean | undefined, containerRef: React.RefObject<HTMLDivElement | null>) {
  const rf = useReactFlow();
  const userMoved = useRef(false);
  const fitRef = useRef<(animate: boolean) => void>(() => undefined);
  useEffect(() => {
    const el = containerRef.current;
    if (!layout || !el) return;
    userMoved.current = false;
    const fit = (animate: boolean) => {
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (!w || !h) return;
      const b = layout.bounds;
      const top = layout.loops.length ? 78 : 12;
      const vp = getViewportForBounds(
        { x: b.minX, y: b.minY - top, width: b.maxX - b.minX, height: b.maxY - b.minY + top },
        w,
        h,
        0.2,
        compact ? 1 : 1.1,
        compact ? '14px' : '34px',
      );
      void rf.setViewport(vp, { duration: animate ? 350 : 0 });
    };
    fitRef.current = fit;
    fit(false);
    const ro = new ResizeObserver(() => {
      if (!userMoved.current) fit(true);
    });
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, layout]);
  const fitNow = useCallback(() => {
    userMoved.current = false;
    fitRef.current(true);
  }, []);
  return { userMoved, fitNow };
}

/** MiniMap colours (module scope: a stable function keeps the minimap from re-rendering its nodes). */
function miniMapNodeColor(n: Node): string {
  const d = (n as FlowNode).data;
  if (d?.g.kind === 'subworkflow') return 'rgba(148,163,184,0.08)';
  return d?.run ? statusMeta(d.run.status).color : '#334155';
}

const EMPTY_LAYOUT_STATE = { key: '', layout: null as Layout | null };

function CanvasInner({
  graph,
  nodes: runNodes,
  runIteration = 1,
  loop,
  gates,
  selectedNodeId,
  onSelectNode,
  compact,
  className,
  activeOverlay,
  fitKey,
  flags,
}: WorkflowCanvasProps) {
  const agents = useNexus((s) => s.agents);
  const [showInferred, setShowInferred] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = runNodes !== null;
  const containerRef = useRef<HTMLDivElement>(null);
  const rf = useReactFlow();

  const structureKey = useMemo(() => layoutKey(graph, showInferred), [graph, showInferred]);
  // cached layouts are read synchronously (switching runs of the same workflow never flashes a spinner)
  const [laidOut, setLaidOut] = useState(EMPTY_LAYOUT_STATE);
  const layout = peekLayout(structureKey) ?? (laidOut.key === structureKey ? laidOut.layout : null);

  useEffect(() => {
    if (peekLayout(structureKey)) return;
    let cancelled = false;
    layoutGraph(graph, showInferred)
      .then((l) => !cancelled && (setLaidOut({ key: structureKey, layout: l }), setError(null)))
      .catch((e) => !cancelled && setError(String(e)));
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [structureKey]);

  const { userMoved, fitNow } = useAutoFit(layout, `${structureKey}#${fitKey ?? ''}`, compact, containerRef);

  // loop flash window
  const [, bump] = useState(0);
  const flashing = !!loop && loop.at > 0 && Date.now() - loop.at < 3600;
  useEffect(() => {
    if (!flashing) return;
    const t = setTimeout(() => bump((x) => x + 1), 3700 - (Date.now() - loop!.at));
    return () => clearTimeout(t);
  }, [flashing, loop]);

  const runById = useMemo(() => new Map((runNodes ?? []).map((n) => [n.nodeId, n])), [runNodes]);
  const flashSet = useMemo(() => new Set(flashing ? loop!.region : []), [flashing, loop]);

  const rfNodes: FlowNode[] = useMemo(() => {
    if (!layout) return [];
    const out: FlowNode[] = [];
    // parents first
    const ordered = [...graph.nodes].sort((a, b) => Number(!!a.parentId) - Number(!!b.parentId));
    for (const g of ordered) {
      const l = layout.nodes.get(g.id);
      if (!l) continue;
      const run = runById.get(g.id) ?? null;
      const agentId = run?.agentId ?? g.agentId ?? null;
      const gate = gates ? ([...gates].reverse().find((x) => x.nodeId === g.id) ?? null) : null;
      out.push({
        id: g.id,
        type: g.kind,
        position: { x: l.x, y: l.y },
        parentId: l.parentId,
        extent: l.parentId ? 'parent' : undefined,
        width: l.w,
        height: l.h,
        selected: selectedNodeId === g.id,
        draggable: false,
        zIndex: l.isGroup ? 0 : 2,
        data: {
          g,
          run,
          identity: g.kind === 'agent' ? identityOf(agentId, agents) : null,
          flash: flashSet.has(g.id),
          gate: gate && (!run || gate.ts >= (run.startedAt ?? '')) ? gate : null,
          live,
          w: l.w,
          h: l.h,
          dim: false,
          flag: flags?.[g.id] ?? null,
        },
      });
    }
    return out;
  }, [layout, graph, runById, agents, flashSet, gates, selectedNodeId, live, flags]);

  const rfEdges: Edge[] = useMemo(() => {
    if (!layout) return [];
    const whenById = new Map(graph.nodes.map((n) => [n.id, n.when]));
    const kindById = new Map(graph.nodes.map((n) => [n.id, n.kind]));
    const edges: Edge[] = layout.edges.map((e) => {
      const st = live ? edgeState(runById.get(e.source), runById.get(e.target)) : 'idle';
      // Label a conditional entry only on the edge coming from the node its `when` evaluates, with a
      // short human label (raw expression in the tooltip). Condition nodes already show their branch
      // ("Sí · continuar") under the diamond, so their outgoing edges stay unlabeled.
      const when = whenById.get(e.target);
      const cond = e.conditional && when && kindById.get(e.source) !== 'condition' ? conditionLabel(when, e.source) : null;
      const fe: FlowEdgeT = {
        id: e.id,
        source: e.source,
        target: e.target,
        sourceHandle: 's',
        targetHandle: 't',
        type: 'flow',
        zIndex: 1,
        markerEnd: { type: MarkerType.ArrowClosed, color: EDGE_COLORS[st], width: 16, height: 16 },
        data: {
          kind: e.kind === 'inferred' ? 'inferred' : 'dependency',
          state: st,
          conditional: !!cond,
          label: cond ?? undefined,
          title: cond ? when : undefined,
          live,
        },
      };
      return fe;
    });
    for (const le of layout.loops) {
      const fired = live && (runIteration > 1 || !!loop);
      const loopEdge: LoopEdgeT = {
        id: e2id(le.id),
        source: le.source,
        target: le.target,
        sourceHandle: 'loop-s',
        targetHandle: 'loop-t',
        type: 'loop',
        zIndex: 3,
        data: {
          apexY: loopApexY(layout, le.source, le.target),
          label: loopLabel(graph, le.loopId, loop?.iteration ?? runIteration, live, loop),
          fired,
          flash: flashing,
          exhausted: !!loop?.exhausted,
          live,
        },
      };
      edges.push(loopEdge);
    }
    return edges;
  }, [layout, graph, runById, live, runIteration, loop, flashing]);

  const showOverlay = !!activeOverlay && !compact && !!runNodes;
  const overlayItems = useMemo(() => (showOverlay && runNodes ? activeItems(graph, runNodes, agents) : []), [showOverlay, graph, runNodes, agents]);
  const expectMore = !!runNodes?.some((n) => n.status === 'pending' || n.status === 'ready');
  const focusNode = useCallback(
    (id: string) => {
      const l = layout?.nodes.get(id);
      const el = containerRef.current;
      if (!l || !el) return;
      userMoved.current = true; // a later container resize must not undo this zoom
      const zoom = Math.max(rf.getZoom(), 1.05);
      // the node drawer (500 px, max 50%) opens on the right: centre the node in the remaining area
      const drawer = Math.min(500, el.clientWidth * 0.5);
      void rf.setCenter(l.absX + l.w / 2 + drawer / 2 / zoom, l.absY + l.h / 2, { zoom, duration: 600 });
      onSelectNode?.(id);
    },
    [layout, rf, onSelectNode, userMoved],
  );

  return (
    <div
      ref={containerRef}
      className={clsx('relative h-full w-full bg-dots', className)}
      // minimap drags / wheel are applied programmatically (no source event in onMoveStart): flag them here
      onPointerDownCapture={(e) => {
        if ((e.target as Element).closest?.('.react-flow__minimap')) userMoved.current = true;
      }}
      onWheelCapture={(e) => {
        if ((e.target as Element).closest?.('.react-flow__minimap')) userMoved.current = true;
      }}
    >
      {!layout && !error && (
        <div className="absolute inset-0 flex items-center justify-center text-fg-subtle">
          <Loader size={18} className="animate-spin" />
        </div>
      )}
      {error && <div className="absolute inset-0 flex items-center justify-center text-xs text-red-300">Error de layout: {error}</div>}
      <ReactFlow
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        forceColorMode="dark"
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable
        minZoom={0.2}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, n) => onSelectNode?.(n.id)}
        onPaneClick={() => onSelectNode?.(null)}
        onMoveStart={(event) => {
          // user gesture (wheel / drag / pinch); programmatic viewport changes have no source event
          if (event) userMoved.current = true;
        }}
        zoomOnScroll={!compact}
        panOnScroll={false}
        preventScrolling={!compact}
      >
        {!compact && <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="rgba(148,163,184,0.16)" />}
        <Controls
          showInteractive={false}
          position="bottom-right"
          className={compact ? '!scale-90' : undefined}
          onZoomIn={() => {
            userMoved.current = true;
          }}
          onZoomOut={() => {
            userMoved.current = true;
          }}
          onFitView={fitNow}
        />
        {!compact && <MiniMap position="top-right" pannable zoomable nodeColor={miniMapNodeColor} nodeStrokeWidth={0} style={MINIMAP_STYLE} />}
      </ReactFlow>
      {showOverlay && <ActiveSteps items={overlayItems} expectMore={expectMore} selectedNodeId={selectedNodeId} onFocus={focusNode} />}
      {!compact && layout && (
        <div className="pointer-events-auto absolute bottom-3 left-3 flex items-center gap-3 rounded-lg border border-line bg-surface-1/90 px-3 py-1.5 text-[10.5px] text-fg-subtle backdrop-blur">
          <LegendLine label="Dependencia" />
          <LegendLine label="Inferida" dotted />
          <LegendLine label="Activa" color="#60a5fa" dashed />
          <LegendLine label="Loop" color="#f59e0b" dashed />
          <button
            className="flex items-center gap-1 rounded px-1.5 py-0.5 text-fg-muted hover:bg-surface-3 hover:text-fg"
            onClick={() => setShowInferred((s) => !s)}
            title="Las dependencias inferidas redundantes (implicadas por otro camino) se ocultan para legibilidad"
          >
            {showInferred ? <EyeOff size={11} /> : <Eye size={11} />}
            {showInferred ? 'Ocultar redundantes' : `Mostrar todas las inferidas${layout.hiddenInferred ? ` (+${layout.hiddenInferred})` : ''}`}
          </button>
        </div>
      )}
    </div>
  );
}

const e2id = (loopEdgeId: string) => `loop:${loopEdgeId}`;
const MINIMAP_STYLE = { width: 150, height: 90, margin: 12 };

/**
 * Short label for a conditional edge, or null when the edge's source is not the node the
 * condition evaluates (avoids repeating the same raw expression on every incoming edge).
 */
export function conditionLabel(when: string, sourceId: string): string | null {
  const src = sourceId.split('/').pop() ?? sourceId;
  if (!new RegExp(`\\bnodes\\.${src}\\b`).test(when)) return null;
  if (/\.result\s*=\s*true\b/.test(when)) return 'si se cumple';
  if (/\.result\s*=\s*false\b/.test(when)) return 'si no se cumple';
  return 'condicional';
}

function LegendLine({ label, color = '#5b6680', dotted, dashed }: { label: string; color?: string; dotted?: boolean; dashed?: boolean }) {
  return (
    <span className="flex items-center gap-1.5">
      <svg width="22" height="6" aria-hidden>
        <line x1="1" y1="3" x2="21" y2="3" stroke={color} strokeWidth="2" strokeDasharray={dotted ? '1.5 3.5' : dashed ? '5 3' : undefined} strokeLinecap="round" />
      </svg>
      {label}
    </span>
  );
}

function WorkflowCanvas(props: WorkflowCanvasProps) {
  return (
    <ReactFlowProvider>
      <CanvasInner {...props} />
    </ReactFlowProvider>
  );
}

export default memo(WorkflowCanvas);
