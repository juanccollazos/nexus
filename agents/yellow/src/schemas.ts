/** Lenient input schema for qa.validate (see workflows/autonomous-maintenance.v*.yaml, node `qa`). */
import { z } from 'zod';

const LoosePlanSchema = z.looseObject({
  version: z.number().int().optional(),
  title: z.string().default('Plan'),
  rootCause: z.string().default(''),
  strategy: z.string().default('patch'),
  steps: z.array(z.string()).default([]),
  filesInvolved: z.array(z.string()).default([]),
  expectedChanges: z.array(z.looseObject({ file: z.string(), change: z.string().default('') })).default([]),
  acceptanceCriteria: z.array(z.string()).min(1),
  testHints: z.array(z.string()).default([]),
});

const LooseChangesSchema = z.looseObject({
  repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  branch: z.string().min(1),
  baseBranch: z.string().default('main'),
  prNumber: z.coerce.number().int().positive(),
  prUrl: z.string().optional(),
  headSha: z.string().default(''),
  changedFiles: z.array(z.string()).default([]),
});

const LooseIncidentSchema = z.looseObject({
  incidentId: z.string().optional(),
  incidentKey: z.string().optional(),
  title: z.string().optional(),
  components: z.array(z.string()).optional(),
  files: z.array(z.string()).optional(),
  error: z.looseObject({ name: z.string().optional(), message: z.string().optional(), stack: z.string().optional() }).nullish(),
  request: z.unknown().optional(),
});

export const QaInputSchema = z.looseObject({
  plan: LoosePlanSchema,
  changes: LooseChangesSchema,
  incident: LooseIncidentSchema.nullish(),
  iteration: z.coerce.number().int().min(1).default(1),
});
export type QaInput = z.infer<typeof QaInputSchema>;
