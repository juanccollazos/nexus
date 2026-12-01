import { useMemo } from 'react';
import clsx from 'clsx';
import { Bot, Loader, Sparkles, Users } from 'lucide-react';
import type { AgentView } from '@nexus/contracts';
import { AgentAvatar, Empty, Mono, useNow } from '../../components/ui';
import { elapsedMs, fmtCost, fmtDuration, truncate } from '../../lib/format';
import { SWIMLANE_ORDER } from '../../lib/meta';
import { useNexus } from '../../store/store';
import { AGENT_STATUS_META, AgentCard, openRun, runtimeMeta, useTaskContext } from './AgentCard';

function orderAgents(list: AgentView[]): AgentView[] {
  const idx = (id: string) => {
    const i = SWIMLANE_ORDER.indexOf(id);
    return i === -1 ? 100 : i;
  };
  return list.slice().sort((a, b) => idx(a.id) - idx(b.id) || a.id.localeCompare(b.id));
}

function NowChip({ agent }: { agent: AgentView }) {
  const color = agent.profile.color;
  const task = agent.currentTask;
  const busy = agent.status === 'busy' && !!task;
  const now = useNow(1000, busy);
  const ctx = useTaskContext(task?.runId, task?.nodeId);
  return (
    <button
      type="button"
      disabled={!busy}
      onClick={() => task && openRun(task.runId)}
      className={clsx(
        'group flex min-w-0 items-center gap-2.5 rounded-xl border px-2.5 py-2 text-left transition-[background-color,border-color,box-shadow] duration-500',
        busy ? 'cursor-pointer' : 'cursor-default border-line bg-surface-1/60',
      )}
      style={
        busy
          ? {
              borderColor: `color-mix(in srgb, ${color} 50%, transparent)`,
              background: `color-mix(in srgb, ${color} 10%, #0d1119)`,
              boxShadow: `0 8px 26px -14px color-mix(in srgb, ${color} 70%, transparent)`,
            }
          : undefined
      }
      title={busy ? 'Ver en el workflow' : undefined}
    >
      <AgentAvatar id={agent.id} size={30} pulse={busy} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="text-[12px] font-bold tracking-wide" style={{ color }}>
            {agent.profile.displayName}
          </span>
          {busy && task ? (
            <>
              <Mono className="truncate !text-[10px]">{task.skill}</Mono>
              {task.iteration > 1 && <span className="shrink-0 rounded bg-amber-500/20 px-1 text-[9.5px] font-semibold text-amber-300">iter {task.iteration}</span>}
              <span className="ml-auto shrink-0 font-mono text-[10px] tabular text-fg-muted">{fmtDuration(elapsedMs(task.startedAt, null, now))}</span>
            </>
          ) : (
            <span className="ml-auto shrink-0 text-[10px]" style={{ color: AGENT_STATUS_META[agent.status]?.color }}>
              {AGENT_STATUS_META[agent.status]?.label}
            </span>
          )}
        </div>
        <div className={clsx('truncate text-[11px]', busy ? 'shimmer-text font-medium' : 'text-fg-faint')}>
          {busy && task ? `${ctx.nodeName ?? task.nodeId} — ${task.progress ?? 'procesando…'}` : agent.lastActivity ? truncate(agent.lastActivity, 60) : 'En espera'}
        </div>
      </div>
    </button>
  );
}

