import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ClaudeCliProvider } from '@nexus/agent-sdk';
import { planPaths, prBody, prTitle, type ImplementPlan } from '../src/implement.ts';
import { checkEditPath, checkShrink, codeEditsSchemaFor, findElision, protectedCategory, syntaxErrors, validateEdits } from '../src/validate.ts';

const PRICING = Array.from({ length: 60 }, (_, i) => `export const c${i} = ${i};`).join('\n') + '\n';
const policy = (planFiles: string[] = ['src/pricing.ts', 'src/validation.ts'], files: Record<string, string> = { 'src/pricing.ts': PRICING }) => ({
  planFiles,
  readCurrent: (p: string) => files[p] ?? null,
});

const plan: ImplementPlan = {
  version: 2,
  title: 'Ignorar cupones desconocidos',
  problem: 'Un cupón desconocido rompe el checkout',
  rootCause: 'applyCoupon lee COUPONS[code].percent sin validar',
  strategy: 'structural',
  filesInvolved: ['./src/pricing.ts', '/abs/evil.ts', '../x.ts'],
  steps: ['Validar el código del cupón', 'Añadir advertencia'],
  expectedChanges: [{ file: 'src/validation.ts', change: 'nuevo' }],
  acceptanceCriteria: ['"NOEXISTE" ⇒ descuento 0 y advertencia'],
  risks: [],
  revisionNotes: 'Cubre cupones en minúsculas',
  recurrence: { isRecurring: true, relatedIncidentKeys: ['incident:inc_1'], explanation: 'Mismo componente' },
};

describe('edit paths (normalized before any check)', () => {
  const allowed = new Set(['src/pricing.ts', 'package.json']);
  it('normalizes and accepts ordinary source paths', () => {
    expect(checkEditPath('./src//pricing.ts', allowed)).toEqual({ ok: true, path: 'src/pricing.ts', skip: null });
    expect(checkEditPath('src\\new.ts', allowed)).toEqual({ ok: true, path: 'src/new.ts', skip: null });
  });

  it('rejects traversal, absolute paths, .git/ and .github/', () => {
    for (const p of ['../outside.ts', 'src/../../x.ts', 'src/../pricing.ts', '/etc/passwd', 'C:/x.ts', '.git/config', 'a/.git/HEAD', '.github/workflows/ci.yml', './.GITHUB/x.yml', ''])
      expect(checkEditPath(p, allowed).ok, p).toBe(false);
  });

  it('refuses tests/**, package.json, lockfiles and config unless the plan lists them; drops QA tests', () => {
    expect(checkEditPath('package.json', allowed).ok).toBe(true); // listed in the plan
    for (const p of ['tests/pricing.test.ts', 'pnpm-lock.yaml', 'package-lock.json', 'sub/package.json', 'vitest.config.ts', 'tsconfig.json', 'tsconfig.build.json', 'vercel.json', '.env', '.npmrc']) {
      const r = checkEditPath(p, allowed);
      expect(r.ok, p).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/el plan no lo incluye/);
    }
    expect(checkEditPath('tests/nexus/inc_1.test.ts', allowed)).toMatchObject({ ok: true, path: 'tests/nexus/inc_1.test.ts', skip: expect.stringContaining('QA') });
    expect(protectedCategory('src/pricing.ts')).toBeNull();
  });

  it('planPaths keeps only valid, normalized plan paths', () => {
    expect(planPaths(plan)).toEqual(['src/pricing.ts', 'src/validation.ts']);
  });
});

describe('content checks', () => {
  it('detects elision markers but not spread syntax or normal comments', () => {
    for (const c of ['// ...', 'export const a = 1;\n  /* … */\n', '// ... rest of the file', '// existing code', '// ... código existente ...', '// resto del código sin cambios', '...', '{/* ... */}'])
      expect(findElision(c), c).not.toBeNull();
    for (const c of ['const { a, ...rest } = o;', 'f(...args);', '// Previous implementation threw on unknown coupons', "const u = 'https://x.dev/a';", '// El total se mantiene sin cambios', '// Validar cantidades (1..99)'])
      expect(findElision(c), c).toBeNull();
    expect(findElision('const a = 1;\n// ... existing code ...\n')?.line).toBe(2);
  });

  it('flags a >70 % shrink of a >40-line file only', () => {
    expect(checkShrink('src/pricing.ts', PRICING, 'export const c0 = 0;\n')).toMatch(/pasaría de 60 a 1 líneas/);
    expect(checkShrink('src/pricing.ts', PRICING, PRICING.split('\n').slice(0, 30).join('\n'))).toBeNull(); // −50 %
    expect(checkShrink('src/small.ts', 'a\nb\nc\n', 'a\n')).toBeNull(); // ≤ 40 lines
    expect(checkShrink('src/new.ts', null, 'x')).toBeNull();
  });

  it('syntax-checks TS/JS/TSX with ts.transpileModule and JSON with JSON.parse', () => {
    expect(syntaxErrors('src/a.ts', 'export function f(x: number) { return x +; }')[0]).toMatch(/^src\/a\.ts:1:\d+ TS1109/);
    expect(syntaxErrors('src/a.ts', 'export type T = { a: number };\nexport const f = (t: T): number => t.a;\n')).toEqual([]);
    expect(syntaxErrors('src/a.js', 'export const f = (x: number) => x;')[0]).toMatch(/TS8010/);
    expect(syntaxErrors('src/c.tsx', 'export const C = () => <div>{1}</div>;')).toEqual([]);
    expect(syntaxErrors('data.json', '{"a":1,}')[0]).toMatch(/JSON inválido/);
    expect(syntaxErrors('README.md', '# ...')).toEqual([]);
  });

  it('validateEdits reports every violation with its index and field', () => {
    const issues = validateEdits(
      [
        { path: 'src/pricing.ts', content: 'export const c0 = 0;\n// ... rest of the file\n' },
        { path: '../evil.ts', content: 'x' },
        { path: 'src/validation.ts', content: 'export function v( {' },
        { path: 'tests/nexus/inc_1.test.ts', content: '// ...' }, // dropped later, not validated
        { path: 'package.json', content: '{}' },
        { path: './src/pricing.ts', content: PRICING },
      ],
      policy(),
    );
    expect(issues.map((i) => [i.index, i.field])).toEqual([
      [0, 'content'],
      [0, 'content'],
      [1, 'path'],
      [2, 'content'],
      [4, 'path'],
      [5, 'path'],
    ]);
    expect(validateEdits([{ path: 'src/pricing.ts', content: PRICING.replace('c0 = 0', 'c0 = 1') }], policy())).toEqual([]);
  });

  it('codeEditsSchemaFor turns violations into schema issues', () => {
    const schema = codeEditsSchemaFor(policy());
    const bad = schema.safeParse({ edits: [{ path: '/etc/passwd', content: 'x', reason: 'r' }], commitMessage: 'm', outOfScope: [], notes: '' });
    expect(bad.success).toBe(false);
    if (!bad.success) expect(bad.error.issues[0]).toMatchObject({ path: ['edits', 0, 'path'], message: expect.stringContaining('ruta absoluta') });
    const ok = schema.safeParse({ edits: [{ path: 'src/validation.ts', content: 'export const ok = true;\n', reason: 'r' }], commitMessage: 'm', outOfScope: [], notes: '' });
    expect(ok.success).toBe(true);
  });
});

