/** Swimlane sequence diagram (custom HTML + SVG): one row per envelope, arrows coloured by message type. */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowDown, RotateCcw, Layers } from 'lucide-react';
import type { Envelope } from '@nexus/contracts';
import { MESSAGE_STATUS_LABELS, messageTypeMeta, type Identity } from '../../lib/meta';
import { fmtTime, fmtTimeMs } from '../../lib/format';
import { DynIcon } from '../../components/icons';
import { DELIVERY_COLORS, type TimelineItem } from './shared';

const TIME_W = 86;
const MIN_LANE = 108;
const ROW_H = 46;
const ARROW_Y = 31;

export function SequenceDiagram({
  lanes,
  items,
  selectedId,
  onSelect,
}: {
  lanes: Identity[];
  items: TimelineItem[];
  selectedId: string | null;
  onSelect: (m: Envelope) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(900);
  const [atBottom, setAtBottom] = useState(true);
  const atBottomRef = useRef(true);

  // first-seen bookkeeping → only messages that arrive while mounted animate in
  const mountAt = useRef(Date.now());
  const firstSeen = useRef(new Map<string, number>());
  for (const it of items) if (it.kind === 'msg' && !firstSeen.current.has(it.key)) firstSeen.current.set(it.key, Date.now());
  const isNew = (id: string) => (firstSeen.current.get(id) ?? 0) > mountAt.current + 80;

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  // initial scroll to the end
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  // follow new rows when the user is at the bottom
  const msgCount = items.length;
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !atBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [msgCount]);

  const n = Math.max(1, lanes.length);
  const laneW = Math.max(MIN_LANE, Math.floor((width - TIME_W - 12) / n));
  const contentW = TIME_W + laneW * n + 12;
  const laneIndex = new Map(lanes.map((l, i) => [l.id, i]));
  const cx = (id: string) => TIME_W + laneW * (laneIndex.get(id) ?? 0) + laneW / 2;

  return (
    <div className="relative h-full">
      <div
        ref={scrollRef}
        className="h-full overflow-auto"
        onScroll={(e) => {
          const el = e.currentTarget;
          const b = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
          atBottomRef.current = b;
          if (b !== atBottom) setAtBottom(b);
        }}
      >
        <div style={{ width: contentW, minWidth: '100%' }} className="relative">
          {/* sticky lane headers */}
          <div className="sticky top-0 z-20 flex border-b border-line bg-surface-0/95 backdrop-blur" style={{ width: contentW }}>
            <div style={{ width: TIME_W }} className="flex shrink-0 items-end px-3 pb-2 text-[10px] font-semibold uppercase tracking-wider text-fg-faint">
              Hora
            </div>
            {lanes.map((l) => (
              <div key={l.id} style={{ width: laneW }} className="flex shrink-0 flex-col items-center gap-1 px-1 py-2.5">
                <span
                  className="inline-flex h-8 w-8 items-center justify-center rounded-full"
                  style={{ color: l.color, background: `color-mix(in srgb, ${l.color} 15%, #0d1119)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${l.color} 45%, transparent)` }}
                >
                  <DynIcon name={l.icon} size={16} />
                </span>
                <span className="max-w-full truncate text-[11px] font-bold tracking-wide" style={{ color: l.color }}>
                  {l.name}
                </span>
                <span className="max-w-full truncate text-[10px] leading-none text-fg-subtle" title={l.role}>
                  {l.role}
                </span>
              </div>
            ))}
          </div>

          {/* body */}
          <div className="relative pb-10">
            {/* lifelines */}
            {lanes.map((l, i) => (
              <div
                key={l.id}
                className="pointer-events-none absolute top-0 bottom-0 w-px"
                style={{ left: TIME_W + laneW * i + laneW / 2, background: `linear-gradient(to bottom, color-mix(in srgb, ${l.color} 35%, transparent), color-mix(in srgb, ${l.color} 10%, transparent))` }}
              />
            ))}
            {items.map((it) =>
              it.kind === 'sep' ? (
                <Separator key={it.key} item={it} width={contentW} />
              ) : (
                <Row
                  key={it.key}
                  m={it.m}
                  x1={cx(it.m.from)}
                  x2={cx(it.m.to)}
                  laneW={laneW}
                  width={contentW}
                  selected={selectedId === it.m.id}
                  fresh={isNew(it.m.id)}
                  onSelect={onSelect}
                />
              ),
            )}
          </div>
        </div>
      </div>
      {!atBottom && (
        <button
          onClick={() => {
            const el = scrollRef.current;
            if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          }}
          className="absolute bottom-4 left-1/2 z-30 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line-strong bg-surface-2 px-3 py-1.5 text-xs text-fg-muted shadow-xl shadow-black/50 hover:text-fg"
        >
          <ArrowDown size={13} /> Ir a lo más reciente
        </button>
      )}
    </div>
  );
}

