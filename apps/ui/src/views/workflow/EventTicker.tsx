/** Compact, colour-coded live event ticker (newest first). */
import { memo, useMemo, useState } from 'react';
import clsx from 'clsx';
import { ChevronUp, Radio } from 'lucide-react';
import type { NexusEvent } from '@nexus/contracts';
import { describeEvent } from '../../lib/events';
import { fmtTime } from '../../lib/format';
import { EVENT_LABELS } from '../../lib/meta';
import { useNexus } from '../../store/store';

const EMPTY: NexusEvent[] = [];

/** `runId` = that root run's history; null = the global ring buffer. Subscribes here so events only re-render the ticker. */
export const EventTicker = memo(function EventTicker({ runId, onSelectNode }: { runId: string | null; onSelectNode?: (nodeId: string) => void }) {
  const events = useNexus((s) => (runId ? (s.runEvents[runId] ?? EMPTY) : s.events));
  const agents = useNexus((s) => s.agents);
  const [expanded, setExpanded] = useState(false);
  const [verbose, setVerbose] = useState(false);
  const items = useMemo(() => {
    const filtered = events.filter((e) => verbose || (e.type !== 'message.updated' && e.type !== 'agent.updated' && !(e.type === 'log' && e.payload.level === 'debug')));
    return filtered.slice(-80).reverse();
  }, [events, verbose]);

  return (
    <div className={clsx('relative shrink-0 border-t border-line bg-surface-0/95 transition-[height] duration-300', expanded ? 'h-[220px]' : 'h-[38px]')}>
      <div className="flex h-[38px] items-center gap-2 px-3">
        <span className="flex shrink-0 items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-fg-subtle">
          <Radio size={12} className="text-accent" /> Eventos
        </span>
        {!expanded && (
          <div className="relative min-w-0 flex-1 overflow-hidden" style={{ maskImage: 'linear-gradient(to right, black 85%, transparent)' }}>
            <div className="flex items-center gap-4 whitespace-nowrap">
              {items.slice(0, 14).map((ev) => {
                const d = describeEvent(ev, agents);
                return (
                  <button
                    key={ev.seq}
                    onClick={() => d.nodeId && onSelectNode?.(d.nodeId)}
                    className="ticker-in flex shrink-0 items-center gap-1.5 text-[11.5px] text-fg-muted hover:text-fg"
                    title={`#${ev.seq} ${ev.type}`}
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: d.color }} />
                    <span className="font-mono text-[10px] text-fg-faint">{fmtTime(ev.ts)}</span>
                    <span className={clsx('max-w-[440px] truncate', d.important && 'text-fg')}>{d.text}</span>
                  </button>
                );
              })}
              {items.length === 0 && <span className="text-[11.5px] text-fg-faint">Esperando eventos del stream…</span>}
            </div>
          </div>
        )}
        {expanded && <div className="flex-1" />}
        <label className="flex shrink-0 items-center gap-1 text-[10.5px] text-fg-subtle">
          <input type="checkbox" checked={verbose} onChange={(e) => setVerbose(e.target.checked)} className="accent-sky-400" />
          detallado
        </label>
        <button onClick={() => setExpanded((x) => !x)} className="shrink-0 rounded p-1 text-fg-subtle hover:bg-surface-3 hover:text-fg" aria-label={expanded ? 'Contraer' : 'Expandir'}>
          <ChevronUp size={14} className={clsx('transition-transform', expanded && 'rotate-180')} />
        </button>
      </div>
      {expanded && (
        <div className="h-[182px] overflow-y-auto px-3 pb-2">
          {items.map((ev) => {
            const d = describeEvent(ev, agents);
            return (
              <button
                key={ev.seq}
                onClick={() => d.nodeId && onSelectNode?.(d.nodeId)}
                className="ticker-in flex w-full items-center gap-2 rounded px-1 py-[3px] text-left text-[11.5px] hover:bg-surface-2"
              >
                <span className="w-14 shrink-0 font-mono text-[10px] text-fg-faint">{fmtTime(ev.ts)}</span>
                <span className="w-[86px] shrink-0 truncate text-[10px] font-semibold uppercase tracking-wide" style={{ color: d.color }}>
                  {EVENT_LABELS[ev.type] ?? ev.type}
                </span>
                <span className={clsx('min-w-0 flex-1 truncate', d.important ? 'text-fg' : 'text-fg-muted')}>{d.text}</span>
                <span className="font-mono text-[9.5px] text-fg-faint">#{ev.seq}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});
