/**
 * «En curso» overlay (top-left of the live canvas): the nodes currently running / waiting, readable at
 * any zoom (the full v2 DAG fits at ~0.6 at 1366 px, so in-node text is ~8 px). Clicking an item zooms
 * to the node and opens its drawer.
 */
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ChevronDown, Hourglass, Loader, RotateCcw } from 'lucide-react';
import type { AgentView, CompiledGraph, NodeRunView } from '@nexus/contracts';
import { elapsedMs, fmtDuration } from '../../lib/format';
import { identityOf, statusMeta } from '../../lib/meta';
import { useNow } from '../../components/ui';

const MAX_ITEMS = 3;
/** Steps hand over in < 1 s: keep the panel up meanwhile instead of unmounting / fading it back in. */
const GRACE_MS = 1600;

interface ActiveItem {
  id: string;
  name: string;
  run: NodeRunView;
  who: string;
  color: string;
}

export function activeItems(graph: CompiledGraph, runNodes: NodeRunView[], agents: Record<string, AgentView>): ActiveItem[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const out: ActiveItem[] = [];
  for (const r of runNodes) {
    if (r.status !== 'running' && r.status !== 'waiting') continue;
    const g = byId.get(r.nodeId);
    if (!g || g.kind === 'subworkflow') continue; // the group is "running" while its children run: list the children
    const ident = g.kind === 'agent' ? identityOf(r.agentId ?? g.agentId ?? null, agents) : identityOf(null, agents);
    out.push({ id: g.id, name: g.name, run: r, who: g.kind === 'gate' ? 'Gate' : ident.name, color: g.kind === 'gate' ? '#a78bfa' : ident.color });
  }
  return out.sort((a, b) => (a.run.startedAt ?? '').localeCompare(b.run.startedAt ?? ''));
}

export const ActiveSteps = memo(function ActiveSteps({
  items,
  expectMore,
  selectedNodeId,
  onFocus,
}: {
  items: ActiveItem[];
  /** Some node is still pending / ready (the run is between steps, not finished). */
  expectMore: boolean;
  selectedNodeId?: string | null;
  onFocus: (id: string) => void;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const [grace, setGrace] = useState(false);
  const hadItems = useRef(false);
  useEffect(() => {
    if (items.length) {
      hadItems.current = true;
      setGrace(false);
      return;
    }
    if (!hadItems.current) return;
    hadItems.current = false;
    if (!expectMore) return setGrace(false);
    setGrace(true);
    const t = setTimeout(() => setGrace(false), GRACE_MS);
    return () => clearTimeout(t);
  }, [items.length, expectMore]);
  const now = useNow(1000, items.length > 0);
  const shown = useMemo(() => items.slice(0, MAX_ITEMS), [items]);
  if (!items.length && !(grace && expectMore)) return null;
  return (
    <div className="pointer-events-auto absolute left-3 top-3 z-10 w-[316px] max-w-[calc(100%-24px)] animate-fade-in rounded-xl border border-line bg-surface-1/92 shadow-[0_12px_32px_-12px_rgba(0,0,0,0.8)] backdrop-blur">
      <button
        type="button"
        onClick={() => setCollapsed((c) => !c)}
        className="flex w-full items-center gap-2 px-3 pb-1 pt-2 text-left text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle hover:text-fg-muted"
        aria-expanded={!collapsed}
        title={collapsed ? 'Mostrar pasos en curso' : 'Ocultar pasos en curso'}
      >
        <span className="relative inline-flex h-1.5 w-1.5">
          <span className="absolute inset-0 animate-ping rounded-full bg-st-running opacity-70" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-st-running" />
        </span>
        En curso
        <span className="rounded bg-surface-3 px-1 font-mono text-[10px] tabular text-fg-muted">{items.length}</span>
        <ChevronDown size={12} className={clsx('ml-auto transition-transform', collapsed && '-rotate-90')} />
      </button>
      {!collapsed && !items.length && (
        <div className="flex items-center gap-2 px-3 pb-2.5 pt-1 text-[12px] text-fg-subtle">
          <Loader size={12} className="animate-spin" /> Preparando el siguiente paso…
        </div>
      )}
      {!collapsed && items.length > 0 && (
        <ul className="flex flex-col gap-0.5 px-1.5 pb-1.5">
          {shown.map((it) => {
            const waiting = it.run.status === 'waiting';
            const elapsed = elapsedMs(it.run.startedAt, null, now);
            return (
              <li key={it.id}>
                <button
                  type="button"
                  onClick={() => onFocus(it.id)}
                  className={clsx(
                    'flex w-full flex-col gap-0.5 rounded-lg px-1.5 py-1.5 text-left transition-colors hover:bg-surface-3',
                    selectedNodeId === it.id && 'bg-surface-3 ring-1 ring-inset ring-line-strong',
                  )}
                  title="Acercar a este paso y abrir su detalle"
                >
                  <span className="flex w-full items-center gap-1.5">
                    <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: it.color, boxShadow: `0 0 0 3px color-mix(in srgb, ${it.color} 22%, transparent)` }} />
                    <span className="shrink-0 text-[12px] font-bold tracking-wide" style={{ color: it.color }}>
                      {it.who}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-fg">{it.name}</span>
                    {it.run.iteration > 1 && (
                      <span className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-amber-500/18 px-1 py-[1px] text-[10.5px] font-bold text-amber-300 ring-1 ring-amber-500/40">
                        <RotateCcw size={9} strokeWidth={3} />
                        {it.run.iteration}
                      </span>
                    )}
                    <span className="shrink-0 font-mono text-[11.5px] tabular text-fg-subtle">{fmtDuration(elapsed)}</span>
                  </span>
                  <span className={clsx('flex items-center gap-1 truncate pl-3.5 text-[12px]', waiting ? 'text-amber-300' : 'shimmer-text')}>
                    {waiting && <Hourglass size={11} className="shrink-0" />}
                    <span className="truncate">{it.run.progress ?? (waiting ? statusMeta('waiting').label : 'Trabajando…')}</span>
                  </span>
                </button>
              </li>
            );
          })}
          {items.length > MAX_ITEMS && <li className="px-2 pb-0.5 text-[11px] text-fg-subtle">+{items.length - MAX_ITEMS} más en curso</li>}
        </ul>
      )}
    </div>
  );
});
