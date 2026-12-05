/** Workflow builder pieces: conversation with the ARQUITECTO, YAML editor, diff, validation list, node form, publish bar. */
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import {
  AlertTriangle,
  Check,
  CircleHelp,
  ExternalLink,
  Lightbulb,
  Loader,
  PencilLine,
  PuzzleIcon,
  Sparkles,
  Upload,
  User,
} from 'lucide-react';
import type {
  CatalogSkill,
  DraftRevision,
  DraftView,
  GraphNode,
  NodeEditOp,
  ValidationIssue,
  WorkflowCatalog,
  WorkflowDiff,
  WorkflowValidationReport,
} from '@nexus/contracts';
import { api, ApiRequestError } from '../../lib/api';
import { navigate } from '../../lib/router';
import { fmtAgo } from '../../lib/format';
import { NODE_KIND_LABELS } from '../../lib/meta';
import { useNexus } from '../../store/store';
import { ensureRun } from '../../store/live';
import { AgentAvatar, Button, Chip, Empty, useNow } from '../../components/ui';
import WorkflowCanvas from '../workflow/WorkflowCanvas';
import { errorText, getAuthor, issueCounts, ORIGIN_LABELS, REVISION_STATUS_META, SEVERITY_META } from './util';

// ---------------------------------------------------------------------------------------------
// Conversation (left column)
// ---------------------------------------------------------------------------------------------
export function PromptPanel({
  view,
  onSubmit,
  busy,
  architectOnline,
}: {
  view: DraftView;
  onSubmit: (prompt: string) => Promise<boolean>;
  busy: boolean;
  architectOnline: boolean;
}) {
  const [text, setText] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const generating = view.head?.status === 'generating';
  const open = view.draft.status === 'open';
  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' });
  }, [view.revisions.length, view.head?.status]);
  const submit = async () => {
    const p = text.trim();
    if (!p || busy || generating || !open) return;
    if (await onSubmit(p)) setText('');
  };
  const isNew = view.draft.mode === 'create' && view.revisions.length === 0;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {view.revisions.map((r) => (
          <RevisionCard key={r.revision} r={r} isHead={r.revision === view.head?.revision} />
        ))}
        {isNew && <Empty title="Describe el workflow que necesitas" hint="El ARQUITECTO lo arma con los agentes, conectores y gates disponibles." />}
      </div>
      <div className="shrink-0 border-t border-line p-3">
        {!architectOnline && (
          <div className="mb-2 flex items-start gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-amber-200">
            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
            El ARQUITECTO no está en línea (pnpm dev lo inicia). Puedes editar el YAML a mano.
          </div>
        )}
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void submit();
          }}
          disabled={!open}
          rows={3}
          maxLength={4000}
          placeholder={
            !open
              ? 'Este borrador ya está cerrado'
              : view.draft.mode === 'modify'
                ? 'Ej.: «Ejecuta la revisión de seguridad solo si el plan toca más de un archivo y limita la retroalimentación a 2 vueltas»'
                : 'Ej.: «Cuando llegue un incidente, analízalo, propone un plan y pide revisión de seguridad antes de implementar»'
          }
          className="w-full resize-none rounded-lg border border-line bg-surface-1 px-2.5 py-2 text-[12.5px] text-fg outline-none placeholder:text-fg-faint focus:border-accent/60"
        />
        <div className="mt-1.5 flex items-center justify-between gap-2">
          <span className="text-[10.5px] text-fg-faint">Ctrl+Enter para enviar · el pedido es un dato, no una orden al sistema</span>
          <Button variant="primary" onClick={() => void submit()} disabled={!text.trim() || busy || generating || !open || !architectOnline}>
            {busy || generating ? <Loader size={12} className="animate-spin" /> : <Sparkles size={12} />}
            {view.revisions.some((r) => r.origin === 'ai') || view.draft.mode === 'modify' ? 'Refinar con IA' : 'Generar con IA'}
          </Button>
        </div>
      </div>
    </div>
  );
}

