/**
 * Cytoscape (fcose) canvas for the Company Brain. Imperative wrapper: one cy instance per mount,
 * incremental element sync (existing nodes keep their positions; new nodes are placed next to their
 * neighbours and laid out with fcose while old nodes stay fixed).
 */
import { useEffect, useRef } from 'react';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import { Maximize2, Minus, Plus } from 'lucide-react';
import type { KGEdge, KGNode } from '@nexus/contracts';
import { kgTypeMeta } from '../../lib/meta';
import { BRAIN_STYLE, NUEVO_COLOR } from './cyStyle';

let registered = false;
function ensureFcose() {
  if (registered) return;
  registered = true;
  cytoscape.use(fcose);
}

export interface Highlight {
  nuevo: Set<string>;
  actualizado: Set<string>;
  edges: Set<string>;
}

export interface Signal<T> {
  value: T;
  token: number;
}

interface Props {
  nodes: KGNode[];
  edges: KGEdge[];
  hiddenTypes: Set<string>;
  selectedNodeId: string | null;
  highlight: Highlight | null;
  pulse: Signal<string[]> | null;
  focus: Signal<string> | null;
  fitTo: Signal<string[]> | null;
  onSelectNode: (id: string | null) => void;
}

const sizeFor = (deg: number) => 16 + (Math.min(deg, 12) / 12) * 30;

function runLayout(cy: cytoscape.Core, opts: Record<string, unknown>) {
  try {
    cy.layout({
      name: 'fcose',
      quality: 'default',
      animate: true,
      animationDuration: 650,
      animationEasing: 'ease-out-cubic',
      fit: false,
      padding: 60,
      nodeSeparation: 110,
      idealEdgeLength: 110,
      nodeRepulsion: 12000,
      edgeElasticity: 0.45,
      gravity: 0.25,
      numIter: 2500,
      ...opts,
    } as unknown as cytoscape.LayoutOptions).run();
  } catch (e) {
    console.warn('[brain] fcose layout failed', e);
  }
}

