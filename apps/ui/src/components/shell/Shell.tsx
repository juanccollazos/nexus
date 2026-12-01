import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  Activity,
  BrainCircuit,
  ChevronDown,
  Flame,
  History,
  Loader,
  MessagesSquare,
  Play,
  Siren,
  Users,
  Workflow,
  X,
  Zap,
} from 'lucide-react';
import { api } from '../../lib/api';
import { isMockMode } from '../../lib/mode';
import { navigate, useRoute, type Route } from '../../lib/router';
import { fmtAgo } from '../../lib/format';
import { runStatusMeta } from '../../lib/meta';
import { actions, sortedRootRuns, useNexus } from '../../store/store';
import { ensureRun } from '../../store/live';
import { Button, useNow } from '../ui';

const NAV: Array<{ id: Route['name']; path: string; label: string; icon: typeof Workflow }> = [
  { id: 'workflow', path: '/workflow', label: 'Workflow', icon: Workflow },
  { id: 'agents', path: '/agents', label: 'Agentes', icon: Users },
  { id: 'comms', path: '/comms', label: 'Comunicaciones', icon: MessagesSquare },
  { id: 'brain', path: '/brain', label: 'Company Brain', icon: BrainCircuit },
  { id: 'runs', path: '/runs', label: 'Ejecuciones', icon: History },
];

export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden>
      <defs>
        <linearGradient id="nx-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#38bdf8" />
          <stop offset="1" stopColor="#818cf8" />
        </linearGradient>
      </defs>
      <rect x="1" y="1" width="30" height="30" rx="9" fill="#0b1220" stroke="url(#nx-g)" strokeOpacity="0.55" />
      <path d="M9.5 22.5V9.5l13 13V9.5" fill="none" stroke="url(#nx-g)" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="9.5" cy="9.5" r="2" fill="#38bdf8" />
      <circle cx="22.5" cy="22.5" r="2" fill="#818cf8" />
    </svg>
  );
}

function Rail() {
  const route = useRoute();
  const active = route.name === 'run' ? 'runs' : route.name;
  return (
    <nav className="flex w-[88px] shrink-0 flex-col items-center gap-1 border-r border-line bg-surface-0 py-3" aria-label="Navegación principal">
      <button onClick={() => navigate('/workflow')} className="mb-3" aria-label="NEXUS">
        <Logo />
      </button>
      {NAV.map((n) => {
        const Icon = n.icon;
        const on = active === n.id;
        return (
          <button
            key={n.id}
            onClick={() => navigate(n.path)}
            className={clsx(
              'group relative flex w-[78px] flex-col items-center gap-1 rounded-xl px-1 py-2 text-[10px] font-medium leading-tight transition-colors',
              on ? 'bg-surface-3 text-fg' : 'text-fg-subtle hover:bg-surface-2 hover:text-fg-muted',
            )}
            aria-current={on ? 'page' : undefined}
          >
            {on && <span className="absolute -left-[6px] top-2 bottom-2 w-[3px] rounded-r bg-accent" />}
            <Icon size={18} className={clsx(on && 'text-accent')} />
            <span className="text-center">{n.label}</span>
          </button>
        );
      })}
      <div className="mt-auto flex flex-col items-center gap-2 pb-1">
        {isMockMode() && (
          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wider text-amber-300" title="Modo simulación (?mock=1)">
            Mock
          </span>
        )}
      </div>
    </nav>
  );
}

function ConnectionIndicator() {
  const connection = useNexus((s) => s.connection);
  const lastEventAt = useNexus((s) => s.lastEventAt);
  const lastSeq = useNexus((s) => s.lastSeq);
  const now = useNow(1000);
  const recent = lastEventAt && now - lastEventAt < 1500;
  const meta = {
    open: { label: 'En vivo', color: '#22c55e' },
    connecting: { label: 'Conectando…', color: '#f59e0b' },
    reconnecting: { label: 'Reconectando…', color: '#f59e0b' },
    closed: { label: 'Desconectado', color: '#ef4444' },
  }[connection];
  return (
    <div
      className="flex items-center gap-2 rounded-lg border border-line bg-surface-1 px-2.5 py-1.5"
      title={`Stream SSE /api/stream · último seq ${lastSeq}${lastEventAt ? ` · último evento ${fmtAgo(new Date(lastEventAt).toISOString(), now)}` : ''}`}
    >
      <span className="relative inline-flex h-2 w-2">
        {connection === 'open' && <span className="absolute inset-0 animate-ping rounded-full opacity-60" style={{ background: meta.color }} />}
        <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: meta.color }} />
      </span>
      <span className="text-xs font-medium" style={{ color: meta.color }}>
        {meta.label}
      </span>
      <Activity size={13} className={clsx('transition-colors', recent ? 'text-accent' : 'text-fg-faint')} />
      <span className="font-mono text-[10px] tabular text-fg-subtle">#{lastSeq}</span>
    </div>
  );
}

