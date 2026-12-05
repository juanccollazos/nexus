/**
 * Workflow builder end to end (ADR-0008): drafts → builder workflow run (catalog → ARQUITECTO → validate,
 * with the fix_validation loop) → revisions → manual edits → publish as a new version with provenance.
 * The ARQUITECTO is a FakeAgent with its real card; the LLM output is canned.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { DraftView, TaskDispatch, WorkflowDesignOutput, WorkflowSummary } from '@nexus/contracts';
import { openDb } from '../src/db.ts';
import { WorkflowStore } from '../src/workflows/store.ts';
import { FakeAgent, REPO_ROOT } from './helpers/fake-agent.ts';
import { MASTER, startNexus, type TestNexus } from './helpers/nexus.ts';

const AM_V2 = fs.readFileSync(path.join(REPO_ROOT, 'workflows/autonomous-maintenance.v2.yaml'), 'utf8');
const PILOT_PROMPT = 'Ejecuta la revisión de seguridad solo si el plan toca más de un archivo y limita la retroalimentación a 2 vueltas';

/** What a good ARQUITECTO answer to the pilot prompt looks like (minimal change of v2). */
const PILOT_YAML = AM_V2.replace(
  '    skill: security.review\n',
  "    skill: security.review\n    when: \"$count(nodes.analyze.output.plan.filesInvolved) > 1\"\n",
)
  .replace(
    "    dependsOn: [qa, scope_check, security]\n    condition: \"nodes.qa.output.verdict = 'pass' and nodes.scope_check.output.ok = true and nodes.security.output.verdict != 'fail'\"",
    "    dependsOn: [qa, scope_check, security]\n    trigger: none_failed_min_one_success\n    condition: \"nodes.qa.output.verdict = 'pass' and nodes.scope_check.output.ok = true and (nodes.security.status = 'skipped' or nodes.security.output.verdict != 'fail')\"",
  )
  .replace('    maxIterations: 3\n    feedback:\n      node: qa', '    maxIterations: 2\n    feedback:\n      node: qa');

const design = (yaml: string, extra: Partial<WorkflowDesignOutput> = {}): WorkflowDesignOutput => ({
  yaml,
  summary: 'Seguridad condicional y 2 vueltas de retroalimentación',
  changes: [{ kind: 'modify', target: 'security', description: 'when por cantidad de archivos' }],
  assumptions: ['"más de un archivo" = plan.filesInvolved'],
  missingCapabilities: [],
  questions: [],
  ...extra,
});

let t: TestNexus;
const agents: FakeAgent[] = [];
let architect: FakeAgent;
/** Canned ARQUITECTO answers, consumed in order. */
let answers: Array<(d: TaskDispatch) => WorkflowDesignOutput> = [];

async function api<T = unknown>(method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${t.url}${p}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const ct = res.headers.get('content-type') ?? '';
  return { status: res.status, body: (ct.includes('json') && text ? JSON.parse(text) : text) as T };
}

beforeAll(async () => {
  t = await startNexus();
  // the maintenance agents only need to be registered (their skills make the YAML valid); they are never dispatched
  for (const id of ['blue', 'red', 'yellow', 'green', 'violet']) {
    const a = await new FakeAgent({ id, masterSecret: MASTER, handlers: {} }).start();
    await a.register(t.url);
    agents.push(a);
  }
  architect = await new FakeAgent({
    id: 'architect',
    masterSecret: MASTER,
    handlers: {
      'workflow.design': (d) => {
        const next = answers.shift();
        if (!next) throw new Error('no canned answer');
        const out = next(d);
        return { output: out as unknown as Record<string, unknown>, summary: out.summary };
      },
    },
  }).start();
  await architect.register(t.url);
});
afterAll(async () => {
  await t.close();
  for (const a of [...agents, architect]) await a.stop();
});

