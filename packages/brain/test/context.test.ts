import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ContextScopeSchema, KG_NODE_TYPES, type ContextRequest, type ContextScope } from '@nexus/contracts';
import { createBrainService, type SqliteBrain } from '../src/index.ts';
import { B1, B3, cleanupTmp, GREEN, greenIncidentOps, greenProv, loadAgentProfiles, seededBrain, tmpDbPath } from './helpers.ts';

let brain: SqliteBrain;

beforeAll(async () => {
  brain = await seededBrain();
  for (const spec of [B1, B3]) {
    const res = await brain.proposeChangeSet(GREEN, { summary: `Aprendizaje ${spec.id}`, runId: spec.runId, provenance: greenProv(spec.runId), ops: greenIncidentOps(spec) });
    expect(res.ok, JSON.stringify(!res.ok && res.issues)).toBe(true);
  }
  // A second version of a rule's metadata so history has something to show.
  const rule = (await brain.getNodeByKey('BusinessRule', 'rule:unknown-coupon-ignored'))!;
  const upd = await brain.proposeChangeSet(GREEN, {
    summary: 'Regla confirmada por incidente',
    provenance: greenProv('run_b1'),
    ops: [{ op: 'upsert_node', type: 'BusinessRule', key: rule.key, label: rule.label, baseVersion: rule.version, properties: { confirmedBy: 'incident:inc_b1' } }],
  });
  expect(upd.ok).toBe(true);
});
afterAll(async () => {
  await brain.close();
  cleanupTmp();
});

const req = (agentId: string, scope: ContextScope, seeds: ContextRequest['seeds']): ContextRequest => ({
  agentId,
  scope,
  seeds,
  runId: 'run_ctx',
  nodeId: 'node',
  iteration: 1,
  skill: 'test.skill',
});

// B2 (same component pricing, different signature) — the recurrence scenario of the demo.
const B2_SEEDS = {
  components: ['pricing'],
  files: ['src/pricing.ts'],
  signature: 'sig_b2bbbbbbbbbb',
  text: 'RangeError: Invalid total NaN computeTotals parseQuantity src/pricing.ts',
  keys: ['incident:inc_b2'],
};

