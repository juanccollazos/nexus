/** Run detail: header, mini DAG reconstructed at any point via an event SCRUBBER, plus audit tabs. */
import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowLeft, BrainCircuit, CheckCircle2, ExternalLink, Flame, Layers, Loader, Pause, Play, RotateCcw, SkipForward, Workflow as WorkflowIcon } from 'lucide-react';
import type { ChangeSet, NexusEvent } from '@nexus/contracts';
import { api } from '../../lib/api';
import { describeEvent } from '../../lib/events';
import { elapsedMs, fmtCost, fmtDateTime, fmtDuration, fmtTime, fmtTimeMs, shortSha } from '../../lib/format';
import { EVENT_LABELS, MESSAGE_STATUS_LABELS, OUTCOME_META, messageTypeMeta, runStatusMeta } from '../../lib/meta';
import { replayRun } from '../../lib/replay';
import { navigate } from '../../lib/router';
import { rootRunId, useNexus } from '../../store/store';
import { ensureRun } from '../../store/live';
import { AgentTag, Button, Chip, Empty, JsonView, KV, StatusPill, Tabs, useNow } from '../../components/ui';
import WorkflowCanvas from '../workflow/WorkflowCanvas';
import { NodeDrawer } from '../workflow/NodeDrawer';

const EMPTY: NexusEvent[] = [];
type TabId = 'events' | 'messages' | 'approvals' | 'children' | 'brain' | 'io';

function markerColor(ev: NexusEvent): string | null {
  switch (ev.type) {
    case 'loop.iteration':
      return '#f59e0b';
    case 'brain.changeset':
      return '#22c55e';
    case 'approval.created':
      return '#eab308';
    case 'gate.evaluated':
      return ev.payload.allowed ? '#a78bfa' : '#f97316';
    case 'node.updated':
      return ev.payload.node.status === 'failed' ? '#ef4444' : null;
    case 'run.created':
      return ev.payload.run.parentRunId ? '#818cf8' : '#38bdf8';
    default:
      return null;
  }
}