function ActiveRuns() {
  const runs = useNexus((s) => s.runs);
  const active = useMemo(() => sortedRootRuns(runs).filter((r) => r.status === 'running' || r.status === 'pending'), [runs]);
  if (!active.length)
    return <div className="hidden items-center gap-1.5 text-xs text-fg-subtle xl:flex">Sin ejecuciones activas</div>;
  return (
    <div className="flex min-w-0 items-center gap-1.5">
      {active.slice(0, 3).map((r) => (
        <button
          key={r.id}
          onClick={() => {
            actions.selectRun(r.id, false);
            void ensureRun(r.id);
            navigate(`/workflow/${r.id}`);
          }}
          className="flex min-w-0 max-w-[260px] items-center gap-2 rounded-lg border border-st-running/30 bg-st-running/10 px-2 py-1 text-xs text-blue-200 hover:bg-st-running/20"
          title={r.title}
        >
          <Loader size={12} className="shrink-0 animate-spin" />
          <span className="truncate">{r.title}</span>
          {r.iteration > 1 && <span className="shrink-0 rounded bg-amber-500/20 px-1 text-[10px] font-semibold text-amber-300">iter {r.iteration}</span>}
        </button>
      ))}
      {active.length > 3 && <span className="text-xs text-fg-subtle">+{active.length - 3}</span>}
    </div>
  );
}

function ChaosToggle() {
  const settings = useNexus((s) => s.settings);
  const [busy, setBusy] = useState(false);
  const on = !!settings?.chaosNextIncident;
  return (
    <button
      type="button"
      disabled={!settings || busy}
      onClick={async () => {
        setBusy(true);
        try {
          const next = await api.putSettings({ chaosNextIncident: !on });
          useNexus.setState({ settings: next });
        } catch (e) {
          console.warn(e);
        } finally {
          setBusy(false);
        }
      }}
      className={clsx(
        'flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-50',
        on ? 'border-orange-500/50 bg-orange-500/12 text-orange-200' : 'border-line bg-surface-1 text-fg-muted hover:text-fg',
      )}
      role="switch"
      aria-checked={on}
      title="Aplica el simulacro de caos (RED hace un parche mínimo en la iteración 1) al próximo incidente; luego se desactiva solo."
    >
      <Flame size={14} className={on ? 'text-orange-400' : 'text-fg-subtle'} />
      <span className="hidden 2xl:inline">Simulacro de caos en el próximo incidente</span>
      <span className="2xl:hidden">Caos próximo incidente</span>
      <span className={clsx('relative h-4 w-7 rounded-full transition-colors', on ? 'bg-orange-500' : 'bg-surface-4')}>
        <span className={clsx('absolute top-0.5 h-3 w-3 rounded-full bg-white transition-all', on ? 'left-3.5' : 'left-0.5')} />
      </span>
    </button>
  );
}

