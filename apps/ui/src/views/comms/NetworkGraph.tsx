/** Agent network: participants on a ring (NEXUS as hub), directed edges weighted by message counts, live pulses. */
import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import type { Envelope } from '@nexus/contracts';
import { messageTypeMeta, type Identity } from '../../lib/meta';
import { iconFor } from '../../components/icons';
import { useNexus } from '../../store/store';

const W = 760;
const H = 560;
const CX = W / 2;
const CY = H / 2 - 6;
const NODE_R = 27;

interface Pt {
  x: number;
  y: number;
}
export interface Channel {
  key: string;
  from: string;
  to: string;
  count: number;
  byType: Array<[string, number]>;
  dominant: string;
  last: Envelope;
}

export function buildChannels(visible: Envelope[]): Channel[] {
  const map = new Map<string, { from: string; to: string; count: number; types: Map<string, number>; last: Envelope }>();
  for (const m of visible) {
    if (m.from === m.to) continue;
    const key = `${m.from}>${m.to}`;
    const c = map.get(key) ?? { from: m.from, to: m.to, count: 0, types: new Map(), last: m };
    c.count += 1;
    c.types.set(m.type, (c.types.get(m.type) ?? 0) + 1);
    c.last = m;
    map.set(key, c);
  }
  return [...map.entries()]
    .map(([key, c]) => {
      const byType = [...c.types.entries()].sort((a, b) => b[1] - a[1]);
      return { key, from: c.from, to: c.to, count: c.count, byType, dominant: byType[0][0], last: c.last };
    })
    .sort((a, b) => b.count - a.count);
}

function layout(lanes: Identity[]): Map<string, Pt> {
  const pos = new Map<string, Pt>();
  const ring = lanes.filter((l) => l.id !== 'nexus');
  if (lanes.some((l) => l.id === 'nexus')) pos.set('nexus', { x: CX, y: CY });
  const rx = 268;
  const ry = 196;
  ring.forEach((l, i) => {
    const a = -Math.PI / 2 + (i / Math.max(1, ring.length)) * Math.PI * 2;
    pos.set(l.id, { x: CX + rx * Math.cos(a), y: CY + ry * Math.sin(a) });
  });
  return pos;
}

/** Quadratic curve from a to b, bowed to the right of the direction (so a→b and b→a separate). */
function curve(a: Pt, b: Pt) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const d = Math.hypot(dx, dy) || 1;
  const ux = dx / d;
  const uy = dy / d;
  const off = Math.min(46, d * 0.16);
  const c = { x: (a.x + b.x) / 2 - uy * off, y: (a.y + b.y) / 2 + ux * off };
  const trim = NODE_R + 5;
  // trim ends along the tangent towards the control point
  const t1 = norm({ x: c.x - a.x, y: c.y - a.y });
  const t2 = norm({ x: c.x - b.x, y: c.y - b.y });
  const s = { x: a.x + t1.x * trim, y: a.y + t1.y * trim };
  const e = { x: b.x + t2.x * (trim + 4), y: b.y + t2.y * (trim + 4) };
  const mid = { x: 0.25 * s.x + 0.5 * c.x + 0.25 * e.x, y: 0.25 * s.y + 0.5 * c.y + 0.25 * e.y };
  return { d: `M ${s.x.toFixed(1)} ${s.y.toFixed(1)} Q ${c.x.toFixed(1)} ${c.y.toFixed(1)} ${e.x.toFixed(1)} ${e.y.toFixed(1)}`, mid };
}
function norm(p: Pt): Pt {
  const d = Math.hypot(p.x, p.y) || 1;
  return { x: p.x / d, y: p.y / d };
}

interface Pulse {
  key: string;
  d: string;
  color: string;
  to: string;
}

