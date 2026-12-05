/**
 * Constructor de workflows (ADR-0008): build or modify a workflow by prompt with the ARQUITECTO, edit it by
 * hand (YAML or node form), review the graph, the diff and the validation, and publish it as a new version.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { ArrowLeft, Check, DraftingCompass, FileCode2, GitCompare, Loader, Network, PencilLine, Plus, Sparkles, Trash2, Workflow as WorkflowIcon } from 'lucide-react';
import type { DraftSummary, DraftView, NodeEditOp, WorkflowCatalog, WorkflowValidationReport } from '@nexus/contracts';
import { api } from '../../lib/api';
import { navigate } from '../../lib/router';
import { fmtAgo } from '../../lib/format';
import { useNexus } from '../../store/store';
import { AgentAvatar, Button, Chip, Empty, Tabs } from '../../components/ui';
import WorkflowCanvas from '../workflow/WorkflowCanvas';
import { openDefinition } from '../workflow/WorkflowView';
import { ArchitectRun, DiffView, NodePropsPanel, PromptPanel, PublishBar, ValidationList, YamlEditor, type YamlEditorHandle } from './parts';
import { errorText, getAuthor, issueCounts, lastYamlRevision, nodeFlags, ORIGIN_LABELS, REVISION_STATUS_META, setAuthor } from './util';

export default function BuilderView({ draftId }: { draftId: string | null }) {
  return draftId ? <DraftEditor key={draftId} draftId={draftId} /> : <BuilderHome />;
}

function useArchitectOnline() {
  return useNexus((s) => {
    const a = s.agents.architect;
    return !!a && (a.status === 'online' || a.status === 'busy');
  });
}

// =============================================================================================
// Home: new workflow by prompt, modify an existing one, open drafts
// =============================================================================================
function BuilderHome() {
  const workflows = useNexus((s) => s.workflows);
  const liveDrafts = useNexus((s) => s.drafts);
  const online = useArchitectOnline();
  const [drafts, setDrafts] = useState<DraftSummary[] | null>(null);
  const [prompt, setPrompt] = useState('');
  const [yamlMode, setYamlMode] = useState(false);
  const [yaml, setYaml] = useState('');
  const [author, setAuthorState] = useState(getAuthor);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const draftSeq = Object.values(liveDrafts).reduce((m, d) => Math.max(m, d.seq), 0);

  useEffect(() => {
    api
      .listDrafts()
      .then(setDrafts)
      .catch((e) => setErr(errorText(e)));
  }, [draftSeq]);

  const create = async (key: string, body: Parameters<typeof api.createDraft>[0]) => {
    setBusy(key);
    setErr(null);
    try {
      const r = await api.createDraft({ ...body, author: getAuthor() || undefined });
      navigate(`/constructor/${r.draft.draft.id}`);
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const editable = workflows.filter((w) => !w.internal);
  const open = (drafts ?? []).filter((d) => d.status === 'open');
  const closed = (drafts ?? []).filter((d) => d.status !== 'open').slice(0, 12);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-5 p-6">
        <div className="flex items-start gap-3">
          <AgentAvatar id="architect" size={40} pulse={online} />
          <div className="min-w-0 flex-1">
            <h1 className="text-[18px] font-semibold text-fg">Constructor de workflows</h1>
            <p className="text-[12.5px] leading-snug text-fg-subtle">
              Describe un proceso y el ARQUITECTO lo arma con la librería de agentes, los conectores y los gates disponibles. NEXUS valida el YAML, puedes
              ajustarlo a mano y una persona decide cuándo publicarlo como nueva versión.
            </p>
          </div>
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <Chip color={online ? '#22c55e' : '#f59e0b'}>{online ? 'ARQUITECTO en línea' : 'ARQUITECTO fuera de línea'}</Chip>
            <input
              value={author}
              onChange={(e) => {
                setAuthorState(e.target.value);
                setAuthor(e.target.value);
              }}
              placeholder="Tu nombre (autoría)"
              maxLength={80}
              className="w-44 rounded-md border border-line bg-surface-1 px-2 py-1 text-[11.5px] text-fg outline-none focus:border-accent/60"
            />
          </div>
        </div>

        {err && <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[12px] text-red-200">{err}</div>}

        <section className="rounded-xl border border-line bg-surface-1 p-4">
          <div className="mb-2 flex items-center gap-2">
            <Plus size={14} className="text-accent" />
            <h2 className="text-[13.5px] font-semibold text-fg">Crear un workflow nuevo</h2>
            <button className="ml-auto text-[11.5px] text-fg-subtle underline hover:text-fg" onClick={() => setYamlMode(!yamlMode)}>
              {yamlMode ? 'Describirlo con un prompt' : 'o pegar un YAML'}
            </button>
          </div>
          {yamlMode ? (
            <>
              <textarea
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
                rows={8}
                spellCheck={false}
                placeholder={'id: mi-workflow\nversion: 1\nname: …\nnodes:\n  - id: …'}
                className="w-full resize-y rounded-lg border border-line bg-surface-0 px-3 py-2 font-mono text-[12px] text-fg outline-none focus:border-accent/60"
              />
              <div className="mt-2 flex justify-end">
                <Button variant="primary" disabled={!yaml.trim() || !!busy} onClick={() => void create('yaml', { mode: 'create', yaml })}>
                  {busy === 'yaml' ? <Loader size={12} className="animate-spin" /> : <FileCode2 size={12} />} Crear borrador
                </Button>
              </div>
            </>
          ) : (
            <>
              <textarea
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && prompt.trim()) void create('prompt', { mode: 'create', prompt });
                }}
                rows={3}
                maxLength={4000}
                placeholder="Ej.: «Cuando llegue un incidente recurrente, que BLUE lo analice con el historial del Brain, RED proponga el arreglo y VIOLET revise la seguridad antes de pedir aprobación»"
                className="w-full resize-none rounded-lg border border-line bg-surface-0 px-3 py-2 text-[12.5px] text-fg outline-none placeholder:text-fg-faint focus:border-accent/60"
              />
              <div className="mt-2 flex items-center justify-between">
                <span className="text-[11px] text-fg-faint">Solo usa capacidades que existen; lo que falte lo marca como «faltante» y no se puede publicar hasta que exista.</span>
                <Button variant="primary" disabled={!prompt.trim() || !!busy || !online} onClick={() => void create('prompt', { mode: 'create', prompt })}>
                  {busy === 'prompt' ? <Loader size={12} className="animate-spin" /> : <Sparkles size={12} />} Generar con IA
                </Button>
              </div>
            </>
          )}
        </section>

        <section>
          <h2 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
            <WorkflowIcon size={14} className="text-accent" /> Modificar un workflow publicado
          </h2>
          <div className="grid gap-2 sm:grid-cols-2">
            {editable.map((w) => (
              <div key={w.id} className="flex items-center gap-3 rounded-xl border border-line bg-surface-1 px-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13px] font-semibold text-fg">{w.name}</span>
                    <Chip mono color="#818cf8">
                      v{w.latestVersion}
                    </Chip>
                    {w.provenance && <Chip color={w.provenance.origin === 'seed' ? '#64748b' : '#14b8a6'}>{ORIGIN_LABELS[w.provenance.origin] ?? w.provenance.origin}</Chip>}
                  </div>
                  <div className="truncate text-[11.5px] text-fg-subtle" title={w.description}>
                    {w.description || w.id}
                  </div>
                </div>
                <Button variant="outline" disabled={!!busy} onClick={() => void create(w.id, { mode: 'modify', workflowId: w.id })}>
                  {busy === w.id ? <Loader size={12} className="animate-spin" /> : <PencilLine size={12} />} Modificar
                </Button>
              </div>
            ))}
          </div>
        </section>

        <section>
          <h2 className="mb-2 flex items-center gap-2 text-[13.5px] font-semibold text-fg">
            <DraftingCompass size={14} className="text-accent" /> Borradores
          </h2>
          {drafts === null ? (
            <Loader size={14} className="animate-spin text-fg-subtle" />
          ) : drafts.length === 0 ? (
            <p className="text-[12px] text-fg-subtle">Todavía no hay borradores.</p>
          ) : (
            <div className="space-y-1.5">
              {[...open, ...closed].map((d) => (
                <DraftRow key={d.id} d={d} headStatus={liveDrafts[d.id]?.headStatus} />
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function DraftRow({ d, headStatus }: { d: DraftSummary; headStatus?: string }) {
  const st = headStatus ? REVISION_STATUS_META[headStatus as keyof typeof REVISION_STATUS_META] : null;
  return (
    <button
      onClick={() => navigate(`/constructor/${d.id}`)}
      className={clsx('flex w-full items-center gap-3 rounded-lg border border-line bg-surface-1 px-3 py-2 text-left hover:border-line-strong', d.status !== 'open' && 'opacity-60')}
    >
      <span className="min-w-0 flex-1 truncate text-[12.5px] text-fg">{d.title}</span>
      {d.workflowId && (
        <Chip mono color="#818cf8">
          {d.workflowId}
          {d.baseVersion ? `@v${d.baseVersion}` : ''}
        </Chip>
      )}
      <Chip color="#64748b">rev {d.headRevision}</Chip>
      {d.status === 'open' ? st && <Chip color={st.color}>{st.label}</Chip> : <Chip color={d.status === 'published' ? '#22c55e' : '#475569'}>{d.status === 'published' ? `publicado v${d.publishedVersion}` : 'descartado'}</Chip>}
      <span className="w-20 shrink-0 text-right text-[10.5px] text-fg-subtle">{fmtAgo(d.updatedAt)}</span>
    </button>
  );
}

// =============================================================================================
// Draft editor
// =============================================================================================
type Tab = 'preview' | 'yaml' | 'diff' | 'run';

function DraftEditor({ draftId }: { draftId: string }) {
  const [view, setView] = useState<DraftView | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'error' | 'ok'; text: string; action?: { label: string; run: () => void } } | null>(null);
  const [tab, setTab] = useState<Tab>('preview');
  const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<WorkflowCatalog | null>(null);
  const [selectedNode, setSelectedNode] = useState<string | null>(null);
  const [buffer, setBuffer] = useState<string | null>(null);
  const [liveReport, setLiveReport] = useState<WorkflowValidationReport | null>(null);
  const [validating, setValidating] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const editorRef = useRef<YamlEditorHandle>(null);
  const online = useArchitectOnline();
  const seq = useNexus((s) => s.drafts[draftId]?.seq ?? 0);

  const reload = useCallback(async () => {
    try {
      setView(await api.getDraft(draftId));
      setLoadErr(null);
    } catch (e) {
      setLoadErr(errorText(e));
    }
  }, [draftId]);
  useEffect(() => {
    void reload();
  }, [reload, seq]);
  useEffect(() => {
    api
      .workflowCatalog()
      .then(setCatalog)
      .catch(() => undefined);
  }, []);

  const headStatus = view?.head?.status;
  // safety net when the live stream drops: poll while the ARQUITECTO works
  useEffect(() => {
    if (headStatus !== 'generating') return;
    const t = setInterval(() => void reload(), 3000);
    return () => clearInterval(t);
  }, [headStatus, reload]);
  // a finished generation brings the preview back to front
  const prevStatus = useRef(headStatus);
  useEffect(() => {
    if (prevStatus.current === 'generating' && headStatus && headStatus !== 'generating') setTab('preview');
    prevStatus.current = headStatus;
  }, [headStatus]);

  const lastRev = lastYamlRevision(view);
  const savedYaml = lastRev?.yaml ?? '';
  const dirty = buffer !== null && buffer !== savedYaml;
  const declaredMissing = useMemo(() => {
    const d = view ? [...view.revisions].reverse().find((r) => r.design)?.design : null;
    return (d?.missingCapabilities ?? []).map((m) => ({ kind: m.kind, id: m.id }));
  }, [view]);

  // a new saved revision replaces an untouched buffer
  useEffect(() => {
    setBuffer((b) => (b !== null && b === savedYaml ? null : b));
  }, [savedYaml]);

  // live validation while typing
  useEffect(() => {
    if (!dirty || buffer === null || !view) {
      setLiveReport(null);
      setValidating(false);
      return;
    }
    setValidating(true);
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .validateWorkflow({ yaml: buffer, mode: view.draft.mode, targetId: view.draft.mode === 'modify' ? view.draft.workflowId : null, declaredMissing })
        .then((r) => !cancelled && setLiveReport(r))
        .catch(() => undefined)
        .finally(() => !cancelled && setValidating(false));
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [buffer, dirty, view?.draft.id, declaredMissing]);

  if (loadErr && !view) return <Empty title="No se pudo abrir el borrador" hint={loadErr} className="h-full" />;
  if (!view)
    return (
      <div className="flex h-full items-center justify-center text-fg-subtle">
        <Loader size={18} className="animate-spin" />
      </div>
    );

  const open = view.draft.status === 'open';
  const generating = headStatus === 'generating';
  const report = dirty ? liveReport : (lastRev?.validation ?? null);
  const graph = report?.graph ?? (dirty ? (lastRev?.validation?.graph ?? null) : null);
  const flags = nodeFlags(report, dirty ? null : view.diff);
  const counts = issueCounts(report);
  const lastAiRun = [...view.revisions].reverse().find((r) => r.runId)?.runId ?? null;
  const selected = graph?.nodes.find((n) => n.id === selectedNode) ?? null;
  const editBlocked = !open ? 'El borrador está cerrado' : generating ? 'El ARQUITECTO está generando una revisión' : dirty ? 'Guarda o descarta los cambios del YAML primero' : null;

  const publishBlocked = !open
    ? 'El borrador está cerrado'
    : generating
      ? 'Espera a que el ARQUITECTO termine'
      : dirty
        ? 'Guarda los cambios del YAML antes de publicar'
        : !view.head?.yaml
          ? 'La última revisión no tiene YAML: refina el pedido o edita el YAML'
          : view.head.origin === 'base'
            ? 'Todavía no hay cambios que publicar'
            : !view.head.validation?.publishable
              ? `No se puede publicar: ${issueCounts(view.head.validation).errors} errores, ${issueCounts(view.head.validation).blockers} capacidades faltantes`
              : null;

  const submitPrompt = async (prompt: string): Promise<boolean> => {
    if (dirty && !window.confirm('Tienes cambios sin guardar en el YAML. ¿Descartarlos y pedirle el cambio al ARQUITECTO?')) return false;
    setBuffer(null);
    setBusy(true);
    setBanner(null);
    try {
      await api.promptDraft(draftId, prompt, getAuthor() || undefined);
      setTab('run');
      await reload();
      return true;
    } catch (e) {
      setBanner({ kind: 'error', text: errorText(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveYaml = async () => {
    if (buffer === null) return;
    setBusy(true);
    setBanner(null);
    try {
      await api.saveDraft(draftId, buffer, view.draft.headRevision, getAuthor() || undefined);
      setBuffer(null);
      await reload();
    } catch (e) {
      setBanner({ kind: 'error', text: errorText(e) });
    } finally {
      setBusy(false);
    }
  };

  const applyEdits = async (ops: NodeEditOp[]) => {
    await api.editDraft(draftId, view.draft.headRevision, ops, getAuthor() || undefined);
    await reload();
  };

  const tabs: Array<{ id: Tab; label: React.ReactNode; badge?: React.ReactNode }> = [
    { id: 'preview', label: <><Network size={12} /> Vista previa</> },
    { id: 'yaml', label: <><FileCode2 size={12} /> YAML{dirty ? ' •' : ''}</>, badge: counts.errors || counts.blockers ? counts.errors + counts.blockers : undefined },
    { id: 'diff', label: <><GitCompare size={12} /> Cambios</>, badge: view.diff ? `+${view.diff.stats.added} −${view.diff.stats.removed}` : undefined },
    { id: 'run', label: <><Sparkles size={12} /> Ejecución del ARQUITECTO</> },
  ];

  return (
    <div className="flex h-full flex-col">
      {/* header */}
      <div className="flex h-[58px] shrink-0 items-center gap-3 border-b border-line bg-surface-0/60 px-4">
        <Button variant="ghost" onClick={() => navigate('/constructor')} title="Volver al Constructor">
          <ArrowLeft size={13} />
        </Button>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-[14px] font-semibold text-fg">{view.draft.title}</span>
            <Chip color={view.draft.mode === 'create' ? '#22c55e' : '#38bdf8'}>{view.draft.mode === 'create' ? 'Nuevo' : 'Modificación'}</Chip>
            {view.draft.workflowId && (
              <Chip mono color="#818cf8">
                {view.draft.workflowId}
                {view.draft.baseVersion ? ` · base v${view.draft.baseVersion}` : ''}
              </Chip>
            )}
            {view.head && (
              <Chip color={REVISION_STATUS_META[view.head.status].color}>
                {generating && <Loader size={9} className="animate-spin" />}
                rev {view.head.revision} · {REVISION_STATUS_META[view.head.status].label}
              </Chip>
            )}
          </div>
          <div className="mt-0.5 font-mono text-[10.5px] text-fg-subtle">
            {view.draft.id} · actualizado {fmtAgo(view.draft.updatedAt)}
          </div>
        </div>
        {open &&
          (confirmDiscard ? (
            <div className="flex items-center gap-1 rounded-lg border border-red-500/40 bg-red-500/10 py-0.5 pl-2 pr-0.5 text-[11.5px] text-red-200">
              ¿Descartar el borrador?
              <Button
                variant="danger"
                className="px-2 py-1"
                onClick={async () => {
                  setConfirmDiscard(false);
                  try {
                    await api.discardDraft(draftId);
                    await reload();
                  } catch (e) {
                    setBanner({ kind: 'error', text: errorText(e) });
                  }
                }}
              >
                Sí
              </Button>
              <Button variant="ghost" className="px-2 py-1" onClick={() => setConfirmDiscard(false)}>
                No
              </Button>
            </div>
          ) : (
            <Button variant="ghost" onClick={() => setConfirmDiscard(true)} title="Descartar el borrador">
              <Trash2 size={12} />
            </Button>
          ))}
        <PublishBar
          view={view}
          blockedReason={publishBlocked}
          onPublished={(r) => {
            setBanner({ kind: 'ok', text: `Publicado ${r.workflowId} v${r.version}.`, action: { label: 'Ver en Workflow', run: () => openDefinition(r.workflowId, r.version) } });
            void reload();
          }}
        />
      </div>

      {banner && (
        <div
          className={clsx(
            'flex shrink-0 items-center gap-2 border-b px-4 py-2 text-[12px]',
            banner.kind === 'error' ? 'border-red-500/30 bg-red-500/10 text-red-200' : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200',
          )}
        >
          {banner.kind === 'ok' && <Check size={13} />}
          <span className="min-w-0 flex-1">{banner.text}</span>
          {banner.action && (
            <Button variant="outline" onClick={banner.action.run}>
              {banner.action.label}
            </Button>
          )}
          <button className="text-[11px] opacity-70 hover:opacity-100" onClick={() => setBanner(null)}>
            Cerrar
          </button>
        </div>
      )}

      <div className="flex min-h-0 flex-1">
        <aside className="w-[360px] shrink-0 border-r border-line bg-surface-0/40">
          <PromptPanel view={view} onSubmit={submitPrompt} busy={busy} architectOnline={online} />
        </aside>

        <main className="flex min-w-0 flex-1 flex-col">
          <Tabs tabs={tabs} value={tab} onChange={setTab} />
          <div className="relative min-h-0 flex-1">
            {tab === 'preview' && (
              <div className="flex h-full flex-col">
                <div className="relative min-h-0 flex-1">
                  {graph ? (
                    <WorkflowCanvas graph={graph} nodes={null} flags={flags} selectedNodeId={selectedNode} onSelectNode={setSelectedNode} fitKey={`${draftId}:${lastRev?.revision ?? 0}`} />
                  ) : generating ? (
                    <Empty title="El ARQUITECTO está diseñando el workflow…" hint="Mira la pestaña «Ejecución del ARQUITECTO» para verlo en vivo." className="h-full" />
                  ) : (
                    <Empty title="Sin grafo para mostrar" hint={lastRev ? 'El YAML no compila: revisa la pestaña YAML.' : 'Escribe un pedido o pega un YAML.'} className="h-full" />
                  )}
                  {graph && Object.keys(flags).length > 0 && <FlagLegend />}
                </div>
                {report && report.issues.length > 0 && (
                  <div className="max-h-[32%] shrink-0 overflow-hidden border-t border-line bg-surface-0/50">
                    <ValidationList
                      report={report}
                      pending={validating}
                      onJump={(line) => {
                        setTab('yaml');
                        setTimeout(() => editorRef.current?.jumpTo(line), 50);
                      }}
                    />
                  </div>
                )}
              </div>
            )}
            {tab === 'yaml' && (
              <div className="flex h-full min-h-0 gap-3 p-3">
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="min-h-0 flex-1">
                    <YamlEditor
                      ref={editorRef}
                      value={buffer ?? savedYaml}
                      onChange={(v) => setBuffer(v)}
                      issues={report?.issues ?? []}
                      readOnly={!open || generating}
                    />
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="text-[11px] text-fg-subtle">
                      {dirty ? 'Cambios sin guardar · se validan mientras escribes' : lastRev ? `Revisión ${lastRev.revision} (${ORIGIN_LABELS[lastRev.origin]})` : 'Sin YAML'}
                    </span>
                    <span className="flex-1" />
                    <Button variant="ghost" disabled={!dirty || busy} onClick={() => setBuffer(null)}>
                      Descartar cambios
                    </Button>
                    <Button variant="primary" disabled={!dirty || busy || !open || generating} onClick={() => void saveYaml()}>
                      {busy ? <Loader size={12} className="animate-spin" /> : <PencilLine size={12} />} Guardar como revisión
                    </Button>
                  </div>
                </div>
                <div className="flex w-[340px] shrink-0 flex-col overflow-hidden rounded-lg border border-line bg-surface-0/50">
                  <ValidationList report={report} pending={validating} onJump={(line) => editorRef.current?.jumpTo(line)} />
                </div>
              </div>
            )}
            {tab === 'diff' && (
              <div className="h-full p-3">
                {dirty && <p className="mb-2 text-[11px] text-amber-300">Muestra la última revisión guardada; tus cambios sin guardar no están incluidos.</p>}
                <DiffView diff={view.diff} emptyHint={view.draft.mode === 'modify' ? 'La revisión actual es igual a la versión publicada.' : 'Todavía no hay YAML.'} />
              </div>
            )}
            {tab === 'run' && (
              <div className="h-full p-3">
                <ArchitectRun runId={lastAiRun} />
              </div>
            )}
          </div>
        </main>

        {tab === 'preview' && selected && (
          <aside className="w-[330px] shrink-0 border-l border-line bg-surface-0/40">
            <NodePropsPanel node={selected} catalog={catalog} disabledReason={editBlocked} onApply={applyEdits} onClose={() => setSelectedNode(null)} />
          </aside>
        )}
      </div>
    </div>
  );
}

function FlagLegend() {
  const items: Array<[string, string, string]> = [
    ['nuevo', '#22c55e', 'agregado respecto de la versión publicada'],
    ['modificado', '#38bdf8', 'cambió respecto de la versión publicada'],
    ['faltante', '#f59e0b', 'usa una capacidad que todavía no existe'],
    ['error', '#ef4444', 'tiene errores de validación'],
  ];
  return (
    <div className="absolute bottom-3 left-3 z-10 flex gap-2 rounded-lg border border-line bg-surface-1/90 px-2.5 py-1.5 text-[10.5px] backdrop-blur">
      {items.map(([label, color, title]) => (
        <span key={label} className="flex items-center gap-1 text-fg-muted" title={title}>
          <span className="h-2 w-2 rounded-full" style={{ background: color }} />
          {label}
        </span>
      ))}
    </div>
  );
}
