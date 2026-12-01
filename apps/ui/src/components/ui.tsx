/** Small shared UI primitives (dark observability style). */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { ChevronDown, ChevronRight, Copy, Check } from 'lucide-react';
import { identityOf, statusMeta, type Identity } from '../lib/meta';
import { useNexus } from '../store/store';
import { DynIcon } from './icons';

export function useNow(intervalMs = 1000, enabled = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, enabled]);
  return now;
}

export function useIdentity(id: string | null | undefined): Identity {
  const agents = useNexus((s) => s.agents);
  return useMemo(() => identityOf(id, agents), [id, agents]);
}

export function AgentAvatar({ id, size = 28, pulse = false, className }: { id: string | null | undefined; size?: number; pulse?: boolean; className?: string }) {
  const ident = useIdentity(id);
  return (
    <span
      className={clsx('relative inline-flex shrink-0 items-center justify-center rounded-full', className)}
      style={{
        width: size,
        height: size,
        background: `color-mix(in srgb, ${ident.color} 16%, #0d1119)`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${ident.color} 45%, transparent)`,
        color: ident.color,
      }}
      title={`${ident.name} · ${ident.role}`}
    >
      <DynIcon name={ident.icon} size={Math.round(size * 0.55)} />
      {pulse && (
        <span
          className="absolute inset-0 rounded-full ring-pulse"
          style={{ ['--ring' as string]: ident.color } as React.CSSProperties}
          aria-hidden
        />
      )}
    </span>
  );
}

export function AgentTag({ id, className }: { id: string | null | undefined; className?: string }) {
  const ident = useIdentity(id);
  return (
    <span className={clsx('inline-flex items-center gap-1.5 text-xs font-semibold', className)} style={{ color: ident.color }}>
      <DynIcon name={ident.icon} size={12} />
      {ident.name}
    </span>
  );
}

export function StatusDot({ status, size = 8, color }: { status?: string; size?: number; color?: string }) {
  const m = statusMeta(status);
  const c = color ?? m.color;
  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }} aria-hidden>
      {m.live && <span className="absolute inset-0 animate-ping rounded-full opacity-60" style={{ background: c }} />}
      <span className="relative inline-flex rounded-full" style={{ width: size, height: size, background: c }} />
    </span>
  );
}

export function StatusPill({ status, label, color, className, live }: { status?: string; label?: string; color?: string; className?: string; live?: boolean }) {
  const m = statusMeta(status);
  const c = color ?? m.color;
  const isLive = live ?? m.live;
  return (
    <span
      className={clsx('inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-medium', className)}
      style={{ color: c, background: `color-mix(in srgb, ${c} 13%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${c} 30%, transparent)` }}
    >
      <span className="relative inline-flex h-1.5 w-1.5">
        {isLive && <span className="absolute inset-0 animate-ping rounded-full opacity-70" style={{ background: c }} />}
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full" style={{ background: c }} />
      </span>
      {label ?? m.label}
    </span>
  );
}

export function Chip({ children, color = '#94a3b8', className, title, strike, mono }: { children: ReactNode; color?: string; className?: string; title?: string; strike?: boolean; mono?: boolean }) {
  return (
    <span
      title={title}
      className={clsx('inline-flex items-center gap-1 whitespace-nowrap rounded-md px-1.5 py-0.5 text-[11px] font-medium', mono && 'font-mono', strike && 'line-through decoration-2', className)}
      style={{ color, background: `color-mix(in srgb, ${color} 12%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 26%, transparent)` }}
    >
      {children}
    </span>
  );
}

export function Mono({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span className={clsx('font-mono text-[11px] text-fg-muted', className)} title={title}>
      {children}
    </span>
  );
}

export function CopyButton({ value, className }: { value: string; className?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button
      type="button"
      className={clsx('inline-flex items-center rounded p-1 text-fg-subtle hover:bg-surface-3 hover:text-fg', className)}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(value).then(() => {
          setOk(true);
          setTimeout(() => setOk(false), 1200);
        });
      }}
      title="Copiar"
      aria-label="Copiar"
    >
      {ok ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
}

export function SectionTitle({ children, right, className }: { children: ReactNode; right?: ReactNode; className?: string }) {
  return (
    <div className={clsx('mb-2 flex items-center justify-between gap-2', className)}>
      <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-fg-subtle">{children}</h3>
      {right}
    </div>
  );
}

export function KV({ items, className }: { items: Array<[ReactNode, ReactNode]>; className?: string }) {
  return (
    <dl className={clsx('grid grid-cols-[minmax(96px,auto)_1fr] gap-x-4 gap-y-1.5 text-xs', className)}>
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-fg-subtle">{k}</dt>
          <dd className="min-w-0 break-words text-fg">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Empty({ icon, title, hint, className }: { icon?: ReactNode; title: string; hint?: ReactNode; className?: string }) {
  return (
    <div className={clsx('flex flex-col items-center justify-center gap-2 p-8 text-center', className)}>
      {icon && <div className="text-fg-faint">{icon}</div>}
      <div className="text-sm font-medium text-fg-muted">{title}</div>
      {hint && <div className="max-w-sm text-xs text-fg-subtle">{hint}</div>}
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, className }: { tabs: Array<{ id: T; label: ReactNode; badge?: ReactNode }>; value: T; onChange: (v: T) => void; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  // Which edges have hidden tabs → fade them so overflow is visible (instead of tabs looking cut off).
  const [fade, setFade] = useState({ left: false, right: false });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () =>
      setFade({ left: el.scrollLeft > 2, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 2 });
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    el.addEventListener('scroll', update, { passive: true });
    // Vertical mouse wheel scrolls the tab strip horizontally.
    const wheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      el.scrollLeft += e.deltaY;
      e.preventDefault();
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', update);
      el.removeEventListener('wheel', wheel);
    };
  }, [tabs.length]);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [value]);
  const mask = `linear-gradient(to right, ${fade.left ? 'transparent, black 28px' : 'black'}, ${fade.right ? 'black calc(100% - 28px), transparent' : 'black'})`;
  return (
    <div
      ref={ref}
      role="tablist"
      className={clsx('no-scrollbar flex shrink-0 items-center gap-0.5 overflow-x-auto border-b border-line px-2', className)}
      style={{ maskImage: mask, WebkitMaskImage: mask }}
    >
      {tabs.map((t) => (
        <button
          key={t.id}
          role="tab"
          aria-selected={value === t.id}
          onClick={() => onChange(t.id)}
          className={clsx(
            'relative flex shrink-0 items-center gap-1 whitespace-nowrap px-[7px] py-2 text-[11.5px] font-medium transition-colors',
            value === t.id ? 'text-fg' : 'text-fg-subtle hover:text-fg-muted',
          )}
        >
          {t.label}
          {t.badge != null && <span className="rounded bg-surface-3 px-1 text-[10px] tabular text-fg-muted">{t.badge}</span>}
          {value === t.id && <span className="absolute inset-x-1 -bottom-px h-0.5 rounded-full bg-accent" />}
        </button>
      ))}
    </div>
  );
}

export function Button({
  children,
  onClick,
  variant = 'ghost',
  className,
  disabled,
  title,
  type = 'button',
}: {
  children: ReactNode;
  onClick?: (e: React.MouseEvent) => void;
  variant?: 'ghost' | 'primary' | 'outline' | 'danger';
  className?: string;
  disabled?: boolean;
  title?: string;
  type?: 'button' | 'submit';
}) {
  return (
    <button
      type={type}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={clsx(
        'inline-flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        variant === 'primary' && 'bg-accent text-[#04111d] hover:bg-sky-300',
        variant === 'outline' && 'border border-line bg-surface-2 text-fg hover:border-line-strong hover:bg-surface-3',
        variant === 'ghost' && 'text-fg-muted hover:bg-surface-3 hover:text-fg',
        variant === 'danger' && 'border border-red-500/40 bg-red-500/10 text-red-300 hover:bg-red-500/20',
        className,
      )}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------------------------------------
// JSON viewer (collapsible, syntax-coloured)
// ---------------------------------------------------------------------------------------------
export function JsonView({ value, collapsedDepth = 2, className }: { value: unknown; collapsedDepth?: number; className?: string }) {
  if (value === undefined) return <div className="text-xs text-fg-subtle">—</div>;
  return (
    <div className={clsx('relative overflow-auto rounded-lg border border-line-soft bg-surface-0 p-3 font-mono text-[11.5px] leading-[1.55]', className)}>
      <div className="absolute right-1.5 top-1.5">
        <CopyButton value={JSON.stringify(value, null, 2) ?? ''} />
      </div>
      <JsonNode value={value} depth={0} collapsedDepth={collapsedDepth} />
    </div>
  );
}

function JsonNode({ value, depth, collapsedDepth, name }: { value: unknown; depth: number; collapsedDepth: number; name?: string }) {
  const [open, setOpen] = useState(depth < collapsedDepth);
  const label = name !== undefined ? <span className="text-sky-300/90">"{name}"</span> : null;
  if (value === null || typeof value !== 'object') {
    return (
      <div className="whitespace-pre-wrap break-all" style={{ paddingLeft: depth ? 14 : 0 }}>
        {label}
        {label && <span className="text-fg-subtle">: </span>}
        <Prim v={value} />
      </div>
    );
  }
  const isArr = Array.isArray(value);
  const entries = isArr ? (value as unknown[]).map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
  const [o, c] = isArr ? ['[', ']'] : ['{', '}'];
  return (
    <div style={{ paddingLeft: depth ? 14 : 0 }}>
      <button type="button" className="inline-flex items-center text-left hover:text-fg" onClick={() => setOpen(!open)}>
        {entries.length > 0 ? open ? <ChevronDown size={11} className="-ml-3.5 text-fg-faint" /> : <ChevronRight size={11} className="-ml-3.5 text-fg-faint" /> : null}
        {label}
        {label && <span className="text-fg-subtle">: </span>}
        <span className="text-fg-subtle">{o}</span>
        {!open && (
          <span className="text-fg-faint">
            {' '}
            {entries.length} {isArr ? 'elem.' : 'campos'} {c}
          </span>
        )}
        {open && entries.length === 0 && <span className="text-fg-subtle">{c}</span>}
      </button>
      {open && entries.length > 0 && (
        <>
          {entries.map(([k, v]) => (
            <JsonNode key={k} name={isArr ? undefined : k} value={v} depth={depth + 1} collapsedDepth={collapsedDepth} />
          ))}
          <div className="text-fg-subtle">{c}</div>
        </>
      )}
    </div>
  );
}

function Prim({ v }: { v: unknown }) {
  if (v === null) return <span className="text-fg-faint">null</span>;
  if (typeof v === 'string') {
    if (v === '•••') return <span className="rounded bg-amber-500/15 px-1 text-amber-300" title="Valor redactado">•••</span>;
    return <span className="text-emerald-300/90">"{v}"</span>;
  }
  if (typeof v === 'number') return <span className="text-amber-200">{v}</span>;
  if (typeof v === 'boolean') return <span className="text-violet-300">{String(v)}</span>;
  return <span>{String(v)}</span>;
}

export function Panel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={clsx('rounded-xl border border-line bg-surface-1', className)}>{children}</div>;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-line bg-surface-2 px-1 font-mono text-[10px] text-fg-subtle">{children}</kbd>;
}

export function Meter({ value, max, color = '#38bdf8', className }: { value: number; max: number; color?: string; className?: string }) {
  const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
  return (
    <div className={clsx('h-1 overflow-hidden rounded-full bg-surface-3', className)}>
      <div className="h-full rounded-full transition-[width] duration-500" style={{ width: `${pct}%`, background: color }} />
    </div>
  );
}