describe('workflow builder', () => {
  it('lists the catalog without internal connectors nor the design skill', async () => {
    const { body } = await api<{ skills: Array<{ id: string }>; connectors: Array<{ id: string; description: string }>; gates: Array<{ id: string }>; workflows: Array<{ id: string }> }>(
      'GET',
      '/api/workflow-catalog',
    );
    expect(body.skills.map((s) => s.id)).toEqual(expect.arrayContaining(['incident.analyze', 'code.implement', 'qa.validate', 'security.review']));
    expect(body.skills.map((s) => s.id)).not.toContain('workflow.design');
    expect(body.connectors.map((c) => c.id)).not.toContain('workflow.validate');
    expect(body.connectors.find((c) => c.id === 'http.replay')!.description).toMatch(/Repite una petición/);
    expect(body.gates.map((g) => g.id)).toEqual(['merge.authorize']);
    expect(body.workflows.map((w) => w.id)).not.toContain('workflow-builder');
  });

  it('prompt → invalid YAML → validation feedback loop → valid revision → publish v3 (pilot)', async () => {
    answers = [
      // attempt 1: references a node that does not exist
      () => design(PILOT_YAML.replace('"$count(nodes.analyze.output.plan.filesInvolved) > 1"', '"$count(nodes.plan.output.files) > 1"')),
      // attempt 2: fixed
      () => design(PILOT_YAML),
    ];
    const created = await api<{ draft: DraftView; runId: string }>('POST', '/api/workflow-drafts', {
      mode: 'modify',
      workflowId: 'autonomous-maintenance',
      prompt: PILOT_PROMPT,
      author: 'dev',
    });
    expect(created.status).toBe(201);
    const { draft: dv, runId } = created.body;
    const draft = dv.draft;
    expect(dv.revisions.map((r) => [r.revision, r.origin, r.status])).toEqual([
      [0, 'base', 'ready'],
      [1, 'ai', 'generating'],
    ]);

    const summary = await t.waitRun(runId);
    expect(summary.workflowId).toBe('workflow-builder');
    expect(summary.outcome).toBe('resolved');
    expect(summary.iteration).toBe(2);

    const ds = architect.dispatches.filter((d) => d.run.runId === runId);
    expect(ds).toHaveLength(2);
    expect(ds[0]!.input).toMatchObject({ mode: 'modify', targetId: 'autonomous-maintenance', prompt: PILOT_PROMPT, iteration: 1, feedback: null });
    expect((ds[0]!.input.catalog as { skills: unknown[] }).skills.length).toBeGreaterThan(3);
    expect(ds[0]!.input.currentYaml).toBe(AM_V2);
    const fb = ds[1]!.input.feedback as { ok: boolean; issues: Array<{ code: string; message: string }> };
    expect(fb.ok).toBe(false);
    expect(fb.issues.map((i) => i.code)).toContain('GRAPH');
    expect(ds[1]!.input.previousYaml).toContain('nodes.plan.output.files');
    expect(ds[1]!.inbox.map((m) => m.type)).toContain('workflow.validation');

    const view = (await api<DraftView>('GET', `/api/workflow-drafts/${draft.id}`)).body;
    expect(view.head).toMatchObject({ revision: 1, origin: 'ai', status: 'ready', prompt: PILOT_PROMPT, runId });
    expect(view.head!.design!.assumptions).toHaveLength(1);
    expect(view.head!.validation!.publishable).toBe(true);
    expect(view.head!.validation!.graph!.nodes.length).toBeGreaterThan(5);
    expect(view.diff!.structural!.nodesChanged.map((c) => c.id).sort()).toEqual(['decide', 'security']);
    expect(view.diff!.structural!.loopsChanged).toEqual([{ id: 'qa_feedback', fields: ['maxIterations'] }]);

    const pub = await api<{ workflowId: string; version: number }>('POST', `/api/workflow-drafts/${draft.id}/publish`, { revision: 1, author: 'dev', note: 'piloto' });
    expect(pub.status).toBe(201);
    expect(pub.body).toMatchObject({ workflowId: 'autonomous-maintenance', version: 3 });

    const list = (await api<WorkflowSummary[]>('GET', '/api/workflows')).body;
    const am = list.find((w) => w.id === 'autonomous-maintenance')!;
    expect(am.latestVersion).toBe(3);
    expect(am.provenance).toMatchObject({ origin: 'ai', prompts: [PILOT_PROMPT], parentVersion: 2, author: 'dev', note: 'piloto', draftId: draft.id, revision: 1 });
    expect(list.find((w) => w.id === 'workflow-builder')!.internal).toBe(true);
    const yaml = (await api<string>('GET', '/api/workflows/autonomous-maintenance/yaml?version=3')).body;
    expect(yaml).toMatch(/^version: 3$/m);
    expect(yaml).toContain('# v2 = v1 + VIOLET'); // comments survive publishing
    expect(t.nx.workflows.get('autonomous-maintenance', 2)).toBeDefined(); // older versions stay (runs pin theirs)

    const again = await api<{ error: string }>('POST', `/api/workflow-drafts/${draft.id}/prompt`, { prompt: 'otro cambio' });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe('DRAFT_CLOSED');
    expect(t.nx.events.list({ types: ['workflow.published'] }).length).toBeGreaterThan(0);
  });

  it('manual edits: YAML text, node operations, optimistic concurrency; masked keys survive (release.mergeToken)', async () => {
    const created = await api<{ draft: DraftView; runId: string | null }>('POST', '/api/workflow-drafts', { mode: 'modify', workflowId: 'release' });
    expect(created.body.runId).toBeNull();
    const id = created.body.draft.draft.id;
    const base = created.body.draft.head!.yaml!;
    // the JSON definition masks mergeToken, the YAML text does not
    expect(base).toContain('{{ nodes.authorize.output.token }}');

    const saved = await api<{ revision: number; origin: string; status: string }>('PUT', `/api/workflow-drafts/${id}`, {
      yaml: base.replace('waitSec: 60', 'waitSec: 120'),
      baseRevision: 0,
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ revision: 1, origin: 'manual', status: 'ready' });

    const stale = await api<{ error: string }>('PUT', `/api/workflow-drafts/${id}`, { yaml: base, baseRevision: 0 });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toBe('STALE_REVISION');

    const edited = await api<{ revision: number; yaml: string }>('POST', `/api/workflow-drafts/${id}/edits`, {
      baseRevision: 1,
      ops: [{ op: 'set', nodeId: 'merge', field: 'timeoutSec', value: 450 }],
    });
    expect(edited.status).toBe(200);
    expect(edited.body.revision).toBe(2);
    expect(edited.body.yaml).toContain('timeoutSec: 450');

    const diff = (await api<{ structural: { nodesChanged: Array<{ id: string }> } }>('GET', `/api/workflow-drafts/${id}/diff?from=base`)).body;
    expect(diff.structural.nodesChanged.map((c) => c.id).sort()).toEqual(['authorize', 'merge']);

    const pub = await api<{ version: number }>('POST', `/api/workflow-drafts/${id}/publish`, { revision: 2 });
    expect(pub.status).toBe(201);
    expect(pub.body.version).toBe(2);
    const published = (await api<string>('GET', '/api/workflows/release/yaml?version=2')).body;
    expect(published).toContain('{{ nodes.authorize.output.token }}');
    expect(t.nx.workflows.provenanceOf('release', 2)).toMatchObject({ origin: 'manual', prompts: [], parentVersion: 1 });
  });

  it('BASE_OUTDATED when another draft published first (force to override)', async () => {
    const a = (await api<{ draft: DraftView }>('POST', '/api/workflow-drafts', { mode: 'modify', workflowId: 'release' })).body.draft;
    const b = (await api<{ draft: DraftView }>('POST', '/api/workflow-drafts', { mode: 'modify', workflowId: 'release' })).body.draft;
    for (const d of [a, b]) {
      const r = await api('PUT', `/api/workflow-drafts/${d.draft.id}`, { yaml: d.head!.yaml!.replace(/waitSec: \d+/, 'waitSec: 90'), baseRevision: 0 });
      expect(r.status).toBe(200);
    }
    expect((await api('POST', `/api/workflow-drafts/${a.draft.id}/publish`, { revision: 1 })).status).toBe(201);
    const late = await api<{ error: string }>('POST', `/api/workflow-drafts/${b.draft.id}/publish`, { revision: 1 });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe('BASE_OUTDATED');
    expect((await api('POST', `/api/workflow-drafts/${b.draft.id}/publish`, { revision: 1, force: true })).status).toBe(201);
  });

  it('missing capability → placeholder blocks publishing (422); invalid manual YAML is stored as invalid', async () => {
    const gateYaml = PILOT_YAML.replace(
      '  - id: release\n',
      `  - id: human_approval
    kind: gate
    name: Aprobación humana
    description: Pagos o migraciones requieren aprobación humana.
    gate: human.approval
    dependsOn: [decide]
    waitSec: 3600

  - id: release
`,
    );
    answers = [
      () =>
        design(gateYaml, {
          missingCapabilities: [
            { kind: 'gate', id: 'human.approval', description: 'Aprobación humana en la UI o Slack', suggestedAgent: null, placeholderNodeId: 'human_approval' },
          ],
        }),
    ];
    const created = (
      await api<{ draft: DraftView; runId: string }>('POST', '/api/workflow-drafts', {
        mode: 'modify',
        workflowId: 'autonomous-maintenance',
        prompt: 'Si el cambio toca pagos o migraciones, pide aprobación humana antes del merge',
      })
    ).body;
    await t.waitRun(created.runId);
    const draftId = created.draft.draft.id;
    const view = (await api<DraftView>('GET', `/api/workflow-drafts/${draftId}`)).body;
    expect(view.head!.status).toBe('ready');
    expect(view.head!.validation!.ok).toBe(true);
    expect(view.head!.validation!.publishable).toBe(false);
    expect(view.head!.validation!.issues.find((i) => i.severity === 'blocker')).toMatchObject({ code: 'MISSING_CAPABILITY', nodeId: 'human_approval' });
    const pub = await api<{ error: string }>('POST', `/api/workflow-drafts/${draftId}/publish`, { revision: 1 });
    expect(pub.status).toBe(422);
    expect(pub.body.error).toBe('NOT_PUBLISHABLE');

    // a manual save keeps the placeholder as a blocker (not an error) and a broken YAML is stored as "invalid"
    const broken = await api<{ status: string; validation: { ok: boolean } }>('PUT', `/api/workflow-drafts/${draftId}`, { yaml: 'id: autonomous-maintenance\nnodes: [', baseRevision: 1 });
    expect(broken.body.status).toBe('invalid');
    expect((await api('POST', `/api/workflow-drafts/${draftId}/discard`)).status).toBe(200);
  });

  it('create mode: a new workflow from a prompt is published as version 1', async () => {
    answers = [
      () =>
        design(
          `id: revision-de-seguridad
version: 1
name: Revisión de seguridad de un PR
description: VIOLET revisa el diff de un PR.
inputs:
  repo: "owner/name"
  prNumber: "número del PR"
  headSha: "SHA a revisar"
nodes:
  - id: security
    kind: agent
    name: Revisión de seguridad
    skill: security.review
    input:
      repo: "{{ inputs.repo }}"
      prNumber: "{{ inputs.prNumber }}"
      headSha: "{{ inputs.headSha }}"
outputs:
  verdict: "{{ nodes.security.output.verdict }}"
`,
          { summary: 'Workflow nuevo de revisión de seguridad', changes: [{ kind: 'add', target: 'security', description: 'nodo VIOLET' }] },
        ),
    ];
    const created = (await api<{ draft: DraftView; runId: string }>('POST', '/api/workflow-drafts', { mode: 'create', prompt: 'Quiero que VIOLET revise la seguridad de un PR' })).body;
    await t.waitRun(created.runId);
    const view = (await api<DraftView>('GET', `/api/workflow-drafts/${created.draft.draft.id}`)).body;
    expect(view.draft).toMatchObject({ mode: 'create', workflowId: 'revision-de-seguridad', title: 'Nuevo: Revisión de seguridad de un PR' });
    expect(view.head).toMatchObject({ revision: 1, status: 'ready' });
    expect(view.diff!.stats.removed).toBe(0);
    const pub = await api<{ workflowId: string; version: number }>('POST', `/api/workflow-drafts/${created.draft.draft.id}/publish`, { revision: 1 });
    expect(pub.body).toEqual(expect.objectContaining({ workflowId: 'revision-de-seguridad', version: 1 }));
    expect(t.nx.workflows.provenanceOf('revision-de-seguridad', 1)!.origin).toBe('ai');
  });

  it('rejects drafts on the internal builder workflow and validates without saving', async () => {
    expect((await api('POST', '/api/workflow-drafts', { mode: 'modify', workflowId: 'workflow-builder' })).status).toBe(403);
    const r = await api<{ ok: boolean; issues: Array<{ code: string }> }>('POST', '/api/workflows/validate', { yaml: 'id: x\nversion: 1\nname: x\nnodes: []\n' });
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(false);
    expect(r.body.issues[0]!.code).toBe('SCHEMA');
  });
});

