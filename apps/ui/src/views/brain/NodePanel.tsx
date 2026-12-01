/** Right-side detail panel for a Company Brain node (GET /api/brain/nodes/:id). */
import { useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { ArrowLeft, ArrowRight, ExternalLink, GitCommitHorizontal, History, Link2, Loader, ShieldCheck, X } from 'lucide-react';
import type { KGEdge, KGNode, NodeDetail } from '@nexus/contracts';
import { api } from '../../lib/api';
import { fmtDateTime, isRecord, shortId } from '../../lib/format';
import { kgTypeMeta } from '../../lib/meta';
import { navigate } from '../../lib/router';
import { AgentTag, Chip, CopyButton, Empty, JsonView, KV, SectionTitle } from '../../components/ui';

const STATUS_LABEL: Record<string, { label: string; color: string }> = {
  active: { label: 'Activo', color: '#22c55e' },
  superseded: { label: 'Reemplazado', color: '#f59e0b' },
  retracted: { label: 'Retractado', color: '#ef4444' },
};

const SOURCE_LABEL: Record<string, string> = {
  seed: 'Semilla',
  agent: 'Agente',
  human: 'Humano',
  connector: 'Conector',
};

function PropValue({ v }: { v: unknown }) {
  if (v === null || v === undefined) return <span className="text-fg-faint">—</span>;
  if (typeof v === 'string') {
    if (/^https?:\/\//.test(v))
      return (
        <a href={v} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 break-all text-accent hover:underline">
          {v} <ExternalLink size={10} />
        </a>
      );
    return <span className="break-words">{v}</span>;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return <span className="font-mono text-amber-200">{String(v)}</span>;
  return <span className="break-all font-mono text-[11px] text-fg-muted">{JSON.stringify(v)}</span>;
}

function TypeDot({ type, size = 8 }: { type: string; size?: number }) {
  return <span className="inline-block shrink-0 rounded-full" style={{ width: size, height: size, background: kgTypeMeta(type).color }} aria-hidden />;
}

function Relations({ title, icon, items, onSelect }: { title: string; icon: React.ReactNode; items: Array<{ edge: KGEdge; node: KGNode }>; onSelect: (id: string) => void }) {
  const groups = useMemo(() => {
    const m = new Map<string, Array<{ edge: KGEdge; node: KGNode }>>();
    for (const it of items) (m.get(it.edge.type) ?? m.set(it.edge.type, []).get(it.edge.type)!).push(it);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [items]);
  if (!items.length) return null;
  return (
    <div>
      <SectionTitle>
        <span className="inline-flex items-center gap-1.5">
          {icon}
          {title} · {items.length}
        </span>
      </SectionTitle>
      <div className="flex flex-col gap-2">
        {groups.map(([type, list]) => (
          <div key={type}>
            <div className="mb-1 font-mono text-[10px] font-semibold tracking-wide text-fg-subtle">{type}</div>
            <div className="flex flex-col gap-0.5">
              {list.map(({ edge, node }) => (
                <button
                  key={edge.id}
                  onClick={() => onSelect(node.id)}
                  className="group flex items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs hover:bg-surface-3"
                  title={node.key}
                >
                  <TypeDot type={node.type} />
                  <span className="min-w-0 flex-1 truncate text-fg-muted group-hover:text-fg">{node.label}</span>
                  <span className="shrink-0 text-[10px] text-fg-faint">{kgTypeMeta(node.type).label}</span>
                </button>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export function NodePanel({
  nodeId,
  brainVersion,
  onSelect,
  onSelectChangeset,
  onClose,
}: {
  nodeId: string;
  brainVersion: number;
  onSelect: (id: string) => void;
  onSelectChangeset: (id: string) => void;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [showJson, setShowJson] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    api
      .brainNode(nodeId)
      .then((d) => alive && (setDetail(d), setLoading(false)))
      .catch((e: Error) => alive && (setError(e.message), setLoading(false)));
    return () => {
      alive = false;
    };
  }, [nodeId, brainVersion]);

  const node = detail?.node.id === nodeId ? detail.node : null;
  const meta = kgTypeMeta(node?.type ?? '');
  const st = STATUS_LABEL[node?.status ?? 'active'] ?? STATUS_LABEL.active;
  const props = node && isRecord(node.properties) ? Object.entries(node.properties) : [];

  return (
    <aside className="flex h-full w-[340px] shrink-0 animate-slide-in-right flex-col border-l border-line bg-surface-1" aria-label="Detalle del nodo">
      <div className="relative border-b border-line p-4">
        <div className="absolute inset-x-0 top-0 h-0.5" style={{ background: meta.color }} />
        <button onClick={onClose} className="absolute right-2 top-2 rounded p-1 text-fg-subtle hover:bg-surface-3 hover:text-fg" aria-label="Cerrar">
          <X size={14} />
        </button>
        {loading && !node ? (
          <div className="flex items-center gap-2 text-xs text-fg-subtle">
            <Loader size={13} className="animate-spin" /> Cargando nodo…
          </div>
        ) : node ? (
          <>
            <div className="flex items-center gap-2">
              <Chip color={meta.color}>
                <TypeDot type={node.type} size={6} />
                {meta.label}
              </Chip>
              <Chip color={st.color}>{st.label}</Chip>
              <Chip color="#94a3b8" mono>
                v{node.version}
              </Chip>
            </div>
            <h2 className="mt-2 pr-6 text-base font-semibold leading-snug text-fg">{node.label}</h2>
            <div className="mt-1 flex items-center gap-1">
              <span className="truncate font-mono text-[11px] text-fg-muted" title={node.key}>
                {node.key}
              </span>
              <CopyButton value={node.key} />
            </div>
            <div className="mt-1 font-mono text-[10px] text-fg-faint">{node.id}</div>
          </>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {error && !node && <Empty title="No se pudo cargar el nodo" hint={error} />}
        {node && detail && (
          <div className="flex flex-col gap-5 p-4">
            <div>
              <SectionTitle
                right={
                  <button className="text-[10px] text-fg-subtle hover:text-fg" onClick={() => setShowJson((s) => !s)}>
                    {showJson ? 'Ver tabla' : 'Ver JSON'}
                  </button>
                }
              >
                Propiedades
              </SectionTitle>
              {showJson ? (
                <JsonView value={node.properties} />
              ) : props.length ? (
                <KV items={props.map(([k, v]) => [<span className="font-mono text-[11px]">{k}</span>, <PropValue v={v} />])} />
              ) : (
                <div className="text-xs text-fg-subtle">Sin propiedades.</div>
              )}
            </div>

            <div>
              <SectionTitle>
                <span className="inline-flex items-center gap-1.5">
                  <ShieldCheck size={11} /> Procedencia
                </span>
              </SectionTitle>
              <KV
                items={[
                  ['Fuente', <Chip color={node.provenance.source === 'agent' ? '#22c55e' : '#94a3b8'}>{SOURCE_LABEL[node.provenance.source] ?? node.provenance.source}</Chip>],
                  ...(node.provenance.agentId ? [['Agente', <AgentTag id={node.provenance.agentId} />] as [React.ReactNode, React.ReactNode]] : []),
                  ...(node.provenance.runId
                    ? [
                        [
                          'Ejecución',
                          <button className="font-mono text-[11px] text-accent hover:underline" onClick={() => navigate(`/runs/${node.provenance.runId}`)}>
                            {shortId(node.provenance.runId, 12)}
                          </button>,
                        ] as [React.ReactNode, React.ReactNode],
                      ]
                    : []),
                  ...(node.changesetId
                    ? [
                        [
                          'Change set',
                          <button className="font-mono text-[11px] text-accent hover:underline" onClick={() => onSelectChangeset(node.changesetId!)}>
                            {shortId(node.changesetId, 12)}
                          </button>,
                        ] as [React.ReactNode, React.ReactNode],
                      ]
                    : []),
                  ['Vigente desde', <span className="tabular">{fmtDateTime(node.validFrom)}</span>],
                  ...(node.validTo ? [['Vigente hasta', <span className="tabular">{fmtDateTime(node.validTo)}</span>] as [React.ReactNode, React.ReactNode]] : []),
                  ...(node.provenance.note ? [['Nota', <span>{node.provenance.note}</span>] as [React.ReactNode, React.ReactNode]] : []),
                ]}
              />
              {node.provenance.evidence.length > 0 && (
                <div className="mt-2 flex flex-col gap-1">
                  <div className="text-[11px] text-fg-subtle">Evidencia</div>
                  {node.provenance.evidence.map((ev) =>
                    /^https?:\/\//.test(ev) ? (
                      <a key={ev} href={ev} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 truncate font-mono text-[11px] text-accent hover:underline">
                        <Link2 size={10} className="shrink-0" />
                        <span className="truncate">{ev}</span>
                      </a>
                    ) : (
                      <span key={ev} className="truncate font-mono text-[11px] text-fg-muted">
                        {ev}
                      </span>
                    ),
                  )}
                </div>
              )}
            </div>

            <Relations title="Salientes" icon={<ArrowRight size={11} />} items={detail.outgoing} onSelect={onSelect} />
            <Relations title="Entrantes" icon={<ArrowLeft size={11} />} items={detail.incoming} onSelect={onSelect} />
            {!detail.outgoing.length && !detail.incoming.length && <div className="text-xs text-fg-subtle">Sin relaciones activas.</div>}

            <div>
              <SectionTitle>
                <span className="inline-flex items-center gap-1.5">
                  <History size={11} /> Historial de versiones · {detail.versions.length}
                </span>
              </SectionTitle>
              <ol className="relative ml-1.5 border-l border-line pl-4">
                {detail.versions.map((v) => {
                  const vs = STATUS_LABEL[v.status] ?? STATUS_LABEL.active;
                  return (
                    <li key={`${v.id}-${v.version}`} className="relative pb-3 last:pb-0">
                      <span className="absolute -left-[21px] top-1 h-2.5 w-2.5 rounded-full border-2 border-surface-1" style={{ background: vs.color }} />
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-fg">v{v.version}</span>
                        <Chip color={vs.color}>{vs.label}</Chip>
                      </div>
                      <div className="mt-0.5 text-[11px] tabular text-fg-subtle">
                        {fmtDateTime(v.validFrom)} → {v.validTo ? fmtDateTime(v.validTo) : 'vigente'}
                      </div>
                      {v.changesetId && (
                        <button className="mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] text-fg-muted hover:text-accent" onClick={() => onSelectChangeset(v.changesetId!)}>
                          <GitCommitHorizontal size={10} /> {shortId(v.changesetId, 12)}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ol>
            </div>

            {detail.changesets.length > 0 && (
              <div>
                <SectionTitle>Change sets que lo modificaron</SectionTitle>
                <div className="flex flex-col gap-1">
                  {detail.changesets.map((cs) => (
                    <button
                      key={cs.id}
                      onClick={() => onSelectChangeset(cs.id)}
                      className={clsx('rounded-md border border-line-soft bg-surface-0 px-2 py-1.5 text-left text-[11px] hover:border-line-strong')}
                    >
                      <div className="flex items-center gap-2">
                        {cs.author === 'seed' ? <span className="font-semibold text-fg-muted">Semilla</span> : <AgentTag id={cs.author} />}
                        <span className="ml-auto tabular text-fg-faint">{fmtDateTime(cs.createdAt)}</span>
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-fg-muted">{cs.summary}</div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