function Separator({ item, width }: { item: Extract<TimelineItem, { kind: 'sep' }>; width: number }) {
  const color = item.variant === 'run' ? '#38bdf8' : item.variant === 'exhausted' ? '#ef4444' : '#f59e0b';
  const Icon = item.variant === 'run' ? Layers : RotateCcw;
  return (
    <div className="relative z-10 flex h-9 animate-fade-in items-center px-3" style={{ width }}>
      <div className="absolute inset-x-0 top-1/2 h-px" style={{ background: `linear-gradient(to right, transparent, color-mix(in srgb, ${color} 55%, transparent) 12%, color-mix(in srgb, ${color} 55%, transparent) 88%, transparent)` }} />
      <div
        className="sticky left-3 mx-auto flex max-w-[80%] items-center gap-2 rounded-full px-3 py-1 text-[11px] font-semibold"
        style={{ color, background: `color-mix(in srgb, ${color} 12%, #090c13)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 40%, transparent)` }}
      >
        <Icon size={12} />
        <span className="truncate">{item.label}</span>
        {item.sub && <span className="truncate font-normal text-fg-subtle">· {item.sub}</span>}
      </div>
    </div>
  );
}

function Row({
  m,
  x1,
  x2,
  laneW,
  width,
  selected,
  fresh,
  onSelect,
}: {
  m: Envelope;
  x1: number;
  x2: number;
  laneW: number;
  width: number;
  selected: boolean;
  fresh: boolean;
  onSelect: (m: Envelope) => void;
}) {
  const meta = messageTypeMeta(m.type);
  const color = meta.color;
  const self = x1 === x2;
  const dir = x2 >= x1 ? 1 : -1;
  const len = self ? 90 : Math.abs(x2 - x1);
  const delivery = DELIVERY_COLORS[m.status] ?? '#64748b';
  const plumbing = meta.plumbing;

  // label geometry
  const left = self ? x1 + 34 : Math.min(x1, x2) + 8;
  const labelW = self ? Math.max(60, laneW - 40) : Math.max(40, Math.abs(x2 - x1) - 16);
  const showSummary = labelW > 110;

  const end = self ? null : x2 - dir * 2;
  const path = self ? `M ${x1} ${ARROW_Y - 9} h 26 v 14 h -24` : `M ${x1} ${ARROW_Y} L ${end} ${ARROW_Y}`;
  const head = self
    ? `M ${x1 + 2} ${ARROW_Y + 5} l 7 -4 v 8 z`
    : `M ${end} ${ARROW_Y} l ${-dir * 8} -4.5 v 9 z`;

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSelect(m)}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && onSelect(m)}
      className={clsx(
        'group relative cursor-pointer outline-none transition-colors',
        fresh && 'animate-slide-in-up',
        selected ? 'bg-accent/[0.07]' : 'hover:bg-surface-2/60 focus-visible:bg-surface-2/60',
      )}
      style={{ height: ROW_H, width }}
      title={`${meta.label} · ${m.from} → ${m.to}\n${m.content.summary}`}
    >
      {selected && <span className="absolute left-0 top-1 bottom-1 w-0.5 rounded-r bg-accent" />}
      {/* time + delivery */}
      <div className="absolute left-0 top-0 flex h-full items-center gap-1.5 pl-3" style={{ width: TIME_W }}>
        <span
          className="inline-block h-1.5 w-1.5 shrink-0 rounded-full"
          style={{ background: delivery, boxShadow: m.status === 'queued' ? `0 0 0 3px color-mix(in srgb, ${delivery} 25%, transparent)` : undefined }}
          title={MESSAGE_STATUS_LABELS[m.status] ?? m.status}
        />
        <span className="font-mono text-[10.5px] tabular text-fg-subtle" title={fmtTimeMs(m.createdAt)}>
          {fmtTime(m.createdAt)}
        </span>
      </div>
      {/* label */}
      <div
        className={clsx('absolute top-[5px] truncate text-[11px] leading-4', self ? 'text-left' : 'text-center', plumbing && 'opacity-70')}
        style={{ left, width: labelW }}
      >
        <span className="font-semibold" style={{ color }}>
          {meta.label}
        </span>
        {showSummary && <span className="text-fg-muted"> · {m.content.summary}</span>}
      </div>
      {/* arrow */}
      <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={width} height={ROW_H} aria-hidden>
        <circle cx={x1} cy={self ? ARROW_Y - 9 : ARROW_Y} r={3} fill={color} opacity={0.9} />
        <path
          d={path}
          fill="none"
          stroke={color}
          strokeWidth={selected ? 2.4 : 1.6}
          strokeDasharray={plumbing ? '4 3' : fresh ? len : undefined}
          strokeLinecap="round"
          opacity={plumbing ? 0.55 : 0.95}
          style={
            fresh && !plumbing
              ? ({ ['--len' as string]: len, animation: 'draw-line 0.55s cubic-bezier(0.2,0.8,0.2,1) both' } as React.CSSProperties)
              : undefined
          }
        />
        <path d={head} fill={color} opacity={plumbing ? 0.6 : 1} style={fresh ? { animation: 'fade-in 0.3s ease-out 0.45s both' } : undefined} />
        {selected && !self && <line x1={x1} x2={end ?? x1} y1={ARROW_Y} y2={ARROW_Y} stroke={color} strokeWidth={8} opacity={0.12} strokeLinecap="round" />}
      </svg>
      {/* iteration marker */}
      {m.iteration != null && m.iteration > 1 && (
        <span className="absolute right-2 top-1/2 -translate-y-1/2 rounded bg-amber-500/15 px-1 text-[9.5px] font-semibold text-amber-300 opacity-0 transition-opacity group-hover:opacity-100">
          iter {m.iteration}
        </span>
      )}
    </div>
  );
}
