import { describe, expect, it } from 'vitest';
import { QAOutputSchema } from '@nexus/contracts/skills/maintenance';
import { hashCriteria, parseMeta, withMeta } from '../src/meta.ts';
import { diagnose, testPathFor } from '../src/qa.ts';
import { QaInputSchema } from '../src/schemas.ts';
import {
  buildLogsExcerpt,
  computeVerdict,
  evaluateCriteria,
  extractExpectedActual,
  failuresForOutput,
  parseVitestReport,
} from '../src/vitest-report.ts';

const REPO = '/ws/nexus-demo-shop';
const TEST = 'tests/nexus/inc_42.test.ts';

const sample = {
  numTotalTestSuites: 5,
  numPassedTestSuites: 3,
  numFailedTestSuites: 2,
  numTotalTests: 4,
  numPassedTests: 3,
  numFailedTests: 1,
  numPendingTests: 0,
  numTodoTests: 0,
  startTime: 1_700_000_000_000,
  success: false,
  testResults: [
    {
      name: `${REPO}/tests/pricing.test.ts`,
      status: 'passed',
      message: '',
      startTime: 1_700_000_000_100,
      endTime: 1_700_000_000_300,
      assertionResults: [
        { ancestorTitles: ['computeTotals'], fullName: 'computeTotals suma el subtotal', title: 'suma el subtotal', status: 'passed', duration: 2, failureMessages: [] },
        { ancestorTitles: ['computeTotals'], fullName: 'computeTotals aplica el cupón BIENVENIDA', title: 'aplica el cupón BIENVENIDA', status: 'passed', duration: 1, failureMessages: [] },
      ],
    },
    {
      name: `${REPO}/${TEST}`,
      status: 'failed',
      message: '',
      startTime: 1_700_000_000_200,
      endTime: 1_700_000_000_900,
      assertionResults: [
        {
          ancestorTitles: ['B1 cupón desconocido'],
          fullName: 'B1 cupón desconocido ignora cupones desconocidos con advertencia',
          title: 'ignora cupones desconocidos con advertencia',
          status: 'passed',
          duration: 3,
          failureMessages: [],
        },
        {
          ancestorTitles: ['B2 cantidades'],
          fullName: 'B2 cantidades rechaza cantidades decimales',
          title: 'rechaza cantidades decimales',
          status: 'failed',
          duration: 4,
          failureMessages: [
            `\u001b[31mAssertionError: expected 5 to be 4 // Object.is equality\u001b[39m\n    at ${REPO}/${TEST}:12:5\n    at file:///ws/nexus-demo-shop/node_modules/@vitest/runner/dist/index.js:153:14`,
          ],
          location: null,
        },
      ],
    },
    {
      name: `${REPO}/tests/nexus/broken.test.ts`,
      status: 'failed',
      message: `Failed to load url ../../src/nope (resolved id: ../../src/nope) in ${REPO}/tests/nexus/broken.test.ts. Does the file exist?`,
      assertionResults: [],
    },
  ],
};

describe('parseVitestReport', () => {
  const rep = parseVitestReport(sample, REPO);

  it('counts tests and makes paths repo-relative', () => {
    expect(rep).toMatchObject({ total: 4, passed: 3, failed: 1, skipped: 0 });
    expect(rep.files).toEqual(['tests/pricing.test.ts', TEST, 'tests/nexus/broken.test.ts']);
    expect(rep.durationMs).toBe(800);
  });

  it('extracts test, file, line, message and expected/actual from a failed assertion', () => {
    expect(rep.failures).toHaveLength(1);
    expect(rep.failures[0]).toEqual({
      test: 'B2 cantidades rechaza cantidades decimales',
      file: TEST,
      line: 12,
      message: 'AssertionError: expected 5 to be 4 // Object.is equality',
      expected: '4',
      actual: '5',
    });
  });

  it('reports suite-level collection errors separately and as failures for the output', () => {
    expect(rep.suiteErrors).toEqual([{ file: 'tests/nexus/broken.test.ts', message: expect.stringContaining('Failed to load url') }]);
    const out = failuresForOutput(rep);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ test: '(carga del archivo de pruebas)', file: 'tests/nexus/broken.test.ts', expected: null, actual: null });
  });

  it('prefers the reported location line and uses wall time when given', () => {
    const r = parseVitestReport(
      { testResults: [{ name: `${REPO}/${TEST}`, status: 'failed', assertionResults: [{ title: 't', fullName: 't', status: 'failed', failureMessages: ['Error: boom'], location: { line: 33, column: 3 } }] }] },
      REPO,
      1234,
    );
    expect(r.failures[0]!.line).toBe(33);
    expect(r.durationMs).toBe(1234);
  });

  it('handles empty/garbage reports', () => {
    expect(parseVitestReport(null, REPO)).toMatchObject({ total: 0, failures: [], suiteErrors: [] });
  });
});

