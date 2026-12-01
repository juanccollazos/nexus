import { describe, it, expect } from 'vitest';
import { evaluate, evaluateCondition, resolveTemplates, TemplateError } from '../src/engine/templates.ts';

const scope = {
  inputs: { incident: { id: 'inc_1', tags: ['a', 'b'] } },
  nodes: {
    triage: { status: 'completed', output: { files: ['src/x.ts'], incidentKey: 'incident:inc_1', count: 3, title: 'Boom' }, iteration: 1 },
    plan: {
      status: 'completed',
      output: { expectedChanges: [{ file: 'src/a.ts' }], many: [{ file: 'a' }, { file: 'b' }] },
      iteration: 1,
    },
    qa: { status: 'pending', output: null, iteration: 1 },
  },
  run: { id: 'run_1', iteration: 2, options: { chaos: true } },
  loop: { iteration: 2, feedback: { verdict: 'fail' }, previous: { plan: { output: { v: 1 } } } },
};

describe('templates', () => {
  it('returns the raw value for a single template', async () => {
    expect(await resolveTemplates('{{ nodes.triage.output.files }}', scope)).toEqual(['src/x.ts']);
    expect(await resolveTemplates('  {{ nodes.triage.output.count }} ', scope)).toBe(3);
    expect(await resolveTemplates('{{ inputs.incident }}', scope)).toEqual({ id: 'inc_1', tags: ['a', 'b'] });
    expect(await resolveTemplates('{{ run.options.chaos = true and run.iteration = 1 }}', scope)).toBe(false);
  });

  it('interpolates strings with several templates or surrounding text', async () => {
    expect(await resolveTemplates('Run {{ run.id }} it {{ run.iteration }}', scope)).toBe('Run run_1 it 2');
    expect(await resolveTemplates('files: {{ nodes.triage.output.files }}', scope)).toBe('files: ["src/x.ts"]');
    expect(await resolveTemplates('x{{ nodes.qa.output.verdict }}y', scope)).toBe('xy');
  });

  it('resolves recursively through arrays and objects', async () => {
    const out = await resolveTemplates(
      { a: ['{{ nodes.triage.output.title }}', { b: '{{ loop.feedback }}' }], plain: 'tests/', n: 5, k: '{{ [nodes.triage.output.incidentKey] }}' },
      scope,
    );
    expect(out).toEqual({ a: ['Boom', { b: { verdict: 'fail' } }], plain: 'tests/', n: 5, k: ['incident:inc_1'] });
  });

  it('maps undefined to null', async () => {
    expect(await resolveTemplates('{{ nodes.qa.output.verdict }}', scope)).toBeNull();
    expect(await resolveTemplates('{{ loop.previous.ghost.output.plan }}', scope)).toBeNull();
    expect(await resolveTemplates({ x: '{{ nope }}' }, scope)).toEqual({ x: null });
    expect(await resolveTemplates(undefined, scope)).toBeNull();
  });

  it('JSONata mapping collapses single-element arrays', async () => {
    expect(await resolveTemplates('{{ nodes.plan.output.expectedChanges.file }}', scope)).toBe('src/a.ts');
    expect(await resolveTemplates('{{ nodes.plan.output.many.file }}', scope)).toEqual(['a', 'b']);
    expect(await resolveTemplates('{{ loop.previous.plan.output.v }}', scope)).toBe(1);
  });

  it('evaluates conditions with JS-like truthiness', async () => {
    expect((await evaluateCondition("nodes.triage.status = 'completed'", scope)).result).toBe(true);
    expect((await evaluateCondition("nodes.qa.output.verdict = 'pass'", scope)).result).toBe(false);
    expect((await evaluateCondition('nodes.qa.output', scope)).result).toBe(false);
    expect((await evaluateCondition('[]', scope)).result).toBe(false);
    expect(await evaluateCondition('nodes.triage.output.count', scope)).toEqual({ result: true, value: 3 });
  });

  it('throws TemplateError on invalid expressions', async () => {
    await expect(evaluate('nodes.(', scope)).rejects.toBeInstanceOf(TemplateError);
    await expect(resolveTemplates('{{ $notAFunction() }}', scope)).rejects.toBeInstanceOf(TemplateError);
  });
});
