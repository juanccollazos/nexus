import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { WorkflowDefinitionSchema, type WorkflowDefinition } from '@nexus/contracts';
import { buildGraph, compileWorkflow, WorkflowValidationError } from '../src/workflows/compiler.ts';
import { WorkflowStore } from '../src/workflows/store.ts';
import { openDb } from '../src/db.ts';
import { REPO_ROOT } from './helpers/fake-agent.ts';

const realDef = (file: string) =>
  WorkflowDefinitionSchema.parse(parseYaml(fs.readFileSync(path.join(REPO_ROOT, 'workflows', file), 'utf8')));

const def = (nodes: unknown[], loops: unknown[] = []): WorkflowDefinition =>
  WorkflowDefinitionSchema.parse({ id: 'test-wf', version: 1, name: 'T', nodes, loops });

const sys = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: 'system', name: id, uses: 'x', ...extra });

describe('compiler', () => {
  it('infers dependencies from templates and marks edge kinds (real v1 workflow)', () => {
    const cw = compileWorkflow(realDef('autonomous-maintenance.v1.yaml'));
    // analyze: explicit reproduce + similar_incidents, inferred triage
    expect(new Set(cw.deps.get('analyze'))).toEqual(new Set(['reproduce', 'similar_incidents', 'triage']));
    const kind = (s: string, t: string) => cw.depEdges.find((e) => e.source === s && e.target === t)?.kind;
    expect(kind('reproduce', 'analyze')).toBe('dependency');
    expect(kind('triage', 'analyze')).toBe('inferred');
    expect(kind('triage', 'reproduce')).toBe('inferred');
    // qa references analyze, implement and triage → all inferred
    expect(new Set(cw.deps.get('qa'))).toEqual(new Set(['analyze', 'implement', 'triage']));
    // release: when references decide; input references qa + triage
    expect(new Set(cw.deps.get('release'))).toEqual(new Set(['decide', 'qa', 'triage']));
    // learn depends explicitly on release
    expect(kind('release', 'learn')).toBe('dependency');
    // levels
    expect(cw.levels).toEqual([
      ['triage'],
      ['reproduce', 'similar_incidents'],
      ['analyze'],
      ['implement'],
      ['qa', 'scope_check'],
      ['decide'],
      ['release'],
      ['learn'],
    ]);
    // descendants of analyze include parallel sibling scope_check and downstream release/learn
    expect(cw.descendants.get('analyze')).toEqual(new Set(['implement', 'qa', 'scope_check', 'decide', 'release', 'learn']));
  });

  it('rejects unknown and self references', () => {
    expect(() => compileWorkflow(def([sys('a', { input: { x: '{{ nodes.ghost.output }}' } })]))).toThrow(/unknown node "nodes.ghost"/);
    expect(() => compileWorkflow(def([sys('a', { input: { x: '{{ nodes.a.output }}' } })]))).toThrow(/references itself/);
    expect(() => compileWorkflow(def([sys('a', { dependsOn: ['a'] })]))).toThrow(/depends on itself/);
    expect(() => compileWorkflow(def([sys('a', { dependsOn: ['zzz'] })]))).toThrow(/unknown node "zzz"/);
  });

  it('detects cycles and reports the path', () => {
    try {
      compileWorkflow(
        def([
          sys('a', { input: { v: '{{ nodes.c.output }}' } }),
          sys('b', { dependsOn: ['a'] }),
          sys('c', { when: 'nodes.b.status = "completed"' }),
        ]),
      );
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(WorkflowValidationError);
      const msg = (e as Error).message;
      expect(msg).toMatch(/Dependency cycle: /);
      for (const n of ['a', 'b', 'c']) expect(msg).toContain(n);
      expect(msg).toMatch(/(a → b → c → a|b → c → a → b|c → a → b → c)/);
    }
  });

  it('validates loops: to must be an ancestor of from', () => {
    const nodes = [sys('a'), sys('b', { dependsOn: ['a'] }), sys('c', { dependsOn: ['a'] })];
    expect(() => compileWorkflow(def(nodes, [{ id: 'l', from: 'b', to: 'c', when: 'true' }]))).toThrow(/must be an ancestor/);
    expect(() => compileWorkflow(def(nodes, [{ id: 'l', from: 'b', to: 'nope', when: 'true' }]))).toThrow(/unknown to node/);
    expect(() => compileWorkflow(def(nodes, [{ id: 'l', from: 'b', to: 'a', when: 'true', feedback: { node: 'zz' } }]))).toThrow(
      /unknown feedback node/,
    );
    const ok = compileWorkflow(def(nodes, [{ id: 'l', from: 'b', to: 'a', when: 'true' }]));
    expect(ok.def.loops[0]!.maxIterations).toBe(3);
  });

  it('builds the graph with subworkflow children and loop edges', () => {
    const db = openDb(':memory:');
    const store = new WorkflowStore(db);
    const res = store.loadDir(path.join(REPO_ROOT, 'workflows'));
    expect(res.errors).toEqual([]);
    expect(res.loaded).toEqual(expect.arrayContaining(['autonomous-maintenance@1', 'autonomous-maintenance@2', 'release@1']));
    expect(store.get('autonomous-maintenance')!.def.version).toBe(2);
    const cw = store.get('autonomous-maintenance', 1)!;
    expect(cw.hash).toMatch(/^[0-9a-f]{64}$/);
    const g = buildGraph(cw, { resolveWorkflow: (id, v) => store.get(id, v), resolveAgent: () => null });
    const byId = new Map(g.nodes.map((n) => [n.id, n]));
    expect(byId.get('release')!.workflowRef).toBe('release@1');
    for (const c of ['release/authorize', 'release/merge', 'release/verify_deploy']) {
      expect(byId.get(c)!.parentId).toBe('release');
    }
    expect(byId.get('release/authorize')!.level).toBe(0);
    expect(byId.get('release/verify_deploy')!.level).toBe(2);
    expect(g.edges.find((e) => e.source === 'release/authorize' && e.target === 'release/merge')!.kind).toBe('inferred');
    const loop = g.edges.find((e) => e.kind === 'loop')!;
    expect(loop).toMatchObject({ source: 'decide', target: 'analyze', label: 'máx 3', loopId: 'qa_feedback' });
    const cond = g.edges.find((e) => e.target === 'release' && e.source === 'decide')!;
    expect(cond.conditional).toBe(true);
    expect(g.warnings.some((w) => w.includes('Sin agente disponible para incident.analyze'))).toBe(true);
    db.close();
  });
});