describe('extractExpectedActual', () => {
  it('parses chai equality and comparison messages', () => {
    expect(extractExpectedActual("AssertionError: expected 'COP 10' to strictly equal 'COP 9'")).toEqual({ actual: "'COP 10'", expected: "'COP 9'" });
    expect(extractExpectedActual('AssertionError: expected { discount: +0 } to deeply equal { discount: 50 }')).toEqual({
      actual: '{ discount: +0 }',
      expected: '{ discount: 50 }',
    });
    expect(extractExpectedActual('AssertionError: expected 120 to be less than or equal to 99')).toEqual({ actual: '120', expected: 'be less than or equal to 99' });
  });
  it('parses throw assertions and jest-style diffs', () => {
    expect(extractExpectedActual('AssertionError: expected [Function] to throw an error')).toEqual({ actual: 'no lanzó error', expected: 'lanzar un error' });
    expect(extractExpectedActual("AssertionError: expected [Function] to throw error including 'cupón' but got 'x'").expected).toBe("lanzar un error including 'cupón' but got 'x'");
    expect(extractExpectedActual('Error: mismatch\nExpected: 400\nReceived: 500')).toEqual({ expected: '400', actual: '500' });
    expect(extractExpectedActual('TypeError: Cannot read properties of undefined')).toEqual({ expected: null, actual: null });
  });
});

describe('criteria mapping and verdict', () => {
  const criteria = [
    'Un cupón desconocido se ignora con una advertencia y no rompe el checkout',
    'Las cantidades deben ser enteros entre 1 y 99',
    'Las monedas soportadas siguen funcionando',
  ];
  const mapping = [
    { criterion: criteria[0]!, cases: ['ignora cupones desconocidos con advertencia'] },
    { criterion: criteria[1]!, cases: ['rechaza cantidades decimales', 'rechaza cantidades negativas'] },
  ];

  it('met = every mapped case found and passed; unmapped = suite passed', () => {
    const rep = parseVitestReport(sample, REPO);
    const res = evaluateCriteria(criteria, mapping, rep, TEST);
    expect(res.map((r) => r.met)).toEqual([true, false, false]);
    expect(res[1]!.evidence).toContain('Fallan: "rechaza cantidades decimales"');
    expect(res[1]!.evidence).toContain('No ejecutados: "rechaza cantidades negativas"');
    expect(res[2]!.evidence).toContain('Sin casos mapeados');
    expect(computeVerdict(rep)).toBe('fail');
  });

  it('passes when everything passes and no file failed to load', () => {
    const clean = structuredClone(sample);
    clean.testResults = clean.testResults.slice(0, 2);
    clean.testResults[1]!.status = 'passed';
    clean.testResults[1]!.assertionResults![1]!.status = 'passed';
    clean.testResults[1]!.assertionResults![1]!.failureMessages = [];
    const rep = parseVitestReport(clean, REPO);
    expect(computeVerdict(rep)).toBe('pass');
    const res = evaluateCriteria(criteria, [mapping[0]!, { criterion: criteria[1]!, cases: ['B2 cantidades rechaza cantidades decimales'] }], rep, TEST);
    expect(res.every((r) => r.met)).toBe(true);
  });

  it('fails when no test ran', () => {
    expect(computeVerdict(parseVitestReport({ testResults: [] }, REPO))).toBe('fail');
  });

  it('diagnoses failures deterministically in Spanish', () => {
    const rep = parseVitestReport({ ...sample, testResults: sample.testResults.slice(0, 2) }, REPO);
    const res = evaluateCriteria(criteria, mapping, rep, TEST);
    const d = diagnose('fail', rep, res, TEST, 'abcdef1234567890');
    expect(d.suspectedCause).toContain('no cumple');
    expect(d.suspectedCause).toContain('Las cantidades deben ser enteros entre 1 y 99');
    expect(d.recommendation).toContain('corrección general y robusta de la causa raíz');
    expect(d.recommendation).not.toContain('estructural');
    const ok = diagnose('pass', rep, res, TEST, 'abcdef1234567890');
    expect(ok.suspectedCause).toBeNull();
    expect(ok.recommendation).toContain('abcdef12');
  });

  it('builds an ANSI-free logs excerpt of at most 4 KB', () => {
    const rep = parseVitestReport(sample, REPO);
    const text = buildLogsExcerpt(rep, '\u001b[31m' + 'x'.repeat(20_000) + '\u001b[39m');
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).not.toContain('\u001b[');
    expect(text).toContain('rechaza cantidades decimales');
  });
});

