/**
 * Comunicaciones — every envelope NEXUS routes between agents:
 *  (a) swimlane sequence diagram, (b) agent network weighted by message counts, plus an envelope inspector.
 */
import { useCallback, useMemo, useState } from 'react';
import clsx from 'clsx';
import { GitFork, ListOrdered, MessagesSquare, Network } from 'lucide-react';
import type { Envelope } from '@nexus/contracts';
import { identityOf, messageTypeMeta, runStatusMeta } from '../../lib/meta';
import { fmtTime } from '../../lib/format';
import { rootRunId, sortedRootRuns, useNexus } from '../../store/store';
import { Empty } from '../../components/ui';
import { useComms, type CommsFilters } from './useComms';
import { SequenceDiagram } from './SequenceDiagram';
import { ChannelList, NetworkGraph, buildChannels } from './NetworkGraph';
import { MessageInspector } from './MessageInspector';
import { DELIVERY_COLORS, isPlumbing } from './shared';

type Mode = 'sequence' | 'network';

export default function CommsView() {
  const [mode, setMode] = useState<Mode>('sequence');
  const [runSel, setRunSel] = useState<string | null>(null);
  const [hidePlumbing, setHidePlumbing] = useState(true);
  const [types, setTypes] = useState<Set<string>>(() => new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const filters: CommsFilters = useMemo(() => ({ runSel, hidePlumbing, types }), [runSel, hidePlumbing, types]);
  const data = useComms(filters);
  const runs = useNexus((s) => s.runs);
  const agents = useNexus((s) => s.agents);
  const messages = useNexus((s) => s.messages);
  const rootRuns = useMemo(() => sortedRootRuns(runs, { includeBuilder: true }), [runs]);
  const selected = selectedId ? (messages[selectedId] ?? null) : null;
  const effRun = data.effectiveRunId ? runs[data.effectiveRunId] : null;

  const accepts = useCallback(
    (m: Envelope) => {
      if (data.effectiveRunId && rootRunId(m.runId, useNexus.getState().runs) !== data.effectiveRunId) return false;
      if (hidePlumbing && isPlumbing(m.type)) return false;
      if (types.size && !types.has(m.type)) return false;
      return true;
    },
    [data.effectiveRunId, hidePlumbing, types],
  );
  const select = useCallback((m: Envelope) => setSelectedId((cur) => (cur === m.id ? null : m.id)), []);
  const channels = useMemo(() => buildChannels(data.visible), [data.visible]);
  const identities = useCallback((id: string) => identityOf(id, agents), [agents]);

  const toggleType = (t: string) =>
    setTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });

  const delivery = useMemo(() => {
    const c = { queued: 0, delivered: 0, acknowledged: 0, failed: 0 };
    for (const m of data.visible) if (m.status in c) c[m.status as keyof typeof c] += 1;
    return c;
  }, [data.visible]);

  return (
    <div className="flex h-full min-h-0">
      <div className="flex min-w-0 flex-1 flex-col">
        {/* toolbar */}
        <div className="flex flex-col gap-2 border-b border-line bg-surface-0/60 px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex rounded-lg border border-line bg-surface-1 p-0.5" role="tablist" aria-label="Vista">
              {(
                [
                  ['sequence', 'Secuencia', ListOrdered],
                  ['network', 'Red de agentes', Network],
                ] as const
              ).map(([id, label, Icon]) => (
                <button
                  key={id}
                  role="tab"
                  aria-selected={mode === id}
                  onClick={() => setMode(id)}
                  className={clsx(
                    'flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                    mode === id ? 'bg-surface-3 text-fg' : 'text-fg-subtle hover:text-fg-muted',
                  )}
                >
                  <Icon size={13} className={mode === id ? 'text-accent' : undefined} />
                  {label}
                </button>
              ))}
            </div>

            <label className="flex min-w-0 items-center gap-2 text-[11px] text-fg-subtle">
              Ejecución
              <select
                value={runSel ?? 'auto'}
                onChange={(e) => setRunSel(e.target.value === 'auto' ? null : e.target.value)}
                className="max-w-[320px] truncate rounded-lg border border-line bg-surface-1 px-2 py-1 text-xs text-fg"
              >
                <option value="auto">Actual{effRun && runSel === null ? ` — ${effRun.title}` : ' (sigue la última)'}</option>
                <option value="all">Todas las ejecuciones</option>
                {rootRuns.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title} · {runStatusMeta(r.status).label} · {fmtTime(r.createdAt)}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              role="switch"
              aria-checked={hidePlumbing}
              onClick={() => setHidePlumbing((v) => !v)}
              className="flex items-center gap-2 rounded-lg border border-line bg-surface-1 px-2.5 py-1 text-xs text-fg-muted hover:text-fg"
              title="task.request / task.result son el despacho y la respuesta de cada tarea"
            >
              <span className={clsx('relative h-3.5 w-6 rounded-full transition-colors', hidePlumbing ? 'bg-accent' : 'bg-surface-4')}>
                <span className={clsx('absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-all', hidePlumbing ? 'left-3' : 'left-0.5')} />
              </span>
              Ocultar plumbing <span className="font-mono text-[10px] text-fg-subtle">(task.request / task.result)</span>
            </button>

            <div className="ml-auto flex items-center gap-3 text-[11px] text-fg-subtle">
              {(['queued', 'delivered', 'acknowledged', 'failed'] as const).map((k) =>
                k === 'failed' && !delivery.failed ? null : (
                  <span key={k} className="inline-flex items-center gap-1" title={k}>
                    <span className="h-1.5 w-1.5 rounded-full" style={{ background: DELIVERY_COLORS[k] }} />
                    <span className="font-mono tabular text-fg-muted">{delivery[k]}</span>
                    <span className="hidden 2xl:inline">{{ queued: 'en cola', delivered: 'entregados', acknowledged: 'confirmados', failed: 'fallidos' }[k]}</span>
                  </span>
                ),
              )}
              <span className="font-mono tabular text-fg-muted">
                {data.visible.length}
                <span className="text-fg-faint">/{data.totalInRun}</span>
              </span>
            </div>
          </div>

          {/* type chips */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => setTypes(new Set())}
              className={clsx(
                'rounded-md px-2 py-0.5 text-[11px] font-medium transition-colors',
                types.size === 0 ? 'bg-surface-3 text-fg' : 'text-fg-subtle hover:text-fg-muted',
              )}
            >
              Todos los tipos
            </button>
            {data.typeCounts.map(([t, n]) => {
              const meta = messageTypeMeta(t);
              const on = types.has(t);
              const dim = types.size > 0 && !on;
              return (
                <button
                  key={t}
                  onClick={() => toggleType(t)}
                  aria-pressed={on}
                  className={clsx('inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-[11px] font-medium transition-opacity', dim && 'opacity-40 hover:opacity-80')}
                  style={{
                    color: meta.color,
                    background: `color-mix(in srgb, ${meta.color} ${on ? 22 : 10}%, transparent)`,
                    boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${meta.color} ${on ? 60 : 24}%, transparent)`,
                  }}
                  title={t}
                >
                  {meta.label}
                  <span className="font-mono text-[10px] tabular opacity-80">{n}</span>
                </button>
              );
            })}
            {types.size > 0 && [...types].filter((t) => !data.typeCounts.some(([x]) => x === t)).length > 0 && (
              <span className="text-[10px] text-fg-faint">(algunos tipos seleccionados no tienen mensajes)</span>
            )}
          </div>
        </div>

        {/* body */}
        <div className="relative min-h-0 flex-1 bg-dots">
          {data.items.length === 0 && data.visible.length === 0 ? (
            <Empty
              className="h-full"
              icon={<MessagesSquare size={30} />}
              title={data.totalInRun ? 'Ningún mensaje coincide con los filtros' : 'Sin mensajes todavía'}
              hint={
                data.totalInRun
                  ? 'Muestra el plumbing o limpia el filtro de tipos para ver más sobres.'
                  : 'Los sobres aparecen aquí en cuanto NEXUS enruta el primer mensaje: incidente → plan → cambios → informe QA → aprobación → merge → deploy → conocimiento.'
              }
            />
          ) : mode === 'sequence' ? (
            <SequenceDiagram lanes={data.lanes} items={data.items} selectedId={selectedId} onSelect={select} />
          ) : (
            <div className="flex h-full min-h-0">
              <div className="relative min-w-0 flex-1 p-2">
                <NetworkGraph lanes={data.lanes} visible={data.visible} selected={selected} onSelect={select} accepts={accepts} />
                <div className="pointer-events-none absolute bottom-3 left-4 flex items-center gap-2 text-[10.5px] text-fg-subtle">
                  <GitFork size={12} /> Grosor ∝ número de mensajes · color = tipo dominante · todos los sobres pasan por NEXUS (hub-and-spoke)
                </div>
              </div>
              <div className="flex w-[260px] shrink-0 flex-col border-l border-line bg-surface-0/70">
                <div className="border-b border-line px-3 py-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-fg-subtle">Canales</div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  <ChannelList channels={channels} selectedKey={selected ? `${selected.from}>${selected.to}` : null} onSelect={(m) => setSelectedId(m.id)} identities={identities} />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {selected && <MessageInspector key={selected.id} m={selected} onClose={() => setSelectedId(null)} onSelect={(m) => setSelectedId(m.id)} />}
    </div>
  );
}