export default function RunDetailView({ runId }: { runId: string }) {
  const detail = useNexus((s) => s.runDetails[runId]);
  const events = useNexus((s) => s.runEvents[runId] ?? EMPTY);
  const runs = useNexus((s) => s.runs);
  const agents = useNexus((s) => s.agents);
  const messagesAll = useNexus((s) => s.messages);
  const approvalsAll = useNexus((s) => s.approvals);
  const liveLoop = useNexus((s) => s.loops[runId]);
  const liveGates = useNexus((s) => s.gates[runId]);
  const [tab, setTab] = useState<TabId>('events');
  const [pos, setPos] = useState<number | null>(null); // null = live (end)
  const [playing, setPlaying] = useState(false);
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [changesets, setChangesets] = useState<ChangeSet[]>([]);
  const storeChangesets = useNexus((s) => s.changesets);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // a child run id was opened directly → jump to its root
    const root = rootRunId(runId, runs);
    if (root && root !== runId) navigate(`/runs/${root}`, { replace: true });
    void ensureRun(runId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);
  useEffect(() => {
    api
      .listChangeSets({ runId })
      .then(setChangesets)
      .catch(() => setChangesets([]));
  }, [runId, storeChangesets.length]);

  const last = events.length - 1;
  const cursor = pos == null ? last : Math.min(pos, last);
  const isLive = pos == null;

  // replay playback
  useEffect(() => {
    if (!playing) return;
    const t = setInterval(() => {
      setPos((p) => {
        const cur = p ?? 0;
        if (cur >= last) {
          setPlaying(false);
          return null;
        }
        return cur + 1;
      });
    }, 140);
    return () => clearInterval(t);
  }, [playing, last]);

  const replay = useMemo(() => (detail && !isLive ? replayRun(detail, events, cursor, runs) : null), [detail, events, cursor, isLive, runs]);

  useEffect(() => {
    const el = listRef.current?.querySelector(`[data-idx="${cursor}"]`);
    if (el && tab === 'events') el.scrollIntoView({ block: 'nearest' });
  }, [cursor, tab]);

  const childIds = useMemo(() => new Set([runId, ...(detail?.children.map((c) => c.id) ?? []), ...Object.values(runs).filter((r) => r.parentRunId === runId).map((r) => r.id)]), [detail, runs, runId]);
  const messages = useMemo(() => Object.values(messagesAll).filter((m) => m.runId && childIds.has(m.runId)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), [messagesAll, childIds]);
  const approvals = useMemo(() => Object.values(approvalsAll).filter((a) => childIds.has(a.runId)), [approvalsAll, childIds]);
  const now = useNow(1000, detail?.run.status === 'running');

  if (!detail)
    return (
      <div className="flex h-full items-center justify-center text-fg-subtle">
        <Loader className="animate-spin" size={18} />
      </div>
    );
  const run = detail.run;
  const m = runStatusMeta(run.status);
  const o = run.outcome ? OUTCOME_META[run.outcome] : null;
  const live = run.status === 'running' || run.status === 'pending';
  const t0 = events[0] ? Date.parse(events[0].ts) : Date.parse(run.createdAt);
  const tEnd = events[last] ? Date.parse(events[last].ts) : t0;
  const span = Math.max(1, tEnd - t0);
  const cursorEv = events[cursor];

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* header */}
      <div className="flex shrink-0 items-center gap-4 border-b border-line bg-surface-0/60 px-4 py-2.5">
        <Button variant="ghost" onClick={() => navigate('/runs')}>
          <ArrowLeft size={14} /> Ejecuciones
        </Button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[15px] font-semibold">{run.title || run.workflowName}</span>
            <Chip color="#818cf8" mono>
              {run.workflowId}@v{run.workflowVersion}
            </Chip>
            <StatusPill status={live ? 'running' : run.status === 'completed' ? 'completed' : run.status === 'failed' ? 'failed' : 'cancelled'} label={m.label} color={m.color} />
            {o && <Chip color={o.color}>{o.label}</Chip>}
            {run.iteration > 1 && (
              <Chip color="#f59e0b">
                <RotateCcw size={10} /> {run.iteration} iteraciones
              </Chip>
            )}
            {run.options?.chaos === true && (
              <Chip color="#fb923c">
                <Flame size={10} /> caos
              </Chip>
            )}
          </div>
          <div className="mt-0.5 font-mono text-[10.5px] text-fg-subtle">
            {run.id} · {fmtDateTime(run.createdAt)} · {run.trigger.kind === 'event' ? `evento ${run.trigger.event}` : run.trigger.kind}
          </div>
        </div>
        <div className="flex items-center gap-5 text-right">
          {[
            ['Duración', fmtDuration(live ? elapsedMs(run.startedAt ?? run.createdAt, null, now) : run.durationMs)],
            ['Nodos', `${run.stats.completed}/${run.stats.nodes}`],
            ['Reintentos', run.stats.retries],
            ['Mensajes', run.stats.messages],
            ['Costo LLM', fmtCost(run.stats.llmCostUsd)],
          ].map(([l, v]) => (
            <div key={String(l)} className="leading-tight">
              <div className="font-mono text-[13px] font-semibold tabular">{v}</div>
              <div className="text-[10px] text-fg-subtle">{l}</div>
            </div>
          ))}
          <Button variant="outline" onClick={() => navigate(`/workflow/${run.id}`)}>
            <WorkflowIcon size={13} /> Ver en vivo
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {/* left: DAG + scrubber */}
        <div className="flex min-w-0 flex-1 flex-col border-r border-line">
          <div className="relative min-h-0 flex-1">
            <WorkflowCanvas
              graph={detail.graph}
              nodes={replay ? replay.nodes : detail.nodes}
              runIteration={replay ? replay.iteration : run.iteration}
              loop={replay ? replay.loop : (liveLoop ?? null)}
              gates={replay ? replay.gates : liveGates}
              selectedNodeId={selectedNode}
              onSelectNode={setSelectedNode}
              compact
            />
            <div className="pointer-events-none absolute left-3 top-3 rounded-lg border border-line bg-surface-1/90 px-2.5 py-1 text-[11px] backdrop-blur">
              {isLive ? (
                <span className="flex items-center gap-1.5 text-emerald-300">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" /> Estado actual
                </span>
              ) : (
                <span className="text-amber-200">
                  Replay · evento {cursor + 1}/{events.length} · {fmtTimeMs(cursorEv?.ts)}
                </span>
              )}
            </div>
            {selectedNode && (
              <NodeDrawer
                detail={replay ? { ...detail, nodes: replay.nodes } : detail}
                nodeId={selectedNode}
                onClose={() => setSelectedNode(null)}
                runEvents={events.slice(0, cursor + 1)}
              />
            )}
          </div>
          {/* scrubber */}
          <div className="shrink-0 border-t border-line bg-surface-0 px-4 py-3">
            <div className="flex items-center gap-3">
              <Button
                variant="outline"
                onClick={() => {
                  if (playing) setPlaying(false);
                  else {
                    if (pos == null || pos >= last) setPos(0);
                    setPlaying(true);
                  }
                }}
                disabled={!events.length}
                title={playing ? 'Pausar replay' : 'Reproducir la ejecución desde el inicio'}
              >
                {playing ? <Pause size={13} /> : <Play size={13} />}
                {playing ? 'Pausa' : 'Replay'}
              </Button>
              <div className="relative flex-1">
                <div className="relative h-5">
                  {events.map((ev, i) => {
                    const c = markerColor(ev);
                    if (!c) return null;
                    const x = ((Date.parse(ev.ts) - t0) / span) * 100;
                    return (
                      <span
                        key={ev.seq}
                        className="absolute top-0 h-5 w-[3px] -translate-x-1/2 cursor-pointer rounded-full opacity-80 hover:opacity-100"
                        style={{ left: `${x}%`, background: c }}
                        title={`${EVENT_LABELS[ev.type] ?? ev.type} · ${describeEvent(ev, agents).text}`}
                        onClick={() => {
                          setPlaying(false);
                          setPos(i);
                        }}
                      />
                    );
                  })}
                </div>
                <input
                  type="range"
                  min={0}
                  max={Math.max(0, last)}
                  value={Math.max(0, cursor)}
                  onChange={(e) => {
                    setPlaying(false);
                    const v = Number(e.target.value);
                    setPos(v >= last ? null : v);
                  }}
                  className="mt-1 w-full accent-sky-400"
                  aria-label="Posición del replay"
                />
                <div className="flex justify-between font-mono text-[10px] text-fg-faint">
                  <span>{fmtTime(events[0]?.ts)}</span>
                  <span>{fmtDuration(span)}</span>
                  <span>{fmtTime(events[last]?.ts)}</span>
                </div>
              </div>
              <Button
                variant={isLive ? 'ghost' : 'outline'}
                onClick={() => {
                  setPlaying(false);
                  setPos(null);
                }}
                disabled={isLive}
                title="Volver al estado actual"
              >
                <SkipForward size={13} /> Actual
              </Button>
            </div>
            {cursorEv && (
              <div className="mt-1.5 truncate text-[11.5px] text-fg-muted">
                <span className="mr-2 font-mono text-[10px] text-fg-faint">#{cursorEv.seq}</span>
                <span style={{ color: describeEvent(cursorEv, agents).color }}>{EVENT_LABELS[cursorEv.type] ?? cursorEv.type}</span> — {describeEvent(cursorEv, agents).text}
              </div>
            )}
          </div>
        </div>

        {/* right: audit tabs */}
        <div className="flex w-[460px] shrink-0 flex-col bg-surface-1/40">
          <Tabs
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'events', label: 'Eventos', badge: events.length },
              { id: 'messages', label: 'Mensajes', badge: messages.length },
              { id: 'approvals', label: 'Aprobaciones', badge: approvals.length || undefined },
              { id: 'children', label: 'Subruns', badge: detail.children.length || undefined },
              { id: 'brain', label: 'Brain', badge: changesets.length || undefined },
              { id: 'io', label: 'E/S' },
            ]}
          />
          <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-3">
            {tab === 'events' &&
              (events.length ? (
                <div className="flex flex-col">
                  {events.map((ev, i) => {
                    const d = describeEvent(ev, agents);
                    const future = i > cursor;
                    return (
                      <button
                        key={ev.seq}
                        data-idx={i}
                        onClick={() => {
                          setPlaying(false);
                          setPos(i >= last ? null : i);
                          if (d.nodeId && detail.graph.nodes.some((n) => n.id === d.nodeId)) setSelectedNode(d.nodeId);
                        }}
                        className={clsx(
                          'flex items-start gap-2 rounded-md px-1.5 py-1 text-left text-[11.5px] hover:bg-surface-3',
                          i === cursor && 'bg-sky-500/10 ring-1 ring-sky-500/30',
                          future && 'opacity-35',
                        )}
                      >
                        <span className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: d.color }} />
                        <span className="w-[54px] shrink-0 font-mono text-[10px] text-fg-faint">{fmtTime(ev.ts)}</span>
                        <span className={clsx('min-w-0 flex-1', d.important ? 'text-fg' : 'text-fg-muted')}>{d.text}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <Empty title="Sin eventos" hint="GET /api/runs/:id/events" />
              ))}
            {tab === 'messages' &&
              (messages.length ? (
                <div className="flex flex-col gap-1.5">
                  {messages.map((msg) => {
                    const t = messageTypeMeta(msg.type);
                    return (
                      <div key={msg.id} className="rounded-lg border border-line-soft bg-surface-0 px-2.5 py-2">
                        <div className="flex items-center gap-1.5 text-[11px]">
                          <AgentTag id={msg.from} />
                          <span className="text-fg-faint">→</span>
                          <AgentTag id={msg.to} />
                          <Chip color={t.color} className="ml-1">
                            {t.label}
                          </Chip>
                          <span className="ml-auto font-mono text-[10px] text-fg-faint">{fmtTime(msg.createdAt)}</span>
                        </div>
                        <div className="mt-1 text-[12px] text-fg">{msg.content.summary}</div>
                        <div className="mt-0.5 text-[10.5px] text-fg-subtle">
                          {MESSAGE_STATUS_LABELS[msg.status]}
                          {msg.iteration ? ` · iter ${msg.iteration}` : ''}
                          {msg.nodeId ? ` · nodo ${msg.nodeId}` : ''}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <Empty title="Sin mensajes" />
              ))}
            {tab === 'approvals' &&
              (approvals.length ? (
                approvals.map((a) => (
                  <div key={a.id} className="mb-2 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.05] p-3">
                    <div className="flex items-center gap-2 text-[12.5px] font-semibold">
                      <CheckCircle2 size={14} className={a.decision === 'approved' ? 'text-emerald-400' : 'text-red-400'} />
                      {a.decision === 'approved' ? 'Aprobado' : 'Rechazado'} por <AgentTag id={a.approver} />
                    </div>
                    <KV
                      className="mt-2"
                      items={[
                        ['Id', <span className="font-mono text-[11px]">{a.id}</span>],
                        ['PR', <span className="font-mono">{a.subject.repo}#{a.subject.prNumber}</span>],
                        ['Head SHA', <span className="font-mono">{shortSha(a.subject.headSha)}</span>],
                        ['Fecha', fmtDateTime(a.createdAt)],
                      ]}
                    />
                    <JsonView value={a.evidence} className="mt-2" collapsedDepth={1} />
                  </div>
                ))
              ) : (
                <Empty title="Sin aprobaciones" hint="YELLOW registra la aprobación de QA ligada al SHA final del PR." />
              ))}
            {tab === 'children' &&
              (detail.children.length ? (
                detail.children.map((c) => {
                  const cm = runStatusMeta(c.status);
                  return (
                    <div key={c.id} className="mb-2 rounded-lg border border-line bg-surface-0 p-3">
                      <div className="flex items-center gap-2">
                        <Layers size={14} className="text-indigo-300" />
                        <span className="text-[12.5px] font-semibold">{c.workflowName}</span>
                        <StatusPill status={c.status === 'running' ? 'running' : c.status === 'completed' ? 'completed' : 'failed'} label={cm.label} color={cm.color} />
                      </div>
                      <div className="mt-1 font-mono text-[10.5px] text-fg-subtle">
                        {c.id} · nodo padre <span className="text-fg-muted">{c.parentNodeId}</span> · {c.workflowId}@v{c.workflowVersion}
                      </div>
                      <div className="mt-1 text-[11px] text-fg-muted">Duración {fmtDuration(c.durationMs ?? elapsedMs(c.startedAt, c.endedAt))}</div>
                    </div>
                  );
                })
              ) : (
                <Empty title="Sin subworkflows" />
              ))}
            {tab === 'brain' &&
              (changesets.length ? (
                changesets.map((cs) => (
                  <div key={cs.id} className="mb-2 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.05] p-3">
                    <div className="flex items-center gap-2 text-[12px]">
                      <BrainCircuit size={14} className="text-emerald-400" />
                      <AgentTag id={cs.author} />
                      <Chip color={cs.status === 'applied' ? '#22c55e' : '#ef4444'}>{cs.status === 'applied' ? 'aplicado' : 'rechazado'}</Chip>
                      <span className="ml-auto font-mono text-[10px] text-fg-faint">{fmtTime(cs.createdAt)}</span>
                    </div>
                    <div className="mt-1.5 text-[12px] text-fg">{cs.summary}</div>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      <Chip color="#22c55e">+{cs.stats.nodesCreated} nodos</Chip>
                      <Chip color="#f59e0b">~{cs.stats.nodesUpdated} actualizados</Chip>
                      <Chip color="#38bdf8">+{cs.stats.edgesCreated} aristas</Chip>
                    </div>
                    <button className="mt-2 flex items-center gap-1 text-[11px] text-sky-300 hover:underline" onClick={() => navigate('/brain')}>
                      Ver en Company Brain <ExternalLink size={10} />
                    </button>
                  </div>
                ))
              ) : (
                <Empty title="Sin cambios al Brain" hint="GREEN propone un change set al final de la ejecución." />
              ))}
            {tab === 'io' && (
              <div className="flex flex-col gap-3">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-subtle">Salida (outputs)</div>
                <JsonView value={detail.output} />
                <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-subtle">Entradas</div>
                <JsonView value={detail.inputs} collapsedDepth={1} />
                <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-subtle">Opciones</div>
                <JsonView value={run.options} />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
