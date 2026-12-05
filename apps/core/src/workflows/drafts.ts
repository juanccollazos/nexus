/**
 * Workflow drafts (ADR-0008): a draft is a sequence of revisions of ONE workflow YAML.
 *   revision 0 (base)   → the published version a "modify" draft starts from;
 *   revision n (ai)     → produced by a run of the builder workflow (ARQUITECTO + validation loop);
 *   revision n (manual) → YAML edited by hand (text or node edit operations).
 * Publishing a revision registers it as `id@<next version>` with its provenance; a person always decides.
 *
 * Concurrency: one generating revision at a time per draft (409), manual saves carry `baseRevision`
 * (optimistic concurrency, 409 when stale), and publishing a modify draft whose base is no longer the latest
 * version needs `force` (409 BASE_OUTDATED).
 */
import {
  BUILDER_LIMITS,
  BUILDER_WORKFLOW_ID,
  RESERVED_WORKFLOW_IDS,
  WORKFLOW_DESIGN_SKILL,
  WorkflowDesignOutputSchema,
  newId,
  type CreateDraftRequest,
  type DraftMode,
  type DraftRevision,
  type DraftStatus,
  type DraftSummary,
  type DraftView,
  type MissingCapability,
  type NodeEditOp,
  type RevisionOrigin,
  type RevisionStatus,
  type RunSummary,
  type WorkflowDesignOutput,
  type WorkflowDiff,
  type WorkflowOrigin,
  type WorkflowProvenance,
  type WorkflowValidationReport,
} from '@nexus/contracts';
import { tx, type Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { Engine } from '../engine/engine.ts';
import type { RunRt } from '../engine/types.ts';
import type { SettingsStore } from '../settings.ts';
import { stripFences } from '../connectors/builder.ts';
import { errorMessage, HttpError, parseJson, sha256 } from '../util.ts';
import { WorkflowValidationError } from './compiler.ts';
import { platformValidationContext, type CatalogDeps } from './catalog.ts';
import { workflowDiff } from './diff.ts';
import { validateWorkflowYaml } from './validate.ts';
import { applyNodeEdits, setVersion } from './yaml-edit.ts';

export interface DraftDeps extends CatalogDeps {
  db: Db;
  events: EventStore;
  engine: Engine;
  settings: SettingsStore;
}

interface DraftRow {
  id: string;
  mode: DraftMode;
  workflow_id: string | null;
  base_version: number | null;
  status: DraftStatus;
  head_revision: number;
  published_version: number | null;
  author: string | null;
  title: string;
  created_at: string;
  updated_at: string;
}

interface RevisionRow {
  draft_id: string;
  revision: number;
  origin: RevisionOrigin;
  status: RevisionStatus;
  prompt: string | null;
  yaml: string | null;
  hash: string | null;
  design: string | null;
  validation: string | null;
  run_id: string | null;
  error: string | null;
  author: string | null;
  created_at: string;
  updated_at: string;
}

const INTERRUPTED = 'Interrumpido por reinicio de NEXUS core';
/** Revisions per draft: past this, start a new draft (keeps views and history bounded). */
const MAX_REVISIONS = 50;

export class DraftService {
  constructor(private d: DraftDeps) {
    d.engine.onRunFinished((summary, rt) => this.onRunFinished(summary, rt));
  }

  // ------------------------------------------------------------------------------------------
  // Reads
  // ------------------------------------------------------------------------------------------

  list(status?: DraftStatus): DraftSummary[] {
    const rows = (status
      ? this.d.db.prepare('SELECT * FROM workflow_drafts WHERE status = ? ORDER BY updated_at DESC').all(status)
      : this.d.db.prepare('SELECT * FROM workflow_drafts ORDER BY updated_at DESC').all()) as unknown as DraftRow[];
    return rows.map(toSummary);
  }

  view(id: string): DraftView {
    const draft = this.mustDraft(id);
    const revisions = this.revisions(id);
    const head = revisions[revisions.length - 1] ?? null;
    const baseYaml = draft.mode === 'modify' && draft.workflow_id && draft.base_version ? this.d.workflows.yamlOf(draft.workflow_id, draft.base_version) : null;
    const lastYaml = [...revisions].reverse().find((r) => r.yaml !== null)?.yaml ?? null;
    const pinned = draft.workflow_id ? (this.d.settings.get().triggerVersions?.[draft.workflow_id] ?? null) : null;
    return {
      draft: toSummary(draft),
      revisions,
      head,
      baseYaml,
      diff: lastYaml !== null ? workflowDiff(baseYaml ?? '', lastYaml) : null,
      pinnedTriggerVersion: pinned,
    };
  }

  revision(id: string, rev: number): DraftRevision {
    this.mustDraft(id);
    const row = this.d.db.prepare('SELECT * FROM workflow_draft_revisions WHERE draft_id = ? AND revision = ?').get(id, rev) as RevisionRow | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', `El borrador ${id} no tiene la revisión ${rev}`);
    return toRevision(row);
  }

  diff(id: string, from: 'base' | number, to?: number): WorkflowDiff {
    const draft = this.mustDraft(id);
    const fromYaml =
      from === 'base'
        ? draft.mode === 'modify' && draft.workflow_id && draft.base_version
          ? (this.d.workflows.yamlOf(draft.workflow_id, draft.base_version) ?? '')
          : ''
        : (this.revision(id, from).yaml ?? '');
    const toYaml = to === undefined ? ([...this.revisions(id)].reverse().find((r) => r.yaml !== null)?.yaml ?? '') : (this.revision(id, to).yaml ?? '');
    return workflowDiff(fromYaml, toYaml);
  }

  /** Validation against the live platform (manual editing: hazards are warnings). */
  validate(yaml: string, opts: { mode?: DraftMode | null; targetId?: string | null; declaredMissing?: Array<Pick<MissingCapability, 'kind' | 'id'>>; strict?: boolean } = {}) {
    return validateWorkflowYaml(yaml, platformValidationContext(this.d), opts);
  }

  // ------------------------------------------------------------------------------------------
  // Writes
  // ------------------------------------------------------------------------------------------

  create(req: CreateDraftRequest): { draft: DraftView; runId: string | null } {
    const now = new Date().toISOString();
    const id = newId('wfd');
    const author = req.author?.trim() || null;
    if (req.mode === 'modify') {
      if (!req.workflowId) throw new HttpError(400, 'VALIDATION', 'Para modificar indica workflowId');
      if (RESERVED_WORKFLOW_IDS.includes(req.workflowId)) throw new HttpError(403, 'RESERVED_WORKFLOW', `"${req.workflowId}" es interno de NEXUS`);
      const cw = this.d.workflows.get(req.workflowId, req.baseVersion);
      if (!cw) throw new HttpError(404, 'NOT_FOUND', `Workflow ${req.workflowId}${req.baseVersion ? `@${req.baseVersion}` : ''} no encontrado`);
      const baseYaml = this.d.workflows.yamlOf(cw.def.id, cw.def.version);
      if (baseYaml === null) throw new HttpError(404, 'NOT_FOUND', `Sin YAML para ${cw.def.id}@${cw.def.version}`);
      const report = this.validate(baseYaml, { mode: 'modify', targetId: cw.def.id });
      tx(this.d.db, () => {
        this.d.db
          .prepare(
            'INSERT INTO workflow_drafts(id, mode, workflow_id, base_version, status, head_revision, published_version, author, title, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(id, 'modify', cw.def.id, cw.def.version, 'open', 0, null, author, `Modificar ${cw.def.name}`, now, now);
        this.insertRevision({ draftId: id, revision: 0, origin: 'base', status: report.ok ? 'ready' : 'invalid', prompt: null, yaml: baseYaml, design: null, validation: report, runId: null, error: null, author: null });
      });
    } else {
      if (!req.prompt?.trim() && !req.yaml?.trim()) throw new HttpError(400, 'VALIDATION', 'Para crear un workflow escribe un pedido (prompt) o pega un YAML');
      if (req.yaml && Buffer.byteLength(req.yaml, 'utf8') > BUILDER_LIMITS.maxYamlBytes) {
        throw new HttpError(413, 'YAML_TOO_LARGE', `El YAML supera ${BUILDER_LIMITS.maxYamlBytes / 1024} KB`);
      }
      this.d.db
        .prepare(
          'INSERT INTO workflow_drafts(id, mode, workflow_id, base_version, status, head_revision, published_version, author, title, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(id, 'create', null, null, 'open', 0, null, author, 'Nuevo workflow', now, now);
      try {
        if (req.yaml?.trim()) this.saveManual(id, req.yaml, 0, author, { allowEmptyHead: true });
      } catch (e) {
        this.deleteDraft(id);
        throw e;
      }
    }
    let runId: string | null = null;
    if (req.prompt?.trim()) {
      try {
        runId = this.prompt(id, req.prompt, author).runId;
      } catch (e) {
        // the client never got this draft's id: do not leave an orphan draft behind
        this.deleteDraft(id);
        throw e;
      }
    } else this.emitDraft(id);
    return { draft: this.view(id), runId };
  }

  private deleteDraft(id: string) {
    tx(this.d.db, () => {
      this.d.db.prepare('DELETE FROM workflow_draft_revisions WHERE draft_id = ?').run(id);
      this.d.db.prepare('DELETE FROM workflow_drafts WHERE id = ?').run(id);
    });
  }

  /** Asks the Arquitecto for a new revision (starts a run of the builder workflow). */
  prompt(id: string, prompt: string, author?: string | null): { revision: DraftRevision; runId: string } {
    const draft = this.mustOpen(id);
    const text = prompt.trim();
    if (!text) throw new HttpError(400, 'VALIDATION', 'El pedido está vacío');
    if (text.length > BUILDER_LIMITS.maxPromptChars) throw new HttpError(400, 'VALIDATION', `El pedido supera ${BUILDER_LIMITS.maxPromptChars} caracteres`);
    if (!this.d.registry.resolve(WORKFLOW_DESIGN_SKILL)) {
      throw new HttpError(503, 'ARCHITECT_OFFLINE', 'El agente ARQUITECTO (skill workflow.design) no está en línea: inícialo con `pnpm dev` o edita el YAML a mano');
    }
    if (!this.d.workflows.get(BUILDER_WORKFLOW_ID)) {
      throw new HttpError(503, 'BUILDER_MISSING', `El workflow interno ${BUILDER_WORKFLOW_ID} no está cargado (workflows/workflow-builder.v1.yaml)`);
    }
    this.ensureNotGenerating(id);
    const revisions = this.revisions(id);
    ensureRoom(revisions.length);
    const currentYaml = [...revisions].reverse().find((r) => r.yaml !== null)?.yaml ?? null;
    const baseYaml = draft.mode === 'modify' && draft.workflow_id && draft.base_version ? this.d.workflows.yamlOf(draft.workflow_id, draft.base_version) : null;
    const history = revisions
      .filter((r) => r.origin !== 'base')
      .slice(-BUILDER_LIMITS.maxHistory)
      .map((r) => ({ prompt: r.prompt, summary: r.design?.summary ?? (r.origin === 'manual' ? 'Edición manual del YAML' : r.error), origin: r.origin }));
    const revision = draft.head_revision + (revisions.length ? 1 : draft.mode === 'create' ? 1 : 0);
    const inputs = {
      draftId: id,
      mode: draft.mode,
      prompt: text,
      history,
      baseYaml,
      currentYaml,
      targetId: draft.mode === 'modify' ? draft.workflow_id : null,
    };
    const run = this.d.engine.startRun({
      workflowId: BUILDER_WORKFLOW_ID,
      inputs,
      title: `Constructor: ${draft.title}`,
      trigger: { kind: 'manual' },
    });
    // synchronous with startRun: the run cannot finish before its revision exists (connectors are async)
    try {
      tx(this.d.db, () => {
        this.insertRevision({ draftId: id, revision, origin: 'ai', status: 'generating', prompt: text, yaml: null, design: null, validation: null, runId: run.id, error: null, author: author ?? null });
        this.touch(id, { head_revision: revision });
      });
    } catch (e) {
      this.d.engine.cancelRun(run.id, 'No se pudo registrar la revisión del borrador');
      throw e;
    }
    this.emitDraft(id);
    return { revision: this.revision(id, revision), runId: run.id };
  }

  /** Stores a YAML edited by hand as a new revision. `baseRevision` must be the current head (409 otherwise). */
  saveManual(id: string, yaml: string, baseRevision: number, author?: string | null, o: { allowEmptyHead?: boolean } = {}): DraftRevision {
    const draft = this.mustOpen(id);
    this.ensureNotGenerating(id);
    const revisions = this.revisions(id);
    if (!(o.allowEmptyHead && revisions.length === 0) && baseRevision !== draft.head_revision) {
      throw new HttpError(409, 'STALE_REVISION', `El borrador cambió: la revisión actual es ${draft.head_revision} (editaste sobre la ${baseRevision}). Recarga antes de guardar`);
    }
    if (Buffer.byteLength(yaml, 'utf8') > BUILDER_LIMITS.maxYamlBytes) throw new HttpError(413, 'YAML_TOO_LARGE', `El YAML supera ${BUILDER_LIMITS.maxYamlBytes / 1024} KB`);
    ensureRoom(revisions.length);
    const declaredMissing = latestMissing(revisions);
    const report = this.validate(yaml, { mode: draft.mode, targetId: draft.mode === 'modify' ? draft.workflow_id : null, declaredMissing });
    const revision = revisions.length ? draft.head_revision + 1 : draft.mode === 'create' ? 1 : 0;
    tx(this.d.db, () => {
      this.insertRevision({ draftId: id, revision, origin: 'manual', status: report.ok ? 'ready' : 'invalid', prompt: null, yaml, design: null, validation: report, runId: null, error: null, author: author ?? null });
      this.touch(id, { head_revision: revision, ...this.identity(draft, report) });
    });
    this.emitDraft(id);
    return this.revision(id, revision);
  }

  /** Applies form edits (Nova-style operations) to the head YAML and stores the result as a manual revision. */
  applyEdits(id: string, ops: NodeEditOp[], baseRevision: number, author?: string | null): DraftRevision {
    const draft = this.mustOpen(id);
    if (baseRevision !== draft.head_revision) {
      throw new HttpError(409, 'STALE_REVISION', `El borrador cambió: la revisión actual es ${draft.head_revision}. Recarga antes de editar`);
    }
    const headYaml = [...this.revisions(id)].reverse().find((r) => r.yaml !== null)?.yaml;
    if (!headYaml) throw new HttpError(409, 'NO_YAML', 'El borrador todavía no tiene un YAML que editar');
    return this.saveManual(id, applyNodeEdits(headYaml, ops), baseRevision, author);
  }

  publish(id: string, o: { revision: number; author?: string | null; note?: string | null; force?: boolean }): { workflowId: string; version: number; hash: string } {
    const draft = this.mustOpen(id);
    const revisions = this.revisions(id);
    const rev = revisions.find((r) => r.revision === o.revision);
    if (!rev) throw new HttpError(404, 'NOT_FOUND', `El borrador ${id} no tiene la revisión ${o.revision}`);
    if (rev.status === 'generating') throw new HttpError(409, 'GENERATING', 'Esa revisión todavía se está generando');
    if (!rev.yaml) throw new HttpError(422, 'NO_YAML', 'Esa revisión no tiene YAML');
    if (rev.origin === 'base') throw new HttpError(422, 'NOTHING_TO_PUBLISH', 'La revisión base ya está publicada');
    const declaredMissing = latestMissing(revisions.filter((r) => r.revision <= rev.revision));
    const report = this.validate(rev.yaml, { mode: draft.mode, targetId: draft.mode === 'modify' ? draft.workflow_id : null, declaredMissing });
    if (!report.publishable || !report.workflowId) {
      throw new HttpError(422, 'NOT_PUBLISHABLE', 'La revisión tiene errores o capacidades faltantes: no se puede publicar', report.issues.filter((i) => i.severity !== 'warning'));
    }
    if (draft.mode === 'modify' && draft.workflow_id) {
      const latest = this.d.workflows.get(draft.workflow_id)?.def.version ?? null;
      if (latest !== draft.base_version && !o.force) {
        throw new HttpError(409, 'BASE_OUTDATED', `${draft.workflow_id} ya va en la versión ${latest} (el borrador parte de la ${draft.base_version}). Publica con force para reemplazarla de todos modos`);
      }
    }
    const workflowId = report.workflowId;
    const version = this.d.workflows.nextVersion(workflowId);
    const yaml = setVersion(rev.yaml, version);
    const chain = revisions.filter((r) => r.origin !== 'base' && r.revision <= rev.revision);
    const provenance: WorkflowProvenance = {
      origin: originOf(chain),
      draftId: id,
      revision: rev.revision,
      prompts: chain.filter((r) => r.origin === 'ai' && r.prompt).map((r) => r.prompt!),
      author: o.author?.trim() || rev.author || draft.author,
      parentVersion: draft.mode === 'modify' ? draft.base_version : null,
      note: o.note?.trim() || null,
      publishedAt: new Date().toISOString(),
    };
    let cw;
    try {
      cw = this.d.workflows.registerNew(yaml, `draft:${id}#${rev.revision}`, provenance);
    } catch (e) {
      if (e instanceof WorkflowValidationError) throw new HttpError(422, 'NOT_PUBLISHABLE', `No se pudo registrar la versión: ${e.errors.join('; ')}`);
      throw e;
    }
    this.touch(id, { status: 'published', published_version: version, workflow_id: workflowId });
    const summary = this.d.workflows.summary(workflowId);
    if (summary) this.d.events.emit('workflow.published', null, { workflow: summary, version, provenance });
    this.d.events.emit('log', null, { level: 'info', source: 'builder', message: `Publicado ${workflowId}@${version} desde el borrador ${id} (revisión ${rev.revision}, ${provenance.origin})` });
    this.emitDraft(id);
    return { workflowId, version, hash: cw.hash };
  }

  discard(id: string): { ok: true } {
    this.mustOpen(id);
    for (const r of this.revisions(id)) if (r.status === 'generating' && r.runId) this.d.engine.cancelRun(r.runId, 'Borrador descartado');
    this.touch(id, { status: 'discarded' });
    this.emitDraft(id);
    return { ok: true };
  }

  /** On boot: revisions still "generating" lost their builder run (runs do not resume after a restart). */
  recover() {
    const rows = this.d.db.prepare("SELECT * FROM workflow_draft_revisions WHERE status = 'generating'").all() as unknown as RevisionRow[];
    for (const r of rows) {
      if (r.run_id && this.d.engine.getRuntime(r.run_id)) continue;
      this.d.db
        .prepare('UPDATE workflow_draft_revisions SET status = ?, error = ?, updated_at = ? WHERE draft_id = ? AND revision = ?')
        .run('failed', INTERRUPTED, new Date().toISOString(), r.draft_id, r.revision);
    }
  }

  // ------------------------------------------------------------------------------------------
  // Builder run → revision
  // ------------------------------------------------------------------------------------------

  private onRunFinished(summary: RunSummary, rt: RunRt) {
    if (rt.parent || rt.wf.def.id !== BUILDER_WORKFLOW_ID) return;
    const row = this.d.db.prepare('SELECT * FROM workflow_draft_revisions WHERE run_id = ?').get(summary.id) as RevisionRow | undefined;
    if (!row || row.status !== 'generating') return;
    try {
      this.storeRunResult(summary, rt, row);
    } catch (e) {
      // the engine swallows listener errors: never leave the revision "generating" (it would block the draft)
      this.d.db
        .prepare('UPDATE workflow_draft_revisions SET status = ?, error = ?, updated_at = ? WHERE draft_id = ? AND revision = ?')
        .run('failed', `No se pudo guardar el resultado del ARQUITECTO: ${errorMessage(e)}`, new Date().toISOString(), row.draft_id, row.revision);
      this.emitDraft(row.draft_id);
    }
  }

  private storeRunResult(summary: RunSummary, rt: RunRt, row: RevisionRow) {
    const draft = this.d.db.prepare('SELECT * FROM workflow_drafts WHERE id = ?').get(row.draft_id) as DraftRow | undefined;
    if (!draft) return;

    const designNode = rt.nodes.get('design');
    const rawDesign = designNode?.output ?? null;
    const parsedDesign = rawDesign ? WorkflowDesignOutputSchema.safeParse(rawDesign) : null;
    const design: WorkflowDesignOutput | null = parsedDesign?.success ? { ...parsedDesign.data, yaml: stripFences(parsedDesign.data.yaml) } : null;
    let status: RevisionStatus;
    let error: string | null = null;
    let report: WorkflowValidationReport | null = null;
    if (summary.status === 'cancelled') {
      status = 'failed';
      error = 'Generación cancelada';
    } else if (!design) {
      status = 'failed';
      error = designNode?.error ?? (rawDesign ? 'El Arquitecto devolvió una respuesta con formato inválido' : 'El Arquitecto no devolvió un YAML');
    } else {
      report = this.validate(design.yaml, {
        mode: draft.mode,
        targetId: draft.mode === 'modify' ? draft.workflow_id : null,
        declaredMissing: design.missingCapabilities,
      });
      status = report.ok ? 'ready' : 'invalid';
      if (!report.ok) {
        error =
          summary.outcome === 'exhausted'
            ? 'El Arquitecto no logró un YAML válido en los intentos disponibles: corrige los errores a mano o refina el pedido'
            : 'El YAML propuesto tiene errores';
      } else if (summary.outcome === 'exhausted') {
        // valid by hand-editing rules, but the builder loop (strict) never passed: say so instead of looking clean
        error = 'El Arquitecto agotó sus intentos sin resolver todos los avisos de riesgo (p. ej. nodos omitidos en cascada): revísalos antes de publicar';
      }
    }
    const now = new Date().toISOString();
    tx(this.d.db, () => {
      this.d.db
        .prepare('UPDATE workflow_draft_revisions SET status = ?, yaml = ?, hash = ?, design = ?, validation = ?, error = ?, updated_at = ? WHERE draft_id = ? AND revision = ?')
        .run(
          status,
          design?.yaml ?? null,
          design ? sha256(design.yaml) : null,
          design ? JSON.stringify(design) : null,
          report ? JSON.stringify(report) : null,
          error,
          now,
          row.draft_id,
          row.revision,
        );
      if (report) this.touch(row.draft_id, this.identity(draft, report));
      else this.touch(row.draft_id, {});
    });
    this.emitDraft(row.draft_id);
  }

  // ------------------------------------------------------------------------------------------
  // helpers
  // ------------------------------------------------------------------------------------------

  private revisions(id: string): DraftRevision[] {
    return (this.d.db.prepare('SELECT * FROM workflow_draft_revisions WHERE draft_id = ? ORDER BY revision').all(id) as unknown as RevisionRow[]).map(toRevision);
  }

  private mustDraft(id: string): DraftRow {
    const row = this.d.db.prepare('SELECT * FROM workflow_drafts WHERE id = ?').get(id) as DraftRow | undefined;
    if (!row) throw new HttpError(404, 'NOT_FOUND', `Borrador ${id} no encontrado`);
    return row;
  }

  private mustOpen(id: string): DraftRow {
    const row = this.mustDraft(id);
    if (row.status !== 'open') throw new HttpError(409, 'DRAFT_CLOSED', `El borrador ${id} está ${row.status === 'published' ? 'publicado' : 'descartado'}: crea uno nuevo para seguir cambiando el workflow`);
    return row;
  }

  private ensureNotGenerating(id: string) {
    const busy = this.d.db.prepare("SELECT revision FROM workflow_draft_revisions WHERE draft_id = ? AND status = 'generating'").get(id) as { revision: number } | undefined;
    if (busy) throw new HttpError(409, 'GENERATING', `El Arquitecto todavía está generando la revisión ${busy.revision}`);
  }

  /** Workflow id + title of a create draft follow its latest valid YAML. */
  private identity(draft: DraftRow, report: WorkflowValidationReport): Partial<DraftRow> {
    if (draft.mode !== 'create' || !report.workflowId) return {};
    return { workflow_id: report.workflowId, title: report.name ? `Nuevo: ${report.name}` : draft.title };
  }

  private touch(id: string, patch: Partial<DraftRow>) {
    const fields = Object.entries(patch).filter(([k]) => ['status', 'head_revision', 'published_version', 'workflow_id', 'title'].includes(k));
    const sets = [...fields.map(([k]) => `${k} = ?`), 'updated_at = ?'];
    const values = [...fields.map(([, v]) => v as string | number | null), new Date().toISOString()];
    this.d.db.prepare(`UPDATE workflow_drafts SET ${sets.join(', ')} WHERE id = ?`).run(...values, id);
  }

  private insertRevision(r: {
    draftId: string;
    revision: number;
    origin: RevisionOrigin;
    status: RevisionStatus;
    prompt: string | null;
    yaml: string | null;
    design: WorkflowDesignOutput | null;
    validation: WorkflowValidationReport | null;
    runId: string | null;
    error: string | null;
    author: string | null;
  }) {
    const now = new Date().toISOString();
    this.d.db
      .prepare(
        'INSERT INTO workflow_draft_revisions(draft_id, revision, origin, status, prompt, yaml, hash, design, validation, run_id, error, author, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        r.draftId,
        r.revision,
        r.origin,
        r.status,
        r.prompt,
        r.yaml,
        r.yaml ? sha256(r.yaml) : null,
        r.design ? JSON.stringify(r.design) : null,
        r.validation ? JSON.stringify(r.validation) : null,
        r.runId,
        r.error,
        r.author,
        now,
        now,
      );
  }

  private emitDraft(id: string) {
    const draft = this.mustDraft(id);
    const head = this.d.db.prepare('SELECT * FROM workflow_draft_revisions WHERE draft_id = ? ORDER BY revision DESC LIMIT 1').get(id) as RevisionRow | undefined;
    this.d.events.emit('workflow.draft.updated', null, {
      draft: toSummary(draft),
      revision: head
        ? { revision: head.revision, origin: head.origin, status: head.status, runId: head.run_id, error: head.error }
        : { revision: draft.head_revision, origin: 'manual', status: 'ready', runId: null, error: null },
    });
  }
}

function toSummary(r: DraftRow): DraftSummary {
  return {
    id: r.id,
    mode: r.mode,
    workflowId: r.workflow_id,
    baseVersion: r.base_version,
    status: r.status,
    headRevision: r.head_revision,
    publishedVersion: r.published_version,
    author: r.author,
    title: r.title,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function toRevision(r: RevisionRow): DraftRevision {
  return {
    draftId: r.draft_id,
    revision: r.revision,
    origin: r.origin,
    status: r.status,
    prompt: r.prompt,
    yaml: r.yaml,
    hash: r.hash,
    design: parseJson<WorkflowDesignOutput | null>(r.design, null),
    validation: parseJson<WorkflowValidationReport | null>(r.validation, null),
    runId: r.run_id,
    error: r.error,
    author: r.author,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Missing capabilities declared by the latest AI revision (manual edits keep its placeholders as blockers). */
function latestMissing(revisions: DraftRevision[]): MissingCapability[] {
  return [...revisions].reverse().find((r) => r.design)?.design?.missingCapabilities ?? [];
}

function ensureRoom(count: number) {
  if (count >= MAX_REVISIONS) throw new HttpError(409, 'TOO_MANY_REVISIONS', `El borrador ya tiene ${count} revisiones: publícalo o crea uno nuevo`);
}

function originOf(chain: DraftRevision[]): WorkflowOrigin {
  const kinds = new Set(chain.map((r) => r.origin));
  if (kinds.has('ai') && kinds.has('manual')) return 'mixed';
  if (kinds.has('ai')) return 'ai';
  return 'manual';
}
