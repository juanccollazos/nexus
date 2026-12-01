import { describe, expect, it } from 'vitest';
import { ChangeSetInputSchema, type ChangeOp, type RunRecord } from '@nexus/contracts';
import { LearnOutputSchema } from '@nexus/contracts/skills/maintenance';
import {
  buildChangeSet,
  existingPatternFor,
  extractFacts,
  latestCompleted,
  referencedKeys,
  repairChangeSet,
  similarLinks,
  type IncidentPatternLinks,
  type KnownNode,
  type KnownNodes,
} from '../src/changeset.ts';
import { addPacket, buildPrompt, lookupFresh } from '../src/learn.ts';

const RUN = 'run_b2c3d4e5f6a7b8c9';
const CHILD = 'run_child000000001';
const INC = 'inc_b2quantity01';
const MERGE_SHA = 'f00dbabe1234567890abcdef1234567890abcdef';

const task = (nodeId: string, iteration: number, output: unknown, extra: Record<string, unknown> = {}) => ({
  taskId: `task_${nodeId.replace('/', '_')}_${iteration}_${(extra.attempt as number) ?? 1}`,
  iteration,
  attempt: 1,
  status: 'completed',
  startedAt: '2026-12-01T10:00:00.000Z',
  endedAt: `2026-12-01T10:0${iteration}:30.000Z`,
  error: null,
  nodeId,
  agentId: null,
  input: {},
  output,
  summary: null,
  ...extra,
});

const triage = {
  incidentId: INC,
  incidentKey: `incident:${INC}`,
  title: 'RangeError: Invalid total en POST /api/checkout',
  signature: 'sig_abc123def456',
  signatureText: 'rangeerror|invalid total #|src/pricing.ts#computetotals',
  components: ['pricing'],
  files: ['src/pricing.ts'],
  repo: 'juanccollazos/nexus-demo-shop',
  baseUrl: 'https://nexus-demo-shop.vercel.app',
  request: { method: 'POST', path: '/api/checkout', body: { items: [{ sku: 'A', quantity: '2,5' }] } },
  error: { name: 'RangeError', message: 'Invalid total: NaN', stack: 'RangeError: Invalid total…' },
  severity: 'high',
  occurredAt: '2026-12-01T09:59:00.000Z',
  commitSha: 'abc',
};

const plan = (version: number) => ({
  version,
  title: 'Capa de validación de entrada en pricing',
  problem: 'Cantidades no enteras rompen el checkout',
  rootCause: 'parseQuantity no valida el formato y devuelve NaN',
  confidence: 0.9,
  recurrence: {
    isRecurring: true,
    relatedIncidentKeys: ['incident:inc_b1coupon0001', 'incident:inc_ghost'],
    pattern: 'Entrada de usuario sin validar en pricing',
    explanation: 'Mismo componente que B1',
  },
  strategy: 'structural',
  filesInvolved: ['src/pricing.ts'],
  steps: ['Crear validateCheckoutInput', 'Usarla en computeTotals'],
  expectedChanges: [{ file: 'src/pricing.ts', change: 'validación' }],
  risks: [],
  acceptanceCriteria: ['Cantidad "2,5" ⇒ 400 con mensaje claro'],
  testHints: [],
  revisionNotes: version > 1 ? 'Cubre negativos' : null,
  knowledgeUsed: ['incident:inc_b1coupon0001'],
});

const implement = (iteration: number) => ({
  repo: 'juanccollazos/nexus-demo-shop',
  branch: `nexus/${RUN}`,
  baseBranch: 'main',
  prNumber: 7,
  prUrl: 'https://github.com/juanccollazos/nexus-demo-shop/pull/7',
  headSha: `head${iteration}`,
  commits: [],
  changedFiles: iteration === 1 ? ['src/pricing.ts'] : ['src/pricing.ts', 'src/validation.ts', 'tests/nexus/inc_b2quantity01.test.ts'],
  diffStat: '2 files changed',
  outOfScope: [],
  notes: '',
  chaosApplied: iteration === 1,
});

