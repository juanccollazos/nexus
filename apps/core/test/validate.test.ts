import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { parse } from 'yaml';
import { AgentCardSchema, getNexusProfile, type AgentView } from '@nexus/contracts';
import { openDb } from '../src/db.ts';
import { WorkflowStore } from '../src/workflows/store.ts';
import { validateWorkflowYaml, type ValidationContext } from '../src/workflows/validate.ts';
import { workflowDiff, lineDiff } from '../src/workflows/diff.ts';
import { applyNodeEdits, setVersion } from '../src/workflows/yaml-edit.ts';
import { REPO_ROOT } from './helpers/fake-agent.ts';

const WF_DIR = path.join(REPO_ROOT, 'workflows');
const read = (f: string) => fs.readFileSync(path.join(WF_DIR, f), 'utf8');

function agentView(id: string, status: AgentView['status'] = 'online'): AgentView {
  const card = AgentCardSchema.parse(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'agents', id, 'agent-card.json'), 'utf8')));
  return { id, card, profile: getNexusProfile(card), status } as unknown as AgentView;
}

function makeCtx(over: Partial<ValidationContext> = {}): ValidationContext {
  const store = new WorkflowStore(openDb(':memory:'));
  store.loadDir(WF_DIR);
  const agents = ['blue', 'red', 'yellow', 'green', 'violet', 'architect'].map((id) => agentView(id));
  return {
    resolveWorkflow: (id, v) => store.get(id, v ?? undefined),
    agents: () => agents,
    connectors: () => ['incident.triage', 'http.replay', 'brain.similar_incidents', 'scope.check', 'deploy.verify', 'workflow.catalog', 'workflow.validate'],
    gates: () => ['merge.authorize'],
    triggers: () => store.latest().flatMap((w) => (w.def.trigger ? [{ id: w.def.id, event: w.def.trigger.event }] : [])),
    workflowIds: () => store.ids(),
    ...over,
  };
}

const codes = (r: { issues: Array<{ code: string; severity: string }> }, severity?: string) =>
  r.issues.filter((i) => !severity || i.severity === severity).map((i) => i.code);

const MIN = (body: string) => `id: demo-wf
version: 1
name: Demo
${body}`;

