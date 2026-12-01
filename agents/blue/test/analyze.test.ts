import { describe, expect, it } from 'vitest';
import { PlanSchema, type Plan } from '@nexus/contracts/skills/maintenance';

import { collectQaFeedback, collectSimilar, normalizePlan, parseStackFunctions } from '../src/analyze.ts';

const STACK = `TypeError: Cannot read properties of undefined (reading 'percent')
    at applyCoupon (/var/task/src/pricing.js:42:31)
    at computeTotals (/var/task/src/pricing.js:80:20)
    at Object.handler (/var/task/api/checkout.js:12:5)
    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)
    at Module.wrapped (/var/task/node_modules/x/index.js:1:1)`;

const basePlan = {
  version: 9,
  title: 'Ignorar cupones desconocidos',
  problem: 'p',
  rootCause: 'r',
  confidence: 1.4,
  recurrence: { isRecurring: true, relatedIncidentKeys: ['incident:ghost'], pattern: 'x', explanation: 'e' },
  strategy: 'structural',
  filesInvolved: ['./src/pricing.ts', '.github/workflows/x.yml'],
  steps: ['s'],
  expectedChanges: [{ file: './src/validation.ts', change: 'nuevo' }],
  risks: [],
  acceptanceCriteria: ['c'],
  testHints: [],
  revisionNotes: 'old',
  knowledgeUsed: ['rule:coupons', ' rule:coupons '],
} as Plan;

describe('BLUE helpers', () => {
  it('extracts repo functions from the stack trace', () => {
    expect(parseStackFunctions(STACK).map((f) => f.fn)).toEqual(['applyCoupon', 'computeTotals']);
    expect(parseStackFunctions(STACK)[0]!.file).toBe('src/pricing.js');
  });

  it('normalizes the plan (version, revision notes, related keys, paths)', () => {
    const p = normalizePlan(basePlan, { iteration: 1, similarKeys: ['incident:inc_1'], knownKeys: new Set() });
    expect(p.version).toBe(1);
    expect(p.revisionNotes).toBeNull();
    expect(p.filesInvolved).toEqual(['src/pricing.ts', 'src/validation.ts']);
    expect(p.recurrence.relatedIncidentKeys).toEqual(['incident:inc_1']);
    expect(p.confidence).toBe(1);
    expect(p.knowledgeUsed).toEqual(['rule:coupons']);
    expect(PlanSchema.safeParse(p).success).toBe(true);
    const p2 = normalizePlan({ ...basePlan, revisionNotes: null }, { iteration: 2, similarKeys: [], knownKeys: new Set() });
    expect(p2.revisionNotes).toBeTruthy();
    expect(p2.recurrence.relatedIncidentKeys).toEqual([]);
  });

  it('merges similar incidents from input and context; collects QA feedback', () => {
    const s = collectSimilar({ matches: [{ key: 'incident:inc_1', title: 'Cupón', score: 0.9, reason: 'same component', solutions: [{ key: 'solution:run_1', label: 'Sol' }], patterns: [] }] }, null);
    expect(s[0]).toMatchObject({ key: 'incident:inc_1', solutions: ['solution:run_1 Sol'] });
    const fb = { verdict: 'fail', failures: [] };
    const inbox = [{ type: 'qa.report', content: { summary: 'x', data: fb } }, { type: 'plan', content: { summary: 'y', data: {} } }] as never;
    expect(collectQaFeedback(fb, inbox)).toHaveLength(1);
  });
});