function sampleRecord(): RunRecord {
  const child = {
    run: { id: CHILD, iteration: 1 },
    inputs: {},
    output: { mergeSha: MERGE_SHA },
    tasks: [
      task('authorize', 1, { allowed: true, token: '•••' }),
      task('merge', 1, { repo: 'juanccollazos/nexus-demo-shop', prNumber: 7, merged: true, mergeSha: MERGE_SHA, mergedAt: '2026-12-01T10:05:00Z' }),
      task('verify_deploy', 1, { verified: true, deployedSha: MERGE_SHA, url: 'https://nexus-demo-shop.vercel.app', waitedMs: 60000, replay: { status: 400, ok: true, bodyExcerpt: '' } }),
    ],
    messages: [],
    approvals: [],
    contextPacketIds: [],
    changesetIds: [],
    children: [],
  };
  return {
    run: { id: RUN, iteration: 2 },
    inputs: {},
    output: null,
    tasks: [
      task('triage', 1, triage),
      task('analyze', 1, { plan: plan(1) }, { agentId: 'blue' }),
      task('implement', 1, implement(1), { agentId: 'red' }),
      task('qa', 1, { verdict: 'fail', testsAdded: [], failures: [{ test: 'rechaza negativos' }] }, { agentId: 'yellow' }),
      task('analyze', 2, { plan: plan(2) }, { agentId: 'blue' }),
      // failed retry attempt must be ignored
      task('implement', 2, { prUrl: 'WRONG' }, { status: 'failed', attempt: 1 }),
      task('implement', 2, implement(2), { agentId: 'red', attempt: 2 }),
      task(
        'qa',
        2,
        {
          verdict: 'pass',
          headSha: 'head2b',
          testsAdded: [{ path: 'tests/nexus/inc_b2quantity01.test.ts', cases: ['rechaza cantidad 2,5', 'rechaza cantidad -1'] }],
        },
        { agentId: 'yellow' },
      ),
    ],
    messages: [
      { id: 'msg_plan1', type: 'plan' },
      { id: 'msg_qarep', type: 'qa.report' },
      { id: 'msg_appr', type: 'qa.approval' },
      { id: 'msg_noise', type: 'task.request' },
    ],
    approvals: [],
    contextPacketIds: [],
    changesetIds: [],
    children: [child],
  } as unknown as RunRecord;
}

const node = (type: KnownNode['type'], key: string, version = 1, properties: Record<string, unknown> = {}): KnownNode => ({
  id: `node_${key.replace(/[^a-z0-9]/gi, '')}`,
  type,
  key,
  version,
  label: key,
  status: 'active',
  properties,
});

function knownSeed(): KnownNodes {
  const m: KnownNodes = new Map();
  for (const n of [
    node('Component', 'component:pricing'),
    node('File', 'file:src/pricing.ts'),
    node('Agent', 'agent:red'),
    node('Incident', 'incident:inc_b1coupon0001', 2, { status: 'resolved' }),
    node('Pattern', 'pattern:entrada-de-usuario-sin-validar-en-pricing', 3, { name: 'Entrada sin validar', description: 'x', occurrences: 1 }),
    node('Decision', 'decision:vitest', 1, { topic: 'Framework de pruebas', status: 'active' }),
  ])
    m.set(n.key, n);
  return m;
}

const input = { runId: RUN, incident: triage, outcome: 'resolved' as const };
const upserts = (ops: ChangeOp[]) => ops.filter((o): o is Extract<ChangeOp, { op: 'upsert_node' }> => o.op === 'upsert_node');
const edges = (ops: ChangeOp[]) => ops.filter((o): o is Extract<ChangeOp, { op: 'add_edge' }> => o.op === 'add_edge');
const edgeSig = (ops: ChangeOp[]) => edges(ops).map((e) => `${e.type} ${'key' in e.from ? e.from.key : e.from.id} -> ${'key' in e.to ? e.to.key : e.to.id}`);

