import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChangeSet } from '@nexus/contracts';
import type { SqliteBrain } from '../src/index.ts';
import { B1, BLUE, cleanupTmp, GREEN, greenIncidentOps, greenProv, seededBrain } from './helpers.ts';

let brain: SqliteBrain;
beforeEach(async () => {
  brain = await seededBrain();
});
afterEach(async () => brain.close());
afterAll(cleanupTmp);

const pricingKey = { type: 'Component' as const, key: 'component:pricing' };

describe('versioning (bitemporal)', () => {
  it('creates version n+1, closes version n and keeps the history', async () => {
    const before = await brain.getNodeByKey('Component', 'component:pricing');
    expect(before?.version).toBe(1);
    const v0 = (await brain.stats()).brainVersion;

    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'Actualiza descripción de pricing',
      provenance: greenProv(),
      ops: [{ op: 'upsert_node', ...pricingKey, label: 'pricing', baseVersion: 1, properties: { description: 'Nueva descripción', owner: 'red' } }],
    });
    expect(res.ok).toBe(true);
    expect(res.changeset.seq).toBe(v0 + 1);
    expect(res.changeset.stats.nodesUpdated).toBe(1);
    expect((await brain.stats()).brainVersion).toBe(v0 + 1);

    const now = await brain.getNodeByKey('Component', 'component:pricing');
    expect(now?.version).toBe(2);
    expect(now?.status).toBe('active');
    expect(now?.validTo).toBeNull();
    expect(now?.properties.description).toBe('Nueva descripción');
    // shallow merge keeps untouched properties
    expect(now?.properties.path).toBe('src/pricing.ts');
    expect(now?.provenance.source).toBe('agent');
    expect(now?.provenance.agentId).toBe('green');

    const detail = await brain.getNode(now!.id);
    expect(detail?.versions.map((v) => v.version)).toEqual([2, 1]);
    const v1 = detail!.versions[1]!;
    expect(v1.status).toBe('superseded');
    expect(v1.validTo).not.toBeNull();
    expect(v1.properties.description).not.toBe('Nueva descripción');
    expect(detail?.changesets.some((c) => c.id === res.changeset.id)).toBe(true);
  });

  it('null deletes a property', async () => {
    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'quita criticidad',
      provenance: greenProv(),
      ops: [{ op: 'upsert_node', ...pricingKey, label: 'pricing', baseVersion: 1, properties: { criticality: null } }],
    });
    expect(res.ok).toBe(true);
    expect((await brain.getNodeByKey('Component', 'component:pricing'))?.properties).not.toHaveProperty('criticality');
  });
});

describe('optimistic concurrency', () => {
  it('rejects updates without baseVersion or with a stale one (VERSION_CONFLICT) and records them', async () => {
    const noBase = await brain.proposeChangeSet(GREEN, {
      summary: 'sin baseVersion',
      provenance: greenProv(),
      ops: [{ op: 'upsert_node', ...pricingKey, label: 'pricing', properties: { description: 'x' } }],
    });
    expect(noBase.ok).toBe(false);
    if (noBase.ok) return;
    expect(noBase.issues.map((i) => i.code)).toEqual(['VERSION_CONFLICT']);
    expect(noBase.issues[0]!.opIndex).toBe(0);

    const ok = await brain.proposeChangeSet(GREEN, {
      summary: 'v2',
      provenance: greenProv(),
      ops: [{ op: 'upsert_node', ...pricingKey, label: 'pricing', baseVersion: 1, properties: { description: 'v2' } }],
    });
    expect(ok.ok).toBe(true);

    const stale = await brain.proposeChangeSet(GREEN, {
      summary: 'stale',
      provenance: greenProv(),
      ops: [{ op: 'upsert_node', ...pricingKey, label: 'pricing', baseVersion: 1, properties: { description: 'v3?' } }],
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.issues[0]!.code).toBe('VERSION_CONFLICT');
    expect((await brain.getNodeByKey('Component', 'component:pricing'))?.properties.description).toBe('v2');

    const rejected = await brain.listChangeSets({ status: 'rejected' });
    expect(rejected.map((c) => c.summary)).toEqual(['stale', 'sin baseVersion']);
    expect(rejected.every((c) => c.status === 'rejected' && c.touchedNodeIds.length === 0)).toBe(true);
  });

  it('identical upsert is a no-op (no error, no new version)', async () => {
    const cur = (await brain.getNodeByKey('Component', 'component:pricing'))!;
    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'idéntico',
      provenance: greenProv(),
      ops: [{ op: 'upsert_node', ...pricingKey, label: cur.label, properties: { ...cur.properties } }],
    });
    expect(res.ok).toBe(true);
    expect(res.changeset.stats).toEqual({ nodesCreated: 0, nodesUpdated: 0, edgesCreated: 0, retracted: 0, superseded: 0 });
    expect((await brain.getNodeByKey('Component', 'component:pricing'))?.version).toBe(1);
  });
});

