import { memo, useMemo } from 'react';
import clsx from 'clsx';
import {
  ArrowDownLeft,
  ArrowUpRight,
  BrainCircuit,
  Cpu,
  ExternalLink,
  Gauge,
  Hourglass,
  KeyRound,
  Layers,
  Loader,
  MemoryStick,
  MessagesSquare,
  Network,
  Sparkles,
  Timer,
  Wrench,
  CircleCheck,
  CircleX,
  ShieldCheck,
  Activity,
} from 'lucide-react';
import type { AgentView, NexusEvent } from '@nexus/contracts';
import { DynIcon } from '../../components/icons';
import { AgentAvatar, Chip, Meter, Mono, SectionTitle, useNow } from '../../components/ui';
import { elapsedMs, fmtAgo, fmtCost, fmtDuration, fmtTime, fmtTokens, truncate } from '../../lib/format';
import { identityOf, kgTypeMeta, PERMISSION_LABELS } from '../../lib/meta';
import { navigate } from '../../lib/router';
import { ensureRun } from '../../store/live';
import { actions, rootRunId, useNexus } from '../../store/store';
import { agentActivity, type ActivityItem } from './activity';

export const AGENT_STATUS_META: Record<AgentView['status'], { label: string; color: string }> = {
  online: { label: 'En línea', color: '#22c55e' },
  busy: { label: 'Trabajando', color: '#3b82f6' },
  offline: { label: 'Desconectado', color: '#6b7280' },
  error: { label: 'Error', color: '#ef4444' },
};

export function runtimeMeta(language: string): { label: string; color: string } {
  const l = language.toLowerCase();
  if (l === 'typescript' || l === 'ts') return { label: 'TypeScript', color: '#3178c6' };
  if (l === 'go' || l === 'golang') return { label: 'Go', color: '#00add8' };
  if (l === 'python') return { label: 'Python', color: '#f7c948' };
  return { label: language, color: '#94a3b8' };
}

export function openRun(runId: string) {
  const root = rootRunId(runId) ?? runId;
  actions.selectRun(root, false);
  void ensureRun(root);
  navigate(`/workflow/${root}`);
}

/** Resolves node name + run title for a current task. */
export function useTaskContext(runId: string | undefined, nodeId: string | undefined) {
  const runs = useNexus((s) => s.runs);
  const runDetails = useNexus((s) => s.runDetails);
  return useMemo(() => {
    if (!runId) return { runTitle: null as string | null, nodeName: null as string | null, rootId: null as string | null };
    const rootId = rootRunId(runId, runs) ?? runId;
    const run = runs[rootId] ?? runs[runId];
    const d = runDetails[rootId];
    const node = d?.nodes.find((n) => n.nodeId === nodeId || (nodeId ? n.nodeId.endsWith(`/${nodeId}`) : false));
    const g = d?.graph.nodes.find((n) => n.id === nodeId || (nodeId ? n.id.endsWith(`/${nodeId}`) : false));
    return { runTitle: run?.title ?? null, nodeName: node?.name ?? g?.name ?? null, rootId };
  }, [runId, nodeId, runs, runDetails]);
}

export function AgentStatusBadge({ status, color }: { status: AgentView['status']; color?: string }) {
  const m = AGENT_STATUS_META[status] ?? AGENT_STATUS_META.offline;
  const c = status === 'busy' && color ? color : m.color;
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[11px] font-semibold"
      style={{ color: c, background: `color-mix(in srgb, ${c} 14%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${c} 35%, transparent)` }}
    >
      <span className="relative inline-flex h-2 w-2">
        {(status === 'busy' || status === 'online') && (
          <span className={clsx('absolute inset-0 rounded-full', status === 'busy' ? 'animate-ping opacity-70' : 'animate-pulse-soft opacity-50')} style={{ background: c }} />
        )}
        <span className="relative inline-flex h-2 w-2 rounded-full" style={{ background: c }} />
      </span>
      {m.label}
    </span>
  );
}