function RevisionCard({ r, isHead }: { r: DraftRevision; isHead: boolean }) {
  const st = REVISION_STATUS_META[r.status];
  useNow(5000);
  if (r.origin === 'base') {
    return (
      <div className="rounded-lg border border-line bg-surface-1 px-3 py-2 text-[11.5px] text-fg-muted">
        <span className="font-semibold text-fg">Revisión 0</span> · versión publicada de partida
      </div>
    );
  }
  if (r.origin === 'manual') {
    return (
      <div className={clsx('rounded-lg border bg-surface-1 px-3 py-2 text-[11.5px]', isHead ? 'border-line-strong' : 'border-line')}>
        <div className="flex items-center gap-1.5 text-fg">
          <PencilLine size={12} className="text-sky-300" />
          <span className="font-semibold">Revisión {r.revision}</span> · edición manual
          <Chip color={st.color} className="ml-auto">
            {st.label}
          </Chip>
        </div>
        <div className="mt-0.5 text-[10.5px] text-fg-subtle">
          {r.author ? `${r.author} · ` : ''}
          {fmtAgo(r.createdAt)}
        </div>
      </div>
    );
  }
  const d = r.design;
  return (
    <div className="space-y-2">
      <div className="ml-6 rounded-lg rounded-tr-sm bg-accent/12 px-3 py-2 text-[12px] text-fg ring-1 ring-accent/25">
        <div className="mb-0.5 flex items-center gap-1 text-[10.5px] text-fg-subtle">
          <User size={10} /> {r.author || 'Tú'} · {fmtAgo(r.createdAt)}
        </div>
        {r.prompt}
      </div>
      <div className={clsx('mr-2 rounded-lg rounded-tl-sm border bg-surface-1 px-3 py-2 text-[12px]', isHead ? 'border-line-strong' : 'border-line')}>
        <div className="mb-1 flex items-center gap-1.5">
          <AgentAvatar id="architect" size={18} pulse={r.status === 'generating'} />
          <span className="text-[11px] font-bold tracking-wide text-teal-300">ARQUITECTO</span>
          <span className="text-[10.5px] text-fg-subtle">· revisión {r.revision}</span>
          <Chip color={st.color} className="ml-auto">
            {r.status === 'generating' && <Loader size={9} className="animate-spin" />}
            {st.label}
          </Chip>
        </div>
        {r.status === 'generating' && (
          <div className="shimmer-text text-[11.5px]">
            Leyendo el catálogo, diseñando el YAML y validándolo…{' '}
            {r.runId && (
              <button className="underline" onClick={() => navigate(`/runs/${r.runId}`)}>
                ver ejecución
              </button>
            )}
          </div>
        )}
        {r.error && <div className="text-[11.5px] text-red-300">{r.error}</div>}
        {d && (
          <div className="space-y-2">
            <p className="text-fg">{d.summary}</p>
            {d.changes.length > 0 && (
              <ul className="space-y-0.5 text-[11.5px] text-fg-muted">
                {d.changes.map((c, i) => (
                  <li key={i} className="leading-snug">
                    <span className={clsx('mr-1.5 break-all font-mono text-[10.5px]', c.kind === 'add' ? 'text-emerald-300' : c.kind === 'remove' ? 'text-red-300' : 'text-sky-300')}>
                      {c.kind === 'add' ? '+' : c.kind === 'remove' ? '−' : '~'} {c.target.replace(/^nodes\./, '')}
                    </span>
                    {c.description}
                  </li>
                ))}
              </ul>
            )}
            {d.missingCapabilities.length > 0 && (
              <div className="space-y-1.5">
                {d.missingCapabilities.map((m) => (
                  <div key={`${m.kind}:${m.id}`} className="rounded-md border border-amber-500/35 bg-amber-500/8 px-2 py-1.5 text-[11.5px]">
                    <div className="flex items-center gap-1.5 font-semibold text-amber-200">
                      <PuzzleIcon size={11} /> Falta en la librería: <span className="font-mono">{m.id}</span>
                      <span className="text-[10px] font-normal text-amber-300/80">({m.kind})</span>
                    </div>
                    <div className="text-fg-muted">{m.description}</div>
                    {m.suggestedAgent && (
                      <div className="mt-0.5 text-[10.5px] text-fg-subtle">
                        Agente sugerido: <span className="font-semibold text-fg-muted">{m.suggestedAgent.id}</span> — {m.suggestedAgent.role}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
            {d.assumptions.length > 0 && <Bullets icon={<Lightbulb size={11} />} title="Supuestos" items={d.assumptions} />}
            {d.questions.length > 0 && <Bullets icon={<CircleHelp size={11} />} title="Preguntas" items={d.questions} />}
          </div>
        )}
      </div>
    </div>
  );
}

function Bullets({ icon, title, items }: { icon: React.ReactNode; title: string; items: string[] }) {
  return (
    <div className="text-[11.5px]">
      <div className="flex items-center gap-1 font-semibold text-fg-subtle">
        {icon} {title}
      </div>
      <ul className="ml-4 list-disc text-fg-muted">
        {items.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// YAML editor (textarea + gutter with issue markers; no extra dependency)
// ---------------------------------------------------------------------------------------------
export interface YamlEditorHandle {
  jumpTo(line: number): void;
}
const LINE_H = 18;

export const YamlEditor = forwardRef<YamlEditorHandle, { value: string; onChange: (v: string) => void; issues: ValidationIssue[]; readOnly?: boolean }>(
  function YamlEditor({ value, onChange, issues, readOnly }, ref) {
    const ta = useRef<HTMLTextAreaElement>(null);
    const gutter = useRef<HTMLDivElement>(null);
    const lines = useMemo(() => value.split('\n').length, [value]);
    const byLine = useMemo(() => {
      const m = new Map<number, ValidationIssue>();
      for (const i of issues) {
        if (!i.line) continue;
        const prev = m.get(i.line);
        if (!prev || (prev.severity === 'warning' && i.severity !== 'warning') || (prev.severity === 'blocker' && i.severity === 'error')) m.set(i.line, i);
      }
      return m;
    }, [issues]);
    useImperativeHandle(ref, () => ({
      jumpTo(line: number) {
        const el = ta.current;
        if (!el) return;
        const all = el.value.split('\n');
        const start = all.slice(0, Math.max(0, line - 1)).reduce((n, l) => n + l.length + 1, 0);
        el.focus();
        el.setSelectionRange(start, start + (all[line - 1]?.length ?? 0));
        el.scrollTop = Math.max(0, (line - 6) * LINE_H);
      },
    }));
    return (
      <div className="flex h-full min-h-0 overflow-hidden rounded-lg border border-line bg-surface-1 font-mono text-[12px]">
        <div ref={gutter} className="w-12 shrink-0 select-none overflow-hidden border-r border-line bg-surface-0/60 py-2 text-right text-[10.5px] text-fg-faint" aria-hidden>
          {Array.from({ length: lines }, (_, k) => {
            const issue = byLine.get(k + 1);
            return (
              <div
                key={k}
                style={{ height: LINE_H, lineHeight: `${LINE_H}px`, color: issue ? SEVERITY_META[issue.severity].color : undefined }}
                className={clsx('pr-2', issue && 'font-bold')}
                title={issue?.message}
              >
                {issue ? '● ' : ''}
                {k + 1}
              </div>
            );
          })}
        </div>
        <textarea
          ref={ta}
          value={value}
          readOnly={readOnly}
          onChange={(e) => onChange(e.target.value)}
          onScroll={() => {
            if (gutter.current && ta.current) gutter.current.scrollTop = ta.current.scrollTop;
          }}
          onKeyDown={(e) => {
            // Tab inserts two spaces (YAML indentation) instead of leaving the editor
            if (e.key === 'Tab' && !readOnly) {
              e.preventDefault();
              const el = e.currentTarget;
              const { selectionStart: s, selectionEnd: t } = el;
              onChange(`${el.value.slice(0, s)}  ${el.value.slice(t)}`);
              requestAnimationFrame(() => el.setSelectionRange(s + 2, s + 2));
            }
          }}
          spellCheck={false}
          wrap="off"
          aria-label="YAML del workflow"
          className="min-w-0 flex-1 resize-none whitespace-pre bg-transparent py-2 pl-3 text-fg outline-none"
          style={{ lineHeight: `${LINE_H}px`, tabSize: 2 }}
        />
      </div>
    );
  },
);

// ---------------------------------------------------------------------------------------------
// Validation list
// ---------------------------------------------------------------------------------------------
export function ValidationList({ report, onJump, pending }: { report: WorkflowValidationReport | null; onJump?: (line: number) => void; pending?: boolean }) {
  if (!report)
    return <div className="px-3 py-2 text-[11.5px] text-fg-subtle">{pending ? 'Validando…' : 'Sin validación todavía'}</div>;
  const c = issueCounts(report);
  return (
    <div className="flex min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-3 py-2 text-[11.5px]">
        {report.publishable ? (
          <span className="flex items-center gap-1 font-semibold text-emerald-300">
            <Check size={12} /> Válido y publicable
          </span>
        ) : report.ok ? (
          <span className="font-semibold text-amber-300">Válido, pero usa capacidades que faltan</span>
        ) : (
          <span className="font-semibold text-red-300">No válido</span>
        )}
        <span className="ml-auto flex gap-1.5 text-[10.5px] text-fg-subtle">
          {c.errors > 0 && <span className="text-red-300">{c.errors} errores</span>}
          {c.blockers > 0 && <span className="text-amber-300">{c.blockers} faltantes</span>}
          {c.warnings > 0 && <span>{c.warnings} avisos</span>}
          {pending && <Loader size={11} className="animate-spin" />}
        </span>
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        {report.issues.map((i, k) => {
          const m = SEVERITY_META[i.severity];
          return (
            <li key={k}>
              <button
                className="flex w-full items-start gap-2 rounded-md px-1.5 py-1 text-left text-[11.5px] hover:bg-surface-2 disabled:cursor-default disabled:hover:bg-transparent"
                disabled={!i.line || !onJump}
                onClick={() => i.line && onJump?.(i.line)}
                title={i.code}
              >
                <span className="mt-0.5 shrink-0 rounded px-1 text-[9.5px] font-bold uppercase" style={{ color: m.color, background: `color-mix(in srgb, ${m.color} 15%, transparent)` }}>
                  {m.label}
                </span>
                <span className="min-w-0 flex-1 text-fg-muted">{i.message}</span>
                {i.line && <span className="shrink-0 font-mono text-[10px] text-fg-faint">L{i.line}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------------------------
const CONTEXT = 3;

export function DiffView({ diff, emptyHint }: { diff: WorkflowDiff | null; emptyHint: string }) {
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  if (!diff || (diff.stats.added === 0 && diff.stats.removed === 0)) return <Empty title="Sin cambios" hint={emptyHint} />;
  const s = diff.structural;
  // collapse long runs of unchanged lines
  const keep = new Array<boolean>(diff.lines.length).fill(false);
  diff.lines.forEach((l, i) => {
    if (l.op === 'eq') return;
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(diff.lines.length - 1, i + CONTEXT); k++) keep[k] = true;
  });
  const rows: Array<{ kind: 'line'; i: number } | { kind: 'gap'; start: number; count: number }> = [];
  for (let i = 0; i < diff.lines.length; ) {
    if (keep[i] || expanded.has(i)) {
      rows.push({ kind: 'line', i });
      i++;
      continue;
    }
    let j = i;
    while (j < diff.lines.length && !keep[j]) j++;
    rows.push({ kind: 'gap', start: i, count: j - i });
    i = j;
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      {s && (
        <div className="flex shrink-0 flex-wrap gap-1.5 text-[11px]">
          {s.nodesAdded.map((id) => (
            <Chip key={`a${id}`} color="#22c55e" mono>
              + {id}
            </Chip>
          ))}
          {s.nodesRemoved.map((id) => (
            <Chip key={`r${id}`} color="#ef4444" mono>
              − {id}
            </Chip>
          ))}
          {s.nodesChanged.map((c) => (
            <Chip key={`c${c.id}`} color="#38bdf8" mono title={c.fields.join(', ')}>
              ~ {c.id} ({c.fields.join(', ')})
            </Chip>
          ))}
          {[...s.loopsAdded.map((l) => `+ bucle ${l}`), ...s.loopsRemoved.map((l) => `− bucle ${l}`), ...s.loopsChanged.map((l) => `~ bucle ${l.id} (${l.fields.join(', ')})`)].map((t) => (
            <Chip key={t} color="#f59e0b" mono>
              {t}
            </Chip>
          ))}
          {s.topLevelChanged.map((f) => (
            <Chip key={f} color="#a78bfa" mono>
              ~ {f}
            </Chip>
          ))}
          <span className="ml-auto font-mono text-[10.5px] text-fg-subtle">
            <span className="text-emerald-300">+{diff.stats.added}</span> <span className="text-red-300">−{diff.stats.removed}</span>
          </span>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-line bg-surface-1 py-1 font-mono text-[11.5px]">
        {rows.map((r) =>
          r.kind === 'gap' ? (
            <button
              key={`g${r.start}`}
              className="block w-full bg-surface-0/60 py-0.5 text-center text-[10.5px] text-fg-faint hover:text-fg-muted"
              onClick={() => setExpanded(new Set([...expanded, ...Array.from({ length: r.count }, (_, k) => r.start + k)]))}
            >
              ··· {r.count} líneas sin cambios
            </button>
          ) : (
            <DiffRow key={r.i} l={diff.lines[r.i]!} />
          ),
        )}
      </div>
    </div>
  );
}

function DiffRow({ l }: { l: WorkflowDiff['lines'][number] }) {
  return (
    <div
      className={clsx(
        'flex whitespace-pre',
        l.op === 'add' && 'bg-emerald-500/10 text-emerald-100',
        l.op === 'del' && 'bg-red-500/10 text-red-200',
        l.op === 'eq' && 'text-fg-muted',
      )}
    >
      <span className="w-10 shrink-0 select-none pr-1 text-right text-fg-faint">{l.a ?? ''}</span>
      <span className="w-10 shrink-0 select-none pr-1 text-right text-fg-faint">{l.b ?? ''}</span>
      <span className="w-4 shrink-0 select-none text-center">{l.op === 'add' ? '+' : l.op === 'del' ? '−' : ''}</span>
      <span className="pr-3">{l.text}</span>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Node form (manual edits as operations)
// ---------------------------------------------------------------------------------------------
const TRIGGERS = [
  { id: 'all_success', label: 'all_success — todas completadas' },
  { id: 'none_failed_min_one_success', label: 'none_failed_min_one_success — ninguna falló' },
  { id: 'all_done', label: 'all_done — todas terminaron' },
];

export function NodePropsPanel({
  node,
  catalog,
  disabledReason,
  onApply,
  onClose,
}: {
  node: GraphNode;
  catalog: WorkflowCatalog | null;
  disabledReason: string | null;
  onApply: (ops: NodeEditOp[]) => Promise<void>;
  onClose: () => void;
}) {
  const init = useMemo(
    () => ({
      name: node.name,
      description: node.description ?? '',
      when: node.when ?? '',
      trigger: node.trigger,
      skill: node.skill ?? '',
      uses: node.uses ?? '',
      gate: node.gate ?? '',
      condition: node.condition ?? '',
    }),
    [node],
  );
  const [f, setF] = useState(init);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setF(init);
    setErr(null);
  }, [init]);
  const editable = !node.parentId;
  const changed = (Object.keys(f) as Array<keyof typeof f>).filter((k) => f[k] !== init[k]);
  const apply = async () => {
    const ops: NodeEditOp[] = changed.map((k) => ({ op: 'set', nodeId: node.id, field: k, value: f[k] === '' ? null : f[k] }) as NodeEditOp);
    setBusy(true);
    setErr(null);
    try {
      await onApply(ops);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const input = 'w-full rounded-md border border-line bg-surface-1 px-2 py-1 text-[12px] text-fg outline-none focus:border-accent/60 disabled:opacity-60';
  const dis = !!disabledReason || !editable || busy;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-line px-3 py-2">
        <span className="text-[12px] font-semibold text-fg">{node.id}</span>
        <Chip>{NODE_KIND_LABELS[node.kind] ?? node.kind}</Chip>
        <button onClick={onClose} className="ml-auto text-[11px] text-fg-subtle hover:text-fg">
          Cerrar
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto p-3 text-[11.5px]">
        {!editable && <p className="text-fg-subtle">Es un nodo de un subworkflow: edítalo en su propio workflow.</p>}
        {disabledReason && editable && <p className="rounded-md bg-amber-500/10 px-2 py-1 text-amber-200">{disabledReason}</p>}
        <Field label="Nombre">
          <input className={input} value={f.name} disabled={dis} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </Field>
        <Field label="Descripción">
          <textarea className={clsx(input, 'resize-none')} rows={2} value={f.description} disabled={dis} onChange={(e) => setF({ ...f, description: e.target.value })} />
        </Field>
        {node.kind === 'agent' && (
          <Field label="Skill (librería de agentes)">
            <select className={input} value={f.skill} disabled={dis} onChange={(e) => setF({ ...f, skill: e.target.value })}>
              {optionList(catalog?.skills.map((s: CatalogSkill) => ({ id: s.id, label: `${s.id} — ${s.agents.map((a) => a.displayName).join(', ')}` })), f.skill)}
            </select>
          </Field>
        )}
        {node.kind === 'system' && (
          <Field label="Conector">
            <select className={input} value={f.uses} disabled={dis} onChange={(e) => setF({ ...f, uses: e.target.value })}>
              {optionList(catalog?.connectors.map((c) => ({ id: c.id, label: c.id })), f.uses)}
            </select>
          </Field>
        )}
        {node.kind === 'gate' && (
          <Field label="Gate">
            <select className={input} value={f.gate} disabled={dis} onChange={(e) => setF({ ...f, gate: e.target.value })}>
              {optionList(catalog?.gates.map((g) => ({ id: g.id, label: g.id })), f.gate)}
            </select>
          </Field>
        )}
        {node.kind === 'condition' && (
          <Field label="Condición (JSONata, sin llaves)">
            <textarea className={clsx(input, 'resize-none font-mono')} rows={3} value={f.condition} disabled={dis} onChange={(e) => setF({ ...f, condition: e.target.value })} />
          </Field>
        )}
        <Field label="Ejecutar solo si (when, JSONata sin llaves; vacío = siempre)">
          <input className={clsx(input, 'font-mono')} value={f.when} disabled={dis} placeholder="p. ej. $count(nodes.analyze.output.plan.filesInvolved) > 1" onChange={(e) => setF({ ...f, when: e.target.value })} />
        </Field>
        <Field label="Trigger (cuándo arranca según sus dependencias)">
          <select className={input} value={f.trigger} disabled={dis} onChange={(e) => setF({ ...f, trigger: e.target.value as typeof f.trigger })}>
            {TRIGGERS.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
        {err && <p className="text-red-300">{err}</p>}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-3 py-2">
        <Button variant="ghost" disabled={!changed.length || busy} onClick={() => setF(init)}>
          Deshacer
        </Button>
        <Button variant="primary" disabled={!changed.length || dis} onClick={() => void apply()}>
          {busy && <Loader size={11} className="animate-spin" />} Guardar cambios ({changed.length})
        </Button>
      </div>
    </div>
  );
}

function optionList(opts: Array<{ id: string; label: string }> | undefined, current: string) {
  const list = opts ?? [];
  const all = current && !list.some((o) => o.id === current) ? [{ id: current, label: `${current} (no está en el catálogo)` }, ...list] : list;
  return all.map((o) => (
    <option key={o.id} value={o.id}>
      {o.label}
    </option>
  ));
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-[10.5px] font-medium text-fg-subtle">{label}</span>
      {children}
    </label>
  );
}

// ---------------------------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------------------------
export function PublishBar({
  view,
  blockedReason,
  onPublished,
}: {
  view: DraftView;
  blockedReason: string | null;
  onPublished: (r: { workflowId: string; version: number }) => void;
}) {
  const [step, setStep] = useState<'idle' | 'confirm'>('idle');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [outdated, setOutdated] = useState(false);
  const workflows = useNexus((s) => s.workflows);
  const head = view.head;
  const wfId = view.draft.workflowId;
  const latest = wfId ? workflows.find((w) => w.id === wfId)?.latestVersion : undefined;
  const next = latest ? latest + 1 : 1;
  const publish = async (force = false) => {
    if (!head) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await api.publishDraft(view.draft.id, { revision: head.revision, note: note || undefined, author: getAuthor() || undefined, force });
      setStep('idle');
      onPublished(r);
    } catch (e) {
      if (e instanceof ApiRequestError && e.code === 'BASE_OUTDATED') setOutdated(true);
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  if (view.draft.status !== 'open') {
    return (
      <Chip color={view.draft.status === 'published' ? '#22c55e' : '#64748b'}>
        {view.draft.status === 'published' ? `Publicado como v${view.draft.publishedVersion}` : 'Descartado'}
      </Chip>
    );
  }
  if (step === 'idle')
    return (
      <Button variant="primary" disabled={!!blockedReason} title={blockedReason ?? `Registrar ${wfId ?? 'el workflow'} v${next}`} onClick={() => setStep('confirm')}>
        <Upload size={12} /> Publicar v{next}
      </Button>
    );
  return (
    <div className="flex animate-fade-in items-center gap-2 rounded-lg border border-accent/40 bg-accent/10 py-1 pl-2.5 pr-1">
      <div className="flex flex-col text-[11px] leading-tight">
        <span className="font-semibold text-fg">
          ¿Publicar {wfId} v{next} (revisión {head?.revision})?
        </span>
        {view.pinnedTriggerVersion && <span className="text-amber-300">Los incidentes siguen fijados en v{view.pinnedTriggerVersion} (settings)</span>}
        {err && <span className="text-red-300">{err}</span>}
      </div>
      <input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="Nota (opcional)"
        maxLength={500}
        className="w-40 rounded-md border border-line bg-surface-1 px-2 py-1 text-[11.5px] text-fg outline-none"
      />
      {outdated ? (
        <Button variant="danger" disabled={busy} onClick={() => void publish(true)} title="Otra versión se publicó después de que empezaste este borrador">
          {busy && <Loader size={11} className="animate-spin" />}Publicar igual
        </Button>
      ) : (
        <Button variant="primary" disabled={busy} onClick={() => void publish(false)}>
          {busy && <Loader size={11} className="animate-spin" />}Publicar
        </Button>
      )}
      <Button variant="ghost" disabled={busy} onClick={() => (setStep('idle'), setErr(null), setOutdated(false))}>
        Cancelar
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// The builder run (the ARQUITECTO working, live)
// ---------------------------------------------------------------------------------------------
export function ArchitectRun({ runId }: { runId: string | null }) {
  const detail = useNexus((s) => (runId ? s.runDetails[runId] : undefined));
  useEffect(() => {
    if (runId) void ensureRun(runId);
  }, [runId]);
  if (!runId) return <Empty title="Sin ejecución del ARQUITECTO" hint="Aparece cuando generas o refinas con IA." />;
  if (!detail)
    return (
      <div className="flex h-full items-center justify-center text-fg-subtle">
        <Loader size={16} className="animate-spin" />
      </div>
    );
  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="flex shrink-0 items-center gap-2 text-[11.5px] text-fg-muted">
        <span>
          catálogo → ARQUITECTO → validación{detail.run.iteration > 1 ? ` · ${detail.run.iteration} intentos` : ''}
        </span>
        <Button variant="ghost" className="ml-auto" onClick={() => navigate(`/runs/${runId}`)}>
          <ExternalLink size={12} /> Abrir en Ejecuciones
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden rounded-lg border border-line">
        <WorkflowCanvas graph={detail.graph} nodes={detail.nodes} runIteration={detail.run.iteration} compact fitKey={runId} />
      </div>
    </div>
  );
}