describe('contradiction rules', () => {
  it('(a) the statement of an active BusinessRule cannot change in place; new rule + supersede works', async () => {
    const bad = await brain.proposeChangeSet(GREEN, {
      summary: 'cambia regla en sitio',
      provenance: greenProv(),
      ops: [
        {
          op: 'upsert_node',
          type: 'BusinessRule',
          key: 'rule:max-discount-50',
          label: 'Descuento máximo del 40 %',
          baseVersion: 1,
          properties: { statement: 'El descuento nunca supera el 40 %.' },
        },
      ],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]!.code).toBe('CONTRADICTION');

    // Changing other properties of the rule is fine.
    const meta = await brain.proposeChangeSet(GREEN, {
      summary: 'metadatos',
      provenance: greenProv(),
      ops: [{ op: 'upsert_node', type: 'BusinessRule', key: 'rule:max-discount-50', label: 'Descuento máximo del 50 %', baseVersion: 1, properties: { reviewedAt: '2026-12-01' } }],
    });
    expect(meta.ok).toBe(true);

    const good = await brain.proposeChangeSet(GREEN, {
      summary: 'nueva regla de descuento',
      provenance: greenProv(),
      ops: [
        { op: 'upsert_node', type: 'BusinessRule', key: 'rule:max-discount-40', label: 'Descuento máximo del 40 %', properties: { statement: 'El descuento nunca supera el 40 %.', scope: 'pricing' } },
        { op: 'add_edge', type: 'GOVERNS', from: { type: 'BusinessRule', key: 'rule:max-discount-40' }, to: pricingKey, properties: {} },
        { op: 'supersede_node', target: { type: 'BusinessRule', key: 'rule:max-discount-50' }, by: { type: 'BusinessRule', key: 'rule:max-discount-40' }, reason: 'Política comercial 2027' },
      ],
    });
    expect(good.ok).toBe(true);
    expect(good.changeset.stats.superseded).toBe(1);
    const old = (await brain.getNodeByKey('BusinessRule', 'rule:max-discount-50'))!;
    expect(old.status).toBe('superseded');
    expect(old.validTo).not.toBeNull();
    const detail = (await brain.getNode(old.id))!;
    expect(detail.incoming.some((x) => x.edge.type === 'SUPERSEDES' && x.node.key === 'rule:max-discount-40')).toBe(true);
    // superseded facts disappear from search
    const hits = await brain.search('descuento máximo', { types: ['BusinessRule'] });
    expect(hits.some((h) => h.node.key === 'rule:max-discount-40')).toBe(true);
    expect(hits.some((h) => h.node.key === 'rule:max-discount-50')).toBe(false);
  });

  it('(b) two active Decisions with the same topic are a contradiction unless one supersedes the other', async () => {
    const decision = {
      op: 'upsert_node' as const,
      type: 'Decision' as const,
      key: 'decision:node-test-runner',
      label: 'Pruebas con node:test',
      properties: { topic: 'testing', status: 'accepted', rationale: 'Sin dependencias.' },
    };
    const bad = await brain.proposeChangeSet(GREEN, { summary: 'decisión duplicada', provenance: greenProv(), ops: [decision] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.issues[0]!.code).toBe('CONTRADICTION');
      expect(bad.issues[0]!.message).toContain('decision:vitest');
    }
    expect(await brain.getNodeByKey('Decision', 'decision:node-test-runner')).toBeNull();

    const good = await brain.proposeChangeSet(GREEN, {
      summary: 'reemplaza decisión de testing',
      provenance: greenProv(),
      ops: [decision, { op: 'supersede_node', target: { type: 'Decision', key: 'decision:vitest' }, by: { type: 'Decision', key: decision.key }, reason: 'cambio de runner' }],
    });
    expect(good.ok).toBe(true);
    expect((await brain.getNodeByKey('Decision', 'decision:vitest'))?.status).toBe('superseded');
  });

  it('(c) a resolved Incident needs a RESOLVED_BY edge to a Solution', async () => {
    const ops = greenIncidentOps(B1);
    const withoutSolution = ops.filter((o) => !(o.op === 'add_edge' && o.type === 'RESOLVED_BY'));
    const bad = await brain.proposeChangeSet(GREEN, { summary: 'incidente sin solución', provenance: greenProv(), ops: withoutSolution });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues.map((i) => i.code)).toContain('CONTRADICTION');
    expect(await brain.getNodeByKey('Incident', 'incident:inc_b1')).toBeNull();

    const good = await brain.proposeChangeSet(GREEN, { summary: 'incidente resuelto', provenance: greenProv(), ops });
    expect(good.ok).toBe(true);
    expect(good.changeset.stats.nodesCreated).toBe(3);
  });
});

