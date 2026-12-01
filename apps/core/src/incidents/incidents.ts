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
import type { CompiledWorkflow } from '../workflows/compiler.ts';
import type { Registry } from '../registry/registry.ts';
import type { ReplayLedger } from '../connectors/replay-ledger.ts';
import { safeEqual } from '../auth.ts';
import { analyzeReport, incidentTitle } from '../connectors/index.ts';
import { evaluateCondition } from '../engine/templates.ts';
import { HttpError, errorMessage, parseJson } from '../util.ts';

export const INCIDENT_EVENT = 'incident.created';

export interface IncidentServiceOptions {
  ingestToken: string;
  demoRepo?: string;
  /** Repos ("owner/name", case-insensitive) accepted in `source.repo`. Empty ⇒ no restriction. */
  allowedRepos?: string[];
  /** Used to pick a workflow version whose agents are online. */
  registry?: Pick<Registry, 'resolve'>;
  /** Requests replayed by NEXUS: their echo reports do not count as new occurrences. */
  replayLedger?: ReplayLedger;
}

export class IncidentService {
  private allowedRepos: Set<string>;

  constructor(
    private db: Db,
    private events: EventStore,
    private engine: Engine,
    private workflows: WorkflowStore,
    private settings: SettingsStore,
    private brain: BrainService,
    private opts: IncidentServiceOptions,
  ) {
    this.allowedRepos = new Set((opts.allowedRepos ?? []).map((r) => r.trim().toLowerCase()).filter(Boolean));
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
    const repo = report.source.repo?.trim();
    if (repo && this.allowedRepos.size && !this.allowedRepos.has(repo.toLowerCase())) {
      throw new HttpError(400, 'REPO_NOT_ALLOWED', `Repository "${repo}" is not monitored by NEXUS (allowed: ${[...this.allowedRepos].join(', ')})`);
    }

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
        if (this.opts.replayLedger?.consume(report.request)) {
          // NEXUS replayed this request itself (reproduce / verify): the app's new report is an echo.
          this.events.emit('log', v.runId, {
            level: 'debug',
            source: 'ingest',
            message: `Eco de replay: ${report.request?.method ?? ''} ${report.request?.path ?? ''} reportado de nuevo por la app; no cuenta como nueva ocurrencia de ${v.id}`,
          });
          return { incidentId: v.id, runId: v.runId, deduplicated: true };
        }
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

  /**
   * Starts, for every workflow triggered by incidents, the pinned `settings.triggerVersions[id]` or else the
   * highest version whose agents (subworkflows included) are all online.
   */
  private async autoTrigger(incident: IncidentView): Promise<string | null> {
    const settings = this.settings.get();
    if (!settings.autoTrigger) return null;
    let first: string | null = null;
    const chaos = settings.chaosNextIncident;
    for (const latest of this.workflows.latest()) {
      const pinned = settings.triggerVersions?.[latest.def.id];
      const pinnedWf = pinned ? this.workflows.get(latest.def.id, pinned) : undefined;
      const pick = pinnedWf ? { wf: pinnedWf, note: null } : this.pickVersion(latest);
      const wf = pick.wf;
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
      if (pick.note) this.events.emit('log', run.rootId, { level: 'warn', source: 'ingest', message: pick.note });
      first ??= run.id;
    }
    if (first && chaos) this.settings.update({ chaosNextIncident: false });
    return first;
  }

  /** Distinct skills (pinned agent noted) of agent nodes of `wf` and, recursively, of its subworkflows. */
  private requiredSkills(wf: CompiledWorkflow, seen = new Set<string>()): Array<{ skill: string; agent: string | null }> {
    const key = `${wf.def.id}@${wf.def.version}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const out: Array<{ skill: string; agent: string | null }> = [];
    for (const n of wf.nodes.values()) {
      if (n.kind === 'agent') out.push({ skill: n.skill, agent: n.agent ?? null });
      else if (n.kind === 'subworkflow') {
        const sub = this.workflows.get(n.workflow, n.version);
        if (sub) out.push(...this.requiredSkills(sub, seen));
      }
    }
    return out;
  }

  /** Skills of `wf` without an online provider right now. */
  private missingSkills(wf: CompiledWorkflow): string[] {
    const registry = this.opts.registry;
    if (!registry) return [];
    const missing = this.requiredSkills(wf)
      .filter((r) => !registry.resolve(r.skill, r.agent))
      .map((r) => (r.agent ? `${r.skill} (${r.agent})` : r.skill));
    return [...new Set(missing)];
  }

  /**
   * Highest incident-triggered version whose required skills all have an online agent. Falls back to the
   * latest when none qualifies (its nodes then wait for agents). `note` explains a non-latest choice.
   */
  private pickVersion(latest: CompiledWorkflow): { wf: CompiledWorkflow; note: string | null } {
    if (latest.def.trigger?.event !== INCIDENT_EVENT) return { wf: latest, note: null };
    const missingLatest = this.missingSkills(latest);
    if (!missingLatest.length) return { wf: latest, note: null };
    const id = latest.def.id;
    for (const v of this.workflows.versions(id)) {
      if (v >= latest.def.version) continue;
      const wf = this.workflows.get(id, v);
      if (!wf || wf.def.trigger?.event !== INCIDENT_EVENT || this.missingSkills(wf).length) continue;
      return {
        wf,
        note: `${id}@${latest.def.version} needs ${missingLatest.join(', ')} but no online agent provides it: started ${id}@${v} instead`,
      };
    }
    return {
      wf: latest,
      note: `No version of ${id} has all its agents online (missing: ${missingLatest.join(', ')}); started ${id}@${latest.def.version}, its nodes will wait for agents`,
    };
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