describe('extractFacts / latestCompleted', () => {
  it('takes the latest completed attempt per node, including subworkflow children', () => {
    const latest = latestCompleted(sampleRecord());
    expect(latest.get('implement')!.output.headSha).toBe('head2');
    expect(latest.get('qa')!.output.verdict).toBe('pass');
    expect(latest.get('merge')!.output.mergeSha).toBe(MERGE_SHA);
    expect(latest.get('verify_deploy')!.output.verified).toBe(true);
  });

  it('normalizes the run facts', () => {
    const f = extractFacts(sampleRecord(), input);
    expect(f.incidentKey).toBe(`incident:${INC}`);
    expect(f.iterations).toBe(2);
    expect(f.plan?.strategy).toBe('structural');
    expect(f.implement?.prUrl).toContain('/pull/7');
    expect(f.merge?.mergeSha).toBe(MERGE_SHA);
    expect(f.deploy).toMatchObject({ verified: true, sha: MERGE_SHA });
    expect(f.messageIds).toEqual(['msg_plan1', 'msg_qarep', 'msg_appr']);
    expect(referencedKeys(f).keys).toContain('incident:inc_b1coupon0001');
  });

  it('works from the workflow input alone when the record is missing', () => {
    const f = extractFacts(null, { runId: RUN, incident: triage, outcome: null });
    expect(f.outcome).toBe('unresolved');
    expect(f.incidentId).toBe(INC);
    expect(f.implement).toBeNull();
  });
});