describe('gatekeeper: permissions, schema, provenance, references, atomicity', () => {
  it('FORBIDDEN without brain:write — and the rejected change set is recorded and notified', async () => {
    const seen: ChangeSet[] = [];
    const off = brain.onChangeSet((cs) => seen.push(cs));
    const v0 = (await brain.stats()).brainVersion;
    const res = await brain.proposeChangeSet(BLUE, {
      summary: 'BLUE intenta escribir',
      provenance: { source: 'agent', agentId: 'blue', evidence: ['x'] },
      ops: [{ op: 'upsert_node', type: 'Pattern', key: 'pattern:x', label: 'x', properties: {} }],
    });
    off();
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.issues).toEqual([expect.objectContaining({ code: 'FORBIDDEN', opIndex: null })]);
    expect(res.changeset.author).toBe('blue');
    const stored = await brain.getChangeSet(res.changeset.id);
    expect(stored?.status).toBe('rejected');
    expect(stored?.issues[0]?.code).toBe('FORBIDDEN');
    expect(stored?.ops).toHaveLength(1);
    const stats = await brain.stats();
    expect(stats.changesets.rejected).toBe(1);
    expect(stats.brainVersion).toBe(v0);
    expect(await brain.getNodeByKey('Pattern', 'pattern:x')).toBeNull();
    expect(seen.map((c) => c.status)).toEqual(['rejected']);
  });

  it('SCHEMA errors point to the offending op', async () => {
    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'mal formado',
      provenance: greenProv(),
      ops: [
        { op: 'upsert_node', type: 'Pattern', key: 'pattern:ok', label: 'ok', properties: {} },
        { op: 'upsert_node', type: 'Spaceship', key: 'x', label: 'x' },
      ],
    } as never);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues[0]!.code).toBe('SCHEMA');
      expect(res.issues[0]!.opIndex).toBe(1);
    }
    expect((await brain.getChangeSet(res.changeset.id))?.status).toBe('rejected');
  });

  it('MISSING_PROVENANCE when an agent provides no evidence; INVALID when it impersonates another agent', async () => {
    const op = { op: 'upsert_node' as const, type: 'Pattern' as const, key: 'pattern:y', label: 'y', properties: {} };
    const noEvidence = await brain.proposeChangeSet(GREEN, { summary: 'sin evidencia', provenance: { source: 'agent', evidence: [] }, ops: [op] });
    expect(noEvidence.ok).toBe(false);
    if (!noEvidence.ok) expect(noEvidence.issues[0]!.code).toBe('MISSING_PROVENANCE');

    const spoof = await brain.proposeChangeSet(GREEN, { summary: 'suplanta', provenance: { source: 'agent', agentId: 'red', evidence: ['e'] }, ops: [op] });
    expect(spoof.ok).toBe(false);
    if (!spoof.ok) expect(spoof.issues[0]!.code).toBe('INVALID');
  });

  it('UNKNOWN_REF for unknown nodes; refs to nodes created earlier in the same change set are fine', async () => {
    const bad = await brain.proposeChangeSet(GREEN, {
      summary: 'ref desconocida',
      provenance: greenProv(),
      ops: [{ op: 'add_edge', type: 'AFFECTS', from: { type: 'Incident', key: 'incident:nope' }, to: pricingKey, properties: {} }],
    });
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.issues[0]).toMatchObject({ code: 'UNKNOWN_REF', opIndex: 0 });

    const good = await brain.proposeChangeSet(GREEN, {
      summary: 'ref creada antes',
      provenance: greenProv(),
      ops: [
        { op: 'upsert_node', type: 'KnownIssue', key: 'knownissue:float-quantities', label: 'Cantidades decimales', properties: {} },
        { op: 'add_edge', type: 'RELATES_TO', from: { type: 'KnownIssue', key: 'knownissue:float-quantities' }, to: pricingKey, properties: {} },
      ],
    });
    expect(good.ok).toBe(true);
    expect(good.changeset.touchedEdgeIds).toHaveLength(1);
  });

  it('is atomic: one bad op ⇒ nothing applied', async () => {
    const v0 = (await brain.stats()).brainVersion;
    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'parcialmente malo',
      provenance: greenProv(),
      ops: [
        { op: 'upsert_node', type: 'Pattern', key: 'pattern:atomic', label: 'atomic', properties: { name: 'atomic' } },
        { op: 'upsert_node', ...pricingKey, label: 'pricing', baseVersion: 1, properties: { description: 'cambiado' } },
        { op: 'add_edge', type: 'RELATES_TO', from: { type: 'Pattern', key: 'pattern:atomic' }, to: { type: 'Component', key: 'component:ghost' }, properties: {} },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.issues.map((i) => [i.code, i.opIndex])).toEqual([['UNKNOWN_REF', 2]]);
    expect(await brain.getNodeByKey('Pattern', 'pattern:atomic')).toBeNull();
    expect((await brain.getNodeByKey('Component', 'component:pricing'))?.version).toBe(1);
    expect((await brain.search('atomic')).length).toBe(0);
    expect((await brain.stats()).brainVersion).toBe(v0);
  });

  it('duplicate active edges are skipped silently', async () => {
    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'arista duplicada',
      provenance: greenProv(),
      ops: [{ op: 'add_edge', type: 'CONTAINS', from: pricingKey, to: { type: 'File', key: 'file:src/pricing.ts' }, properties: {} }],
    });
    expect(res.ok).toBe(true);
    expect(res.changeset.stats.edgesCreated).toBe(0);
  });

  it('retract_node closes the node and its edges; retract_edge closes one edge', async () => {
    const before = await brain.stats();
    const edgeRes = await brain.proposeChangeSet(GREEN, {
      summary: 'retira arista',
      provenance: greenProv(),
      ops: [{ op: 'retract_edge', type: 'DEPENDS_ON', from: pricingKey, to: { type: 'Component', key: 'component:catalog' }, reason: 'ya no depende' }],
    });
    expect(edgeRes.ok).toBe(true);
    expect((await brain.stats()).edges).toBe(before.edges - 1);

    const res = await brain.proposeChangeSet(GREEN, {
      summary: 'retira archivo',
      provenance: greenProv(),
      ops: [{ op: 'retract_node', target: { type: 'File', key: 'file:package.json' }, reason: 'no relevante' }],
    });
    expect(res.ok).toBe(true);
    const n = (await brain.getNodeByKey('File', 'file:package.json'))!;
    expect(n.status).toBe('retracted');
    expect(n.validTo).not.toBeNull();
    const detail = (await brain.getNode(n.id))!;
    expect([...detail.incoming, ...detail.outgoing].every((x) => x.edge.validTo !== null)).toBe(true);
    expect((await brain.getGraph()).nodes.some((x) => x.id === n.id)).toBe(false);
    expect((await brain.getGraph({ includeInactive: true })).nodes.some((x) => x.id === n.id)).toBe(true);
    expect((await brain.search('package.json')).some((h) => h.node.id === n.id)).toBe(false);
  });

  it('notifies listeners for applied change sets and supports unsubscribe', async () => {
    const seen: string[] = [];
    const off = brain.onChangeSet((cs) => seen.push(`${cs.status}:${cs.summary}`));
    await brain.proposeChangeSet(GREEN, { summary: 'uno', provenance: greenProv(), ops: [{ op: 'upsert_node', type: 'Pattern', key: 'pattern:a', label: 'a', properties: {} }] });
    off();
    await brain.proposeChangeSet(GREEN, { summary: 'dos', provenance: greenProv(), ops: [{ op: 'upsert_node', type: 'Pattern', key: 'pattern:b', label: 'b', properties: {} }] });
    expect(seen).toEqual(['applied:uno']);
  });

  it('lists change sets by runId', async () => {
    await brain.proposeChangeSet(GREEN, { summary: 'run x', runId: 'run_x', provenance: greenProv('run_x'), ops: [{ op: 'upsert_node', type: 'Pattern', key: 'pattern:rx', label: 'rx', properties: {} }] });
    const list = await brain.listChangeSets({ runId: 'run_x' });
    expect(list).toHaveLength(1);
    expect(list[0]!.provenance.runId).toBe('run_x');
    expect(list[0]!.author).toBe('green');
  });
});
