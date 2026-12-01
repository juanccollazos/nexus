/** Left rail: chronological list of Brain change sets (who changed the knowledge, what, and why). */
import clsx from 'clsx';
import { AlertTriangle, GitBranchPlus, Layers, Radio } from 'lucide-react';
import type { ChangeSet } from '@nexus/contracts';
import { fmtAgo, fmtDateTime, shortId } from '../../lib/format';
import { identityOf } from '../../lib/meta';
import { navigate } from '../../lib/router';
import { useNexus } from '../../store/store';
import { DynIcon } from '../../components/icons';
import { Chip, Empty, useNow } from '../../components/ui';

function authorIdentity(author: string, agents: ReturnType<typeof useNexus.getState>['agents']) {
  if (author === 'seed') return { name: 'Semilla', color: '#94a3b8', icon: 'layers', role: 'Carga inicial' };
  if (author.startsWith('human:')) return { name: author.slice(6), color: '#f9a8d4', icon: 'bot', role: 'Humano' };
  const i = identityOf(author, agents);
  return { name: i.name, color: i.color, icon: i.icon, role: i.role };
}

export function ChangesetTimeline({
  changesets,
  selectedId,
  liveId,
  onSelect,
}: {
  changesets: ChangeSet[];
  selectedId: string | null;
  liveId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const agents = useNexus((s) => s.agents);
  const lastChangeset = useNexus((s) => s.lastChangeset);
  const now = useNow(5000);

  return (
    <aside className="flex h-full w-[300px] shrink-0 flex-col border-r border-line bg-surface-0" aria-label="Línea de tiempo de change sets">
      <div className="border-b border-line px-4 py-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-fg">
          <GitBranchPlus size={14} className="text-emerald-400" />
          Change sets
          <span className="ml-auto rounded bg-surface-3 px-1.5 text-[10px] tabular text-fg-muted">{changesets.length}</span>
        </div>
        <div className="mt-1 text-[11px] leading-snug text-fg-subtle">
          Cada cambio al conocimiento pasa por el Gatekeeper con procedencia. Selecciona uno para ver qué tocó.
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
        {changesets.length === 0 && <Empty icon={<Layers size={20} />} title="Sin change sets" hint="GREEN registra aquí lo aprendido de cada incidente." />}
        <ol className="relative">
          {changesets.length > 0 && <span className="absolute bottom-3 left-[13px] top-3 w-px bg-line" aria-hidden />}
          {changesets.map((cs) => {
            const who = authorIdentity(cs.author, agents);
            const sel = selectedId === cs.id;
            const isLive = liveId === cs.id;
            const fresh = lastChangeset?.id === cs.id && now - lastChangeset.at < 20_000;
            const rejected = cs.status === 'rejected';
            return (
              <li key={cs.id} className={clsx('relative pb-2.5 pl-8', fresh && 'animate-slide-in-up')}>
                <span
                  className="absolute left-[4px] top-2.5 flex h-[19px] w-[19px] items-center justify-center rounded-full"
                  style={{ background: `color-mix(in srgb, ${who.color} 18%, #090c13)`, boxShadow: `0 0 0 1px color-mix(in srgb, ${who.color} 55%, transparent)`, color: who.color }}
                >
                  <DynIcon name={who.icon} size={11} />
                  {fresh && <span className="absolute inset-0 rounded-full ring-pulse" style={{ ['--ring' as string]: who.color } as React.CSSProperties} />}
                </span>
                <button
                  onClick={() => onSelect(sel ? null : cs.id)}
                  className={clsx(
                    'w-full rounded-lg border px-2.5 py-2 text-left transition-colors',
                    sel ? 'border-emerald-500/50 bg-emerald-500/[0.07]' : 'border-line-soft bg-surface-1 hover:border-line-strong',
                    rejected && !sel && 'border-red-500/25',
                  )}
                  aria-pressed={sel}
                >
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-semibold" style={{ color: who.color }}>
                      {who.name}
                    </span>
                    {isLive && (
                      <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1 text-[9px] font-bold uppercase tracking-wider text-emerald-300">
                        <Radio size={9} /> En vivo
                      </span>
                    )}
                    <span className="ml-auto text-[10px] tabular text-fg-faint" title={fmtDateTime(cs.createdAt)}>
                      {fmtAgo(cs.createdAt, now)}
                    </span>
                  </div>
                  <div className={clsx('mt-1 text-[11.5px] leading-snug text-fg-muted', !sel && 'line-clamp-3')}>{cs.summary}</div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    {rejected ? (
                      <Chip color="#ef4444">Rechazado</Chip>
                    ) : (
                      <Chip color="#22c55e">Aplicado</Chip>
                    )}
                    {cs.stats.nodesCreated > 0 && <Chip color="#22c55e">+{cs.stats.nodesCreated} nodos</Chip>}
                    {cs.stats.nodesUpdated > 0 && <Chip color="#f59e0b">~{cs.stats.nodesUpdated} actualizados</Chip>}
                    {cs.stats.edgesCreated > 0 && <Chip color="#38bdf8">+{cs.stats.edgesCreated} aristas</Chip>}
                    {cs.stats.superseded > 0 && <Chip color="#a78bfa">{cs.stats.superseded} reemplazados</Chip>}
                    {cs.stats.retracted > 0 && <Chip color="#ef4444">{cs.stats.retracted} retractados</Chip>}
                  </div>
                  {sel && (
                    <div className="mt-2 flex flex-col gap-1 border-t border-line-soft pt-2 text-[10.5px] text-fg-subtle">
                      <div className="flex items-center gap-1.5">
                        <span>Brain v{cs.seq}</span>
                        <span className="font-mono text-fg-faint">{shortId(cs.id, 12)}</span>
                      </div>
                      {cs.runId && (
                        <span
                          role="link"
                          tabIndex={0}
                          onClick={(e) => {
                            e.stopPropagation();
                            navigate(`/runs/${cs.runId}`);
                          }}
                          onKeyDown={(e) => e.key === 'Enter' && navigate(`/runs/${cs.runId}`)}
                          className="cursor-pointer font-mono text-accent hover:underline"
                        >
                          Ejecución {shortId(cs.runId, 12)} →
                        </span>
                      )}
                      {cs.provenance.evidence.length > 0 && <span className="truncate">Evidencia: {cs.provenance.evidence.join(', ')}</span>}
                    </div>
                  )}
                  {cs.issues.length > 0 && (
                    <ul className="mt-1.5 flex flex-col gap-0.5">
                      {cs.issues.slice(0, sel ? 20 : 2).map((iss, i) => (
                        <li key={i} className="flex items-start gap-1 text-[10.5px] text-red-300">
                          <AlertTriangle size={10} className="mt-0.5 shrink-0" />
                          <span>
                            <span className="font-mono">{iss.code}</span> {iss.message}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
      </div>
    </aside>
  );
}
