/** Rich renderers for node outputs (Plan / Implement / QA / Learn / Merge / Security + system connectors). */
import { useState, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  CircleX,
  ExternalLink,
  FileCode,
  GitCommit,
  GitMerge,
  GitPullRequest,
  Lightbulb,
  ListChecks,
  Lock,
  LockOpen,
  Repeat,
  ShieldAlert,
  Target,
} from 'lucide-react';
import type { GraphNode, NodeRunView } from '@nexus/contracts';
import type { AnalyzeOutput, ImplementOutput, LearnOutput, MergeOutput, QAOutput, SecurityReviewOutput } from '@nexus/contracts/skills/maintenance';
import { fmtDateTime, fmtDuration, isRecord, shortSha } from '../../lib/format';
import { Chip, CopyButton, JsonView, KV, SectionTitle } from '../../components/ui';
import { navigate } from '../../lib/router';

const A = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sky-300 hover:underline">
    {children}
    <ExternalLink size={11} />
  </a>
);

function Block({ title, icon, children, right }: { title: string; icon?: ReactNode; children: ReactNode; right?: ReactNode }) {
  return (
    <section className="rounded-xl border border-line-soft bg-surface-0/60 p-3">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-[0.07em] text-fg-subtle">
        {icon}
        {title}
        {right && <span className="ml-auto normal-case tracking-normal">{right}</span>}
      </div>
      {children}
    </section>
  );
}