function ActivityNow({ agents }: { agents: AgentView[] }) {
  const busy = agents.filter((a) => a.status === 'busy');
  const online = agents.filter((a) => a.status === 'online');
  const down = agents.filter((a) => a.status === 'offline' || a.status === 'error');
  const totalCost = agents.reduce((acc, a) => acc + a.stats.llmCostUsd, 0);
  const totalTasks = agents.reduce((acc, a) => acc + a.stats.tasksCompleted, 0);
  return (
    <section className="rounded-2xl border border-line bg-surface-1/70 p-3 backdrop-blur">
      <div className="mb-2.5 flex flex-wrap items-center gap-x-4 gap-y-1 px-1">
        <h2 className="flex items-center gap-2 text-[13px] font-semibold text-fg">
          {busy.length ? <Loader size={14} className="animate-spin text-st-running" /> : <Bot size={14} className="text-fg-subtle" />}
          Actividad ahora
        </h2>
        <span className="text-[12px] text-fg-muted">
          {busy.length === 0 ? (
            'Ningún agente trabajando en este momento'
          ) : (
            <>
              <b className="text-fg">{busy.map((a) => a.profile.displayName).join(', ')}</b> {busy.length === 1 ? 'está trabajando' : 'están trabajando'}
            </>
          )}
        </span>
        <div className="ml-auto flex items-center gap-3 text-[11px] text-fg-subtle">
          <Counter color="#3b82f6" n={busy.length} label="trabajando" />
          <Counter color="#22c55e" n={online.length} label="en línea" />
          <Counter color="#6b7280" n={down.length} label="desconectados" />
          <span className="h-3 w-px bg-line" />
          <span className="tabular">{totalTasks} tareas</span>
          <span className="flex items-center gap-1 tabular">
            <Sparkles size={11} className="text-violet-300" />
            {fmtCost(totalCost)} LLM
          </span>
        </div>
      </div>
      <div className="grid gap-2" style={{ gridTemplateColumns: `repeat(${Math.min(Math.max(agents.length, 1), 5)}, minmax(0, 1fr))` }}>
        {agents.map((a) => (
          <NowChip key={a.id} agent={a} />
        ))}
      </div>
    </section>
  );
}

function Counter({ color, n, label }: { color: string; n: number; label: string }) {
  return (
    <span className="flex items-center gap-1.5 tabular">
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
      <b className="font-semibold text-fg-muted">{n}</b> {label}
    </span>
  );
}

function RuntimeLegend({ agents }: { agents: AgentView[] }) {
  const runtimes = useMemo(() => {
    const m = new Map<string, number>();
    for (const a of agents) {
      const r = runtimeMeta(a.profile.runtime.language).label;
      m.set(r, (m.get(r) ?? 0) + 1);
    }
    return [...m.entries()];
  }, [agents]);
  return (
    <div className="flex items-center gap-2 text-[11px] text-fg-subtle">
      {runtimes.map(([label, count]) => {
        const meta = runtimeMeta(label);
        return (
          <span key={label} className="flex items-center gap-1">
            <span className="h-2 w-2 rounded-sm" style={{ background: meta.color }} />
            {label} <span className="tabular text-fg-faint">×{count}</span>
          </span>
        );
      })}
    </div>
  );
}

export default function AgentsView() {
  const agentsMap = useNexus((s) => s.agents);
  const hydrated = useNexus((s) => s.hydrated);
  const agents = useMemo(() => orderAgents(Object.values(agentsMap)), [agentsMap]);

  if (!agents.length) {
    return (
      <div className="h-full bg-dots">
        <Empty
          className="h-full"
          icon={hydrated ? <Users size={34} /> : <Loader size={22} className="animate-spin" />}
          title={hydrated ? 'Ningún agente registrado' : 'Cargando agentes…'}
          hint={
            hydrated ? (
              <>
                Los agentes se registran solos: al arrancar publican su Agent Card y llaman a <Mono>POST /api/agents/register</Mono>. NEXUS solo lee la card — no
                asume cómo está implementado cada agente.
              </>
            ) : undefined
          }
        />
      </div>
    );
  }

  return (
    <div className="h-full overflow-y-auto bg-dots">
      <div className="mx-auto flex max-w-[1800px] flex-col gap-4 px-5 py-4">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-[18px] font-semibold text-fg">Agentes</h1>
            <p className="text-[12px] text-fg-subtle">
              Procesos independientes registrados por su Agent Card (A2A). Permisos efectivos = solicitados ∩ política; el conocimiento que reciben está acotado por su
              scope.
            </p>
          </div>
          <RuntimeLegend agents={agents} />
        </div>
        <ActivityNow agents={agents} />
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2 min-[1700px]:grid-cols-3">
          {agents.map((a) => (
            <AgentCard key={a.id} agent={a} />
          ))}
        </div>
      </div>
    </div>
  );
}