describe('workflow builder without ARQUITECTO', () => {
  it('a prompt fails with 503 ARCHITECT_OFFLINE without leaving orphan drafts; manual drafts still work', async () => {
    const t2 = await startNexus();
    try {
      for (const body of [{ mode: 'modify', workflowId: 'release', prompt: 'cambia algo' }, { mode: 'create', prompt: 'un workflow nuevo' }]) {
        const res = await fetch(`${t2.url}/api/workflow-drafts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        expect(res.status).toBe(503);
        expect(((await res.json()) as { error: string }).error).toBe('ARCHITECT_OFFLINE');
      }
      expect(t2.nx.drafts.list()).toEqual([]);
      // hostile YAML: stored as an invalid revision, never a 500
      const bomb = 'a: &a [x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: [*b,*b,*b,*b,*b,*b,*b,*b,*b]\n';
      const v = await fetch(`${t2.url}/api/workflows/validate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ yaml: bomb }) });
      expect(v.status).toBe(200);
      // internal capabilities are not usable by authored workflows
      const internal = await fetch(`${t2.url}/api/workflows/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ yaml: 'id: x-wf\nversion: 1\nname: X\nnodes:\n  - { id: v, kind: system, name: V, uses: workflow.validate }\n' }),
      });
      expect(((await internal.json()) as { issues: Array<{ code: string }> }).issues.map((i) => i.code)).toContain('UNKNOWN_CONNECTOR');
      const manual = await fetch(`${t2.url}/api/workflow-drafts`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'modify', workflowId: 'release' }),
      });
      expect(manual.status).toBe(201);
    } finally {
      await t2.close();
    }
  });
});

describe('workflow store versions', () => {
  it('migrates a schema-v1 database (adds workflow_defs.provenance)', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-mig-')), 'nexus.db');
    const old = new DatabaseSync(file);
    old.exec(
      'CREATE TABLE workflow_defs (id TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL, yaml TEXT NOT NULL, definition TEXT NOT NULL, source TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (id, version));',
    );
    old.close();
    const db = openDb(file);
    const cols = (db.prepare('PRAGMA table_info(workflow_defs)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('provenance');
    expect((db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe('2');
    db.close();
  });

  it('registerNew never overwrites; seed files never replace a published version', () => {
    const db = openDb(':memory:');
    const store = new WorkflowStore(db);
    store.loadDir(path.join(REPO_ROOT, 'workflows'));
    expect(store.provenanceOf('release', 1)).toMatchObject({ origin: 'seed', note: 'workflows/release.v1.yaml' });
    const prov = { origin: 'ai' as const, draftId: 'wfd_x', revision: 1, prompts: ['p'], author: null, parentVersion: 1, note: null, publishedAt: new Date().toISOString() };
    const y2 = fs.readFileSync(path.join(REPO_ROOT, 'workflows/release.v1.yaml'), 'utf8').replace(/^version: 1$/m, 'version: 2');
    expect(store.nextVersion('release')).toBe(2);
    store.registerNew(y2, 'draft:wfd_x#1', prov);
    expect(() => store.registerNew(y2, 'again', prov)).toThrow(/ya existe/);
    expect(() => store.registerYaml(y2.replace('Release', 'Release editado'), 'workflows/release.v2.yaml', { fromSeed: true })).toThrow(/constructor/);
    // exporting a published version and committing it as a seed file is a no-op, not a boot error
    expect(() => store.registerYaml(y2, 'workflows/release.v2.yaml', { fromSeed: true })).not.toThrow();
    expect(store.provenanceOf('release', 2)).toMatchObject({ origin: 'ai' });
    // seed provenance is stable across reboots (cache = DB)
    const before = store.provenanceOf('release', 1)!.publishedAt;
    store.loadDir(path.join(REPO_ROOT, 'workflows'));
    expect(new WorkflowStore(db).provenanceOf('release', 1)!.publishedAt).toBe(before);
    expect(store.provenanceOf('release', 1)!.publishedAt).toBe(before);
    // a fresh store reads the provenance back from the DB
    expect(new WorkflowStore(db).provenanceOf('release', 2)).toMatchObject({ origin: 'ai', draftId: 'wfd_x' });
    db.close();
  });
});