describe('validateWorkflowYaml', () => {
  it('accepts every seed workflow with 0 errors, even in strict mode', () => {
    const ctx = makeCtx();
    for (const f of fs.readdirSync(WF_DIR).filter((x) => x.endsWith('.yaml'))) {
      const r = validateWorkflowYaml(read(f), ctx, { strict: true });
      expect(codes(r, 'error'), f).toEqual([]);
      expect(r.ok && r.publishable, f).toBe(true);
      expect(r.graph?.nodes.length, f).toBeGreaterThan(0);
    }
  });

  it('reports YAML parse errors with line numbers', () => {
    const r = validateWorkflowYaml('id: x\nnodes: [\n  - a: 1\n', makeCtx());
    expect(r.ok).toBe(false);
    expect(r.issues[0]!.code).toBe('YAML_PARSE');
    expect(r.issues[0]!.line).toBeGreaterThan(0);
  });

  it('maps schema errors to the YAML line of the field', () => {
    const r = validateWorkflowYaml(MIN(`nodes:\n  - id: a\n    kind: system\n    name: A\n    uses: scope.check\n  - id: B-bad\n    kind: system\n    name: B\n    uses: scope.check\n`), makeCtx());
    const i = r.issues.find((x) => x.code === 'SCHEMA')!;
    expect(i.path).toBe('nodes.1.id');
    expect(i.line).toBe(9);
  });

  it('reports graph errors (unknown refs, cycles) in Spanish with the node line', () => {
    const r = validateWorkflowYaml(
      MIN(`nodes:
  - { id: a, kind: system, name: A, uses: scope.check, input: { x: "{{ nodes.b.output }}" } }
  - { id: b, kind: system, name: B, uses: scope.check, input: { x: "{{ nodes.a.output }}" } }
`),
      makeCtx(),
    );
    const i = r.issues.find((x) => x.code === 'GRAPH')!;
    expect(i.message).toMatch(/Ciclo de dependencias/);
    expect(r.graph).toBeNull();
  });

  it('unknown skill is an error, but a blocker when declared as a missing capability', () => {
    const y = MIN(`nodes:\n  - { id: triage_sentry, kind: agent, name: T, skill: sentry.triage }\n`);
    expect(codes(validateWorkflowYaml(y, makeCtx()), 'error')).toContain('UNKNOWN_SKILL');
    const r = validateWorkflowYaml(y, makeCtx(), { declaredMissing: [{ kind: 'skill', id: 'sentry.triage' }] });
    expect(r.ok).toBe(true);
    expect(r.publishable).toBe(false);
    expect(codes(r, 'blocker')).toEqual(['MISSING_CAPABILITY']);
    expect(r.issues[0]!.nodeId).toBe('triage_sentry');
  });

  it('unknown connector / gate / subworkflow / pinned agent', () => {
    const r = validateWorkflowYaml(
      MIN(`nodes:
  - { id: a, kind: system, name: A, uses: nope.connector }
  - { id: g, kind: gate, name: G, gate: human.approval }
  - { id: s, kind: subworkflow, name: S, workflow: does-not-exist }
  - { id: p, kind: agent, name: P, skill: incident.analyze, agent: red }
  - { id: q, kind: agent, name: Q, skill: incident.analyze, agent: ghost }
`),
      makeCtx(),
    );
    expect(codes(r, 'error')).toEqual(expect.arrayContaining(['UNKNOWN_CONNECTOR', 'UNKNOWN_GATE', 'UNKNOWN_WORKFLOW', 'AGENT_LACKS_SKILL', 'UNKNOWN_AGENT']));
    const gate = validateWorkflowYaml(MIN(`nodes:\n  - { id: g, kind: gate, name: G, gate: human.approval }\n`), makeCtx(), { declaredMissing: [{ kind: 'gate', id: 'human.approval' }] });
    expect(codes(gate)).toEqual(['MISSING_CAPABILITY']);
  });

  it('warns when the skill exists but no provider is online', () => {
    const ctx = makeCtx({ agents: () => [agentView('blue', 'offline')] });
    const r = validateWorkflowYaml(MIN(`nodes:\n  - { id: a, kind: agent, name: A, skill: incident.analyze }\n`), ctx);
    expect(r.ok).toBe(true);
    expect(codes(r, 'warning')).toContain('SKILL_OFFLINE');
  });

  it('checks JSONata syntax, braces in conditions and unknown roots', () => {
    const r = validateWorkflowYaml(
      MIN(`nodes:
  - { id: a, kind: system, name: A, uses: scope.check, input: { x: "{{ nodes. }}" } }
  - { id: b, kind: condition, name: B, condition: "{{ nodes.a.output.ok }}" }
  - { id: c, kind: system, name: C, uses: scope.check, when: "incident.severity = 'high' and nodes.a.output.ok", input: { y: "{{ $count(nodes.a.output.items[status='x']) }}" } }
`),
      makeCtx(),
    );
    expect(codes(r, 'error')).toEqual(expect.arrayContaining(['JSONATA_SYNTAX', 'CONDITION_WITH_BRACES']));
    const roots = r.issues.filter((i) => i.code === 'UNKNOWN_ROOT');
    expect(roots.map((i) => i.message.split('"')[1])).toEqual(['incident']); // `status` inside the filter is relative: not reported
  });

  it('skip cascade: error in strict mode, warning when editing by hand', () => {
    const y = MIN(`nodes:
  - { id: a, kind: system, name: A, uses: scope.check }
  - { id: sec, kind: system, name: Sec, uses: scope.check, when: "nodes.a.output.ok = true" }
  - { id: decide, kind: condition, name: D, condition: "nodes.sec.output.ok = true" }
`);
    const strict = validateWorkflowYaml(y, makeCtx(), { strict: true });
    expect(codes(strict, 'error')).toEqual(['SKIP_CASCADE']);
    const manual = validateWorkflowYaml(y, makeCtx());
    expect(manual.ok).toBe(true);
    expect(codes(manual, 'warning')).toEqual(expect.arrayContaining(['SKIP_CASCADE', 'OPTIONAL_OUTPUT']));
    const fixed = validateWorkflowYaml(
      y.replace('condition: "nodes.sec.output.ok = true" }', `trigger: none_failed_min_one_success, condition: "nodes.sec.status = 'skipped' or nodes.sec.output.ok = true" }`),
      makeCtx(),
      { strict: true },
    );
    expect(codes(fixed)).toEqual([]);
  });

  it('message types, loop feedback type, trigger events and duplicates', () => {
    const r = validateWorkflowYaml(
      MIN(`trigger: { event: incident.created }
nodes:
  - { id: a, kind: system, name: A, uses: scope.check, message: { type: magic } }
  - { id: b, kind: system, name: B, uses: scope.check, input: { x: "{{ nodes.a.output }}" } }
loops:
  - { id: l, from: b, to: a, when: "true", feedback: { node: b, messageType: nonsense } }
`),
      makeCtx(),
    );
    expect(codes(r, 'error').filter((c) => c === 'UNKNOWN_MESSAGE_TYPE')).toHaveLength(2);
    expect(codes(r, 'warning')).toEqual(expect.arrayContaining(['DUPLICATE_TRIGGER', 'NO_OUTCOME']));
    const ev = validateWorkflowYaml(MIN(`trigger: { event: pr.opened }\nnodes:\n  - { id: a, kind: system, name: A, uses: scope.check }\n`), makeCtx());
    expect(codes(ev, 'warning')).toContain('UNKNOWN_TRIGGER_EVENT');
  });

  it('id rules for create / modify and reserved ids', () => {
    const am = read('autonomous-maintenance.v2.yaml');
    expect(codes(validateWorkflowYaml(am, makeCtx(), { mode: 'create' }), 'error')).toContain('ID_EXISTS');
    expect(codes(validateWorkflowYaml(am, makeCtx(), { mode: 'modify', targetId: 'release' }), 'error')).toContain('ID_CHANGED');
    expect(codes(validateWorkflowYaml(am, makeCtx(), { mode: 'modify', targetId: 'autonomous-maintenance' }), 'error')).toEqual([]);
    expect(codes(validateWorkflowYaml(read('workflow-builder.v1.yaml'), makeCtx(), { mode: 'modify', targetId: 'workflow-builder' }), 'error')).toContain('RESERVED_ID');
  });

  it('warns about required skill inputs the node does not pass', () => {
    const ctx = makeCtx({
      agents: () => {
        const a = agentView('blue');
        a.profile.io = { 'incident.analyze': { input: { type: 'object', required: ['incident', 'repo'] }, output: {} } };
        return [a];
      },
    });
    const r = validateWorkflowYaml(MIN(`nodes:\n  - { id: a, kind: agent, name: A, skill: incident.analyze, input: { incident: "{{ inputs.incident }}" } }\n`), ctx);
    const i = r.issues.find((x) => x.code === 'MISSING_INPUT')!;
    expect(i.severity).toBe('warning');
    expect(i.message).toContain('"repo"');
  });
});

