/** Right drawer with everything about a node: Resumen, Entrada, Salida, Contexto, Mensajes, Historial, LLM. */
import { useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowRight, BrainCircuit, Cog, Diamond, Layers, Loader, ShieldCheck, X } from 'lucide-react';
import type { ContextPacket, Envelope, GraphNode, NexusEvent, NodeRunView, RunDetail } from '@nexus/contracts';
import { api } from '../../lib/api';
import { elapsedMs, fmtCost, fmtDateTime, fmtDuration, fmtTime, fmtTimeMs, fmtTokens } from '../../lib/format';
import { kgTypeMeta, messageTypeMeta, MESSAGE_STATUS_LABELS, NODE_KIND_LABELS, statusMeta } from '../../lib/meta';
import { navigate } from '../../lib/router';
import { useNexus, type ContextRef } from '../../store/store';
import { AgentAvatar, AgentTag, Chip, CopyButton, Empty, JsonView, KV, Mono, SectionTitle, StatusPill, Tabs, useIdentity, useNow } from '../../components/ui';
import { OutputRenderer } from './renderers';

type TabId = 'summary' | 'input' | 'output' | 'context' | 'messages' | 'history' | 'llm';

function KindIcon({ g }: { g: GraphNode }) {
  if (g.kind === 'system') return <Cog size={16} className="text-slate-400" />;
  if (g.kind === 'condition') return <Diamond size={16} className="text-amber-300" />;
  if (g.kind === 'gate') return <ShieldCheck size={16} className="text-violet-300" />;
  if (g.kind === 'subworkflow') return <Layers size={16} className="text-indigo-300" />;
  return null;
}