describe('buildChangeSet', () => {
  const enrichment = {
    rootCause: 'parseQuantity acepta "2,5" y devuelve NaN',
    solutionSummary: 'Se añadió una capa de validación de entrada',
    pattern: { reuseKey: 'pattern:entrada-de-usuario-sin-validar-en-pricing', slug: 'x', name: 'Entrada sin validar', description: 'd' },
    lessons: ['Validar toda entrada de usuario en pricing'],
    decision: { slug: 'validacion-entrada-pricing', topic: 'Validación de entrada en pricing', rationale: 'Dos incidentes por entrada sin validar' },
  };

  it('builds the expected nodes, properties and edges for a resolved structural fix', () => {
    const r = buildChangeSet(extractFacts(sampleRecord(), input), knownSeed(), enrichment);
    expect(() => ChangeSetInputSchema.parse(r.input)).not.toThrow();
    const ops = r.input.ops;
    const byKey = new Map(upserts(ops).map((u) => [u.key, u]));

    const inc = byKey.get(`incident:${INC}`)!;
    expect(inc.type).toBe('Incident');
    expect(inc.baseVersion).toBeUndefined();
    for (const k of ['title', 'signature', 'signatureText', 'errorName', 'errorMessage', 'severity', 'occurredAt', 'status', 'runId', 'rootCause', 'prUrl', 'mergeSha', 'iterations', 'components'])
      expect(inc.properties).toHaveProperty(k);
    expect(inc.properties).toMatchObject({ status: 'resolved', iterations: 2, mergeSha: MERGE_SHA, errorName: 'RangeError', components: ['pricing'], rootCause: enrichment.rootCause });

    const sol = byKey.get(`solution:${RUN}`)!;
    expect(sol.properties).toMatchObject({ strategy: 'structural', prUrl: implement(2).prUrl, mergeSha: MERGE_SHA, runId: RUN, summary: enrichment.solutionSummary });
    expect(sol.properties.files).toEqual(implement(2).changedFiles);

    expect(byKey.get(`deployment:${MERGE_SHA}`)?.properties).toMatchObject({ sha: MERGE_SHA, url: 'https://nexus-demo-shop.vercel.app' });
    expect(byKey.get('testcase:tests/nexus/inc_b2quantity01.test.ts#rechaza-cantidad-2-5')?.properties).toMatchObject({
      path: 'tests/nexus/inc_b2quantity01.test.ts',
      kind: 'regression',
    });
    // existing nodes are referenced, not re-created
    expect(byKey.has('component:pricing')).toBe(false);
    expect(byKey.has('file:src/pricing.ts')).toBe(false);
    expect(byKey.has('agent:red')).toBe(false);
    // new files are ensured
    expect(byKey.get('file:src/validation.ts')?.baseVersion).toBeUndefined();
    expect(r.ensureKeys).toContain('file:src/validation.ts');

    // pattern reused with occurrences++ and baseVersion
    expect(r.patternKey).toBe('pattern:entrada-de-usuario-sin-validar-en-pricing');
    expect(byKey.get(r.patternKey!)).toMatchObject({ baseVersion: 3, properties: { occurrences: 2 } });

    // decision for structural fix
    expect(byKey.get('decision:validacion-entrada-pricing')?.properties).toMatchObject({ topic: 'Validación de entrada en pricing', status: 'active' });

    const sig = edgeSig(ops);
    expect(sig).toEqual(
      expect.arrayContaining([
        `AFFECTS incident:${INC} -> component:pricing`,
        `AFFECTS incident:${INC} -> file:src/pricing.ts`,
        `RESOLVED_BY incident:${INC} -> solution:${RUN}`,
        `MODIFIES solution:${RUN} -> file:src/validation.ts`,
        `VALIDATED_BY solution:${RUN} -> testcase:tests/nexus/inc_b2quantity01.test.ts#rechaza-cantidad-1`,
        `PRODUCED_BY solution:${RUN} -> agent:red`,
        `DEPLOYED_AS solution:${RUN} -> deployment:${MERGE_SHA}`,
        `RECURRENCE_OF incident:${INC} -> incident:inc_b1coupon0001`,
        `INSTANCE_OF incident:${INC} -> pattern:entrada-de-usuario-sin-validar-en-pricing`,
        'DECIDED_FOR decision:validacion-entrada-pricing -> component:pricing',
      ]),
    );
    // unknown related incident is not linked when the lookup was complete
    expect(sig.some((s) => s.includes('inc_ghost'))).toBe(false);
    expect(r.input.provenance).toMatchObject({ source: 'agent', agentId: 'green', runId: RUN });
    expect(r.input.provenance.evidence).toEqual(expect.arrayContaining([implement(2).prUrl, `commit:${MERGE_SHA}`, 'msg_plan1']));
  });

  it('RESOLVED_BY only when resolved; deterministic core without LLM', () => {
    const r = buildChangeSet(extractFacts(sampleRecord(), { ...input, outcome: 'unresolved' }), knownSeed(), null);
    const sig = edgeSig(r.input.ops);
    expect(sig.some((s) => s.startsWith('RESOLVED_BY'))).toBe(false);
    const inc = upserts(r.input.ops).find((u) => u.type === 'Incident')!;
    expect(inc.properties.status).toBe('unresolved');
    expect(inc.properties.rootCause).toBe('parseQuantity no valida el formato y devuelve NaN');
    // no LLM ⇒ pattern derived from plan.recurrence.pattern (existing key reused), no decision
    expect(r.patternKey).toBe('pattern:entrada-de-usuario-sin-validar-en-pricing');
    expect(upserts(r.input.ops).some((u) => u.type === 'Decision')).toBe(false);
    expect(r.lessons.length).toBeGreaterThan(0);
  });

  it('uses baseVersion when re-recording an existing incident and does not double count the pattern', () => {
    const known = knownSeed();
    known.set(`incident:${INC}`, node('Incident', `incident:${INC}`, 4));
    known.set(`solution:${RUN}`, node('Solution', `solution:${RUN}`, 1));
    const r = buildChangeSet(extractFacts(sampleRecord(), input), known, null);
    const byKey = new Map(upserts(r.input.ops).map((u) => [u.key, u]));
    expect(byKey.get(`incident:${INC}`)?.baseVersion).toBe(4);
    expect(byKey.get(`solution:${RUN}`)?.baseVersion).toBe(1);
    expect(byKey.has('pattern:entrada-de-usuario-sin-validar-en-pricing')).toBe(false);
    expect(edgeSig(r.input.ops)).toContain(`INSTANCE_OF incident:${INC} -> pattern:entrada-de-usuario-sin-validar-en-pricing`);
  });

  it('supersedes an active decision with the same topic', () => {
    const known = knownSeed();
    known.set('decision:old-validation', node('Decision', 'decision:old-validation', 1, { topic: 'Validación de entrada en pricing', status: 'active' }));
    const r = buildChangeSet(extractFacts(sampleRecord(), input), known, enrichment);
    expect(r.input.ops).toContainEqual(expect.objectContaining({ op: 'supersede_node', target: { type: 'Decision', key: 'decision:old-validation' } }));
  });

  it('includes unverified recurrence edges optimistically when the lookup failed', () => {
    const r = buildChangeSet(extractFacts(sampleRecord(), input), new Map(), null, false);
    expect(edgeSig(r.input.ops)).toContain(`RECURRENCE_OF incident:${INC} -> incident:inc_ghost`);
    expect(r.ensureKeys).toEqual(expect.arrayContaining(['component:pricing', 'file:src/pricing.ts', 'agent:red']));
  });
});