describe('validateWorkflowYaml — hostile or tricky input (review findings)', () => {
  it('never throws on an alias bomb', () => {
    const bomb = 'a: &a [x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b]\nd: [*c,*c,*c,*c,*c,*c,*c,*c,*c]\n';
    const r = validateWorkflowYaml(bomb, makeCtx());
    expect(r.ok).toBe(false);
    expect(r.issues[0]!.code).toBe('YAML_PARSE');
  });

  it('detects indirect subworkflow cycles (a → b → a) through published workflows', () => {
    const store = new WorkflowStore(openDb(':memory:'));
    store.registerYaml(MIN(`nodes:\n  - { id: call_a, kind: subworkflow, name: A, workflow: wf-a }\n`).replace('id: demo-wf', 'id: wf-b'), 'test');
    store.registerYaml(MIN(`nodes:\n  - { id: x, kind: system, name: X, uses: scope.check }\n`).replace('id: demo-wf', 'id: wf-a'), 'test');
    const ctx = makeCtx({ resolveWorkflow: (id, v) => store.get(id, v ?? undefined) });
    const draftA = MIN(`nodes:\n  - { id: call_b, kind: subworkflow, name: B, workflow: wf-b }\n`).replace('id: demo-wf', 'id: wf-a');
    const r = validateWorkflowYaml(draftA, ctx, { mode: 'modify', targetId: 'wf-a' });
    const i = r.issues.find((x) => x.code === 'SUBWORKFLOW_CYCLE')!;
    expect(i.severity).toBe('error');
    expect(i.message).toContain('wf-a → wf-b → wf-a');
    // wf-c pins the OLD wf-a@1 (which calls nothing): calling wf-c from the new wf-a is not a cycle
    store.registerYaml(MIN(`nodes:\n  - { id: call_a1, kind: subworkflow, name: A1, workflow: wf-a, version: 1 }\n`).replace('id: demo-wf', 'id: wf-c'), 'test');
    const viaPinned = draftA.replace('workflow: wf-b }', 'workflow: wf-c }');
    expect(codes(validateWorkflowYaml(viaPinned, ctx), 'error')).not.toContain('SUBWORKFLOW_CYCLE');
  });

  it('warns about literal URLs on HTTP connectors and literal secrets', () => {
    const r = validateWorkflowYaml(
      MIN(`nodes:
  - id: replay
    kind: system
    name: R
    uses: http.replay
    input: { baseUrl: "http://169.254.169.254", request: { method: GET, path: / }, expect: failure, apiKey: "sk-123", token: "{{ inputs.token }}" }
`),
      makeCtx(),
    );
    expect(codes(r, 'warning')).toEqual(expect.arrayContaining(['LITERAL_BASEURL', 'LITERAL_SECRET']));
    expect(r.issues.filter((i) => i.code === 'LITERAL_SECRET').map((i) => i.path)).toEqual(['nodes.0.input.apiKey']);
  });
});

