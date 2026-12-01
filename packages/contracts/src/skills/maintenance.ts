/**
 * Skill I/O contracts for the Autonomous Software Maintenance agents.
 *
 * IMPORTANT: core MUST NOT import this file — the orchestrator is domain-agnostic. Only agents,
 * workflow YAML (by field name) and the UI (for rich rendering) depend on these shapes.
 * `z.toJSONSchema(...)` of these schemas is published in each agent card (`profile.io`) and
 * passed to the LLM as `--json-schema` where the LLM produces the object directly.
 * VIOLET (Go) mirrors SecurityReviewOutputSchema by hand in agents/violet.
 */
import { z } from 'zod';

export const SKILLS = {
  analyze: 'incident.analyze', // BLUE
  implement: 'code.implement', // RED
  merge: 'code.merge', // RED
  qa: 'qa.validate', // YELLOW
  learn: 'knowledge.update', // GREEN
  securityReview: 'security.review', // VIOLET (Go)
} as const;

// ---- BLUE: incident.analyze --------------------------------------------------------------------
export const PlanSchema = z.object({
  version: z.number().int().min(1), // plan revision (= workflow iteration)
  title: z.string(),
  problem: z.string(),
  rootCause: z.string(),
  confidence: z.number().min(0).max(1),
  recurrence: z.object({
    isRecurring: z.boolean(),
    relatedIncidentKeys: z.array(z.string()), // Brain keys, e.g. "incident:inc_123"
    pattern: z.string().nullable(), // e.g. "Unvalidated user input in pricing module"
    explanation: z.string(),
  }),
  strategy: z.enum(['patch', 'structural']),
  filesInvolved: z.array(z.string()), // repo-relative
  steps: z.array(z.string()),
  expectedChanges: z.array(z.object({ file: z.string(), change: z.string() })),
  risks: z.array(z.string()),
  acceptanceCriteria: z.array(z.string()).min(1),
  testHints: z.array(z.string()),
  /** When revising after a QA failure: what changed vs the previous plan and why. */
  revisionNotes: z.string().nullable(),
  knowledgeUsed: z.array(z.string()), // Brain keys the analysis relied on
});
export type Plan = z.infer<typeof PlanSchema>;
export const AnalyzeOutputSchema = z.object({ plan: PlanSchema });
export type AnalyzeOutput = z.infer<typeof AnalyzeOutputSchema>;

// ---- RED: code.implement -----------------------------------------------------------------------
export const ImplementOutputSchema = z.object({
  repo: z.string(), // owner/name
  branch: z.string(),
  baseBranch: z.string(),
  prNumber: z.number().int(),
  prUrl: z.string(),
  headSha: z.string(),
  commits: z.array(z.object({ sha: z.string(), message: z.string() })),
  changedFiles: z.array(z.string()),
  diffStat: z.string(),
  outOfScope: z.array(z.object({ file: z.string(), justification: z.string() })),
  notes: z.string(),
  chaosApplied: z.boolean(),
});
export type ImplementOutput = z.infer<typeof ImplementOutputSchema>;

/** What the LLM returns to RED (full-file rewrites keep it provider-agnostic). */
export const CodeEditsSchema = z.object({
  edits: z.array(z.object({ path: z.string(), content: z.string(), reason: z.string() })).min(1),
  commitMessage: z.string(),
  outOfScope: z.array(z.object({ file: z.string(), justification: z.string() })),
  notes: z.string(),
});
export type CodeEdits = z.infer<typeof CodeEditsSchema>;

// ---- RED: code.merge ---------------------------------------------------------------------------
export const MergeOutputSchema = z.object({
  repo: z.string(),
  prNumber: z.number().int(),
  merged: z.boolean(),
  mergeSha: z.string(),
  mergedAt: z.string(),
});
export type MergeOutput = z.infer<typeof MergeOutputSchema>;

// ---- YELLOW: qa.validate -----------------------------------------------------------------------
export const TestFailureSchema = z.object({
  test: z.string(),
  file: z.string(),
  line: z.number().int().nullable(),
  message: z.string(),
  expected: z.string().nullable(),
  actual: z.string().nullable(),
});
export const QAOutputSchema = z.object({
  verdict: z.enum(['pass', 'fail']),
  repo: z.string(),
  prNumber: z.number().int(),
  /** Head SHA the verdict applies to (after YELLOW pushed its tests). Approval is bound to it. */
  headSha: z.string(),
  approvalId: z.string().nullable(),
  summary: z.object({ total: z.number(), passed: z.number(), failed: z.number(), durationMs: z.number() }),
  failures: z.array(TestFailureSchema),
  criteria: z.array(z.object({ criterion: z.string(), met: z.boolean(), evidence: z.string() })),
  testsAdded: z.array(z.object({ path: z.string(), cases: z.array(z.string()) })),
  logsExcerpt: z.string(),
  suspectedCause: z.string().nullable(),
  recommendation: z.string(),
});
export type QAOutput = z.infer<typeof QAOutputSchema>;

/** What the LLM returns to YELLOW when generating regression tests. */
export const GeneratedTestsSchema = z.object({
  files: z.array(z.object({ path: z.string(), content: z.string(), cases: z.array(z.string()) })).min(1),
  criteriaMapping: z.array(z.object({ criterion: z.string(), cases: z.array(z.string()) })),
});
export type GeneratedTests = z.infer<typeof GeneratedTestsSchema>;

// ---- GREEN: knowledge.update -------------------------------------------------------------------
export const LearnOutputSchema = z.object({
  changesetId: z.string().nullable(),
  status: z.enum(['applied', 'rejected', 'skipped']),
  attempts: z.number().int(),
  stats: z.object({ nodesCreated: z.number(), nodesUpdated: z.number(), edgesCreated: z.number() }),
  incidentKey: z.string(),
  patternKey: z.string().nullable(),
  lessons: z.array(z.string()),
});
export type LearnOutput = z.infer<typeof LearnOutputSchema>;

// ---- VIOLET (Go): security.review --------------------------------------------------------------
export const SecurityReviewOutputSchema = z.object({
  verdict: z.enum(['pass', 'warn', 'fail']),
  findings: z.array(
    z.object({ severity: z.enum(['low', 'medium', 'high']), file: z.string(), issue: z.string(), recommendation: z.string() }),
  ),
  summary: z.string(),
  reviewedFiles: z.array(z.string()),
  headSha: z.string(),
});
export type SecurityReviewOutput = z.infer<typeof SecurityReviewOutputSchema>;