describe('repairChangeSet', () => {
  const build = () => buildChangeSet(extractFacts(sampleRecord(), input), new Map(), null, false);
  const idx = (ops: ChangeOp[], pred: (o: ChangeOp) => boolean) => ops.findIndex(pred);

  it('drops unknown refs, keeps existing ensured nodes as references, and asks for versions', () => {
    const b = build();
    const ops = b.input.ops;
    const ghost = idx(ops, (o) => o.op === 'add_edge' && 'key' in o.to && o.to.key === 'incident:inc_ghost');
    const comp = idx(ops, (o) => o.op === 'upsert_node' && o.key === 'component:pricing');
    const inc = idx(ops, (o) => o.op === 'upsert_node' && o.type === 'Incident');
    const issues = [
      { opIndex: ghost, code: 'UNKNOWN_REF' as const, message: 'to incident:inc_ghost does not exist' },
      { opIndex: comp, code: 'VERSION_CONFLICT' as const, message: 'component:pricing already exists' },
      { opIndex: inc, code: 'VERSION_CONFLICT' as const, message: 'exists (version 3)' },
    ];
    const first = repairChangeSet(b.input, issues, { ensureKeys: b.ensureKeys });
    expect(first.needsVersion).toEqual([`incident:${INC}`]);

    const r = repairChangeSet(b.input, issues, { ensureKeys: b.ensureKeys, versions: new Map([[`incident:${INC}`, 3]]) });
    expect(r.input).not.toBeNull();
    const out = r.input!.ops;
    expect(out.length).toBe(ops.length - 2);
    expect(edgeSig(out).some((s) => s.includes('inc_ghost'))).toBe(false);
    expect(upserts(out).some((u) => u.key === 'component:pricing')).toBe(false);
    expect(edgeSig(out)).toContain(`AFFECTS incident:${INC} -> component:pricing`); // still referenced
    expect(upserts(out).find((u) => u.type === 'Incident')?.baseVersion).toBe(3);
    expect(() => ChangeSetInputSchema.parse(r.input)).not.toThrow();
  });

  it('drops a contradicting decision with its edges and downgrades an incident without RESOLVED_BY', () => {
    const b = buildChangeSet(extractFacts(sampleRecord(), input), knownSeed(), {
      rootCause: 'x',
      solutionSummary: 'y',
      pattern: null,
      lessons: [],
      decision: { slug: 'd', topic: 'Framework de pruebas 2', rationale: 'r' },
    });
    const ops = b.input.ops;
    const dec = idx(ops, (o) => o.op === 'upsert_node' && o.type === 'Decision');
    const resolvedBy = idx(ops, (o) => o.op === 'add_edge' && o.type === 'RESOLVED_BY');
    const r = repairChangeSet(b.input, [
      { opIndex: dec, code: 'CONTRADICTION', message: 'two active decisions' },
      { opIndex: resolvedBy, code: 'INVALID', message: 'boom' },
    ]);
    const out = r.input!.ops;
    expect(upserts(out).some((u) => u.type === 'Decision')).toBe(false);
    expect(edgeSig(out).some((s) => s.startsWith('DECIDED_FOR'))).toBe(false);
    expect(upserts(out).find((u) => u.type === 'Incident')?.properties.status).toBe('unresolved');
  });

  it('gives up on non-repairable op-less issues and fixes missing provenance', () => {
    const b = build();
    expect(repairChangeSet(b.input, [{ opIndex: null, code: 'FORBIDDEN', message: 'no brain:write' }]).input).toBeNull();
    const noEvidence = { ...b.input, provenance: { ...b.input.provenance, evidence: [] } };
    const r = repairChangeSet(noEvidence, [{ opIndex: null, code: 'MISSING_PROVENANCE', message: 'evidence required' }]);
    expect(r.input!.provenance.evidence).toEqual([`nexus://runs/${RUN}`]);
  });
});