describe('workflow diff', () => {
  it('v1 → v2: security added, decide changed, line stats', () => {
    const d = workflowDiff(read('autonomous-maintenance.v1.yaml'), read('autonomous-maintenance.v2.yaml'));
    expect(d.structural!.nodesAdded).toEqual(['security']);
    expect(d.structural!.nodesChanged.map((c) => c.id)).toContain('decide');
    expect(d.structural!.nodesChanged.find((c) => c.id === 'decide')!.fields).toEqual(expect.arrayContaining(['condition', 'dependsOn']));
    expect(d.stats.added).toBeGreaterThan(10);
    const adds = d.lines.filter((l) => l.op === 'add');
    expect(adds.every((l) => l.b !== null && l.a === null)).toBe(true);
  });

  it('line diff keeps unchanged lines and numbers both sides', () => {
    const { lines, stats } = lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
    expect(lines.map((l) => `${l.op}:${l.text}`)).toEqual(['eq:a', 'del:b', 'add:B', 'eq:c', 'add:d']);
    expect(stats).toEqual({ added: 2, removed: 1 });
    expect(lines[3]).toMatchObject({ a: 3, b: 3 });
  });

  it('create drafts diff against nothing', () => {
    const d = workflowDiff(null, read('release.v1.yaml'));
    expect(d.stats.removed).toBe(0);
    expect(d.structural!.nodesAdded).toEqual(['authorize', 'merge', 'verify_deploy']);
  });
});