describe('refinement + SDK repair (fake claude CLI)', () => {
  it('re-asks the LLM once with the validation errors and accepts the repaired edits', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'red-fake-'));
    const bin = path.join(dir, 'claude');
    fs.writeFileSync(
      bin,
      String.raw`#!/usr/bin/env node
const fs = require('fs');
const dir = process.env.FAKE_DIR;
const n = fs.existsSync(dir + '/count') ? Number(fs.readFileSync(dir + '/count', 'utf8')) + 1 : 1;
fs.writeFileSync(dir + '/count', String(n));
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.writeFileSync(dir + '/stdin' + n, stdin);
  const content = n === 1 ? 'export const c0 = 0;\n// ... rest of the file unchanged\n' : 'export const fixed = true;\n'.repeat(1);
  const edits = { edits: [{ path: n === 1 ? 'src/pricing.ts' : 'src/validation.ts', content, reason: 'r' }], commitMessage: 'fix: x', outOfScope: [], notes: '' };
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, structured_output: edits, usage: {}, modelUsage: {} }));
});
`,
      { mode: 0o755 },
    );
    const p = new ClaudeCliProvider({ agentId: 'red', bin, timeoutSec: 30, effort: null, env: { FAKE_DIR: dir } });
    const out = await p.generate({ system: 'S', prompt: 'P', schema: codeEditsSchemaFor(policy()), purpose: 'edits' });
    expect(out.edits[0]!.path).toBe('src/validation.ts');
    const second = fs.readFileSync(path.join(dir, 'stdin2'), 'utf8');
    expect(second).toContain('IMPORTANTE: tu respuesta anterior fue inválida');
    expect(second).toMatch(/marcador de código omitido|pasaría de 60 a 2 líneas/);
  });
});

describe('PR title and body', () => {
  it('prefixes the title and renders incident, strategy, steps, criteria, revision and run link', () => {
    expect(prTitle({ title: 'Ignorar cupones desconocidos' })).toBe('[NEXUS] Ignorar cupones desconocidos');
    expect(prTitle({ title: 'x'.repeat(400) })).toHaveLength(250);
    const body = prBody({ plan, incidentId: 'inc_1', runId: 'run_abc', iteration: 2, chaos: false, uiBase: 'http://localhost:5173' });
    expect(body).toContain('`inc_1` — Un cupón desconocido rompe el checkout');
    expect(body).toContain('## Causa raíz\napplyCoupon lee COUPONS[code].percent sin validar');
    expect(body).toContain('## Estrategia: estructural');
    expect(body).toContain('Incidente recurrente (incident:inc_1). Mismo componente');
    expect(body).toContain('## Pasos del plan (v2)\n1. Validar el código del cupón\n2. Añadir advertencia');
    expect(body).toContain('- [ ] "NOEXISTE" ⇒ descuento 0 y advertencia');
    expect(body).toContain('## Revisión del plan\nCubre cupones en minúsculas');
    expect(body).toContain('Run: http://localhost:5173/runs/run_abc · iteración 2');
    expect(body).not.toContain('Simulacro de caos');
    const chaos = prBody({ plan: { ...plan, strategy: 'patch', recurrence: null, revisionNotes: null }, incidentId: null, runId: 'r', iteration: 1, chaos: true, uiBase: 'u' });
    expect(chaos).toContain('## Estrategia: parche');
    expect(chaos).toContain('Sin recurrencia conocida.');
    expect(chaos).toContain('Simulacro de caos');
    expect(chaos).not.toContain('## Revisión del plan');
  });
});
