/** Envelope inspector: fields, delivery timeline, artifacts, trace ids, payload. */
import type { ReactNode } from 'react';
import clsx from 'clsx';
import { ArrowRight, ExternalLink, FileBox, X } from 'lucide-react';
import type { Envelope } from '@nexus/contracts';
import { MESSAGE_STATUS_LABELS, messageTypeMeta } from '../../lib/meta';
import { fmtDuration, fmtTimeMs } from '../../lib/format';
import { navigate } from '../../lib/router';
import { rootRunId, useNexus } from '../../store/store';
import { AgentAvatar, CopyButton, JsonView, KV, Mono, SectionTitle, useIdentity } from '../../components/ui';
import { DELIVERY_COLORS } from './shared';

export function MessageInspector({ m, onClose, onSelect }: { m: Envelope; onClose: () => void; onSelect: (m: Envelope) => void }) {
  const meta = messageTypeMeta(m.type);
  const from = useIdentity(m.from);
  const to = useIdentity(m.to);
  const runs = useNexus((s) => s.runs);
  const messages = useNexus((s) => s.messages);
  const root = rootRunId(m.runId, runs);
  const parent = m.inReplyTo ? messages[m.inReplyTo] : null;
  const replies = Object.values(messages).filter((x) => x.inReplyTo === m.id);
  const statusColor = DELIVERY_COLORS[m.status] ?? '#64748b';

  return (
    <aside className="flex h-full w-[400px] shrink-0 animate-slide-in-right flex-col border-l border-line bg-surface-1" aria-label="Inspector de mensaje">
      {/* header */}
      <div className="border-b border-line px-4 pb-3 pt-3">
        <div className="flex items-center gap-2">
          <span
            className="rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold"
            style={{ color: meta.color, background: `color-mix(in srgb, ${meta.color} 14%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${meta.color} 35%, transparent)` }}
          >
            {m.type}
          </span>
          <span className="text-xs text-fg-muted">{meta.label}</span>
          <span className="ml-auto inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium" style={{ color: statusColor, background: `color-mix(in srgb, ${statusColor} 13%, transparent)` }}>
            <span className="h-1.5 w-1.5 rounded-full" style={{ background: statusColor }} />
            {MESSAGE_STATUS_LABELS[m.status] ?? m.status}
          </span>
          <button onClick={onClose} className="rounded p-1 text-fg-subtle hover:bg-surface-3 hover:text-fg" aria-label="Cerrar inspector">
            <X size={14} />
          </button>
        </div>
        <div className="mt-3 flex items-center gap-2">
          <Participant id={m.from} name={from.name} role={from.role} color={from.color} />
          <ArrowRight size={16} style={{ color: meta.color }} className="shrink-0" />
          <Participant id={m.to} name={to.name} role={to.role} color={to.color} />
        </div>
        <p className="mt-3 text-[13px] leading-snug text-fg">{m.content.summary}</p>
      </div>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4">
        <section>
          <SectionTitle>Entrega</SectionTitle>
          <DeliveryTimeline m={m} />
        </section>

        <section>
          <SectionTitle>Sobre</SectionTitle>
          <KV
            items={[
              ['id', <IdVal key="id" v={m.id} />],
              [
                'runId',
                m.runId ? (
                  <button key="run" className="font-mono text-[11px] text-accent hover:underline" onClick={() => root && navigate(`/runs/${root}`)} title="Ver ejecución">
                    {m.runId}
                    {root && root !== m.runId && <span className="ml-1 text-fg-subtle">(subworkflow)</span>}
                  </button>
                ) : (
                  '—'
                ),
              ],
              ['workflow', <Mono key="wf">{m.workflowId ?? '—'}</Mono>],
              ['nodo', <Mono key="node">{m.nodeId ?? '—'}</Mono>],
              ['taskId', <Mono key="task">{m.taskId ?? '—'}</Mono>],
              ['iteración', m.iteration ?? '—'],
              ['intento', m.attempt],
              [
                'en respuesta a',
                parent ? (
                  <button key="irt" className="text-left text-[11px] text-accent hover:underline" onClick={() => onSelect(parent)}>
                    {messageTypeMeta(parent.type).label} · <span className="font-mono">{parent.id}</span>
                  </button>
                ) : (
                  <Mono key="irt">{m.inReplyTo ?? '—'}</Mono>
                ),
              ],
              ...(replies.length
                ? ([
                    [
                      'respuestas',
                      <div key="rep" className="flex flex-col gap-0.5">
                        {replies.map((r) => (
                          <button key={r.id} className="text-left text-[11px] text-accent hover:underline" onClick={() => onSelect(r)}>
                            {messageTypeMeta(r.type).label} · <span className="font-mono">{r.id}</span>
                          </button>
                        ))}
                      </div>,
                    ],
                  ] as Array<[ReactNode, ReactNode]>)
                : []),
              ...(m.error ? ([['error', <span key="err" className="text-red-300">{m.error}</span>]] as Array<[ReactNode, ReactNode]>) : []),
            ]}
          />
        </section>

        <section>
          <SectionTitle>Trazas (W3C)</SectionTitle>
          <KV
            items={[
              ['traceId', <IdVal key="t" v={m.traceId} />],
              ['spanId', <IdVal key="s" v={m.spanId} />],
              ['parentSpanId', m.parentSpanId ? <IdVal key="p" v={m.parentSpanId} /> : <Mono key="p">—</Mono>],
            ]}
          />
        </section>

        <section>
          <SectionTitle right={<span className="text-[10px] text-fg-faint">{m.artifacts.length}</span>}>Artefactos</SectionTitle>
          {m.artifacts.length === 0 ? (
            <div className="text-xs text-fg-subtle">Sin artefactos adjuntos.</div>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {m.artifacts.map((a) => {
                const http = /^https?:\/\//.test(a.uri);
                return (
                  <li key={a.id} className="rounded-lg border border-line-soft bg-surface-0 px-2.5 py-2">
                    <div className="flex items-center gap-2 text-xs">
                      <FileBox size={13} className="shrink-0 text-fg-subtle" />
                      <span className="rounded bg-surface-3 px-1 font-mono text-[10px] text-fg-muted">{a.kind}</span>
                      <span className="min-w-0 truncate font-medium text-fg">{a.name}</span>
                      {a.sha && <Mono className="ml-auto shrink-0">{a.sha.slice(0, 7)}</Mono>}
                    </div>
                    <div className="mt-1 flex items-center gap-1 pl-5">
                      {http ? (
                        <a href={a.uri} target="_blank" rel="noreferrer" className="inline-flex min-w-0 items-center gap-1 truncate font-mono text-[10.5px] text-accent hover:underline">
                          <span className="truncate">{a.uri}</span>
                          <ExternalLink size={10} className="shrink-0" />
                        </a>
                      ) : (
                        <Mono className="truncate">{a.uri}</Mono>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section>
          <SectionTitle>Contenido (data)</SectionTitle>
          {m.content.data === undefined || m.content.data === null ? (
            <div className="text-xs text-fg-subtle">Sin datos estructurados.</div>
          ) : (
            <JsonView value={m.content.data} collapsedDepth={2} className="max-h-[360px]" />
          )}
        </section>

        <section>
          <SectionTitle>Sobre completo (JSON)</SectionTitle>
          <JsonView value={m} collapsedDepth={1} className="max-h-[320px]" />
        </section>
      </div>
    </aside>
  );
}

function Participant({ id, name, role, color }: { id: string; name: string; role: string; color: string }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-line-soft bg-surface-0 px-2 py-1.5">
      <AgentAvatar id={id} size={26} />
      <div className="min-w-0">
        <div className="truncate text-xs font-bold" style={{ color }}>
          {name}
        </div>
        <div className="truncate text-[10px] text-fg-subtle">{role}</div>
      </div>
    </div>
  );
}

function IdVal({ v }: { v: string }) {
  return (
    <span className="inline-flex max-w-full items-center gap-0.5">
      <Mono className="truncate" title={v}>
        {v}
      </Mono>
      <CopyButton value={v} />
    </span>
  );
}

function DeliveryTimeline({ m }: { m: Envelope }) {
  const created = Date.parse(m.createdAt);
  const steps: Array<{ key: string; label: string; at: string | null; color: string; reached: boolean }> = [
    { key: 'queued', label: MESSAGE_STATUS_LABELS.queued, at: m.createdAt, color: DELIVERY_COLORS.queued, reached: true },
    { key: 'delivered', label: MESSAGE_STATUS_LABELS.delivered, at: m.deliveredAt, color: DELIVERY_COLORS.delivered, reached: !!m.deliveredAt || m.status === 'delivered' || m.status === 'acknowledged' },
    { key: 'acknowledged', label: MESSAGE_STATUS_LABELS.acknowledged, at: m.acknowledgedAt, color: DELIVERY_COLORS.acknowledged, reached: !!m.acknowledgedAt || m.status === 'acknowledged' },
  ];
  if (m.status === 'failed' || m.status === 'expired') {
    steps.push({ key: m.status, label: MESSAGE_STATUS_LABELS[m.status], at: null, color: DELIVERY_COLORS[m.status], reached: true });
  }
  let prev = created;
  return (
    <ol className="relative flex flex-col">
      {steps.map((s, i) => {
        const t = s.at ? Date.parse(s.at) : null;
        const delta = t != null && i > 0 ? t - prev : null;
        const total = t != null && i > 0 ? t - created : null;
        if (t != null) prev = t;
        const last = i === steps.length - 1;
        const current = m.status === s.key;
        return (
          <li key={s.key} className="relative flex gap-3 pb-3 last:pb-0">
            {!last && <span className="absolute left-[5px] top-3 bottom-0 w-px" style={{ background: steps[i + 1].reached ? `color-mix(in srgb, ${steps[i + 1].color} 50%, transparent)` : '#222a3a' }} />}
            <span className="relative mt-1 inline-flex h-[11px] w-[11px] shrink-0 items-center justify-center">
              {current && s.key === 'queued' && <span className="absolute inset-0 animate-ping rounded-full opacity-60" style={{ background: s.color }} />}
              <span
                className={clsx('relative h-[11px] w-[11px] rounded-full border-2')}
                style={{ borderColor: s.reached ? s.color : '#2f3a50', background: s.reached ? `color-mix(in srgb, ${s.color} 35%, #0d1119)` : '#0d1119' }}
              />
            </span>
            <div className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className={clsx('text-xs font-medium', s.reached ? 'text-fg' : 'text-fg-faint')}>{s.label}</span>
              <span className="font-mono text-[10.5px] tabular text-fg-subtle">{s.at ? fmtTimeMs(s.at) : s.reached ? '' : 'pendiente'}</span>
              {delta != null && (
                <span className="ml-auto font-mono text-[10.5px] tabular" style={{ color: s.color }} title={total != null ? `Total desde la creación: ${fmtDuration(total)}` : undefined}>
                  +{fmtDuration(delta)}
                </span>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