describe('ContextEngine scoping (real agent cards)', () => {
  const profiles = loadAgentProfiles();

  it('loads every agent card (maintenance agents + ARQUITECTO)', () => {
    expect(profiles.map((p) => p.id).sort()).toEqual(['architect', 'blue', 'green', 'red', 'violet', 'yellow']);
  });

  for (const seeds of [B2_SEEDS, { signature: B1.signature, text: B1.errorMessage }, { keys: ['incident:inc_b3', 'agent:red', 'user:juanccollazos'] }]) {
    it(`never returns node types outside knowledgeScope (seeds=${Object.keys(seeds).join(',')})`, async () => {
      for (const p of profiles) {
        const scope = p.knowledgeScope;
        const allowed = new Set(scope.nodeTypes);
        const pkt = await brain.buildContext(req(p.id, scope, seeds));
        const label = `${p.id}`;
        expect(pkt.nodes.length, label).toBeLessThanOrEqual(scope.maxNodes);
        for (const n of pkt.nodes) expect(allowed.has(n.type), `${label} got ${n.type} ${n.key}`).toBe(true);
        const ids = new Set(pkt.nodes.map((n) => n.id));
        for (const e of pkt.edges) expect(ids.has(e.from) && ids.has(e.to), `${label} edge ${e.type}`).toBe(true);
        if (!allowed.has('Incident') || !scope.includeSimilarIncidents) expect(pkt.similarIncidents, label).toHaveLength(0);
        for (const s of pkt.similarIncidents) {
          expect(allowed.has(s.node.type)).toBe(true);
          for (const x of [...s.solutions, ...s.patterns]) expect(allowed.has(x.type), `${label} similar ${x.type}`).toBe(true);
        }
        // The digest and trace must not mention keys of excluded types.
        const excludedPrefixes = KG_NODE_TYPES.filter((t) => !allowed.has(t)).map(
          (t) => ({ Incident: 'incident:', Agent: 'agent:', User: 'user:', Solution: 'solution:', Pattern: 'pattern:', TestCase: 'testcase:', Process: 'process:', Company: 'company:' })[t as string],
        );
        for (const prefix of excludedPrefixes.filter(Boolean) as string[]) {
          expect(pkt.digest.includes(`\`${prefix}`), `${label} digest leaks ${prefix}`).toBe(false);
          expect(pkt.trace.join('\n').includes(prefix + 'inc_'), `${label} trace leaks ${prefix}`).toBe(false);
        }
        expect(pkt.stats.nodes).toBe(pkt.nodes.length);
        expect(pkt.stats.approxTokens).toBe(Math.ceil(pkt.digest.length / 4));
        expect(pkt.brainVersion).toBe((await brain.stats()).brainVersion);
      }
    });
  }

  it('BLUE gets the previous pricing incident with its solution and pattern (recurrence)', async () => {
    const blue = profiles.find((p) => p.id === 'blue')!;
    const pkt = await brain.buildContext(req('blue', blue.knowledgeScope, B2_SEEDS));
    const keys = pkt.similarIncidents.map((s) => s.node.key);
    expect(keys[0]).toBe('incident:inc_b1');
    expect(pkt.similarIncidents[0]!.reason).toBe('mismo componente');
    expect(pkt.similarIncidents[0]!.solutions.map((s) => s.key)).toEqual(['solution:run_b1']);
    expect(pkt.similarIncidents[0]!.patterns.map((s) => s.key)).toEqual(['pattern:unvalidated-lookup']);
    expect(pkt.digest).toContain('### Incidentes similares y soluciones');
    expect(pkt.digest).toContain('### Reglas de negocio');
    expect(pkt.digest).toContain('Cupones desconocidos se ignoran');
    expect(pkt.digest).toContain('solution:run_b1');
    expect(pkt.nodes.some((n) => n.key === 'component:pricing')).toBe(true);
    expect(pkt.trace.some((t) => t.startsWith('similar:'))).toBe(true);
  });

  it('YELLOW sees the pricing tests; RED (maxHops 1) stays local', async () => {
    const yellow = profiles.find((p) => p.id === 'yellow')!;
    const y = await brain.buildContext(req('yellow', yellow.knowledgeScope, { components: ['pricing'] }));
    expect(y.nodes.filter((n) => n.type === 'TestCase').length).toBeGreaterThanOrEqual(3);
    expect(y.digest).toContain('### Pruebas');
    expect(y.stats.excludedByScope).toBeGreaterThan(0);

    const red = profiles.find((p) => p.id === 'red')!;
    const r = await brain.buildContext(req('red', red.knowledgeScope, { components: ['pricing'] }));
    expect(r.nodes.some((n) => n.key === 'component:currency')).toBe(false); // 2 hops away
    expect(r.nodes.some((n) => n.key === 'file:src/pricing.ts')).toBe(true);
    expect(r.nodes[0]!.key).toBe('component:pricing'); // seeds first
  });

  it('GREEN (includeHistory) gets previous versions in trace and digest', async () => {
    const green = profiles.find((p) => p.id === 'green')!;
    const pkt = await brain.buildContext(req('green', green.knowledgeScope, { keys: ['rule:unknown-coupon-ignored'] }));
    expect(pkt.trace.some((t) => t.startsWith('history: 1 node'))).toBe(true);
    expect(pkt.digest).toContain('### Historial de versiones');
    expect(pkt.digest).toContain('rule:unknown-coupon-ignored');
  });

  it('caps at maxNodes and filters by edgeTypes', async () => {
    const scope = ContextScopeSchema.parse({ nodeTypes: [...KG_NODE_TYPES], maxHops: 3, maxNodes: 5, edgeTypes: ['CONTAINS'] });
    const pkt = await brain.buildContext(req('x', scope, { components: ['pricing'] }));
    expect(pkt.nodes).toHaveLength(5);
    expect(pkt.edges.every((e) => e.type === 'CONTAINS')).toBe(true);
    expect(pkt.nodes.some((n) => n.type === 'BusinessRule')).toBe(false); // GOVERNS not traversed
  });
});