describe('addPacket + output schema', () => {
  it('collects nodes from context packets including similar incidents', () => {
    const known: KnownNodes = new Map();
    const kg = (type: string, key: string, version = 1) => ({ id: `n_${key}`, type, key, label: key, properties: {}, version, status: 'active', validFrom: '', validTo: null, changesetId: null, provenance: { source: 'seed', evidence: [] } });
    addPacket(known, {
      nodes: [kg('Component', 'component:pricing')],
      edges: [],
      similarIncidents: [{ node: kg('Incident', 'incident:a', 2), score: 1, reason: 'same component', solutions: [kg('Solution', 'solution:r1')], patterns: [kg('Pattern', 'pattern:p')] }],
    } as never);
    expect([...known.keys()].sort()).toEqual(['component:pricing', 'incident:a', 'pattern:p', 'solution:r1']);
    expect(known.get('incident:a')?.version).toBe(2);
  });

  it('LearnOutput shape validates', () => {
    expect(() =>
      LearnOutputSchema.parse({
        changesetId: 'cs_1',
        status: 'applied',
        attempts: 1,
        stats: { nodesCreated: 5, nodesUpdated: 1, edgesCreated: 9 },
        incidentKey: `incident:${INC}`,
        patternKey: null,
        lessons: ['x'],
      }),
    ).not.toThrow();
  });
});

// ------------------------------------------------------------------ A5: deterministic pattern reuse
const EXISTING = 'pattern:entrada-de-usuario-sin-validar-en-pricing';
function recordWithSimilar(matches: unknown[]): RunRecord {
  const r = sampleRecord() as unknown as { tasks: unknown[] };
  r.tasks.splice(1, 0, task('similar_incidents', 1, { matches, count: matches.length, recurring: matches.length > 0 }));
  return r as unknown as RunRecord;
}
const knownWithPattern = (version = 5, occurrences = 2) => {
  const k = knownSeed();
  k.set(EXISTING, node('Pattern', EXISTING, version, { name: 'Entrada sin validar en pricing', description: 'x', occurrences }));
  return k;
};
const llmSpecific = {
  rootCause: 'x',
  solutionSummary: 'y',
  pattern: { reuseKey: null, slug: 'cantidad-no-entera-en-pricing', name: 'Cantidad no entera en pricing', description: 'Cantidades con coma o negativas' },
  lessons: ['l'],
  decision: null,
};