describe('yaml-edit', () => {
  const y = read('autonomous-maintenance.v2.yaml');

  it('sets node fields and loop limits keeping comments and the rest of the text', () => {
    const out = applyNodeEdits(y, [
      { op: 'set', nodeId: 'security', field: 'when', value: '$count(nodes.analyze.output.plan.filesInvolved) > 1' },
      { op: 'set', nodeId: 'decide', field: 'trigger', value: 'none_failed_min_one_success' },
      { op: 'set_loop', loopId: 'qa_feedback', field: 'maxIterations', value: 2 },
      { op: 'set', nodeId: 'qa', field: 'retry.max', value: 2 },
    ]);
    expect(out).toContain('# v2 = v1 + VIOLET');
    expect(out).toContain("# VIOLET's review of the previous iteration");
    expect(out).toContain('when: $count(nodes.analyze.output.plan.filesInvolved) > 1');
    expect(out).toMatch(/maxIterations: 2/);
    const d = workflowDiff(y, out);
    expect(d.structural!.nodesChanged.map((c) => c.id).sort()).toEqual(['decide', 'qa', 'security']);
    expect(d.structural!.loopsChanged).toEqual([{ id: 'qa_feedback', fields: ['maxIterations'] }]);
    // untouched long lines are not folded
    expect(out).toContain(`condition: "nodes.qa.output.verdict = 'pass' and nodes.scope_check.output.ok = true and nodes.security.output.verdict != 'fail'"`);
  });

  it('removes nodes and their explicit dependencies; rejects fields that do not fit the kind', () => {
    const out = applyNodeEdits(y, [{ op: 'remove_node', nodeId: 'security' }]);
    expect(out).not.toMatch(/id: security/);
    expect(out).toContain('dependsOn: [qa, scope_check]');
    expect(() => applyNodeEdits(y, [{ op: 'set', nodeId: 'decide', field: 'skill', value: 'x' }])).toThrow(/no aplica/);
    expect(() => applyNodeEdits(y, [{ op: 'set', nodeId: 'ghost', field: 'name', value: 'x' }])).toThrow(/No existe el nodo/);
    expect(() => applyNodeEdits(y, [{ op: 'set', nodeId: 'qa', field: 'name', value: '' }])).toThrow(/vacío/);
  });

  it('stamps the version number', () => {
    expect(setVersion(y, 7)).toMatch(/^version: 7$/m);
    expect(setVersion(y, 7).split('\n').length).toBe(y.split('\n').length); // only that line changes
  });

  it('keeps valid YAML for any indentation style (sequences not indented under their key, 4-space maps)', () => {
    const flat = `id: demo\nversion: 1\nname: Demo\nnodes:\n- id: a\n  kind: system\n  name: A\n  uses: scope.check\n- id: b\n  kind: system\n  name: B\n  uses: scope.check\n  dependsOn:\n  - a\n`;
    const four = `id: demo\nversion: 1\nname: Demo\nnodes:\n    -   id: a\n        kind: system\n        name: A\n        uses: scope.check\n    -   id: b\n        kind: system\n        name: B\n        uses: scope.check\n        dependsOn:\n            - a\n`;
    expect(parse(four)).toMatchObject({ nodes: [{ id: 'a' }, { id: 'b' }] });
    for (const src of [flat, four]) {
      const v = setVersion(src, 5);
      expect(parse(v)).toMatchObject({ version: 5, nodes: [{ id: 'a' }, { id: 'b', dependsOn: ['a'] }] });
      const e = applyNodeEdits(src, [{ op: 'set', nodeId: 'a', field: 'name', value: 'Alpha 2' }, { op: 'remove_node', nodeId: 'b' }]);
      expect(parse(e)).toMatchObject({ nodes: [{ id: 'a', name: 'Alpha 2' }] });
    }
  });
});