describe('test file meta + QA output', () => {
  it('round-trips the nexus-meta header and replaces an old one', () => {
    const meta = { criteriaHash: hashCriteria(['a', 'b']), mapping: [{ criterion: 'a', cases: ['x'] }], cases: ['x'] };
    const content = withMeta("import { it } from 'vitest';\nit('x', () => {});\n", meta);
    expect(content.startsWith('// nexus-meta: ')).toBe(true);
    expect(parseMeta(content)).toEqual(meta);
    const again = withMeta(content, { ...meta, cases: ['y'] });
    expect(again.match(/nexus-meta/g)).toHaveLength(1);
    expect(parseMeta(again)!.cases).toEqual(['y']);
    expect(parseMeta('no header')).toBeNull();
    expect(hashCriteria(['a  ', ' b'])).toBe(hashCriteria(['a', 'b']));
    expect(hashCriteria(['a'])).not.toBe(hashCriteria(['a', 'b']));
  });

  it('sanitizes the canonical test path', () => {
    expect(testPathFor('inc_9f1c2a', 'run_1')).toBe('tests/nexus/inc_9f1c2a.test.ts');
    expect(testPathFor('../../etc/passwd', 'run_1')).toBe('tests/nexus/etc-passwd.test.ts');
    expect(testPathFor(undefined, 'run_77')).toBe('tests/nexus/run_77.test.ts');
  });

  it('accepts the workflow input shape and produces schema-valid output pieces', () => {
    const input = QaInputSchema.parse({
      plan: { version: 1, title: 'Fix', acceptanceCriteria: ['c1'], filesInvolved: ['src/pricing.ts'], extra: true },
      changes: { repo: 'juanccollazos/nexus-demo-shop', branch: 'nexus/run_1', prNumber: '7', headSha: 'abc', changedFiles: ['src/pricing.ts'] },
      incident: { incidentId: 'inc_1', title: 'TypeError', error: { name: 'TypeError', message: 'x' } },
      iteration: 2,
    });
    expect(input.changes.prNumber).toBe(7);
    const rep = parseVitestReport(sample, REPO);
    const out = QAOutputSchema.parse({
      verdict: computeVerdict(rep),
      repo: input.changes.repo,
      prNumber: input.changes.prNumber,
      headSha: 'abc',
      approvalId: null,
      summary: { total: rep.total, passed: rep.passed, failed: rep.failed, durationMs: rep.durationMs },
      failures: failuresForOutput(rep),
      criteria: evaluateCriteria(['c1'], [], rep, TEST),
      testsAdded: [{ path: TEST, cases: ['x'] }],
      logsExcerpt: buildLogsExcerpt(rep),
      suspectedCause: 'x',
      recommendation: 'y',
    });
    expect(out.verdict).toBe('fail');
  });
});