function Stat({ icon, label, value, sub, color }: { icon: React.ReactNode; label: string; value: React.ReactNode; sub?: React.ReactNode; color?: string }) {
  return (
    <div className="min-w-0 rounded-lg border border-line-soft bg-surface-0/60 px-2.5 py-2">
      <div className="flex items-center gap-1 text-[10px] font-medium uppercase tracking-wider text-fg-subtle">
        <span style={{ color }}>{icon}</span>
        {label}
      </div>
      <div className="mt-0.5 truncate text-[15px] font-semibold tabular text-fg">{value}</div>
      {sub && <div className="truncate text-[10.5px] tabular text-fg-subtle">{sub}</div>}
    </div>
  );
}

function CurrentTask({ agent, color }: { agent: AgentView; color: string }) {
  const task = agent.currentTask;
  const busy = agent.status === 'busy' && !!task;
  const now = useNow(1000, busy);
  const ctx = useTaskContext(task?.runId, task?.nodeId);
  if (!task) {
    return (
      <div className="flex h-[92px] flex-col justify-center gap-1 rounded-xl border border-dashed border-line bg-surface-0/40 px-3">
        <div className="flex items-center gap-1.5 text-xs font-medium text-fg-subtle">
          <Hourglass size={13} /> {agent.status === 'offline' ? 'Sin conexión con el registro' : 'Sin tarea asignada — esperando trabajo'}
        </div>
        <div className="truncate text-[11.5px] text-fg-muted" title={agent.lastActivity ?? undefined}>
          {agent.lastActivity ? (
            <>
              Última actividad: <span className="text-fg">{truncate(agent.lastActivity, 90)}</span>
            </>
          ) : (
            'Sin actividad registrada todavía'
          )}
        </div>
        <div className="text-[10.5px] text-fg-faint">{agent.lastActivityAt ? fmtAgo(agent.lastActivityAt, now) : '—'}</div>
      </div>
    );
  }
  const elapsed = elapsedMs(task.startedAt, null, now);
  return (
    <div
      className="relative h-[92px] overflow-hidden rounded-xl px-3 py-2"
      style={{
        background: `linear-gradient(135deg, color-mix(in srgb, ${color} 14%, #0d1119) 0%, #0d1119 70%)`,
        boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${color} 40%, transparent)`,
      }}
    >
      <div className="flex items-center gap-2">
        <Loader size={13} className="shrink-0 animate-spin" style={{ color }} />
        <span className="truncate text-[12.5px] font-semibold text-fg">{ctx.nodeName ?? task.nodeId}</span>
        <Mono className="shrink-0 !text-[10.5px]">{task.skill}</Mono>
        {task.iteration > 1 && <span className="shrink-0 rounded bg-amber-500/20 px-1.5 text-[10px] font-semibold text-amber-300">iter {task.iteration}</span>}
        <span className="ml-auto flex shrink-0 items-center gap-1 font-mono text-[11px] tabular text-fg-muted">
          <Timer size={11} /> {fmtDuration(elapsed)}
        </span>
      </div>
      <div className="mt-1.5 truncate text-[12px] font-medium shimmer-text" title={task.progress ?? undefined}>
        {task.progress ?? 'Procesando…'}
      </div>
      <button
        type="button"
        onClick={() => openRun(task.runId)}
        className="mt-1.5 flex max-w-full items-center gap-1 truncate text-[11px] text-fg-subtle hover:text-accent"
        title="Ver en el workflow"
      >
        <ExternalLink size={11} className="shrink-0" />
        <span className="truncate">{ctx.runTitle ?? task.runId}</span>
        <Mono className="shrink-0 !text-[10px] text-fg-faint">· {task.nodeId}</Mono>
      </button>
    </div>
  );
}

const ACTIVITY_ICON: Record<ActivityItem['kind'], React.ReactNode> = {
  progress: <Activity size={11} />,
  llm: <Sparkles size={11} />,
  'msg-out': <ArrowUpRight size={11} />,
  'msg-in': <ArrowDownLeft size={11} />,
  context: <BrainCircuit size={11} />,
  approval: <ShieldCheck size={11} />,
  gate: <ShieldCheck size={11} />,
};

function ActivityFeed({ agentId, color }: { agentId: string; color: string }) {
  const events = useNexus((s) => s.events);
  const agents = useNexus((s) => s.agents);
  const items = useMemo(() => agentActivity(events as NexusEvent[], agentId, 5), [events, agentId]);
  if (!items.length) return <div className="py-2 text-[11px] text-fg-faint">Sin actividad reciente en esta sesión.</div>;
  return (
    <ol className="flex flex-col">
      {items.map((it, i) => {
        const peer = it.peer ? identityOf(it.peer, agents) : null;
        return (
          <li key={it.key} className={clsx('flex items-start gap-2 py-1', i === 0 && 'ticker-in')}>
            <span
              className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded"
              style={{ color: it.color ?? color, background: `color-mix(in srgb, ${it.color ?? color} 14%, transparent)` }}
            >
              {ACTIVITY_ICON[it.kind]}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[11.5px] text-fg">
                {peer && (
                  <span className="shrink-0 font-semibold" style={{ color: peer.color }}>
                    {it.kind === 'msg-out' ? '→' : '←'} {peer.name}
                  </span>
                )}
                <span className="truncate" title={it.text}>
                  {it.text}
                </span>
              </div>
              {it.detail && <div className="truncate font-mono text-[10px] text-fg-subtle">{it.detail}</div>}
            </div>
            <span className="shrink-0 font-mono text-[10px] tabular text-fg-faint">{fmtTime(it.ts)}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Resources({ agent, color }: { agent: AgentView; color: string }) {
  const r = agent.resources;
  if (!r) return <div className="text-[11px] text-fg-faint">Sin datos de heartbeat.</div>;
  return (
    <div className="grid grid-cols-3 gap-3">
      <div>
        <div className="flex items-center justify-between text-[10.5px] text-fg-subtle">
          <span className="flex items-center gap-1">
            <Cpu size={11} /> CPU
          </span>
          <span className="font-mono tabular text-fg-muted">{r.cpuPct}%</span>
        </div>
        <Meter value={r.cpuPct} max={100} color={color} className="mt-1" />
      </div>
      <div>
        <div className="flex items-center justify-between text-[10.5px] text-fg-subtle">
          <span className="flex items-center gap-1">
            <MemoryStick size={11} /> RAM
          </span>
          <span className="font-mono tabular text-fg-muted">{r.rssMb} MB</span>
        </div>
        <Meter value={r.rssMb} max={512} color={color} className="mt-1" />
      </div>
      <div>
        <div className="flex items-center gap-1 text-[10.5px] text-fg-subtle">
          <Gauge size={11} /> Uptime
        </div>
        <div className="mt-0.5 font-mono text-[11px] tabular text-fg-muted">{fmtDuration(r.uptimeSec * 1000)}</div>
      </div>
    </div>
  );
}

function AgentCardImpl({ agent }: { agent: AgentView }) {
  const p = agent.profile;
  const color = p.color;
  const busy = agent.status === 'busy';
  const offline = agent.status === 'offline';
  const rt = runtimeMeta(p.runtime.language);
  const now = useNow(5000);
  const scope = p.knowledgeScope;
  const s = agent.stats;

  return (
    <article
      className={clsx(
        'relative flex flex-col overflow-hidden rounded-2xl border bg-surface-1 transition-[box-shadow,border-color,opacity] duration-500',
        offline && 'opacity-60 saturate-50',
      )}
      style={{
        borderColor: busy ? `color-mix(in srgb, ${color} 55%, transparent)` : 'var(--color-line)',
        boxShadow: busy
          ? `0 0 0 1px color-mix(in srgb, ${color} 30%, transparent), 0 18px 50px -18px color-mix(in srgb, ${color} 55%, transparent)`
          : '0 8px 30px -20px rgba(0,0,0,0.8)',
      }}
      aria-label={`${p.displayName} · ${AGENT_STATUS_META[agent.status]?.label ?? agent.status}`}
    >
      {/* identity header */}
      <header
        className="relative px-4 pb-3 pt-4"
        style={{ background: `radial-gradient(120% 140% at 0% 0%, color-mix(in srgb, ${color} 22%, transparent) 0%, transparent 55%)` }}
      >
        <div className="absolute inset-x-0 top-0 h-[3px]" style={{ background: `linear-gradient(90deg, ${color}, transparent)` }} />
        <div className="flex items-start gap-3.5">
          <div className="relative">
            <AgentAvatar id={agent.id} size={52} pulse={busy} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <h2 className="text-[19px] font-bold tracking-[0.06em]" style={{ color }}>
                {p.displayName}
              </h2>
              <span
                className="rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                style={{ color: rt.color, background: `color-mix(in srgb, ${rt.color} 15%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${rt.color} 35%, transparent)` }}
                title={`Runtime: ${rt.label}${p.runtime.framework ? ` · ${p.runtime.framework}` : ''}`}
              >
                {rt.label}
              </span>
              <div className="ml-auto">
                <AgentStatusBadge status={agent.status} color={color} />
              </div>
            </div>
            <div className="text-[13px] font-medium text-fg">{p.role}</div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10.5px] text-fg-subtle">
              {p.runtime.framework && <Mono className="!text-[10.5px]">{p.runtime.framework}</Mono>}
              <span className="text-fg-faint">·</span>
              <span>
                LLM <Mono className="!text-[10.5px]">{p.model.provider}/{p.model.model}</Mono>
              </span>
              <span className="text-fg-faint">·</span>
              <span title={agent.lastSeenAt ?? undefined}>heartbeat {fmtAgo(agent.lastSeenAt, now)}</span>
            </div>
          </div>
        </div>
        <p className="mt-2.5 text-[12px] leading-relaxed text-fg-muted">{p.responsibility}</p>
      </header>

      <div className="flex flex-col gap-3.5 px-4 pb-4">
        <CurrentTask agent={agent} color={color} />

        {/* stats */}
        <div className="grid grid-cols-4 gap-2">
          <Stat
            icon={<CircleCheck size={11} />}
            color="#22c55e"
            label="Tareas"
            value={s.tasksCompleted}
            sub={
              <span className={s.tasksFailed ? 'text-red-300' : undefined}>
                {s.tasksFailed} fallida{s.tasksFailed === 1 ? '' : 's'}
              </span>
            }
          />
          <Stat icon={<MessagesSquare size={11} />} color="#38bdf8" label="Mensajes" value={s.messagesSent + s.messagesReceived} sub={`↑${s.messagesSent} · ↓${s.messagesReceived}`} />
          <Stat icon={<Sparkles size={11} />} color="#a78bfa" label="LLM" value={s.llmCalls} sub={`${fmtCost(s.llmCostUsd)}`} />
          <Stat icon={<Layers size={11} />} color="#f59e0b" label="Tokens" value={fmtTokens(s.llmInputTokens + s.llmOutputTokens)} sub={`${fmtTokens(s.llmInputTokens)} in · ${fmtTokens(s.llmOutputTokens)} out`} />
        </div>

        {/* capabilities & tools */}
        <div className="grid grid-cols-2 gap-4">
          <section>
            <SectionTitle>Skills</SectionTitle>
            <div className="flex flex-col gap-1">
              {agent.card.skills.map((sk) => (
                <div key={sk.id} className="min-w-0" title={sk.description}>
                  <div className="truncate text-[12px] font-medium text-fg">{sk.name}</div>
                  <Mono className="!text-[10.5px]" title={sk.description}>
                    {sk.id}
                  </Mono>
                </div>
              ))}
            </div>
          </section>
          <section>
            <SectionTitle>
              <span className="inline-flex items-center gap-1">
                <Wrench size={10} /> Herramientas
              </span>
            </SectionTitle>
            <div className="flex flex-wrap gap-1">
              {p.tools.length === 0 && <span className="text-[11px] text-fg-faint">—</span>}
              {p.tools.map((t) => (
                <Chip key={t.id} mono color="#94a3b8" title={t.description}>
                  {t.id}
                </Chip>
              ))}
            </div>
          </section>
        </div>

        {/* permissions */}
        <section>
          <SectionTitle
            right={
              <span className="text-[10px] text-fg-faint">
                solicitados ∩ política · {agent.effectivePermissions.length}/{agent.effectivePermissions.length + agent.deniedPermissions.length}
              </span>
            }
          >
            <span className="inline-flex items-center gap-1">
              <KeyRound size={10} /> Permisos efectivos
            </span>
          </SectionTitle>
          <div className="flex flex-wrap gap-1">
            {agent.effectivePermissions.map((perm) => (
              <Chip key={perm} mono color="#22c55e" title={PERMISSION_LABELS[perm] ?? perm}>
                {perm}
              </Chip>
            ))}
            {agent.deniedPermissions.map((perm) => (
              <Chip key={perm} mono strike color="#ef4444" title={`${PERMISSION_LABELS[perm] ?? perm} — denegado por política`}>
                <CircleX size={10} className="no-underline" />
                {perm}
              </Chip>
            ))}
            {agent.effectivePermissions.length === 0 && agent.deniedPermissions.length === 0 && <span className="text-[11px] text-fg-faint">Sin permisos</span>}
          </div>
        </section>

        {/* knowledge scope */}
        <section>
          <SectionTitle
            right={
              <span className="flex items-center gap-2 text-[10px] text-fg-subtle">
                <span title="Máximo de saltos desde los nodos semilla">
                  <Network size={10} className="mr-0.5 inline" />
                  {scope.maxHops} saltos
                </span>
                <span title="Máximo de nodos por paquete de contexto">≤ {scope.maxNodes} nodos</span>
              </span>
            }
          >
            <span className="inline-flex items-center gap-1">
              <BrainCircuit size={10} /> Scope de conocimiento
            </span>
          </SectionTitle>
          <div className="flex flex-wrap gap-1">
            {scope.nodeTypes.map((t) => {
              const m = kgTypeMeta(t);
              return (
                <Chip key={t} color={m.color} title={t}>
                  {m.label}
                </Chip>
              );
            })}
          </div>
          <div className="mt-1.5 flex flex-wrap gap-3 text-[10.5px]">
            <Flag on={scope.includeSimilarIncidents} label="Incidentes similares" />
            <Flag on={scope.includeHistory} label="Historial (versiones previas)" />
            {Object.keys(scope.fields ?? {}).length > 0 && <span className="text-fg-subtle">campos restringidos en {Object.keys(scope.fields).length} tipos</span>}
          </div>
        </section>

        {/* activity */}
        <section>
          <SectionTitle>Actividad reciente</SectionTitle>
          <ActivityFeed agentId={agent.id} color={color} />
        </section>

        {/* runtime footer */}
        <footer className="mt-auto flex flex-col gap-2.5 border-t border-line-soft pt-3">
          <Resources agent={agent} color={color} />
          <div className="flex items-center gap-2 text-[10.5px] text-fg-subtle">
            <DynIcon name="hexagon" size={11} className="shrink-0 text-accent" />
            <span className="shrink-0">A2A {agent.card.protocolVersion}</span>
            <Mono className="truncate !text-[10.5px]" title={agent.card.url}>
              {agent.card.url}
            </Mono>
            <span className="ml-auto shrink-0">v{agent.card.version}</span>
          </div>
        </footer>
      </div>
    </article>
  );
}

function Flag({ on, label }: { on: boolean; label: string }) {
  return (
    <span className={clsx('inline-flex items-center gap-1', on ? 'text-emerald-300' : 'text-fg-faint line-through')}>
      {on ? <CircleCheck size={10} /> : <CircleX size={10} />}
      {label}
    </span>
  );
}

export const AgentCard = memo(AgentCardImpl);