describe('field redaction', () => {
  it('keeps only allow-listed properties per type and masks secret-like keys', async () => {
    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'despliegue con token (no debería pasar, pero se enmascara)',
      provenance: greenProv(),
      ops: [
        { op: 'upsert_node', type: 'Deployment', key: 'deployment:abc123', label: 'abc123', properties: { sha: 'abc123', url: 'https://x', token: 'supersecret' } },
        { op: 'add_edge', type: 'DEPLOYED_AS', from: { type: 'Solution', key: 'solution:run_b1' }, to: { type: 'Deployment', key: 'deployment:abc123' }, properties: {} },
      ],
    });
    expect(res.ok).toBe(true);
    const scope = ContextScopeSchema.parse({
      nodeTypes: ['Component', 'BusinessRule', 'Deployment', 'Solution'],
      maxHops: 2,
      fields: { Component: ['name'], BusinessRule: ['statement'] },
    });
    const pkt = await brain.buildContext(req('x', scope, { components: ['pricing'], keys: ['deployment:abc123'] }));
    const comp = pkt.nodes.find((n) => n.key === 'component:pricing')!;
    expect(Object.keys(comp.properties)).toEqual(['name']);
    for (const r of pkt.nodes.filter((n) => n.type === 'BusinessRule')) expect(Object.keys(r.properties)).toEqual(['statement']);
    const dep = pkt.nodes.find((n) => n.key === 'deployment:abc123')!;
    expect(dep.properties.token).toBe('•••');
    expect(JSON.stringify(pkt)).not.toContain('supersecret');
    expect(pkt.digest).not.toContain('criticidad');
    expect(pkt.trace.some((t) => t.startsWith('redact:'))).toBe(true);
  });
});

describe('findSimilarIncidents scoring', () => {
  it('same signature ⇒ 1.0 "misma firma"', async () => {
    const res = await brain.findSimilarIncidents({ signature: B1.signature });
    expect(res[0]).toMatchObject({ score: 1, reason: 'misma firma' });
    expect(res[0]!.node.key).toBe('incident:inc_b1');
    expect(res[0]!.solutions[0]!.properties.strategy).toBe('patch');
    expect(res[0]!.patterns[0]!.key).toBe('pattern:unvalidated-lookup');
  });

  it('same component ⇒ 0.6 "mismo componente"', async () => {
    const res = await brain.findSimilarIncidents({ components: ['pricing'] });
    expect(res.map((r) => [r.node.key, r.score, r.reason])).toEqual([['incident:inc_b1', 0.6, 'mismo componente']]);
  });

  it('text similarity ⇒ ≤ 0.4 "texto similar", sorted desc, excludeKeys honoured', async () => {
    const res = await brain.findSimilarIncidents({
      components: ['pricing'],
      text: "TypeError: Cannot read properties of undefined (reading 'symbol') at formatMoney src/currency.ts",
    });
    expect(res[0]!.node.key).toBe('incident:inc_b1');
    expect(res[0]!.score).toBe(0.6);
    const b3 = res.find((r) => r.node.key === 'incident:inc_b3')!;
    expect(b3.reason).toBe('texto similar');
    expect(b3.score).toBeGreaterThan(0);
    expect(b3.score).toBeLessThanOrEqual(0.4);
    for (let i = 1; i < res.length; i++) expect(res[i - 1]!.score).toBeGreaterThanOrEqual(res[i]!.score);

    const excluded = await brain.findSimilarIncidents({ signature: B1.signature, components: ['pricing'], excludeKeys: ['incident:inc_b1'] });
    expect(excluded.some((r) => r.node.key === 'incident:inc_b1')).toBe(false);
  });

  it('no match ⇒ empty', async () => {
    expect(await brain.findSimilarIncidents({ signature: 'sig_unknown', components: ['catalog'], text: 'zzzz qqqq' })).toEqual([]);
  });
});

