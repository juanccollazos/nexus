/**
 * Company Brain view: live knowledge graph (Cytoscape + fcose), type legend/filters, search, node
 * inspector and the change-set timeline. When GREEN applies a change set (`brain.changeset`), the
 * graph refetches, new nodes grow in with a pulse and the change set is highlighted for a few seconds.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { BrainCircuit, Eye, EyeOff, Loader, RefreshCw, X } from 'lucide-react';
import type { BrainStats, ChangeSet, GraphSnapshot, KGNode } from '@nexus/contracts';
import { KG_NODE_TYPES } from '@nexus/contracts';
import { api } from '../../lib/api';
import { identityOf, kgTypeMeta } from '../../lib/meta';
import { actions, useNexus } from '../../store/store';
import { Button, Empty } from '../../components/ui';
import { BrainGraph, type Highlight, type Signal } from './BrainGraph';
import { ChangesetTimeline } from './ChangesetTimeline';
import { NodePanel } from './NodePanel';
import { SearchBox } from './SearchBox';
import { ACTUALIZADO_COLOR, NUEVO_COLOR } from './cyStyle';

const AUTO_HIGHLIGHT_MS = 8000;

function Counter({ label, value, accent }: { label: string; value: React.ReactNode; accent?: string }) {
  return (
    <div className="flex flex-col items-start rounded-lg border border-line bg-surface-1 px-2.5 py-1">
      <span className="text-[9px] font-semibold uppercase tracking-[0.1em] text-fg-subtle">{label}</span>
      <span className="font-mono text-sm font-semibold tabular" style={{ color: accent ?? 'var(--color-fg)' }}>
        {value}
      </span>
    </div>
  );
}

export default function BrainView() {
  const changesets = useNexus((s) => s.changesets);
  const brainVersion = useNexus((s) => s.brainVersion);
  const lastChangeset = useNexus((s) => s.lastChangeset);
  const agents = useNexus((s) => s.agents);

  const [graph, setGraph] = useState<GraphSnapshot | null>(null);
  const [stats, setStats] = useState<BrainStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [hiddenTypes, setHiddenTypes] = useState<Set<string>>(() => new Set());
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedCsId, setSelectedCsId] = useState<string | null>(null);
  const [autoCsId, setAutoCsId] = useState<string | null>(null);
  const [pulse, setPulse] = useState<Signal<string[]> | null>(null);
  const [focus, setFocus] = useState<Signal<string> | null>(null);
  const [fitTo, setFitTo] = useState<Signal<string[]> | null>(null);
  const [extraCs, setExtraCs] = useState<ChangeSet | null>(null);

  const prevIdsRef = useRef<Set<string> | null>(null);
  const tokenRef = useRef(0);
  const autoTimerRef = useRef<number | null>(null);
  const handledLiveRef = useRef<string | null>(null);
  const nextToken = () => ++tokenRef.current;

  // change sets: make sure the full list is loaded (store hydrates it too)
  useEffect(() => {
    api
      .listChangeSets({ limit: 100 })
      .then((list) => actions.setChangesets(list))
      .catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    try {
      const [g, s] = await Promise.all([api.brainGraph(), api.brainStats().catch(() => null)]);
      setGraph(g);
      if (s) setStats(s);
      setError(null);
      const ids = new Set(g.nodes.map((n) => n.id));
      const prev = prevIdsRef.current;
      if (prev) {
        const fresh = g.nodes.filter((n) => !prev.has(n.id)).map((n) => n.id);
        if (fresh.length) setPulse({ value: fresh, token: nextToken() });
      }
      prevIdsRef.current = ids;
      return g;
    } catch (e) {
      setError((e as Error).message);
      return null;
    } finally {
      setLoading(false);
    }
  }, []);

  // initial load + live refresh on every brain.changeset
  useEffect(() => {
    let alive = true;
    void load().then((g) => {
      if (!alive || !g) return;
      const live = useNexus.getState().lastChangeset;
      if (live && Date.now() - live.at < 15_000 && handledLiveRef.current !== live.id) {
        handledLiveRef.current = live.id;
        const cs = useNexus.getState().changesets.find((c) => c.id === live.id);
        setAutoCsId(live.id);
        if (cs) {
          // focus where the knowledge grew
          const touched = cs.touchedNodeIds.filter((id) => g.nodes.some((n) => n.id === id));
          if (touched.length) setFitTo({ value: touched, token: nextToken() });
        }
        if (autoTimerRef.current) clearTimeout(autoTimerRef.current);
        autoTimerRef.current = window.setTimeout(() => setAutoCsId(null), AUTO_HIGHLIGHT_MS);
      }
    });
    return () => {
      alive = false;
    };
  }, [brainVersion, load]);

  useEffect(
    () => () => {
      if (autoTimerRef.current) clearTimeout(autoTimerRef.current);
    },
    [],
  );

  // effective change-set selection: manual wins over the live auto-highlight
  const activeCsId = selectedCsId ?? autoCsId;
  const activeCs = useMemo(() => {
    if (!activeCsId) return null;
    return changesets.find((c) => c.id === activeCsId) ?? (extraCs?.id === activeCsId ? extraCs : null);
  }, [activeCsId, changesets, extraCs]);

  // a change set referenced from a node may not be in the (limited) list → fetch it
  useEffect(() => {
    if (!selectedCsId || changesets.some((c) => c.id === selectedCsId) || extraCs?.id === selectedCsId) return;
    api
      .getChangeSet(selectedCsId)
      .then(setExtraCs)
      .catch(() => undefined);
  }, [selectedCsId, changesets, extraCs]);

  const highlight: Highlight | null = useMemo(() => {
    if (!activeCs || !graph) return null;
    const touched = new Set(activeCs.touchedNodeIds);
    const nuevo = new Set<string>();
    const actualizado = new Set<string>();
    for (const n of graph.nodes) {
      if (!touched.has(n.id)) continue;
      if (n.changesetId === activeCs.id && n.version === 1) nuevo.add(n.id);
      else actualizado.add(n.id);
    }
    return { nuevo, actualizado, edges: new Set(activeCs.touchedEdgeIds) };
  }, [activeCs, graph]);

  const counts = useMemo(() => {
    const m: Record<string, number> = {};
    for (const n of graph?.nodes ?? []) m[n.type] = (m[n.type] ?? 0) + 1;
    return m;
  }, [graph]);
  const presentTypes = useMemo(() => KG_NODE_TYPES.filter((t) => (counts[t] ?? 0) > 0), [counts]);

  const visibleCount = useMemo(() => (graph?.nodes ?? []).filter((n) => !hiddenTypes.has(n.type)).length, [graph, hiddenTypes]);

  const toggleType = (t: string) =>
    setHiddenTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });

  const selectNode = useCallback((id: string | null) => setSelectedNodeId(id), []);

  const focusNode = (node: KGNode) => {
    if (hiddenTypes.has(node.type)) {
      setHiddenTypes((prev) => {
        const next = new Set(prev);
        next.delete(node.type);
        return next;
      });
    }
    setSelectedNodeId(node.id);
    setFocus({ value: node.id, token: nextToken() });
  };

  const selectChangeset = (id: string | null) => {
    setSelectedCsId(id);
    setAutoCsId(null);
    if (!id || !graph) return;
    const cs = changesets.find((c) => c.id === id);
    if (cs) {
      const touched = cs.touchedNodeIds.filter((nid) => graph.nodes.some((n) => n.id === nid));
      if (touched.length) setFitTo({ value: touched, token: nextToken() });
    }
  };

  const csAuthor = activeCs ? (activeCs.author === 'seed' ? { name: 'Semilla', color: '#94a3b8' } : identityOf(activeCs.author, agents)) : null;

  return (
    <div className="flex h-full min-h-0">
      <ChangesetTimeline changesets={changesets} selectedId={activeCsId} liveId={autoCsId} onSelect={selectChangeset} />

      <section className="relative flex min-w-0 flex-1 flex-col">
        {/* header */}
        <div className="flex shrink-0 items-center gap-3 border-b border-line bg-surface-0/60 px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-400 ring-1 ring-emerald-500/30">
              <BrainCircuit size={17} />
            </span>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-fg">Company Brain</div>
              <div className="truncate text-[11px] text-fg-subtle">Grafo de conocimiento bitemporal · versionado con procedencia</div>
            </div>
          </div>
          <div className="ml-2 flex items-center gap-1.5">
            <Counter label="Nodos" value={graph?.nodes.length ?? stats?.nodes ?? '—'} />
            <Counter label="Aristas" value={graph?.edges.length ?? stats?.edges ?? '—'} />
            <Counter label="Versión" value={`v${graph?.brainVersion ?? stats?.brainVersion ?? 0}`} accent="#22c55e" />
          </div>
          <div className="ml-auto flex items-center gap-2">
            <SearchBox onPick={focusNode} />
            <Button variant="outline" onClick={() => void load()} title="Recargar grafo">
              <RefreshCw size={13} />
            </Button>
          </div>
        </div>

        {/* legend / type filters */}
        <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-line-soft bg-surface-0/40 px-4 py-2">
          <span className="mr-1 text-[10px] font-semibold uppercase tracking-[0.08em] text-fg-subtle">Tipos</span>
          {presentTypes.map((t) => {
            const m = kgTypeMeta(t);
            const off = hiddenTypes.has(t);
            return (
              <button
                key={t}
                onClick={() => toggleType(t)}
                className={clsx(
                  'inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] transition-colors',
                  off ? 'border-line-soft text-fg-faint' : 'border-line bg-surface-1 text-fg-muted hover:text-fg',
                )}
                aria-pressed={!off}
                title={off ? `Mostrar ${m.label}` : `Ocultar ${m.label}`}
              >
                <span className="h-2 w-2 rounded-full" style={{ background: off ? 'transparent' : m.color, boxShadow: `inset 0 0 0 1.5px ${m.color}` }} />
                {m.label}
                <span className="tabular text-fg-faint">{counts[t]}</span>
              </button>
            );
          })}
          {hiddenTypes.size > 0 && (
            <button onClick={() => setHiddenTypes(new Set())} className="ml-1 inline-flex items-center gap-1 text-[11px] text-accent hover:underline">
              <Eye size={11} /> Mostrar todos
            </button>
          )}
          {hiddenTypes.size === 0 && presentTypes.includes('File') && (
            <button onClick={() => setHiddenTypes(new Set(['File', 'Library']))} className="ml-1 inline-flex items-center gap-1 text-[11px] text-fg-subtle hover:text-fg">
              <EyeOff size={11} /> Ocultar archivos y librerías
            </button>
          )}
        </div>

        {/* canvas */}
        <div className="relative min-h-0 flex-1 bg-dots">
          {graph && <BrainGraph nodes={graph.nodes} edges={graph.edges} hiddenTypes={hiddenTypes} selectedNodeId={selectedNodeId} highlight={highlight} pulse={pulse} focus={focus} fitTo={fitTo} onSelectNode={selectNode} />}

          {loading && !graph && (
            <div className="absolute inset-0 flex items-center justify-center gap-2 text-xs text-fg-subtle">
              <Loader size={15} className="animate-spin" /> Cargando el grafo de conocimiento…
            </div>
          )}
          {error && !graph && (
            <div className="absolute inset-0 flex items-center justify-center">
              <Empty
                icon={<BrainCircuit size={28} />}
                title="No se pudo cargar el Company Brain"
                hint={
                  <span>
                    {error}
                    <br />
                    <button className="mt-2 text-accent hover:underline" onClick={() => void load()}>
                      Reintentar
                    </button>
                  </span>
                }
              />
            </div>
          )}
          {graph && graph.nodes.length === 0 && (
            <div className="absolute inset-0 flex items-center justify-center">
              <Empty icon={<BrainCircuit size={28} />} title="El Brain está vacío" hint="La semilla se carga al iniciar el core; GREEN agregará el conocimiento de cada incidente." />
            </div>
          )}
          {graph && graph.nodes.length > 0 && visibleCount === 0 && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
              <Empty title="Todos los tipos están ocultos" hint="Activa algún tipo en la leyenda." />
            </div>
          )}

          {/* change-set highlight banner */}
          {activeCs && csAuthor && (
            <div className="absolute left-4 top-4 z-10 max-w-[min(560px,calc(100%-2rem))] animate-slide-in-up rounded-xl border border-line-strong bg-surface-2/95 p-3 shadow-2xl shadow-black/50 backdrop-blur">
              <div className="flex items-center gap-2">
                {autoCsId === activeCs.id && !selectedCsId && (
                  <span className="relative inline-flex h-2 w-2">
                    <span className="absolute inset-0 animate-ping rounded-full bg-emerald-400 opacity-70" />
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
                  </span>
                )}
                <span className="text-xs font-semibold" style={{ color: csAuthor.color }}>
                  {csAuthor.name}
                </span>
                <span className="text-xs text-fg-muted">{autoCsId === activeCs.id && !selectedCsId ? 'acaba de expandir el conocimiento' : 'change set seleccionado'}</span>
                <span className="font-mono text-[10px] text-fg-faint">Brain v{activeCs.seq}</span>
                <button onClick={() => selectChangeset(null)} className="ml-auto rounded p-0.5 text-fg-subtle hover:bg-surface-3 hover:text-fg" aria-label="Quitar resaltado">
                  <X size={13} />
                </button>
              </div>
              <div className="mt-1 line-clamp-2 text-[11.5px] leading-snug text-fg-muted">{activeCs.summary}</div>
              <div className="mt-2 flex items-center gap-3 text-[11px]">
                <span className="inline-flex items-center gap-1.5 text-fg-muted">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: NUEVO_COLOR, boxShadow: `0 0 8px ${NUEVO_COLOR}` }} /> nuevo
                  <span className="tabular text-fg-faint">{highlight?.nuevo.size ?? 0}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-fg-muted">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: ACTUALIZADO_COLOR, boxShadow: `0 0 8px ${ACTUALIZADO_COLOR}` }} /> actualizado
                  <span className="tabular text-fg-faint">{highlight?.actualizado.size ?? 0}</span>
                </span>
                <span className="inline-flex items-center gap-1.5 text-fg-muted">
                  <span className="h-0.5 w-4 rounded" style={{ background: NUEVO_COLOR }} /> aristas
                  <span className="tabular text-fg-faint">{activeCs.touchedEdgeIds.length}</span>
                </span>
              </div>
            </div>
          )}

          {/* hint */}
          {graph && graph.nodes.length > 0 && !activeCs && !selectedNodeId && (
            <div className="pointer-events-none absolute bottom-4 left-4 rounded-lg border border-line-soft bg-surface-1/80 px-2.5 py-1.5 text-[11px] text-fg-subtle backdrop-blur">
              Clic en un nodo para ver propiedades, versiones, procedencia y relaciones · {visibleCount} nodos visibles
            </div>
          )}
        </div>
      </section>

      {selectedNodeId && (
        <NodePanel
          nodeId={selectedNodeId}
          brainVersion={brainVersion}
          onSelect={(id) => {
            setSelectedNodeId(id);
            setFocus({ value: id, token: nextToken() });
          }}
          onSelectChangeset={(id) => selectChangeset(id)}
          onClose={() => setSelectedNodeId(null)}
        />
      )}
    </div>
  );
}