function Bullets({ items, className }: { items: string[]; className?: string }) {
  if (!items?.length) return <div className="text-xs text-fg-faint">—</div>;
  return (
    <ul className={clsx('flex flex-col gap-1 text-[12px] text-fg', className)}>
      {items.map((s, i) => (
        <li key={i} className="flex gap-2">
          <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-fg-subtle" />
          <span>{s}</span>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------------------------
export function PlanView({ out }: { out: AnalyzeOutput }) {
  const p = out.plan;
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-xl border border-blue-500/30 bg-blue-500/[0.07] p-3">
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wider text-blue-300">Plan v{p.version}</div>
            <div className="mt-0.5 text-[14px] font-semibold text-fg">{p.title}</div>
          </div>
          <div className="flex flex-col items-end gap-1">
            <Chip color={p.strategy === 'structural' ? '#a78bfa' : '#38bdf8'}>{p.strategy === 'structural' ? 'Solución estructural' : 'Parche'}</Chip>
            <span className="font-mono text-[10px] text-fg-subtle">confianza {(p.confidence * 100).toFixed(0)}%</span>
          </div>
        </div>
        <div className="mt-2 grid gap-2 text-[12px]">
          <div>
            <span className="text-fg-subtle">Problema: </span>
            {p.problem}
          </div>
          <div>
            <span className="text-fg-subtle">Causa raíz: </span>
            <span className="text-fg">{p.rootCause}</span>
          </div>
        </div>
      </div>
      {p.revisionNotes && (
        <Block title="Revisión tras QA" icon={<Repeat size={12} className="text-amber-400" />}>
          <div className="text-[12px] text-amber-100/90">{p.revisionNotes}</div>
        </Block>
      )}
      <Block title="Recurrencia" icon={<AlertTriangle size={12} className={p.recurrence.isRecurring ? 'text-orange-400' : ''} />} right={p.recurrence.isRecurring ? <Chip color="#fb923c">Recurrente</Chip> : <Chip color="#64748b">Primera vez</Chip>}>
        <div className="text-[12px] text-fg-muted">{p.recurrence.explanation}</div>
        {p.recurrence.pattern && <div className="mt-1 text-[12px]">Patrón: <span className="text-fuchsia-300">{p.recurrence.pattern}</span></div>}
        {p.recurrence.relatedIncidentKeys.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1">
            {p.recurrence.relatedIncidentKeys.map((k) => (
              <Chip key={k} color="#f43f5e" mono>
                {k}
              </Chip>
            ))}
          </div>
        )}
      </Block>
      <Block title="Pasos" icon={<ListChecks size={12} />}>
        <ol className="flex flex-col gap-1.5 text-[12px]">
          {p.steps.map((s, i) => (
            <li key={i} className="flex gap-2">
              <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-blue-500/20 font-mono text-[10px] text-blue-300">{i + 1}</span>
              <span>{s}</span>
            </li>
          ))}
        </ol>
      </Block>
      <Block title="Cambios esperados" icon={<FileCode size={12} />}>
        <div className="flex flex-col gap-1">
          {p.expectedChanges.map((c, i) => (
            <div key={i} className="flex items-baseline gap-2 text-[12px]">
              <span className="font-mono text-[11px] text-sky-300">{c.file}</span>
              <span className="text-fg-muted">{c.change}</span>
            </div>
          ))}
        </div>
      </Block>
      <Block title="Criterios de aceptación" icon={<Target size={12} />}>
        <Bullets items={p.acceptanceCriteria} />
      </Block>
      <div className="grid grid-cols-2 gap-3">
        <Block title="Riesgos">
          <Bullets items={p.risks} />
        </Block>
        <Block title="Pistas de prueba">
          <Bullets items={p.testHints} />
        </Block>
      </div>
      {p.knowledgeUsed.length > 0 && (
        <Block title="Conocimiento usado (Brain)" icon={<BookOpen size={12} />}>
          <div className="flex flex-wrap gap-1">
            {p.knowledgeUsed.map((k) => (
              <Chip key={k} color="#c084fc" mono>
                {k}
              </Chip>
            ))}
          </div>
        </Block>
      )}
    </div>
  );
}

function DiffStat({ stat }: { stat: string }) {
  return (
    <pre className="overflow-x-auto rounded-lg bg-surface-0 p-2 font-mono text-[11px] leading-relaxed">
      {stat.split('\n').map((line, i) => {
        const m = line.match(/^(.*\|\s*\d+\s*)(\+*)(-*)\s*$/);
        if (m)
          return (
            <div key={i}>
              <span className="text-fg-muted">{m[1]}</span>
              <span className="text-emerald-400">{m[2]}</span>
              <span className="text-red-400">{m[3]}</span>
            </div>
          );
        return (
          <div key={i} className="text-fg-subtle">
            {line}
          </div>
        );
      })}
    </pre>
  );
}

export function ImplementView({ out }: { out: ImplementOutput }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-xl border border-red-500/30 bg-red-500/[0.06] p-3">
        <div className="flex items-center gap-2">
          <GitPullRequest size={16} className="text-emerald-400" />
          <A href={out.prUrl}>
            <span className="text-[14px] font-semibold">PR #{out.prNumber}</span>
          </A>
          <span className="font-mono text-[11px] text-fg-subtle">{out.repo}</span>
          {out.chaosApplied && <Chip color="#fb923c">Simulacro de caos</Chip>}
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-fg-muted">
          <span>
            {out.branch} → {out.baseBranch}
          </span>
          <span className="flex items-center gap-1">
            head <span className="text-fg">{shortSha(out.headSha)}</span>
            <CopyButton value={out.headSha} />
          </span>
        </div>
      </div>
      <Block title="Diffstat" icon={<FileCode size={12} />}>
        <DiffStat stat={out.diffStat} />
        <div className="mt-2 flex flex-wrap gap-1">
          {out.changedFiles.map((f) => (
            <Chip key={f} color="#38bdf8" mono>
              {f}
            </Chip>
          ))}
        </div>
      </Block>
      <Block title="Commits" icon={<GitCommit size={12} />}>
        <div className="flex flex-col gap-1">
          {out.commits.map((c) => (
            <div key={c.sha} className="flex gap-2 text-[12px]">
              <span className="font-mono text-[11px] text-amber-300">{shortSha(c.sha)}</span>
              <span className="text-fg">{c.message}</span>
            </div>
          ))}
        </div>
      </Block>
      {out.outOfScope.length > 0 && (
        <Block title="Fuera de alcance (justificado)" icon={<AlertTriangle size={12} className="text-orange-400" />}>
          {out.outOfScope.map((o) => (
            <div key={o.file} className="text-[12px]">
              <span className="font-mono text-orange-300">{o.file}</span> — {o.justification}
            </div>
          ))}
        </Block>
      )}
      {out.notes && (
        <Block title="Notas">
          <div className="text-[12px] text-fg-muted">{out.notes}</div>
        </Block>
      )}
    </div>
  );
}

export function QAView({ out }: { out: QAOutput }) {
  const pass = out.verdict === 'pass';
  const [showLogs, setShowLogs] = useState(false);
  return (
    <div className="flex flex-col gap-3">
      <div className={clsx('rounded-xl border p-3', pass ? 'border-emerald-500/35 bg-emerald-500/[0.07]' : 'border-red-500/35 bg-red-500/[0.07]')}>
        <div className="flex items-center gap-2">
          {pass ? <CheckCircle2 size={18} className="text-emerald-400" /> : <CircleX size={18} className="text-red-400" />}
          <span className={clsx('text-[15px] font-bold', pass ? 'text-emerald-300' : 'text-red-300')}>{pass ? 'QA aprobado' : 'QA falló'}</span>
          <span className="ml-auto font-mono text-[11px] text-fg-subtle">
            PR #{out.prNumber} @ {shortSha(out.headSha)}
          </span>
        </div>
        <div className="mt-3 grid grid-cols-4 gap-2 text-center">
          {[
            ['Total', out.summary.total, '#cbd5e1'],
            ['Pasaron', out.summary.passed, '#4ade80'],
            ['Fallaron', out.summary.failed, out.summary.failed ? '#f87171' : '#64748b'],
            ['Duración', fmtDuration(out.summary.durationMs), '#94a3b8'],
          ].map(([l, v, c]) => (
            <div key={String(l)} className="rounded-lg bg-surface-0/70 py-1.5">
              <div className="font-mono text-[15px] font-semibold tabular" style={{ color: String(c) }}>
                {v}
              </div>
              <div className="text-[10px] text-fg-subtle">{l}</div>
            </div>
          ))}
        </div>
        {out.approvalId && (
          <div className="mt-2 flex items-center gap-1.5 text-[11px] text-emerald-300">
            <LockOpen size={12} /> Aprobación <span className="font-mono">{out.approvalId}</span> ligada al SHA {shortSha(out.headSha)}
          </div>
        )}
      </div>
      {out.failures.length > 0 && (
        <Block title={`Fallos (${out.failures.length})`} icon={<CircleX size={12} className="text-red-400" />}>
          <div className="flex flex-col gap-2">
            {out.failures.map((f, i) => (
              <div key={i} className="rounded-lg border border-red-500/20 bg-red-500/[0.05] p-2">
                <div className="text-[12px] font-medium text-red-200">{f.test}</div>
                <div className="font-mono text-[10.5px] text-fg-subtle">
                  {f.file}
                  {f.line != null ? `:${f.line}` : ''}
                </div>
                <div className="mt-1 text-[11.5px] text-fg-muted">{f.message}</div>
                {(f.expected || f.actual) && (
                  <div className="mt-1 grid grid-cols-2 gap-2 font-mono text-[10.5px]">
                    <div>
                      <span className="text-fg-subtle">esperado </span>
                      <span className="text-emerald-300">{f.expected ?? '—'}</span>
                    </div>
                    <div>
                      <span className="text-fg-subtle">obtenido </span>
                      <span className="text-red-300">{f.actual ?? '—'}</span>
                    </div>
                  </div>
                )}
              </div>
            ))}
          </div>
        </Block>
      )}
      <Block title="Criterios de aceptación" icon={<Target size={12} />}>
        <div className="flex flex-col gap-1.5">
          {out.criteria.map((c, i) => (
            <div key={i} className="flex gap-2 text-[12px]">
              {c.met ? <CheckCircle2 size={14} className="mt-[1px] shrink-0 text-emerald-400" /> : <CircleX size={14} className="mt-[1px] shrink-0 text-red-400" />}
              <div>
                <div className="text-fg">{c.criterion}</div>
                <div className="font-mono text-[10.5px] text-fg-subtle">{c.evidence}</div>
              </div>
            </div>
          ))}
        </div>
      </Block>
      {out.testsAdded.length > 0 && (
        <Block title="Pruebas de regresión agregadas" icon={<ListChecks size={12} />}>
          {out.testsAdded.map((t) => (
            <div key={t.path} className="text-[12px]">
              <span className="font-mono text-[11px] text-yellow-300">{t.path}</span>
              <Bullets items={t.cases} className="mt-1" />
            </div>
          ))}
        </Block>
      )}
      {(out.suspectedCause || out.recommendation) && (
        <Block title="Diagnóstico" icon={<Lightbulb size={12} />}>
          {out.suspectedCause && (
            <div className="text-[12px]">
              <span className="text-fg-subtle">Causa sospechada: </span>
              {out.suspectedCause}
            </div>
          )}
          <div className="mt-1 text-[12px]">
            <span className="text-fg-subtle">Recomendación: </span>
            {out.recommendation}
          </div>
        </Block>
      )}
      {out.logsExcerpt && (
        <Block title="Logs" right={<button className="text-[11px] text-sky-300 hover:underline" onClick={() => setShowLogs((s) => !s)}>{showLogs ? 'ocultar' : 'mostrar'}</button>}>
          {showLogs && <pre className="max-h-64 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[10.5px] leading-relaxed text-fg-muted">{out.logsExcerpt}</pre>}
        </Block>
      )}
    </div>
  );
}

export function LearnView({ out }: { out: LearnOutput }) {
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/[0.07] p-3">
        <div className="flex items-center gap-2">
          <BookOpen size={16} className="text-emerald-400" />
          <span className="text-[14px] font-semibold text-emerald-200">Change set {out.status === 'applied' ? 'aplicado' : out.status === 'rejected' ? 'rechazado' : 'omitido'}</span>
          {out.changesetId && (
            <button className="ml-auto font-mono text-[11px] text-sky-300 hover:underline" onClick={() => navigate('/brain')}>
              {out.changesetId} → ver en Brain
            </button>
          )}
        </div>
        <div className="mt-3 grid grid-cols-3 gap-2 text-center">
          {[
            ['Nodos nuevos', out.stats.nodesCreated],
            ['Actualizados', out.stats.nodesUpdated],
            ['Aristas', out.stats.edgesCreated],
          ].map(([l, v]) => (
            <div key={String(l)} className="rounded-lg bg-surface-0/70 py-1.5">
              <div className="font-mono text-[15px] font-semibold text-emerald-300 tabular">+{v}</div>
              <div className="text-[10px] text-fg-subtle">{l}</div>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-1">
          <Chip color="#f43f5e" mono>
            {out.incidentKey}
          </Chip>
          {out.patternKey && (
            <Chip color="#e879f9" mono>
              {out.patternKey}
            </Chip>
          )}
          <Chip color="#64748b">{out.attempts} intento(s)</Chip>
        </div>
      </div>
      <Block title="Lecciones aprendidas" icon={<Lightbulb size={12} />}>
        <Bullets items={out.lessons} />
      </Block>
    </div>
  );
}

export function MergeView({ out }: { out: MergeOutput }) {
  return (
    <div className="rounded-xl border border-fuchsia-500/30 bg-fuchsia-500/[0.06] p-3">
      <div className="flex items-center gap-2">
        <GitMerge size={16} className="text-fuchsia-300" />
        <span className="text-[14px] font-semibold">{out.merged ? `PR #${out.prNumber} mergeado en main` : 'Merge no realizado'}</span>
      </div>
      <KV
        className="mt-2"
        items={[
          ['Repositorio', <span className="font-mono">{out.repo}</span>],
          [
            'Merge SHA',
            <span className="flex items-center gap-1 font-mono">
              {shortSha(out.mergeSha)} <CopyButton value={out.mergeSha} />
            </span>,
          ],
          ['Fecha', fmtDateTime(out.mergedAt)],
        ]}
      />
    </div>
  );
}

export function SecurityView({ out }: { out: SecurityReviewOutput }) {
  const color = out.verdict === 'pass' ? '#22c55e' : out.verdict === 'warn' ? '#f59e0b' : '#ef4444';
  return (
    <div className="flex flex-col gap-3">
      <div className="rounded-xl border p-3" style={{ borderColor: `color-mix(in srgb, ${color} 35%, transparent)`, background: `color-mix(in srgb, ${color} 7%, transparent)` }}>
        <div className="flex items-center gap-2">
          <ShieldAlert size={16} style={{ color }} />
          <span className="text-[14px] font-semibold" style={{ color }}>
            Veredicto: {out.verdict}
          </span>
          <span className="ml-auto font-mono text-[11px] text-fg-subtle">@ {shortSha(out.headSha)}</span>
        </div>
        <div className="mt-1 text-[12px] text-fg-muted">{out.summary}</div>
      </div>
      <Block title={`Hallazgos (${out.findings.length})`}>
        {out.findings.map((f, i) => (
          <div key={i} className="mb-2 text-[12px]">
            <Chip color={f.severity === 'high' ? '#ef4444' : f.severity === 'medium' ? '#f59e0b' : '#94a3b8'}>{f.severity}</Chip> <span className="font-mono text-[11px] text-sky-300">{f.file}</span>
            <div className="mt-0.5">{f.issue}</div>
            <div className="text-fg-subtle">→ {f.recommendation}</div>
          </div>
        ))}
      </Block>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
function SystemSummary({ uses, out }: { uses: string; out: Record<string, unknown> }) {
  const items: Array<[ReactNode, ReactNode]> = [];
  const get = (k: string) => out[k];
  switch (uses) {
    case 'incident.triage':
      items.push(
        ['Firma', <span className="font-mono">{String(get('signature'))}</span>],
        ['Componentes', <span className="flex flex-wrap gap-1">{((get('components') as string[]) ?? []).map((c) => <Chip key={c} color="#60a5fa" mono>{c}</Chip>)}</span>],
        ['Archivos', <span className="flex flex-wrap gap-1">{((get('files') as string[]) ?? []).map((c) => <Chip key={c} color="#94a3b8" mono>{c}</Chip>)}</span>],
        ['Error', isRecord(get('error')) ? `${(get('error') as { name: string }).name}: ${(get('error') as { message: string }).message}` : '—'],
        ['Repo', <span className="font-mono">{String(get('repo') ?? '—')}</span>],
      );
      break;
    case 'http.replay':
      items.push(
        ['Reproducido', get('reproduced') ? <Chip color="#ef4444">Sí — falla en producción</Chip> : <Chip color="#22c55e">No</Chip>],
        ['HTTP', <span className="font-mono">{String(get('status'))}</span>],
        ['Duración', fmtDuration(Number(get('durationMs')))],
        ['Respuesta', <span className="font-mono text-[11px] text-fg-muted">{String(get('bodyExcerpt') ?? '')}</span>],
      );
      break;
    case 'brain.similar_incidents': {
      const matches = (get('matches') as Array<{ key: string; title: string; score: number; reason: string }>) ?? [];
      items.push(
        ['Recurrente', get('recurring') ? <Chip color="#fb923c">Sí</Chip> : <Chip color="#64748b">No</Chip>],
        [
          'Coincidencias',
          matches.length ? (
            <div className="flex flex-col gap-1">
              {matches.map((m) => (
                <div key={m.key}>
                  <span className="text-fg">{m.title}</span> <span className="font-mono text-[10px] text-fg-subtle">{m.key} · {m.score} · {m.reason}</span>
                </div>
              ))}
            </div>
          ) : (
            'Ninguna'
          ),
        ],
      );
      break;
    }
    case 'scope.check':
      items.push(
        ['Resultado', get('ok') ? <Chip color="#22c55e">Dentro del alcance</Chip> : <Chip color="#ef4444">Fuera de alcance</Chip>],
        ['Archivos revisados', String(get('checked') ?? '—')],
        [
          'Fuera de alcance',
          ((get('outOfScope') as Array<{ file: string; justified: boolean }>) ?? []).map((o) => (
            <Chip key={o.file} color={o.justified ? '#f59e0b' : '#ef4444'} mono>
              {o.file}
            </Chip>
          )),
        ],
      );
      break;
    case 'deploy.verify': {
      const replay = (get('replay') as { status: number; ok: boolean; bodyExcerpt: string }) ?? null;
      items.push(
        ['Verificado', get('verified') ? <Chip color="#22c55e">SHA en producción</Chip> : <Chip color="#ef4444">No</Chip>],
        ['SHA desplegado', <span className="font-mono">{shortSha(String(get('deployedSha') ?? ''))}</span>],
        ['URL', get('url') ? <A href={String(get('url'))}>{String(get('url'))}</A> : '—'],
        ['Espera', fmtDuration(Number(get('waitedMs')))],
        ['Replay', replay ? <span className="font-mono">HTTP {replay.status} {replay.ok ? '✓' : '✗'}</span> : '—'],
      );
      break;
    }
    default:
      return null;
  }
  return (
    <Block title={uses}>
      <KV items={items} />
    </Block>
  );
}

function GateSummary({ out }: { out: Record<string, unknown> }) {
  const allowed = !!out.allowed;
  return (
    <div className={clsx('rounded-xl border p-3', allowed ? 'border-emerald-500/30 bg-emerald-500/[0.06]' : 'border-orange-500/30 bg-orange-500/[0.06]')}>
      <div className="flex items-center gap-2 text-[14px] font-semibold">
        {allowed ? <LockOpen size={16} className="text-emerald-400" /> : <Lock size={16} className="text-orange-400" />}
        {allowed ? 'Merge autorizado' : 'Merge denegado'}
      </div>
      <KV
        className="mt-2"
        items={[
          ['Aprobación', <span className="font-mono">{String(out.approvalId ?? '—')}</span>],
          ['Token', <span className="rounded bg-amber-500/15 px-1 font-mono text-amber-300">{String(out.token ?? '—')}</span>],
          ['Otorgado a', String(out.grantedTo ?? '—')],
          ['Expira', fmtDateTime(out.expiresAt as string)],
        ]}
      />
    </div>
  );
}

/** Picks the best renderer for a node output; always offers the raw JSON. */
export function OutputRenderer({ node, graphNode }: { node: NodeRunView; graphNode?: GraphNode }) {
  const [raw, setRaw] = useState(false);
  const out = node.output;
  if (out == null) return <div className="text-xs text-fg-subtle">Sin salida todavía.</div>;
  let rich: ReactNode = null;
  try {
    if (isRecord(out)) {
      const skill = node.skill ?? graphNode?.skill;
      if ((skill === 'incident.analyze' || 'plan' in out) && isRecord(out.plan)) rich = <PlanView out={out as unknown as AnalyzeOutput} />;
      else if (skill === 'code.implement' || ('prUrl' in out && 'diffStat' in out)) rich = <ImplementView out={out as unknown as ImplementOutput} />;
      else if (skill === 'qa.validate' || ('verdict' in out && 'failures' in out)) rich = <QAView out={out as unknown as QAOutput} />;
      else if (skill === 'knowledge.update' || ('lessons' in out && 'incidentKey' in out)) rich = <LearnView out={out as unknown as LearnOutput} />;
      else if (skill === 'code.merge' || ('merged' in out && 'mergeSha' in out)) rich = <MergeView out={out as unknown as MergeOutput} />;
      else if (skill === 'security.review' || ('findings' in out && 'reviewedFiles' in out)) rich = <SecurityView out={out as unknown as SecurityReviewOutput} />;
      else if (graphNode?.kind === 'gate' || 'allowed' in out) rich = <GateSummary out={out} />;
      else if (graphNode?.kind === 'condition' && 'result' in out)
        rich = (
          <Block title="Condición">
            <div className="font-mono text-[11px] text-fg-muted">{graphNode.condition}</div>
            <div className="mt-2">{out.result ? <Chip color="#22c55e">true · continuar</Chip> : <Chip color="#f59e0b">false · activar loop</Chip>}</div>
          </Block>
        );
      else if (graphNode?.uses) rich = <SystemSummary uses={graphNode.uses} out={out} />;
    }
  } catch {
    rich = null;
  }
  return (
    <div className="flex flex-col gap-3">
      {rich}
      {rich && (
        <button className="self-start text-[11px] text-sky-300 hover:underline" onClick={() => setRaw((r) => !r)}>
          {raw ? 'Ocultar JSON' : 'Ver JSON'}
        </button>
      )}
      {(!rich || raw) && <JsonView value={out} />}
    </div>
  );
}

export { SectionTitle };