function Popover({ open, onClose, children, className }: { open: boolean; onClose: () => void; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    setTimeout(() => document.addEventListener('mousedown', h), 0);
    document.addEventListener('keydown', k);
    return () => {
      document.removeEventListener('mousedown', h);
      document.removeEventListener('keydown', k);
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div ref={ref} className={clsx('absolute right-0 top-full z-50 mt-2 animate-slide-in-up rounded-xl border border-line-strong bg-surface-2 p-2 shadow-2xl shadow-black/60', className)}>
      {children}
    </div>
  );
}

function TriggerIncidentMenu() {
  const scenarios = useNexus((s) => s.scenarios);
  const chaos = useNexus((s) => s.settings?.chaosNextIncident);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ id: string; text: string; ok: boolean } | null>(null);
  return (
    <div className="relative">
      <Button variant="danger" onClick={() => setOpen((o) => !o)} className="py-1.5">
        <Siren size={14} />
        Disparar incidente
        <ChevronDown size={12} />
      </Button>
      <Popover open={open} onClose={() => setOpen(false)} className="w-[380px]">
        <div className="px-2 pb-2 pt-1">
          <div className="text-xs font-semibold text-fg">Petición real a la app desplegada</div>
          <div className="text-[11px] text-fg-subtle">
            NEXUS ejecuta la petición contra la tienda en producción; el error se reporta y dispara el workflow.
            {chaos && <span className="text-orange-300"> El simulacro de caos está activo.</span>}
          </div>
        </div>
        {scenarios.length === 0 && <div className="px-2 py-3 text-xs text-fg-subtle">No hay escenarios (GET /api/demo/scenarios).</div>}
        {scenarios.map((s) => (
          <button
            key={s.id}
            disabled={!!busy}
            onClick={async () => {
              setBusy(s.id);
              setResult(null);
              try {
                const r = await api.demoTrigger(s.id);
                setResult({ id: s.id, ok: true, text: `HTTP ${r.status} — incidente reportado` });
                setTimeout(() => setOpen(false), 900);
                navigate('/workflow');
                actions.setFollowLatest(true);
              } catch (e) {
                setResult({ id: s.id, ok: false, text: (e as Error).message });
              } finally {
                setBusy(null);
              }
            }}
            className="flex w-full flex-col items-start gap-0.5 rounded-lg px-2 py-2 text-left hover:bg-surface-3 disabled:opacity-60"
          >
            <span className="flex w-full items-center gap-2 text-xs font-medium text-fg">
              {busy === s.id ? <Loader size={12} className="animate-spin text-red-400" /> : <Zap size={12} className="text-red-400" />}
              {s.title}
            </span>
            <span className="pl-5 text-[11px] text-fg-subtle">{s.description}</span>
            <span className="pl-5 font-mono text-[10px] text-fg-faint">
              {s.request.method} {s.request.path}
            </span>
            {result?.id === s.id && <span className={clsx('pl-5 text-[11px]', result.ok ? 'text-emerald-300' : 'text-red-300')}>{result.text}</span>}
          </button>
        ))}
      </Popover>
    </div>
  );
}

