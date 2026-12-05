/** Execution history: every root run with outcome, iterations, retries, duration and cost. */
import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { ChevronRight, Flame, History, Loader, RotateCcw, Zap } from 'lucide-react';
import { api } from '../../lib/api';
import { elapsedMs, fmtAgo, fmtCost, fmtDateTime, fmtDuration } from '../../lib/format';
import { OUTCOME_META, runStatusMeta } from '../../lib/meta';
import { navigate } from '../../lib/router';
import { actions, sortedRootRuns, useNexus } from '../../store/store';
import { Chip, Empty, StatusPill, useNow } from '../../components/ui';

type Filter = 'all' | 'running' | 'completed' | 'failed';

export default function RunsView() {
  const runs = useNexus((s) => s.runs);
  const incidents = useNexus((s) => s.incidents);
  const [filter, setFilter] = useState<Filter>('all');
  const [loading, setLoading] = useState(true);
  const now = useNow(1000);
  useEffect(() => {
    api
      .listRuns({ limit: 200 })
      .then((r) => actions.setRuns(r))
      .catch(() => undefined)
      .finally(() => setLoading(false));
  }, []);
  const all = useMemo(() => sortedRootRuns(runs, { includeBuilder: true }), [runs]);
  const list = all.filter((r) => filter === 'all' || (filter === 'running' ? r.status === 'running' || r.status === 'pending' : r.status === filter));
  const finished = all.filter((r) => r.status === 'completed' || r.status === 'failed');
  const resolved = all.filter((r) => r.outcome === 'resolved').length;
  const totalCost = all.reduce((a, r) => a + (r.stats.llmCostUsd || 0), 0);
  const avgDur = finished.length ? finished.reduce((a, r) => a + (r.durationMs ?? 0), 0) / finished.length : null;
  const loops = all.filter((r) => r.iteration > 1).length;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="grid shrink-0 grid-cols-5 gap-3 border-b border-line px-6 py-4">
        {[
          ['Ejecuciones', all.length, '#e7eaf1'],
          ['Resueltas', `${resolved}${all.length ? ` · ${Math.round((resolved / Math.max(1, finished.length)) * 100)}%` : ''}`, '#22c55e'],
          ['Con loop de QA', loops, '#f59e0b'],
          ['Duración media', fmtDuration(avgDur), '#38bdf8'],
          ['Costo LLM total', fmtCost(totalCost), '#818cf8'],
        ].map(([l, v, c]) => (
          <div key={String(l)} className="rounded-xl border border-line bg-surface-1 px-4 py-3">
            <div className="text-[11px] text-fg-subtle">{l}</div>
            <div className="mt-1 font-mono text-[20px] font-semibold tabular" style={{ color: String(c) }}>
              {v}
            </div>
          </div>
        ))}
      </div>
      <div className="flex shrink-0 items-center gap-2 px-6 py-3">
        {(['all', 'running', 'completed', 'failed'] as Filter[]).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            className={clsx('rounded-lg border px-2.5 py-1 text-xs', filter === f ? 'border-accent/50 bg-accent/10 text-accent' : 'border-line text-fg-muted hover:text-fg')}
          >
            {{ all: 'Todas', running: 'En curso', completed: 'Completadas', failed: 'Fallidas' }[f]}
          </button>
        ))}
        {loading && <Loader size={13} className="ml-2 animate-spin text-fg-subtle" />}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
        {list.length === 0 && !loading && <Empty icon={<History size={26} />} title="Sin ejecuciones" hint="Dispara un incidente o ejecuta un workflow desde la barra superior." className="h-64" />}
        <div className="overflow-hidden rounded-xl border border-line">
          {list.length > 0 && (
            <div className="grid grid-cols-[minmax(260px,2.4fr)_150px_120px_130px_80px_70px_90px_80px_120px_20px] items-center gap-3 border-b border-line bg-surface-1 px-4 py-2 text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
              <span>Incidente / ejecución</span>
              <span>Workflow</span>
              <span>Estado</span>
              <span>Resultado</span>
              <span className="text-right">Iter.</span>
              <span className="text-right">Reint.</span>
              <span className="text-right">Duración</span>
              <span className="text-right">Costo</span>
              <span className="text-right">Inicio</span>
              <span />
            </div>
          )}
          {list.map((r) => {
            const m = runStatusMeta(r.status);
            const o = r.outcome ? OUTCOME_META[r.outcome] : null;
            const live = r.status === 'running' || r.status === 'pending';
            const inc = r.trigger.incidentId ? incidents[r.trigger.incidentId] : null;
            return (
              <button
                key={r.id}
                onClick={() => navigate(`/runs/${r.id}`)}
                className="group relative grid w-full grid-cols-[minmax(260px,2.4fr)_150px_120px_130px_80px_70px_90px_80px_120px_20px] items-center gap-3 border-b border-line-soft bg-surface-0 px-4 py-3 text-left last:border-b-0 hover:bg-surface-2"
              >
                <span className="absolute inset-y-0 left-0 w-[3px]" style={{ background: m.color }} />
                <span className="min-w-0">
                  <span className="flex items-center gap-2">
                    {r.trigger.kind === 'event' ? <Zap size={12} className="shrink-0 text-rose-400" /> : <ChevronRight size={12} className="shrink-0 text-fg-subtle" />}
                    <span className="truncate text-[13px] font-medium text-fg">{r.title || r.workflowName}</span>
                    {r.options?.chaos === true && <Flame size={12} className="shrink-0 text-orange-400" />}
                  </span>
                  <span className="mt-0.5 block truncate pl-5 font-mono text-[10.5px] text-fg-subtle">
                    {r.id}
                    {inc ? ` · ${inc.id}` : ''}
                  </span>
                </span>
                <span className="font-mono text-[11px] text-indigo-300">
                  {r.workflowId.replace('autonomous-', 'auto-')}@v{r.workflowVersion}
                </span>
                <span>
                  <StatusPill status={live ? 'running' : r.status === 'completed' ? 'completed' : r.status === 'failed' ? 'failed' : 'cancelled'} label={m.label} color={m.color} />
                </span>
                <span>{o ? <Chip color={o.color}>{o.label}</Chip> : <span className="text-xs text-fg-faint">—</span>}</span>
                <span className="flex items-center justify-end gap-1 font-mono text-xs tabular" style={{ color: r.iteration > 1 ? '#fbbf24' : undefined }}>
                  {r.iteration > 1 && <RotateCcw size={11} />}
                  {r.iteration}
                </span>
                <span className="text-right font-mono text-xs tabular text-fg-muted">{r.stats.retries}</span>
                <span className="text-right font-mono text-xs tabular text-fg-muted">{fmtDuration(live ? elapsedMs(r.startedAt ?? r.createdAt, null, now) : r.durationMs)}</span>
                <span className="text-right font-mono text-xs tabular text-indigo-300">{fmtCost(r.stats.llmCostUsd)}</span>
                <span className="text-right text-[11px] text-fg-muted" title={fmtDateTime(r.createdAt)}>
                  {fmtDateTime(r.createdAt)}
                  <span className="block text-[10px] text-fg-faint">{fmtAgo(r.createdAt, now)}</span>
                </span>
                <ChevronRight size={14} className="text-fg-faint group-hover:text-fg" />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