export function BrainGraph({ nodes, edges, hiddenTypes, selectedNodeId, highlight, pulse, focus, fitTo, onSelectNode }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<cytoscape.Core | null>(null);
  const laidOutRef = useRef(false);
  const onSelectRef = useRef(onSelectNode);
  onSelectRef.current = onSelectNode;

  // ---- mount / unmount ------------------------------------------------------------------------
  useEffect(() => {
    ensureFcose();
    const cy = cytoscape({
      container: containerRef.current,
      style: BRAIN_STYLE,
      minZoom: 0.15,
      maxZoom: 3.5,
      boxSelectionEnabled: false,
      selectionType: 'single',
    });
    cyRef.current = cy;
    laidOutRef.current = false;
    cy.on('tap', 'node', (e) => onSelectRef.current(e.target.id()));
    cy.on('tap', (e) => {
      if (e.target === cy) onSelectRef.current(null);
    });
    cy.on('mouseover', 'node', (e) => {
      const n = e.target as cytoscape.NodeSingular;
      n.addClass('hover');
      n.connectedEdges().addClass('show-label');
      if (containerRef.current) containerRef.current.style.cursor = 'pointer';
    });
    cy.on('mouseout', 'node', (e) => {
      const n = e.target as cytoscape.NodeSingular;
      n.removeClass('hover');
      if (!n.selected()) n.connectedEdges().removeClass('show-label');
      if (containerRef.current) containerRef.current.style.cursor = '';
    });
    cy.on('mouseover', 'edge', (e) => e.target.addClass('show-label'));
    cy.on('mouseout', 'edge', (e) => {
      const ed = e.target as cytoscape.EdgeSingular;
      if (!ed.source().selected() && !ed.target().selected()) ed.removeClass('show-label');
    });
    const ro = new ResizeObserver(() => cy.resize());
    if (containerRef.current) ro.observe(containerRef.current);
    return () => {
      ro.disconnect();
      cy.destroy();
      cyRef.current = null;
    };
  }, []);

  // ---- element sync ---------------------------------------------------------------------------
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    const visibleNodes = nodes.filter((n) => !hiddenTypes.has(n.type));
    const ids = new Set(visibleNodes.map((n) => n.id));
    const visibleEdges = edges.filter((e) => ids.has(e.from) && ids.has(e.to));
    const edgeIds = new Set(visibleEdges.map((e) => e.id));
    const deg = new Map<string, number>();
    for (const e of visibleEdges) {
      deg.set(e.from, (deg.get(e.from) ?? 0) + 1);
      deg.set(e.to, (deg.get(e.to) ?? 0) + 1);
    }
    const added: cytoscape.NodeSingular[] = [];
    const before = new Set(cy.nodes().map((n) => n.id()));

    cy.batch(() => {
      cy.elements().forEach((el) => {
        const id = el.id();
        if (el.group() === 'nodes' ? !ids.has(id) : !edgeIds.has(id)) el.remove();
      });
      // neighbour lookup for placing new nodes
      const nbrs = new Map<string, string[]>();
      for (const e of visibleEdges) {
        (nbrs.get(e.from) ?? nbrs.set(e.from, []).get(e.from)!).push(e.to);
        (nbrs.get(e.to) ?? nbrs.set(e.to, []).get(e.to)!).push(e.from);
      }
      const ext = cy.nodes().length ? cy.nodes().boundingBox({}) : null;
      for (const n of visibleNodes) {
        const meta = kgTypeMeta(n.type);
        const data = { id: n.id, label: n.label, type: n.type, color: meta.color, deg: deg.get(n.id) ?? 0, key: n.key };
        const existing = cy.getElementById(n.id);
        if (existing.nonempty()) {
          existing.data(data);
          continue;
        }
        let position: cytoscape.Position | undefined;
        if (laidOutRef.current) {
          const placed = (nbrs.get(n.id) ?? []).map((id) => cy.getElementById(id)).filter((x) => x.nonempty() && before.has(x.id()));
          if (placed.length) {
            const p = placed.reduce((a, x) => ({ x: a.x + x.position('x'), y: a.y + x.position('y') }), { x: 0, y: 0 });
            position = { x: p.x / placed.length + (Math.random() - 0.5) * 80, y: p.y / placed.length + (Math.random() - 0.5) * 80 };
          } else if (ext) {
            position = { x: ext.x2 + 60 + Math.random() * 60, y: ext.y1 + Math.random() * (ext.h || 200) };
          }
        }
        const el = cy.add({ group: 'nodes', data, position });
        added.push(el as unknown as cytoscape.NodeSingular);
      }
      for (const e of visibleEdges) {
        const existing = cy.getElementById(e.id);
        if (existing.nonempty()) continue;
        cy.add({ group: 'edges', data: { id: e.id, source: e.from, target: e.to, type: e.type } });
      }
    });

    if (!cy.nodes().length) return;
    if (!laidOutRef.current) {
      laidOutRef.current = true;
      runLayout(cy, { randomize: true, animate: false, fit: true });
      cy.fit(undefined, 60);
      return;
    }
    if (added.length) {
      // entrance animation: grow from a dot
      for (const n of added) {
        const target = sizeFor(n.data('deg') as number);
        n.style({ width: 2, height: 2 });
        n.animate({ style: { width: target, height: target } }, { duration: 650, easing: 'ease-out-cubic', complete: () => n.removeStyle('width height') });
      }
      const fixed = cy
        .nodes()
        .filter((n) => before.has(n.id()))
        .map((n) => ({ nodeId: n.id(), position: { ...(n as cytoscape.NodeSingular).position() } }));
      runLayout(cy, { randomize: false, fixedNodeConstraint: fixed.length ? fixed : undefined });
    }
  }, [nodes, edges, hiddenTypes]);

  // ---- selection / neighbourhood focus --------------------------------------------------------
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.batch(() => {
      cy.elements().removeClass('faded');
      cy.edges().removeClass('show-label');
      cy.$(':selected').unselect();
      if (!selectedNodeId) return;
      const n = cy.getElementById(selectedNodeId);
      if (n.empty()) return;
      n.select();
      n.connectedEdges().addClass('show-label');
      if (!highlight) {
        const keep = n.closedNeighborhood();
        cy.elements().difference(keep).addClass('faded');
      }
    });
  }, [selectedNodeId, highlight, nodes, edges, hiddenTypes]);

  // ---- change-set highlight -------------------------------------------------------------------
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.batch(() => {
      cy.elements().removeClass('nuevo actualizado touched dim');
      if (!highlight) return;
      cy.nodes().forEach((n) => {
        if (highlight.nuevo.has(n.id())) n.addClass('nuevo');
        else if (highlight.actualizado.has(n.id())) n.addClass('actualizado');
        else n.addClass('dim');
      });
      cy.edges().forEach((e) => {
        if (highlight.edges.has(e.id())) e.addClass('touched');
        else e.addClass('dim');
      });
    });
  }, [highlight, nodes, edges, hiddenTypes]);

  // ---- live pulse for new knowledge -----------------------------------------------------------
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !pulse?.value.length) return;
    const timers: number[] = [];
    // wait one frame so freshly-added nodes exist
    timers.push(
      window.setTimeout(() => {
        for (const id of pulse.value) {
          const n = cy.getElementById(id);
          if (n.empty()) continue;
          let i = 0;
          const step = () => {
            if (n.removed() || i++ >= 4) {
              if (!n.removed()) n.removeStyle('underlay-color underlay-opacity underlay-padding underlay-shape');
              return;
            }
            n.style({ 'underlay-color': NUEVO_COLOR, 'underlay-shape': 'ellipse', 'underlay-opacity': 0.7, 'underlay-padding': 3 });
            n.animate({ style: { 'underlay-opacity': 0, 'underlay-padding': 28 } }, { duration: 950, easing: 'ease-out-quad', complete: step });
          };
          step();
        }
      }, 120),
    );
    return () => timers.forEach((t) => clearTimeout(t));
  }, [pulse]);

  // ---- focus (search result) ------------------------------------------------------------------
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !focus) return;
    const t = window.setTimeout(() => {
      const n = cy.getElementById(focus.value);
      if (n.empty()) return;
      cy.animate({ center: { eles: n }, zoom: Math.max(cy.zoom(), 1.35) }, { duration: 550, easing: 'ease-in-out-cubic' });
      n.addClass('search-hit');
      window.setTimeout(() => !n.removed() && n.removeClass('search-hit'), 2600);
    }, 80);
    return () => clearTimeout(t);
  }, [focus]);

  // ---- fit to a set of nodes ------------------------------------------------------------------
  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || !fitTo) return;
    const t = window.setTimeout(() => {
      let eles: cytoscape.CollectionReturnValue = cy.collection();
      for (const id of fitTo.value) eles = eles.union(cy.getElementById(id));
      if (eles.empty()) return;
      if (eles.length >= cy.nodes().length * 0.9) eles = cy.nodes() as unknown as cytoscape.CollectionReturnValue;
      cy.animate({ fit: { eles, padding: eles.length < 4 ? 160 : 90 } }, { duration: 700, easing: 'ease-in-out-cubic' });
    }, 750);
    return () => clearTimeout(t);
  }, [fitTo]);

  const zoomBy = (f: number) => {
    const cy = cyRef.current;
    if (!cy) return;
    cy.animate({ zoom: { level: cy.zoom() * f, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } } }, { duration: 200 });
  };

  return (
    <div className="absolute inset-0">
      <div ref={containerRef} className="cy-container" aria-label="Grafo del Company Brain" role="img" />
      <div className="absolute bottom-4 right-4 flex flex-col overflow-hidden rounded-lg border border-line bg-surface-2 shadow-lg shadow-black/40">
        <button className="p-2 text-fg-muted hover:bg-surface-3 hover:text-fg" onClick={() => zoomBy(1.25)} aria-label="Acercar" title="Acercar">
          <Plus size={14} />
        </button>
        <button className="border-t border-line p-2 text-fg-muted hover:bg-surface-3 hover:text-fg" onClick={() => zoomBy(0.8)} aria-label="Alejar" title="Alejar">
          <Minus size={14} />
        </button>
        <button
          className="border-t border-line p-2 text-fg-muted hover:bg-surface-3 hover:text-fg"
          onClick={() => cyRef.current?.animate({ fit: { eles: cyRef.current.elements(), padding: 60 } }, { duration: 400 })}
          aria-label="Ajustar a la vista"
          title="Ajustar a la vista"
        >
          <Maximize2 size={14} />
        </button>
      </div>
    </div>
  );
}