describe('deterministic pattern reuse (GREEN)', () => {
  it('extracts similar incidents with their patterns from the run record', () => {
    const f = extractFacts(recordWithSimilar([{ key: 'incident:inc_b1coupon0001', score: 0.92, patterns: [{ key: EXISTING, label: 'p' }] }]), input);
    expect(f.similar).toEqual([{ key: 'incident:inc_b1coupon0001', score: 0.92, patternKeys: [EXISTING] }]);
    expect(referencedKeys(f).keys).toContain(EXISTING); // looked up by key ⇒ correct baseVersion
  });

  it('links the incident to the related incident pattern, increments occurrences with its baseVersion and relates the LLM pattern', () => {
    const facts = extractFacts(recordWithSimilar([{ key: 'incident:inc_b1coupon0001', score: 0.4, patterns: [{ key: EXISTING, label: 'p' }] }]), input);
    const r = buildChangeSet(facts, knownWithPattern(5, 2), llmSpecific);
    expect(() => ChangeSetInputSchema.parse(r.input)).not.toThrow();
    expect(r.patternKey).toBe(EXISTING);
    expect(r.occurrenceKeys).toEqual([EXISTING]);
    const byKey = new Map(upserts(r.input.ops).map((u) => [u.key, u]));
    expect(byKey.get(EXISTING)).toMatchObject({ baseVersion: 5, properties: { occurrences: 3, name: 'Entrada sin validar en pricing' } });
    expect(byKey.get('pattern:cantidad-no-entera-en-pricing')).toMatchObject({ properties: { occurrences: 1, specializes: EXISTING } });
    expect(byKey.get('pattern:cantidad-no-entera-en-pricing')?.baseVersion).toBeUndefined();
    expect(edgeSig(r.input.ops)).toEqual(
      expect.arrayContaining([
        `INSTANCE_OF incident:${INC} -> ${EXISTING}`,
        `INSTANCE_OF incident:${INC} -> pattern:cantidad-no-entera-en-pricing`,
        `RELATES_TO pattern:cantidad-no-entera-en-pricing -> ${EXISTING}`,
      ]),
    );
  });

  it('reuses the pattern of a similar incident with score ≥ 0.6 even if BLUE did not relate it; ignores weaker matches', () => {
    const base = extractFacts(sampleRecord(), input);
    const facts = { ...base, plan: { ...base.plan!, relatedIncidentKeys: [] } };
    const strong: IncidentPatternLinks = new Map([['incident:other', { key: 'incident:other', score: 0.6, patternKeys: [EXISTING] }]]);
    const weak: IncidentPatternLinks = new Map([['incident:other', { key: 'incident:other', score: 0.59, patternKeys: [EXISTING] }]]);
    expect(existingPatternFor(facts, knownWithPattern(), strong)?.key).toBe(EXISTING);
    expect(existingPatternFor(facts, knownWithPattern(), weak)).toBeUndefined();
    const r = buildChangeSet(facts, knownWithPattern(), llmSpecific, true, weak);
    expect(r.patternKey).toBe('pattern:cantidad-no-entera-en-pricing'); // LLM's new pattern, no RELATES_TO
    expect(edgeSig(r.input.ops).some((e) => e.startsWith('RELATES_TO'))).toBe(false);
  });

  it('works without the LLM and does not double count on re-runs', () => {
    const facts = extractFacts(recordWithSimilar([{ key: 'incident:inc_b1coupon0001', score: 0.9, patterns: [{ key: EXISTING, label: 'p' }] }]), input);
    const r = buildChangeSet(facts, knownWithPattern(5, 2), null);
    expect(r.patternKey).toBe(EXISTING);
    expect(upserts(r.input.ops).find((u) => u.key === EXISTING)?.properties.occurrences).toBe(3);
    const known = knownWithPattern(6, 3);
    known.set(`incident:${INC}`, node('Incident', `incident:${INC}`, 2));
    const again = buildChangeSet(facts, known, null);
    expect(upserts(again.input.ops).some((u) => u.key === EXISTING)).toBe(false);
    expect(edgeSig(again.input.ops)).toContain(`INSTANCE_OF incident:${INC} -> ${EXISTING}`);
  });

  it('ignores patterns that are unknown to the Brain or not active', () => {
    const facts = extractFacts(sampleRecord(), input);
    const links: IncidentPatternLinks = new Map([['incident:inc_b1coupon0001', { key: 'incident:inc_b1coupon0001', score: 1, patternKeys: ['pattern:ghost'] }]]);
    expect(existingPatternFor(facts, knownSeed(), links)).toBeUndefined();
    const k = knownWithPattern();
    k.set(EXISTING, { ...k.get(EXISTING)!, status: 'superseded' });
    expect(existingPatternFor(facts, k, similarLinks({ similar: [{ key: 'incident:inc_b1coupon0001', score: 1, patternKeys: [EXISTING] }] }))).toBeUndefined();
  });

  it('keeps the incident → patterns links (and best score) from context packets', () => {
    const links: IncidentPatternLinks = new Map();
    const kgn = (type: string, key: string, version = 1) => ({ id: `n_${key}`, type, key, label: key, properties: {}, version, status: 'active' });
    const packet = (score: number) =>
      ({ nodes: [], edges: [], similarIncidents: [{ node: kgn('Incident', 'incident:a', 2), score, reason: 'same component', solutions: [], patterns: [kgn('Pattern', 'pattern:p', 4)] }] }) as never;
    const known: KnownNodes = new Map();
    addPacket(known, packet(0.7), links);
    addPacket(known, packet(0.65), links);
    expect(links.get('incident:a')).toEqual({ key: 'incident:a', score: 0.7, patternKeys: ['pattern:p'] });
    expect(known.get('pattern:p')?.version).toBe(4);
  });

  it('on VERSION_CONFLICT re-reads the pattern and recomputes occurrences from the fresh node', async () => {
    const facts = extractFacts(recordWithSimilar([{ key: 'incident:inc_b1coupon0001', score: 0.9, patterns: [{ key: EXISTING, label: 'p' }] }]), input);
    const known = knownWithPattern(5, 2);
    const b = buildChangeSet(facts, known, null);
    const i = b.input.ops.findIndex((o) => o.op === 'upsert_node' && o.key === EXISTING);
    const issues = [{ opIndex: i, code: 'VERSION_CONFLICT' as const, message: 'version is 7' }];
    const first = repairChangeSet(b.input, issues, { ensureKeys: b.ensureKeys });
    expect(first.needsVersion).toEqual([EXISTING]);
    // a concurrent run bumped it to occurrences 4 (version 7)
    const calls: string[] = [];
    const nexus = {
      getNode: async (id: string) => {
        calls.push(`id:${id}`);
        throw new Error('gone');
      },
      getNodeByKey: async (type: string, key: string) => {
        calls.push(`key:${type}:${key}`);
        return { node: { ...known.get(EXISTING)!, version: 7, properties: { name: 'Entrada sin validar en pricing', occurrences: 4 } } };
      },
      queryContext: async () => ({ nodes: [] }),
    };
    const fresh = await lookupFresh({ nexus, signal: new AbortController().signal, run: { nodeId: 'learn' } } as never, [EXISTING], known, RUN);
    expect(calls).toEqual([`id:${known.get(EXISTING)!.id}`, `key:Pattern:${EXISTING}`]);
    const r = repairChangeSet(b.input, issues, { ensureKeys: b.ensureKeys, fresh, occurrenceKeys: b.occurrenceKeys });
    expect(upserts(r.input!.ops).find((u) => u.key === EXISTING)).toMatchObject({ baseVersion: 7, properties: { occurrences: 5 } });
  });

  it('tells the LLM about the related pattern and to name patterns at component/class level', () => {
    const facts = extractFacts(sampleRecord(), input);
    const prompt = buildPrompt(facts, knownWithPattern(), null, null, knownWithPattern().get(EXISTING)!);
    expect(prompt).toContain('## PATRÓN DE INCIDENTES RELACIONADOS (se reutiliza automáticamente)');
    expect(prompt).toContain(EXISTING);
  });
});