export function NodeDrawer({ detail, nodeId, onClose, runEvents }: { detail: RunDetail | null; graphOnly?: boolean; nodeId: string; onClose: () => void; runEvents: NexusEvent[] }) {
  const graphNode = detail?.graph.nodes.find((n) => n.id === nodeId);
  const node = detail?.nodes.find((n) => n.nodeId === nodeId) ?? null;
  const [tab, setTab] = useState<TabId>(() => (new URLSearchParams(window.location.search).get('tab') as TabId | null) ?? 'summary');
  const firstNode = useRef(nodeId);
  const ident = useIdentity(node?.agentId ?? graphNode?.agentId ?? null);
  const allMessages = useNexus((s) => s.messages);
  const runs = useNexus((s) => s.runs);
  const contexts = useNexus((s) => (detail ? s.contexts[detail.run.id] : undefined));

  const messages = useMemo(() => {
    if (!detail || !node) return [] as Envelope[];
    const childIds = new Map(detail.children.map((c) => [c.id, c.parentNodeId]));
    for (const r of Object.values(runs)) if (r.parentRunId === detail.run.id) childIds.set(r.id, r.parentNodeId);
    const short = nodeId.split('/').pop();
    return Object.values(allMessages)
      .filter((m) => {
        if (node.messageIds.includes(m.id)) return true;
        if (m.runId === detail.run.id) return m.nodeId === nodeId;
        if (m.runId && childIds.has(m.runId)) return `${childIds.get(m.runId)}/${m.nodeId}` === nodeId || (nodeId.startsWith(`${childIds.get(m.runId)}/`) && m.nodeId === short);
        return false;
      })
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [allMessages, detail, node, nodeId, runs]);

  const llmCalls = useMemo(
    () =>
      runEvents.filter(
        (e): e is Extract<NexusEvent, { type: 'llm.call' }> =>
          e.type === 'llm.call' && !!e.payload.nodeId && (e.payload.nodeId === nodeId || nodeId.endsWith(`/${e.payload.nodeId}`)),
      ),
    [runEvents, nodeId],
  );
  const nodeContexts = (contexts ?? []).filter((c) => c.nodeId === nodeId);

  useEffect(() => {
    if (firstNode.current !== nodeId) setTab('summary');
    firstNode.current = nodeId;
  }, [nodeId]);

  if (!graphNode) return null;
  const isAgent = graphNode.kind === 'agent';
  const tabs: Array<{ id: TabId; label: string; badge?: number }> = [
    { id: 'summary', label: 'Resumen' },
    { id: 'input', label: 'Entrada' },
    { id: 'output', label: 'Salida' },
    ...(isAgent ? [{ id: 'context' as const, label: 'Contexto', badge: nodeContexts.length || undefined }] : []),
    { id: 'messages', label: 'Mensajes', badge: messages.length || undefined },
    { id: 'history', label: 'Historial', badge: node?.history.length || undefined },
    ...(isAgent ? [{ id: 'llm' as const, label: 'LLM', badge: node?.llm.calls || undefined }] : []),
  ];

  return (
    <aside className="absolute inset-y-0 right-0 z-20 flex w-[500px] max-w-[50%] animate-slide-in-right flex-col border-l border-line bg-surface-1/97 shadow-[-20px_0_40px_-20px_rgba(0,0,0,0.8)] backdrop-blur">
      <header className="flex items-start gap-3 border-b border-line px-4 py-3">
        {isAgent ? (
          <AgentAvatar id={node?.agentId ?? graphNode.agentId} size={38} pulse={node?.status === 'running'} />
        ) : (
          <span className="flex h-[38px] w-[38px] items-center justify-center rounded-full bg-surface-3">
            <KindIcon g={graphNode} />
          </span>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[11px] text-fg-subtle">
            {isAgent ? <span style={{ color: ident.color }} className="font-bold">{ident.name}</span> : <span>{NODE_KIND_LABELS[graphNode.kind]}</span>}
            <Mono className="text-[10px]">{graphNode.id}</Mono>
          </div>
          <div className="truncate text-[15px] font-semibold text-fg">{graphNode.name}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {node && <StatusPill status={node.status} />}
            {node && node.iteration > 1 && <Chip color="#f59e0b">iter {node.iteration}</Chip>}
            {node && node.attempt > 1 && <Chip color="#fb923c">intento {node.attempt}</Chip>}
            {(graphNode.skill || graphNode.uses || graphNode.gate) && <Chip color="#94a3b8" mono>{graphNode.skill ?? graphNode.uses ?? graphNode.gate}</Chip>}
          </div>
        </div>
        <button onClick={onClose} className="rounded-lg p-1.5 text-fg-subtle hover:bg-surface-3 hover:text-fg" aria-label="Cerrar panel">
          <X size={16} />
        </button>
      </header>
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        {tab === 'summary' && <SummaryTab g={graphNode} node={node} />}
        {tab === 'input' && (node?.input != null ? <JsonView value={node.input} /> : <Empty title="Sin entrada todavía" hint="La entrada se resuelve (plantillas JSONata) cuando el nodo pasa a 'Lista'." />)}
        {tab === 'output' && (node ? <OutputRenderer node={node} graphNode={graphNode} /> : <Empty title="Sin ejecución" />)}
        {tab === 'context' && <ContextTab node={node} refs={nodeContexts} />}
        {tab === 'messages' && <MessagesTab messages={messages} />}
        {tab === 'history' && <HistoryTab node={node} />}
        {tab === 'llm' && <LlmTab node={node} calls={llmCalls} />}
      </div>
    </aside>
  );
}

function SummaryTab({ g, node }: { g: GraphNode; node: NodeRunView | null }) {
  const live = node?.status === 'running' || node?.status === 'waiting';
  const now = useNow(1000, live);
  const elapsed = node ? (live ? elapsedMs(node.startedAt, null, now) : node.durationMs ?? elapsedMs(node.startedAt, node.endedAt)) : null;
  return (
    <div className="flex flex-col gap-4">
      {g.description && <p className="text-[12.5px] leading-relaxed text-fg-muted">{g.description}</p>}
      {node?.progress && live && (
        <div className="rounded-lg border border-blue-500/30 bg-blue-500/[0.08] px-3 py-2 text-[12px]">
          <span className="shimmer-text">{node.progress}</span>
        </div>
      )}
      {node?.error && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/[0.08] px-3 py-2 text-[12px] text-red-200">
          <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-red-300">Error</div>
          {node.error}
        </div>
      )}
      {node?.summary && (
        <div className="rounded-lg border border-line bg-surface-0 px-3 py-2 text-[12.5px] text-fg">
          <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wider text-fg-subtle">Resumen del resultado</div>
          {node.summary}
        </div>
      )}
      <div>
        <SectionTitle>Ejecución</SectionTitle>
        <KV
          items={[
            ['Estado', node ? <span style={{ color: statusMeta(node.status).color }}>{statusMeta(node.status).label}</span> : 'Sin ejecutar'],
            ['Iteración', node?.iteration ?? '—'],
            ['Intento', node ? `${node.attempt}` : '—'],
            ['Inicio', fmtTimeMs(node?.startedAt)],
            ['Fin', fmtTimeMs(node?.endedAt)],
            ['Duración', fmtDuration(elapsed)],
            ['Task', node?.taskId ? <span className="flex items-center gap-1 font-mono text-[11px]">{node.taskId}<CopyButton value={node.taskId} /></span> : '—'],
            ['Agente', node?.agentId || g.agentId ? <AgentTag id={node?.agentId ?? g.agentId} /> : '—'],
          ]}
        />
      </div>
      <div>
        <SectionTitle>Definición</SectionTitle>
        <KV
          items={[
            ['Tipo', NODE_KIND_LABELS[g.kind]],
            ...(g.skill ? ([['Skill', <Mono>{g.skill}</Mono>]] as Array<[string, React.ReactNode]>) : []),
            ...(g.uses ? ([['Conector', <Mono>{g.uses}</Mono>]] as Array<[string, React.ReactNode]>) : []),
            ...(g.gate ? ([['Gate', <Mono>{g.gate}</Mono>]] as Array<[string, React.ReactNode]>) : []),
            ...(g.workflowRef ? ([['Subworkflow', <Mono>{g.workflowRef}</Mono>]] as Array<[string, React.ReactNode]>) : []),
            ['Regla de disparo', <Mono>{g.trigger}</Mono>],
            ...(g.when ? ([['Condición (when)', <Mono className="text-violet-300">{g.when}</Mono>]] as Array<[string, React.ReactNode]>) : []),
            ...(g.condition ? ([['Expresión', <Mono className="text-amber-200">{g.condition}</Mono>]] as Array<[string, React.ReactNode]>) : []),
            ['Nivel topológico', g.level],
          ]}
        />
      </div>
    </div>
  );
}

function ContextTab({ node, refs }: { node: NodeRunView | null; refs: ContextRef[] }) {
  const ids = useMemo(() => {
    const s = new Set<string>(refs.map((r) => r.packetId));
    if (node?.contextPacketId) s.add(node.contextPacketId);
    return [...s];
  }, [refs, node?.contextPacketId]);
  const [selected, setSelected] = useState<string | null>(null);
  const current = selected ?? node?.contextPacketId ?? ids[ids.length - 1] ?? null;
  const [packet, setPacket] = useState<ContextPacket | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!current) return;
    let cancel = false;
    setLoading(true);
    setErr(null);
    api
      .getContextPacket(current)
      .then((p) => !cancel && setPacket(p))
      .catch((e) => !cancel && setErr((e as Error).message))
      .finally(() => !cancel && setLoading(false));
    return () => {
      cancel = true;
    };
  }, [current]);

  if (!current) return <Empty icon={<BrainCircuit size={22} />} title="Sin paquete de contexto" hint="NEXUS construye un ContextPacket del Company Brain (acotado por el scope del agente) antes de despachar la tarea." />;
  const byType = new Map<string, ContextPacket['nodes']>();
  for (const n of packet?.nodes ?? []) (byType.get(n.type) ?? byType.set(n.type, []).get(n.type)!).push(n);
  return (
    <div className="flex flex-col gap-4">
      {ids.length > 1 && (
        <div className="flex flex-wrap gap-1">
          {ids.map((id, i) => {
            const r = refs.find((x) => x.packetId === id);
            return (
              <button key={id} onClick={() => setSelected(id)} className={clsx('rounded-md border px-2 py-0.5 text-[11px]', id === current ? 'border-accent text-accent' : 'border-line text-fg-muted')}>
                iter {r?.iteration ?? i + 1}
              </button>
            );
          })}
        </div>
      )}
      {loading && !packet && <Loader size={16} className="animate-spin text-fg-subtle" />}
      {err && <div className="text-xs text-red-300">{err}</div>}
      {packet && (
        <>
          <div className="grid grid-cols-4 gap-2 text-center">
            {[
              ['Nodos', packet.stats.nodes],
              ['Aristas', packet.stats.edges],
              ['Similares', packet.stats.similarIncidents],
              ['~Tokens', fmtTokens(packet.stats.approxTokens)],
            ].map(([l, v]) => (
              <div key={String(l)} className="rounded-lg border border-line-soft bg-surface-0 py-1.5">
                <div className="font-mono text-[14px] font-semibold text-violet-300 tabular">{v}</div>
                <div className="text-[10px] text-fg-subtle">{l}</div>
              </div>
            ))}
          </div>
          <div className="flex items-center justify-between text-[11px] text-fg-subtle">
            <span>
              Brain v{packet.brainVersion} · {packet.stats.excludedByScope} excluidos por scope · {fmtTime(packet.createdAt)}
            </span>
            <button className="flex items-center gap-1 text-sky-300 hover:underline" onClick={() => navigate('/brain')}>
              ver en Brain <ArrowRight size={11} />
            </button>
          </div>
          <div>
            <SectionTitle>Conocimiento entregado por tipo</SectionTitle>
            <div className="flex flex-col gap-2">
              {[...byType.entries()].map(([t, ns]) => (
                <div key={t}>
                  <div className="mb-1 text-[11px] font-medium" style={{ color: kgTypeMeta(t).color }}>
                    {kgTypeMeta(t).label} <span className="text-fg-faint">({ns.length})</span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {ns.map((n) => (
                      <Chip key={n.id} color={kgTypeMeta(t).color} title={n.key}>
                        {n.label}
                      </Chip>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
          {packet.similarIncidents.length > 0 && (
            <div>
              <SectionTitle>Incidentes similares</SectionTitle>
              {packet.similarIncidents.map((s) => (
                <div key={s.node.id} className="mb-1.5 rounded-lg border border-rose-500/20 bg-rose-500/[0.05] p-2 text-[12px]">
                  <div className="text-rose-200">{s.node.label}</div>
                  <div className="font-mono text-[10.5px] text-fg-subtle">
                    {s.node.key} · score {s.score.toFixed(2)} · {s.reason}
                  </div>
                  {s.solutions.length > 0 && <div className="mt-1 text-[11px] text-emerald-300">Soluciones: {s.solutions.map((x) => x.label).join(', ')}</div>}
                </div>
              ))}
            </div>
          )}
          <div>
            <SectionTitle>Scope del agente</SectionTitle>
            <div className="flex flex-wrap gap-1">
              {packet.scope.nodeTypes.map((t) => (
                <Chip key={t} color={kgTypeMeta(t).color}>
                  {kgTypeMeta(t).label}
                </Chip>
              ))}
            </div>
            <div className="mt-1.5 font-mono text-[10.5px] text-fg-subtle">
              maxHops={packet.scope.maxHops} · maxNodes={packet.scope.maxNodes} · similares={String(packet.scope.includeSimilarIncidents)} · historial={String(packet.scope.includeHistory)}
            </div>
          </div>
          <div>
            <SectionTitle>Traza de construcción</SectionTitle>
            <ol className="flex flex-col gap-1 border-l border-line pl-3 font-mono text-[11px] text-fg-muted">
              {packet.trace.map((t, i) => (
                <li key={i}>{t}</li>
              ))}
            </ol>
          </div>
          <div>
            <SectionTitle right={<CopyButton value={packet.digest} />}>Digest (lo que lee el LLM)</SectionTitle>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg border border-line-soft bg-surface-0 p-3 font-mono text-[11px] leading-relaxed text-fg-muted">{packet.digest}</pre>
          </div>
          <div>
            <SectionTitle>Semillas</SectionTitle>
            <JsonView value={packet.seeds} collapsedDepth={2} />
          </div>
        </>
      )}
    </div>
  );
}

function MessagesTab({ messages }: { messages: Envelope[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (!messages.length) return <Empty title="Sin mensajes" hint="Los mensajes enrutados por NEXUS hacia o desde este nodo aparecerán aquí." />;
  return (
    <div className="flex flex-col gap-2">
      {messages.map((m) => {
        const t = messageTypeMeta(m.type);
        return (
          <div key={m.id} className="rounded-lg border border-line-soft bg-surface-0">
            <button className="flex w-full items-start gap-2 p-2.5 text-left" onClick={() => setOpen(open === m.id ? null : m.id)}>
              <span className="mt-1 h-2 w-2 shrink-0 rounded-full" style={{ background: t.color }} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 text-[11px]">
                  <AgentTag id={m.from} />
                  <ArrowRight size={11} className="text-fg-faint" />
                  <AgentTag id={m.to} />
                  <span className="ml-auto font-mono text-[10px] text-fg-subtle">{fmtTime(m.createdAt)}</span>
                </div>
                <div className="mt-0.5 flex items-center gap-1.5">
                  <Chip color={t.color}>{t.label}</Chip>
                  <span className="truncate text-[12px] text-fg">{m.content.summary}</span>
                </div>
                <div className="mt-1 text-[10.5px] text-fg-subtle">
                  {MESSAGE_STATUS_LABELS[m.status]} {m.iteration ? `· iter ${m.iteration}` : ''}
                </div>
              </div>
            </button>
            {open === m.id && (
              <div className="border-t border-line-soft p-2.5">
                <JsonView value={m} collapsedDepth={1} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function HistoryTab({ node }: { node: NodeRunView | null }) {
  if (!node || !node.history.length) return <Empty title="Sin intentos" hint="Cada intento (reintentos e iteraciones de loop) queda registrado." />;
  const byIter = new Map<number, NodeRunView['history']>();
  for (const h of node.history) (byIter.get(h.iteration) ?? byIter.set(h.iteration, []).get(h.iteration)!).push(h);
  return (
    <div className="flex flex-col gap-4">
      {[...byIter.entries()].map(([iter, atts]) => (
        <div key={iter}>
          <SectionTitle>
            Iteración {iter} {iter > 1 && <span className="ml-1 normal-case text-amber-300">(tras loop)</span>}
          </SectionTitle>
          <div className="flex flex-col gap-1.5 border-l-2 pl-3" style={{ borderColor: iter > 1 ? '#f59e0b55' : '#2f3a50' }}>
            {atts.map((a) => (
              <div key={a.taskId} className="rounded-lg border border-line-soft bg-surface-0 p-2 text-[12px]">
                <div className="flex items-center gap-2">
                  <StatusPill status={a.status} />
                  <span className="text-fg-muted">intento {a.attempt}</span>
                  <span className="ml-auto font-mono text-[10.5px] text-fg-subtle">{fmtDuration(elapsedMs(a.startedAt, a.endedAt))}</span>
                </div>
                <div className="mt-1 font-mono text-[10.5px] text-fg-subtle">
                  {a.taskId} · {fmtDateTime(a.startedAt)}
                </div>
                {a.error && <div className="mt-1 text-[11.5px] text-red-300">{a.error}</div>}
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function LlmTab({ node, calls }: { node: NodeRunView | null; calls: Array<Extract<NexusEvent, { type: 'llm.call' }>> }) {
  if (!node) return <Empty title="Sin ejecución" />;
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-4 gap-2 text-center">
        {[
          ['Llamadas', node.llm.calls],
          ['Tokens entrada', fmtTokens(node.llm.inputTokens)],
          ['Tokens salida', fmtTokens(node.llm.outputTokens)],
          ['Costo', fmtCost(node.llm.costUsd)],
        ].map(([l, v]) => (
          <div key={String(l)} className="rounded-lg border border-line-soft bg-surface-0 py-1.5">
            <div className="font-mono text-[14px] font-semibold text-indigo-300 tabular">{v}</div>
            <div className="text-[10px] text-fg-subtle">{l}</div>
          </div>
        ))}
      </div>
      <div>
        <SectionTitle>Llamadas</SectionTitle>
        {calls.length === 0 && <div className="text-xs text-fg-subtle">No hay eventos llm.call registrados para este nodo.</div>}
        <div className="flex flex-col gap-1.5">
          {calls.map((c) => (
            <div key={c.seq} className="flex items-center gap-2 rounded-lg border border-line-soft bg-surface-0 px-2.5 py-1.5 text-[11.5px]">
              <span className={clsx('h-1.5 w-1.5 rounded-full', c.payload.ok ? 'bg-emerald-400' : 'bg-red-400')} />
              <span className="font-medium text-fg">{c.payload.purpose}</span>
              <Mono>{c.payload.model}</Mono>
              <span className="ml-auto font-mono text-[10.5px] text-fg-subtle tabular">
                {c.payload.inputTokens}→{c.payload.outputTokens} · {fmtCost(c.payload.costUsd)} · {fmtDuration(c.payload.durationMs)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
