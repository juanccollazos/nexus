/**
 * Header comment stored in the generated regression test file so later iterations can decide whether
 * to reuse it (same acceptance criteria) and still know the criteria ↔ cases mapping.
 *   // nexus-meta: {"criteriaHash":"…","mapping":[…],"cases":[…]}
 */
import { createHash } from 'node:crypto';
import type { CriterionMapping } from './vitest-report.ts';

export const META_PREFIX = '// nexus-meta: ';

export interface TestFileMeta {
  criteriaHash: string;
  mapping: CriterionMapping[];
  cases: string[];
  incidentId?: string;
  planVersion?: number;
}

export function hashCriteria(criteria: string[]): string {
  const normalized = criteria.map((c) => c.replace(/\s+/g, ' ').trim()).filter(Boolean);
  return createHash('sha1').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}

export function parseMeta(content: string | null | undefined): TestFileMeta | null {
  if (!content) return null;
  const line = content.split('\n').find((l) => l.startsWith(META_PREFIX));
  if (!line) return null;
  try {
    const obj = JSON.parse(line.slice(META_PREFIX.length)) as Partial<TestFileMeta>;
    if (typeof obj.criteriaHash !== 'string') return null;
    return {
      criteriaHash: obj.criteriaHash,
      mapping: Array.isArray(obj.mapping) ? obj.mapping.filter((m) => m && typeof m.criterion === 'string' && Array.isArray(m.cases)) : [],
      cases: Array.isArray(obj.cases) ? obj.cases.filter((c): c is string => typeof c === 'string') : [],
      incidentId: obj.incidentId,
      planVersion: obj.planVersion,
    };
  } catch {
    return null;
  }
}

/** Prepends the meta header (replacing any previous one). */
export function withMeta(content: string, meta: TestFileMeta): string {
  const body = content
    .split('\n')
    .filter((l) => !l.startsWith(META_PREFIX) && !l.startsWith('// Generado por NEXUS YELLOW'))
    .join('\n')
    .replace(/^\s+/, '');
  return `${META_PREFIX}${JSON.stringify(meta)}\n// Generado por NEXUS YELLOW (QA Engineer). Regenerado si cambian los criterios de aceptación.\n${body.endsWith('\n') ? body : body + '\n'}`;
}