export function NetworkGraph({
  lanes,
  visible,
  selected,
  onSelect,
  accepts,
}: {
  lanes: Identity[];
  visible: Envelope[];
  selected: Envelope | null;
  onSelect: (m: Envelope) => void;
  /** Whether a newly created message passes the current filters. */
  accepts: (m: Envelope) => boolean;
}) {
  const pos = useMemo(() => layout(lanes), [lanes]);
  const channels = useMemo(() => buildChannels(visible), [visible]);
  const max = Math.max(1, ...channels.map((c) => c.count));
  const [hover, setHover] = useState<string | null>(null);
  const [pulses, setPulses] = useState<Pulse[]>([]);
  const [glow, setGlow] = useState<Record<string, number>>({});

  const totals = useMemo(() => {
    const t: Record<string, { sent: number; recv: number }> = {};
    for (const m of visible) {
      (t[m.from] ??= { sent: 0, recv: 0 }).sent += 1;
      (t[m.to] ??= { sent: 0, recv: 0 }).recv += 1;
    }
    return t;
  }, [visible]);

  // live pulses on message.created
  const pulse = useNexus((s) => s.messagePulse);
  const lastPulse = useRef(pulse?.at ?? 0);
  useEffect(() => {
    if (!pulse || pulse.at <= lastPulse.current) return;
    lastPulse.current = pulse.at;
    const m = useNexus.getState().messages[pulse.id];
    if (!m || m.from === m.to || !accepts(m)) return;
    const a = pos.get(m.from);
    const b = pos.get(m.to);
    if (!a || !b) return;
    const p: Pulse = { key: `${m.id}-${pulse.at}`, d: curve(a, b).d, color: messageTypeMeta(m.type).color, to: m.to };
    setPulses((ps) => [...ps.slice(-12), p]);
    setGlow((g) => ({ ...g, [m.from]: Date.now(), [m.to]: Date.now() + 700 }));
  }, [pulse, pos, accepts]);

  const colors = useMemo(() => [...new Set(channels.map((c) => messageTypeMeta(c.dominant).color))], [channels]);
  const selKey = selected ? `${selected.from}>${selected.to}` : null;

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-full w-full" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Red de comunicación entre agentes">
      <style>{`
        @keyframes nxc-glow { 0% { opacity: 0.95; transform: scale(0.7); } 100% { opacity: 0; transform: scale(1.35); } }
        .nxc-glow { transform-box: fill-box; transform-origin: center; opacity: 0; animation: nxc-glow 1.1s ease-out both; }
      `}</style>
      <defs>
        {colors.map((c) => (
          <marker key={c} id={`nxa-${c.slice(1)}`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill={c} />
          </marker>
        ))}
        <radialGradient id="nx-hub-glow">
          <stop offset="0" stopColor="#38bdf8" stopOpacity="0.22" />
          <stop offset="1" stopColor="#38bdf8" stopOpacity="0" />
        </radialGradient>
        <filter id="nx-blur" x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="3" />
        </filter>
      </defs>

      {/* orbit guide */}
      <ellipse cx={CX} cy={CY} rx={268} ry={196} fill="none" stroke="#1a2030" strokeDasharray="2 6" />
      <circle cx={CX} cy={CY} r={110} fill="url(#nx-hub-glow)" />

      {/* edges */}
      {channels.map((c) => {
        const a = pos.get(c.from);
        const b = pos.get(c.to);
        if (!a || !b) return null;
        const { d, mid } = curve(a, b);
        const color = messageTypeMeta(c.dominant).color;
        const w = 1.25 + 5.5 * Math.sqrt(c.count / max);
        const on = hover === c.key || selKey === c.key;
        const dim = (hover && hover !== c.key) || (selKey && selKey !== c.key && !hover);
        return (
          <g
            key={c.key}
            className="cursor-pointer"
            onMouseEnter={() => setHover(c.key)}
            onMouseLeave={() => setHover(null)}
            onClick={() => onSelect(c.last)}
          >
            <title>
              {`${c.from} → ${c.to}: ${c.count} mensaje(s)\n` + c.byType.map(([t, n]) => `  ${messageTypeMeta(t).label}: ${n}`).join('\n')}
            </title>
            <path d={d} fill="none" stroke="transparent" strokeWidth={Math.max(14, w + 10)} />
            {on && <path d={d} fill="none" stroke={color} strokeWidth={w + 7} opacity={0.18} strokeLinecap="round" />}
            <path
              d={d}
              fill="none"
              stroke={color}
              strokeWidth={w}
              strokeLinecap="round"
              opacity={dim ? 0.25 : on ? 1 : 0.72}
              markerEnd={`url(#nxa-${color.slice(1)})`}
              style={{ transition: 'opacity .25s, stroke-width .4s' }}
            />
            <g transform={`translate(${mid.x} ${mid.y})`} opacity={dim ? 0.35 : 1}>
              <rect x={-12} y={-8.5} width={24} height={17} rx={8.5} fill="#0d1119" stroke={color} strokeOpacity={0.55} />
              <text textAnchor="middle" dy="3.6" fontSize="10" fontWeight="600" fill={color} className="tabular" style={{ fontFamily: 'var(--font-mono)' }}>
                {c.count}
              </text>
            </g>
          </g>
        );
      })}

      {/* pulses */}
      {pulses.map((p) => (
        <PulseDot key={p.key} d={p.d} color={p.color} onDone={() => setPulses((ps) => ps.filter((x) => x.key !== p.key))} />
      ))}

      {/* nodes */}
      {lanes.map((l) => {
        const p = pos.get(l.id);
        if (!p) return null;
        const t = totals[l.id] ?? { sent: 0, recv: 0 };
        const Icon = iconFor(l.icon);
        const hub = l.id === 'nexus';
        const r = hub ? NODE_R + 6 : NODE_R;
        const glowing = (glow[l.id] ?? 0) > Date.now() - 1400;
        const idle = t.sent + t.recv === 0;
        return (
          <g key={l.id} transform={`translate(${p.x} ${p.y})`} opacity={idle ? 0.45 : 1}>
            {glowing && (
              <circle
                key={glow[l.id]}
                r={r + 10}
                fill="none"
                stroke={l.color}
                strokeWidth={2.5}
                className="nxc-glow"
                style={{ animationDelay: `${Math.max(0, (glow[l.id] ?? 0) - Date.now())}ms` }}
              />
            )}
            <circle r={r} fill="#0d1119" />
            <circle r={r} fill={l.color} fillOpacity={0.14} stroke={l.color} strokeOpacity={0.7} strokeWidth={hub ? 2 : 1.5} />
            {hub && <circle r={r + 6} fill="none" stroke={l.color} strokeOpacity={0.25} strokeDasharray="3 4" />}
            <Icon x={-11} y={-11} width={22} height={22} color={l.color} />
            <text y={r + 16} textAnchor="middle" fontSize="12" fontWeight="700" fill={l.color} letterSpacing="0.04em">
              {l.name}
            </text>
            <text y={r + 29} textAnchor="middle" fontSize="9.5" fill="#6c768c">
              {l.role}
            </text>
            <text y={r + 42} textAnchor="middle" fontSize="9.5" fill="#a1aabd" style={{ fontFamily: 'var(--font-mono)' }}>
              ↑{t.sent} ↓{t.recv}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function PulseDot({ d, color, onDone }: { d: string; color: string; onDone: () => void }) {
  const pathRef = useRef<SVGPathElement>(null);
  const dotRef = useRef<SVGGElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    const path = pathRef.current;
    const dot = dotRef.current;
    if (!path || !dot) return;
    const len = path.getTotalLength();
    const start = performance.now();
    const DUR = 950;
    let raf = 0;
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / DUR);
      const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      const pt = path.getPointAtLength(e * len);
      dot.setAttribute('transform', `translate(${pt.x} ${pt.y})`);
      dot.setAttribute('opacity', String(t > 0.85 ? (1 - t) / 0.15 : 1));
      if (t < 1) raf = requestAnimationFrame(step);
      else done.current();
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [d]);
  return (
    <g pointerEvents="none">
      <path ref={pathRef} d={d} fill="none" stroke="none" />
      <g ref={dotRef} opacity={0}>
        <circle r={9} fill={color} opacity={0.35} filter="url(#nx-blur)" />
        <circle r={4.5} fill={color} />
        <circle r={2} fill="#fff" />
      </g>
    </g>
  );
}

export function ChannelList({ channels, selectedKey, onSelect, identities }: { channels: Channel[]; selectedKey: string | null; onSelect: (m: Envelope) => void; identities: (id: string) => Identity }) {
  if (!channels.length) return <div className="px-3 py-6 text-center text-xs text-fg-subtle">Sin canales con los filtros actuales.</div>;
  const max = Math.max(...channels.map((c) => c.count));
  return (
    <ul className="flex flex-col gap-0.5 p-1.5">
      {channels.map((c) => {
        const a = identities(c.from);
        const b = identities(c.to);
        return (
          <li key={c.key}>
            <button
              onClick={() => onSelect(c.last)}
              className={clsx('flex w-full flex-col gap-1.5 rounded-lg px-2 py-2 text-left transition-colors', selectedKey === c.key ? 'bg-accent/10' : 'hover:bg-surface-2')}
              title="Abrir el último mensaje de este canal"
            >
              <div className="flex items-center gap-1.5 text-[11px] font-semibold">
                <span style={{ color: a.color }}>{a.name}</span>
                <span className="text-fg-faint">→</span>
                <span style={{ color: b.color }}>{b.name}</span>
                <span className="ml-auto font-mono text-[11px] tabular text-fg-muted">{c.count}</span>
              </div>
              <div className="flex h-1.5 overflow-hidden rounded-full bg-surface-3" style={{ width: `${Math.max(18, (c.count / max) * 100)}%` }}>
                {c.byType.map(([t, n]) => (
                  <span key={t} style={{ width: `${(n / c.count) * 100}%`, background: messageTypeMeta(t).color }} title={`${messageTypeMeta(t).label}: ${n}`} />
                ))}
              </div>
              <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-[10px] text-fg-subtle">
                {c.byType.slice(0, 3).map(([t, n]) => (
                  <span key={t}>
                    <span style={{ color: messageTypeMeta(t).color }}>●</span> {messageTypeMeta(t).label} {n}
                  </span>
                ))}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