describe('search & graph queries', () => {
  it('FTS search ranks matches, filters by type and resolves exact keys', async () => {
    const hits = await brain.search('cupón desconocido');
    expect(hits[0]!.node.key).toBe('rule:unknown-coupon-ignored');
    expect(hits[0]!.score).toBe(1);
    expect(hits[0]!.snippet).toContain('«');
    const onlyFiles = await brain.search('pricing', { types: ['File'] });
    expect(onlyFiles.length).toBeGreaterThan(0);
    expect(onlyFiles.every((h) => h.node.type === 'File')).toBe(true);
    const exact = await brain.search('component:currency');
    expect(exact[0]!.node.key).toBe('component:currency');
    expect(await brain.search('   ')).toEqual([]);
    expect((await brain.search('applyCoupon', { limit: 3 })).length).toBeLessThanOrEqual(3);
  });

  it('getGraph: full, by type, around/depth and by changesetId', async () => {
    const all = await brain.getGraph();
    const stats = await brain.stats();
    expect(all.nodes).toHaveLength(stats.nodes);
    expect(all.edges).toHaveLength(stats.edges);
    expect(all.brainVersion).toBe(stats.brainVersion);

    const comps = await brain.getGraph({ types: ['Component'] });
    expect(comps.nodes.every((n) => n.type === 'Component')).toBe(true);

    const pricing = (await brain.getNodeByKey('Component', 'component:pricing'))!;
    const d1 = await brain.getGraph({ around: pricing.id, depth: 1 });
    const d2 = await brain.getGraph({ around: pricing.id, depth: 2 });
    expect(d1.nodes.some((n) => n.key === 'file:src/pricing.ts')).toBe(true);
    expect(d1.nodes.some((n) => n.key === 'rule:max-discount-50')).toBe(true);
    expect(d1.nodes.some((n) => n.key === 'component:currency')).toBe(false);
    expect(d2.nodes.length).toBeGreaterThan(d1.nodes.length);
    expect(d2.nodes.some((n) => n.key === 'component:currency')).toBe(true);
    const ids = new Set(d1.nodes.map((n) => n.id));
    expect(d1.edges.every((e) => ids.has(e.from) && ids.has(e.to))).toBe(true);

    const cs = (await brain.listChangeSets({ runId: 'run_b1', status: 'applied' })).find((c) => c.summary === 'Aprendizaje inc_b1')!;
    const diff = await brain.getGraph({ changesetId: cs.id });
    expect(diff.nodes.map((n) => n.key)).toEqual(expect.arrayContaining(['incident:inc_b1', 'solution:run_b1', 'pattern:unvalidated-lookup', 'component:pricing']));
    expect(diff.edges.map((e) => e.id).sort()).toEqual([...cs.touchedEdgeIds].sort());
    expect((await brain.getGraph({ changesetId: 'cs_nope' })).nodes).toEqual([]);
  });

  it('getNode returns versions, relations and change sets', async () => {
    const inc = (await brain.getNodeByKey('Incident', 'incident:inc_b1'))!;
    const d = (await brain.getNode(inc.id))!;
    expect(d.versions).toHaveLength(1);
    expect(d.outgoing.map((x) => x.edge.type).sort()).toEqual(['AFFECTS', 'AFFECTS', 'INSTANCE_OF', 'RESOLVED_BY']);
    expect(d.changesets[0]!.author).toBe('green');
    expect(await brain.getNode('node_missing')).toBeNull();
  });
});

describe('seed', () => {
  it('is a realistic graph without incidents, authored by "seed"', async () => {
    const b = await createBrainService({ dbPath: tmpDbPath(), seed: true });
    const stats = await b.stats();
    expect(stats.nodes).toBeGreaterThanOrEqual(45);
    expect(stats.nodes).toBeLessThanOrEqual(70);
    expect(stats.byType.Incident ?? 0).toBe(0);
    for (const t of ['Company', 'Project', 'Application', 'Repository', 'Service', 'Component', 'File', 'BusinessRule', 'Decision', 'Library', 'Agent', 'User', 'Process', 'TestCase'])
      expect(stats.byType[t], t).toBeGreaterThan(0);
    const g = await b.getGraph();
    expect(g.nodes.every((n) => n.provenance.source === 'seed')).toBe(true);
    const css = await b.listChangeSets();
    expect(css.every((c) => c.author === 'seed' && c.status === 'applied')).toBe(true);
    for (const key of ['decision:vercel-functions', 'decision:vitest', 'decision:monitoring-to-nexus']) {
      const d = await b.getNodeByKey('Decision', key);
      expect(d?.properties).toMatchObject({ status: 'accepted' });
      expect(typeof d?.properties.topic).toBe('string');
    }
    for (const id of ['blue', 'red', 'yellow', 'green', 'violet']) expect((await b.getNodeByKey('Agent', `agent:${id}`))?.properties.color).toMatch(/^#/);
    for (const f of ['tests/pricing.test.ts', 'tests/currency.test.ts', 'tests/checkout.test.ts'])
      expect(g.nodes.some((n) => n.type === 'TestCase' && n.properties.path === f), f).toBe(true);
    await b.close();
  });

  it('is idempotent: re-opening a non-empty brain does not seed again', async () => {
    const path = tmpDbPath();
    const a = await createBrainService({ dbPath: path, seed: true });
    const s1 = await a.stats();
    await a.close();
    const b = await createBrainService({ dbPath: path, seed: true });
    const s2 = await b.stats();
    expect(s2).toEqual(s1);
    await b.close();
    const empty = await createBrainService({ dbPath: tmpDbPath(), seed: false });
    expect((await empty.stats()).nodes).toBe(0);
    await empty.close();
  });
});