function RunLauncher() {
  const workflows = useNexus((s) => s.workflows);
  const incidents = useNexus((s) => s.incidents);
  const [open, setOpen] = useState(false);
  const [wf, setWf] = useState('autonomous-maintenance');
  const [version, setVersion] = useState<number | null>(null);
  const [chaos, setChaos] = useState(false);
  const [incidentId, setIncidentId] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const summary = workflows.find((w) => w.id === wf) ?? workflows[0];
  const versions = summary?.versions ?? [];
  const v = version ?? summary?.latestVersion ?? 1;
  const incidentList = Object.values(incidents).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return (
    <div className="relative">
      <Button variant="primary" onClick={() => setOpen((o) => !o)}>
        <Play size={13} fill="currentColor" />
        Ejecutar workflow
      </Button>
      <Popover open={open} onClose={() => setOpen(false)} className="w-[360px]">
        <form
          className="flex flex-col gap-3 p-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!summary) return;
            setBusy(true);
            setErr(null);
            try {
              const inc = incidentList.find((i) => i.id === incidentId);
              const { runId } = await api.startRun({
                workflowId: summary.id,
                version: v,
                inputs: inc ? { incident: inc } : {},
                options: { chaos },
                title: inc ? inc.title : undefined,
              });
              actions.selectRun(runId, true);
              void ensureRun(runId);
              navigate(`/workflow`);
              setOpen(false);
            } catch (e2) {
              setErr((e2 as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="text-xs font-semibold text-fg">Nueva ejecución manual</div>
          <label className="flex flex-col gap-1 text-[11px] text-fg-subtle">
            Workflow
            <select
              value={summary?.id ?? ''}
              onChange={(e) => {
                setWf(e.target.value);
                setVersion(null);
              }}
              className="rounded-lg border border-line bg-surface-1 px-2 py-1.5 text-xs text-fg"
            >
              {workflows.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name} ({w.id})
                </option>
              ))}
            </select>
          </label>
          <div className="flex flex-col gap-1 text-[11px] text-fg-subtle">
            Versión
            <div className="flex gap-1">
              {versions.map((x) => (
                <button
                  type="button"
                  key={x}
                  onClick={() => setVersion(x)}
                  className={clsx('rounded-lg border px-3 py-1 font-mono text-xs', x === v ? 'border-accent bg-accent/15 text-accent' : 'border-line text-fg-muted hover:text-fg')}
                >
                  v{x}
                  {x === summary?.latestVersion && <span className="ml-1 text-[9px] text-fg-subtle">última</span>}
                </button>
              ))}
            </div>
          </div>
          {summary?.id === 'autonomous-maintenance' && (
            <label className="flex flex-col gap-1 text-[11px] text-fg-subtle">
              Incidente (entrada)
              <select value={incidentId} onChange={(e) => setIncidentId(e.target.value)} className="rounded-lg border border-line bg-surface-1 px-2 py-1.5 text-xs text-fg">
                <option value="">— Sin incidente (inputs vacíos) —</option>
                {incidentList.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.title} · {i.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="flex items-center gap-2 text-xs text-fg-muted">
            <input type="checkbox" checked={chaos} onChange={(e) => setChaos(e.target.checked)} className="accent-orange-500" />
            <Flame size={13} className="text-orange-400" /> Simulacro de caos (parche mínimo en iteración 1)
          </label>
          {err && <div className="rounded-lg bg-red-500/10 px-2 py-1.5 text-[11px] text-red-300">{err}</div>}
          <Button variant="primary" type="submit" disabled={busy || !summary}>
            {busy ? <Loader size={13} className="animate-spin" /> : <Play size={13} />}
            Ejecutar {summary?.id}@v{v}
          </Button>
        </form>
      </Popover>
    </div>
  );
}

function TopBar() {
  const route = useRoute();
  const title = NAV.find((n) => n.id === (route.name === 'run' ? 'runs' : route.name))?.label ?? '';
  return (
    // `relative z-40`: backdrop-blur creates a stacking context, so the header needs its own z-index
    // for its popovers (Ejecutar workflow / Disparar incidente) to paint above the page content.
    <header className="relative z-40 flex h-14 shrink-0 items-center gap-3 border-b border-line bg-surface-0/80 px-4 backdrop-blur">
      <div className="flex items-baseline gap-2.5">
        <span className="bg-gradient-to-r from-sky-300 to-indigo-300 bg-clip-text text-[15px] font-bold tracking-[0.22em] text-transparent">NEXUS</span>
        <span className="hidden text-xs text-fg-faint lg:inline">/</span>
        <span className="hidden text-xs font-medium text-fg-muted lg:inline">{title}</span>
      </div>
      <ConnectionIndicator />
      <div className="min-w-0 flex-1">
        <ActiveRuns />
      </div>
      <ChaosToggle />
      <TriggerIncidentMenu />
      <RunLauncher />
    </header>
  );
}

function HydrateBanner() {
  const err = useNexus((s) => s.hydrateError);
  const [hidden, setHidden] = useState(false);
  if (!err || hidden) return null;
  return (
    <div className="flex items-center gap-3 border-b border-red-500/30 bg-red-500/10 px-4 py-1.5 text-xs text-red-200">
      <span>{err}</span>
      <span className="text-red-300/70">
        Arranca el core (<code className="font-mono">pnpm dev</code>) o usa el modo simulación{' '}
        <a className="underline" href="/workflow?mock=1">
          ?mock=1
        </a>
        .
      </span>
      <button className="ml-auto" onClick={() => setHidden(true)} aria-label="Cerrar">
        <X size={13} />
      </button>
    </div>
  );
}

export function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full w-full min-w-[1200px] overflow-hidden bg-bg">
      <Rail />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        <HydrateBanner />
        {/* `isolate`: page content (React Flow panes, minimap, drawers) keeps its z-indexes inside main
            and can never paint over the top bar's popovers. */}
        <main className="relative isolate min-h-0 flex-1">{children}</main>
      </div>
    </div>
  );
}

export const runStatusLabel = (s: string) => runStatusMeta(s).label;
