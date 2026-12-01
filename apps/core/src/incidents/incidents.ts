/**
 * Incident ingestion (monitored app → NEXUS): ingest-token auth, IncidentReportSchema validation,
 * signature dedup while a run is active, auto-trigger of workflows with trigger.event = incident.created.
 */
import { newId, IncidentReportSchema, type BrainService, type IncidentView, type IngestResponse, type RunSummary } from '@nexus/contracts';
import type { Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { Engine } from '../engine/engine.ts';
import type { WorkflowStore } from '../workflows/store.ts';
import type { SettingsStore } from '../settings.ts';
import { safeEqual } from '../auth.ts';
import { analyzeReport, incidentTitle } from '../connectors/index.ts';
import { evaluateCondition } from '../engine/templates.ts';
import { HttpError, errorMessage, parseJson } from '../util.ts';

export const INCIDENT_EVENT = 'incident.created';

export class IncidentService {
  constructor(
    private db: Db,
    private events: EventStore,
    private engine: Engine,
    private workflows: WorkflowStore,
    private settings: SettingsStore,
    private brain: BrainService,
    private opts: { ingestToken: string; demoRepo?: string },
  ) {
    engine.onRunFinished((run) => this.onRunFinished(run));
    // Runs interrupted by a core restart were marked failed by the engine: close their incidents too.
    for (const v of this.list(1000)) {
      if (v.status === 'processing' && !this.runActive(v.runId)) {
        v.status = 'unresolved';
        v.updatedAt = new Date().toISOString();
        this.save(v);
      }
    }
  }

  checkToken(header: string | string[] | undefined) {
    const t = Array.isArray(header) ? header[0] : header;
    if (!this.opts.ingestToken || !t || !safeEqual(t, this.opts.ingestToken)) {
      throw new HttpError(401, 'UNAUTHORIZED', 'Invalid or missing x-nexus-ingest-token');
    }
  }

  list(limit = 200): IncidentView[] {
    return (this.db.prepare(`SELECT view FROM incidents ORDER BY created_at DESC LIMIT ?`).all(limit) as Array<{ view: string }>).map(
      (r) => parseJson<IncidentView>(r.view, null as never),
    );
  }

  get(id: string): IncidentView | null {
    const r = this.db.prepare('SELECT view FROM incidents WHERE id = ?').get(id) as { view: string } | undefined;
    return r ? parseJson<IncidentView | null>(r.view, null) : null;
  }

  private save(v: IncidentView, clientId?: string | null) {
    this.db
      .prepare(
        `INSERT INTO incidents(id, client_id, signature, view, created_at, updated_at) VALUES (?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET view = excluded.view, updated_at = excluded.updated_at`,
      )
      .run(v.id, clientId ?? null, v.signature, JSON.stringify(v), v.createdAt, v.updatedAt);
  }

  private runActive(runId: string | null): boolean {
    if (!runId) return false;
    if (this.engine.getRuntime(runId)) return true;
    const r = this.db.prepare('SELECT status FROM runs WHERE id = ?').get(runId) as { status: string } | undefined;
    return r?.status === 'running' || r?.status === 'pending';
  }

  async ingest(body: unknown): Promise<IngestResponse> {
    const parsed = IncidentReportSchema.safeParse(body);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION', 'Invalid incident report', parsed.error.issues);
    const report = parsed.data;

    if (report.id) {
      const existing = this.db.prepare('SELECT view FROM incidents WHERE client_id = ?').get(report.id) as { view: string } | undefined;
      if (existing) {
        const v = parseJson<IncidentView>(existing.view, null as never);
        return { incidentId: v.id, runId: v.runId, deduplicated: true };
      }
    }

    const analysis = await analyzeReport(report, this.brain, {
      demoRepo: this.opts.demoRepo,
      log: (level, message) => this.events.emit('log', null, { level, source: 'ingest', message }),
    });

    // dedup: same signature while its run is still running
    const sameSig = this.db
      .prepare(`SELECT view FROM incidents WHERE signature = ? ORDER BY created_at DESC`)
      .all(analysis.signature) as Array<{ view: string }>;
    for (const row of sameSig) {
      const v = parseJson<IncidentView>(row.view, null as never);
      if (this.runActive(v.runId)) {
        v.occurrences += 1;
        v.updatedAt = new Date().toISOString();
        this.save(v);
        this.events.emit('incident.updated', v.runId, { incident: v });
        return { incidentId: v.id, runId: v.runId, deduplicated: true };
      }
    }

    const now = new Date().toISOString();
    const view: IncidentView = {
      id: newId('inc'),
      title: incidentTitle(report),
      signature: analysis.signature,
      component: analysis.components[0] ?? null,
      status: 'open',
      occurrences: 1,
      runId: null,
      report,
      createdAt: now,
      updatedAt: now,
    };
    this.save(view, report.id ?? null);
    this.events.emit('incident.created', null, { incident: view });

    const runId = await this.autoTrigger(view);
    if (runId) {
      view.runId = runId;
      view.status = 'processing';
      view.updatedAt = new Date().toISOString();
      this.save(view);
      this.events.emit('incident.updated', runId, { incident: view });
    }
    return { incidentId: view.id, runId, deduplicated: false };
  }

  /** Starts the latest version (or pinned `settings.triggerVersions[id]`) of every workflow triggered by incidents. */
  private async autoTrigger(incident: IncidentView): Promise<string | null> {
    const settings = this.settings.get();
    if (!settings.autoTrigger) return null;
    let first: string | null = null;
    const chaos = settings.chaosNextIncident;
    for (const latest of this.workflows.latest()) {
      const pinned = settings.triggerVersions?.[latest.def.id];
      const wf = (pinned && this.workflows.get(latest.def.id, pinned)) || latest;
      if (wf.def.trigger?.event !== INCIDENT_EVENT) continue;
      if (wf.def.trigger.filter) {
        try {
          const { result } = await evaluateCondition(wf.def.trigger.filter, { incident, inputs: { incident } });
          if (!result) continue;
        } catch (e) {
          this.events.emit('log', null, { level: 'warn', source: 'ingest', message: `Trigger filter of ${wf.def.id} failed: ${errorMessage(e)}` });
          continue;
        }
      }
      const run = this.engine.startRun({
        workflowId: wf.def.id,
        version: wf.def.version,
        inputs: { incident },
        options: { chaos, maxIterations: settings.maxIterations },
        title: incident.title,
        trigger: { kind: 'event', event: INCIDENT_EVENT, incidentId: incident.id },
        incidentId: incident.id,
      });
      first ??= run.id;
    }
    if (first && chaos) this.settings.update({ chaosNextIncident: false });
    return first;
  }

  private onRunFinished(run: RunSummary) {
    if (run.parentRunId) return;
    const rows = this.db.prepare(`SELECT view FROM incidents WHERE json_extract(view, '$.runId') = ?`).all(run.id) as Array<{ view: string }>;
    for (const row of rows) {
      const v = parseJson<IncidentView>(row.view, null as never);
      v.status = run.outcome === 'resolved' ? 'resolved' : 'unresolved';
      v.updatedAt = new Date().toISOString();
      this.save(v);
      this.events.emit('incident.updated', run.id, { incident: v });
    }
  }
}
