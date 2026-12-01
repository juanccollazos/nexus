/** Workflow view (protagonist): live DAG of the selected run (auto-follows new runs) or the workflow definition. */
import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ChevronDown, Crosshair, ExternalLink, Flame, GitBranch, Loader, Radio, RotateCcw, Square, Workflow as WorkflowIcon } from 'lucide-react';
import type { RunSummary } from '@nexus/contracts';
import { api } from '../../lib/api';
import { elapsedMs, fmtAgo, fmtCost, fmtDuration } from '../../lib/format';
import { OUTCOME_META, runStatusMeta } from '../../lib/meta';
import { navigate } from '../../lib/router';
import { actions, sortedRootRuns, useNexus } from '../../store/store';
import { ensureRun } from '../../store/live';
import { Button, Chip, Empty, Meter, StatusPill, useNow } from '../../components/ui';
import WorkflowCanvas from './WorkflowCanvas';
import { NodeDrawer } from './NodeDrawer';
import { EventTicker } from './EventTicker';

const EMPTY: never[] = [];

export default function WorkflowView({ routeRunId }: { routeRunId: string | null }) {
  const selectedRunId = useNexus((s) => s.selectedRunId);
  const hydrated = useNexus((s) => s.hydrated);
  const detail = useNexus((s) => (s.selectedRunId ? s.runDetails[s.selectedRunId] : undefined));
  const runEvents = useNexus((s) => (s.selectedRunId ? (s.runEvents[s.selectedRunId] ?? EMPTY) : EMPTY));
  const globalEvents = useNexus((s) => s.events);
  const loop = useNexus((s) => (s.selectedRunId ? s.loops[s.selectedRunId] : undefined));
  const gates = useNexus((s) => (s.selectedRunId ? s.gates[s.selectedRunId] : undefined));
  // deep link: /workflow/<runId>?node=<nodeId> opens the node drawer
  const [selectedNode, setSelectedNode] = useState<string | null>(() => new URLSearchParams(window.location.search).get('node'));

  // route → selection
  useEffect(() => {
    if (routeRunId) {
      actions.selectRun(routeRunId, false);
      void ensureRun(routeRunId);
    }
  }, [routeRunId]);
  const prevRun = useRef<string | null>(null);
  useEffect(() => {
    if (selectedRunId) void ensureRun(selectedRunId);
    if (prevRun.current) setSelectedNode(null); // switching runs closes the drawer (deep link survives the first load)
    prevRun.current = selectedRunId;
  }, [selectedRunId]);

  return (
    <div className="flex h-full flex-col">
      {selectedRunId ? <RunHeader runId={selectedRunId} /> : <DefinitionHeaderPlaceholder />}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {selectedRunId && detail ? (
          <>
            <WorkflowCanvas
              graph={detail.graph}
              nodes={detail.nodes}
              runIteration={detail.run.iteration}
              loop={loop ?? null}
              gates={gates}
              selectedNodeId={selectedNode}
              onSelectNode={setSelectedNode}
            />
            <LoopBanner />
            {selectedNode && <NodeDrawer detail={detail} nodeId={selectedNode} onClose={() => setSelectedNode(null)} runEvents={runEvents} />}
          </>
        ) : selectedRunId ? (
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Loader className="animate-spin" size={18} />
          </div>
        ) : hydrated ? (
          <DefinitionCanvas />
        ) : (
          <div className="flex h-full items-center justify-center text-fg-subtle">
            <Loader className="animate-spin" size={18} />
          </div>
        )}
      </div>
      <EventTicker events={selectedRunId ? runEvents : globalEvents} onSelectNode={(id) => detail?.graph.nodes.some((n) => n.id === id) && setSelectedNode(id)} />
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
function LoopBanner() {
  const loop = useNexus((s) => (s.selectedRunId ? s.loops[s.selectedRunId] : undefined));
  const [, bump] = useState(0);
  const visible = !!loop && loop.at > 0 && Date.now() - loop.at < 4500;
  useEffect(() => {
    if (!visible) return;
    const t = setTimeout(() => bump((x) => x + 1), 4600 - (Date.now() - loop!.at));
    return () => clearTimeout(t);
  }, [visible, loop]);
  if (!visible || !loop) return null;
  return (
    <div className="pointer-events-none absolute left-1/2 top-4 z-10 -translate-x-1/2 animate-slide-in-up">
      <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/50 bg-[#1a1408]/95 px-4 py-2 shadow-2xl shadow-amber-900/30">
        <RotateCcw size={16} className="animate-spin text-amber-400" />
        <div>
          <div className="text-[13px] font-semibold text-amber-200">
            {loop.exhausted ? 'Loop agotado' : `${loop.reason || 'Loop activado'} · iteración ${loop.iteration}/${loop.maxIterations}`}
          </div>
          <div className="text-[11px] text-amber-200/70">
            Back-edge <span className="font-mono">{loop.from}</span> → <span className="font-mono">{loop.to}</span>: se reinicia la región ({loop.region.length} nodos) con el feedback de QA
          </div>
        </div>
      </div>
    </div>
  );
}

function RunPicker({ current }: { current: RunSummary | undefined }) {
  const runs = useNexus((s) => s.runs);
  const follow = useNexus((s) => s.followLatest);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const list = useMemo(() => sortedRootRuns(runs).slice(0, 30), [runs]);
  useEffect(() => {
    if (!open) return;
    const h = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [open]);
  return (
    <div ref={ref} className="relative flex items-center gap-1.5">
      <button
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1.5 rounded-lg border border-line bg-surface-1 px-2 py-1 text-xs text-fg-muted hover:border-line-strong hover:text-fg"
      >
        <GitBranch size={13} />
        Ejecución
        <ChevronDown size={12} />
      </button>
      <button
        onClick={() => {
          actions.setFollowLatest(!follow);
          if (!follow) navigate('/workflow');
        }}
        className={clsx(
          'flex items-center gap-1 rounded-lg border px-2 py-1 text-xs',
          follow ? 'border-accent/50 bg-accent/10 text-accent' : 'border-line bg-surface-1 text-fg-subtle hover:text-fg',
        )}
        title="Seguir automáticamente la ejecución más reciente"
      >
        <Crosshair size={12} />
        Seguir última
      </button>
      {open && (
        <div className="absolute left-0 top-full z-50 mt-2 max-h-[420px] w-[440px] animate-slide-in-up overflow-y-auto rounded-xl border border-line-strong bg-surface-2 p-1.5 shadow-2xl shadow-black/60">
          <button
            onClick={() => {
              actions.selectRun(null, false);
              navigate('/workflow');
              setOpen(false);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs text-fg-muted hover:bg-surface-3"
          >
            <WorkflowIcon size={13} /> Ver definición del workflow (sin ejecución)
          </button>
          {list.map((r) => {
            const m = runStatusMeta(r.status);
            return (
              <button
                key={r.id}
                onClick={() => {
                  actions.selectRun(r.id, false);
                  navigate(`/workflow/${r.id}`);
                  setOpen(false);
                }}
                className={clsx('flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left hover:bg-surface-3', r.id === current?.id && 'bg-surface-3')}
              >
                <StatusPill status={r.status === 'running' ? 'running' : r.status === 'completed' ? 'completed' : r.status === 'failed' ? 'failed' : 'pending'} label={m.label} color={m.color} />
                <span className="min-w-0 flex-1 truncate text-xs text-fg">{r.title || r.workflowName}</span>
                <span className="font-mono text-[10px] text-fg-subtle">
                  v{r.workflowVersion} · {fmtAgo(r.createdAt)}
                </span>
              </button>
            );
          })}
          {list.length === 0 && <div className="px-2 py-3 text-xs text-fg-subtle">Sin ejecuciones todavía.</div>}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, className }: { label: string; value: React.ReactNode; className?: string }) {
  return (
    <div className={clsx('flex flex-col items-end leading-tight', className)}>
      <span className="font-mono text-[13px] font-semibold text-fg tabular">{value}</span>
      <span className="text-[10px] text-fg-subtle">{label}</span>
    </div>
  );
}

function RunHeader({ runId }: { runId: string }) {
  const detail = useNexus((s) => s.runDetails[runId]);
  const summary = useNexus((s) => s.runs[runId]);
  const run = detail?.run ?? summary;
  const live = run?.status === 'running' || run?.status === 'pending';
  const now = useNow(1000, live);
  const [cancelling, setCancelling] = useState(false);
  if (!run)
    return (
      <div className="flex h-[58px] items-center gap-3 border-b border-line px-4">
        <RunPicker current={undefined} />
        <Loader size={14} className="animate-spin text-fg-subtle" />
      </div>
    );
  const m = runStatusMeta(run.status);
  const nodes = detail?.nodes ?? [];
  const done = nodes.filter((n) => ['completed', 'skipped'].includes(n.status)).length;
  const maxIter = detail?.graph.loops[0]?.maxIterations;
  const outcome = run.outcome ? OUTCOME_META[run.outcome] : null;
  return (
    <div className="flex h-[58px] shrink-0 items-center gap-4 border-b border-line bg-surface-0/60 px-4">
      <RunPicker current={run} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="truncate text-[14px] font-semibold text-fg">{run.title || run.workflowName}</span>
          <Chip color="#818cf8" mono>
            {run.workflowId}@v{run.workflowVersion}
          </Chip>
          <StatusPill status={live ? 'running' : run.status === 'completed' ? 'completed' : run.status === 'failed' ? 'failed' : 'cancelled'} label={m.label} color={m.color} />
          {outcome && <Chip color={outcome.color}>{outcome.label}</Chip>}
          {run.iteration > 1 && (
            <Chip color="#f59e0b">
              <RotateCcw size={10} /> iter {run.iteration}
              {maxIter ? `/${maxIter}` : ''}
            </Chip>
          )}
          {run.options?.chaos === true && (
            <Chip color="#fb923c">
              <Flame size={10} /> caos
            </Chip>
          )}
        </div>
        <div className="mt-0.5 flex items-center gap-2 font-mono text-[10.5px] text-fg-subtle">
          <span>{run.id}</span>
          <span>·</span>
          <span>{run.trigger.kind === 'event' ? `disparado por ${run.trigger.event}` : run.trigger.kind === 'manual' ? 'manual' : 'subworkflow'}</span>
          <span>·</span>
          <span>{fmtAgo(run.createdAt, now)}</span>
        </div>
      </div>
      <div className="flex items-center gap-5">
        <div className="flex w-[120px] flex-col gap-1">
          <div className="flex justify-between text-[10px] text-fg-subtle">
            <span>Nodos</span>
            <span className="font-mono tabular">
              {done}/{nodes.length || run.stats.nodes}
            </span>
          </div>
          <Meter value={done} max={nodes.length || run.stats.nodes} color={m.color} />
        </div>
        <Stat label="Duración" value={fmtDuration(live ? elapsedMs(run.startedAt ?? run.createdAt, null, now) : run.durationMs ?? elapsedMs(run.startedAt, run.endedAt))} />
        <Stat label="Mensajes" value={run.stats.messages} />
        <Stat label="Costo LLM" value={fmtCost(run.stats.llmCostUsd)} className="text-indigo-300" />
        <Button variant="outline" onClick={() => navigate(`/runs/${run.id}`)} title="Detalle, replay y auditoría">
          <ExternalLink size={12} /> Detalle
        </Button>
        {live && (
          <Button
            variant="ghost"
            disabled={cancelling}
            onClick={async () => {
              setCancelling(true);
              try {
                await api.cancelRun(run.id);
              } finally {
                setCancelling(false);
              }
            }}
            title="Cancelar ejecución"
          >
            <Square size={12} /> Cancelar
          </Button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Definition mode (no run selected)
// ---------------------------------------------------------------------------------------------
const defState = { wf: 'autonomous-maintenance', version: null as number | null };

function DefinitionHeaderPlaceholder() {
  const workflows = useNexus((s) => s.workflows);
  const [, force] = useState(0);
  const wf = workflows.find((w) => w.id === defState.wf) ?? workflows[0];
  const v = defState.version ?? wf?.latestVersion;
  return (
    <div className="flex h-[58px] shrink-0 items-center gap-3 border-b border-line bg-surface-0/60 px-4">
      <RunPicker current={undefined} />
      <div className="mx-2 h-6 w-px bg-line" />
      <WorkflowIcon size={15} className="text-accent" />
      <select
        value={wf?.id ?? ''}
        onChange={(e) => {
          defState.wf = e.target.value;
          defState.version = null;
          force((x) => x + 1);
          window.dispatchEvent(new Event('nexus:defchange'));
        }}
        className="rounded-lg border border-line bg-surface-1 px-2 py-1 text-xs text-fg"
      >
        {workflows.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
          </option>
        ))}
      </select>
      <div className="flex gap-1">
        {(wf?.versions ?? []).map((x) => (
          <button
            key={x}
            onClick={() => {
              defState.version = x;
              force((y) => y + 1);
              window.dispatchEvent(new Event('nexus:defchange'));
            }}
            className={clsx('rounded-md border px-2 py-0.5 font-mono text-[11px]', x === v ? 'border-accent bg-accent/15 text-accent' : 'border-line text-fg-muted')}
          >
            v{x}
          </button>
        ))}
      </div>
      <span className="truncate text-xs text-fg-subtle">{wf?.description}</span>
      <span className="ml-auto flex items-center gap-1.5 text-xs text-fg-subtle">
        <Radio size={12} className="text-accent" /> La próxima ejecución aparecerá aquí en vivo
      </span>
    </div>
  );
}

function DefinitionCanvas() {
  const workflows = useNexus((s) => s.workflows);
  const views = useNexus((s) => s.workflowViews);
  const [, force] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  useEffect(() => {
    const h = () => force((x) => x + 1);
    window.addEventListener('nexus:defchange', h);
    return () => window.removeEventListener('nexus:defchange', h);
  }, []);
  const wf = workflows.find((w) => w.id === defState.wf) ?? workflows[0];
  const v = defState.version ?? wf?.latestVersion;
  const key = wf ? `${wf.id}@${v}` : '';
  const view = views[key];
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!wf || views[key]) return;
    api
      .getWorkflow(wf.id, v)
      .then((x) => actions.setWorkflowView(key, x))
      .catch((e) => setErr((e as Error).message));
  }, [key, wf, v, views]);
  if (!wf) return <Empty icon={<WorkflowIcon size={26} />} title="Sin workflows registrados" hint="El core carga workflows/*.yaml al arrancar (GET /api/workflows)." className="h-full" />;
  if (err) return <Empty title="No se pudo cargar la definición" hint={err} className="h-full" />;
  if (!view)
    return (
      <div className="flex h-full items-center justify-center text-fg-subtle">
        <Loader className="animate-spin" size={18} />
      </div>
    );
  const fakeDetail = {
    run: { id: 'definition' } as RunSummary,
    inputs: {},
    output: null,
    graph: view.graph,
    nodes: [],
    children: [],
  };
  return (
    <>
      <WorkflowCanvas graph={view.graph} nodes={null} selectedNodeId={selected} onSelectNode={setSelected} />
      {selected && <NodeDrawer detail={fakeDetail} nodeId={selected} onClose={() => setSelected(null)} runEvents={EMPTY} />}
    </>
  );
}
