/**
 * `brain.similar_incidents` connector: recurrence detection through `BrainService.findSimilarIncidents`.
 */
import type { KGNode } from '@nexus/contracts';
import { ConnectorError, type Connector } from './types.ts';

const LIMIT = 5;
const TEXT_MAX = 2000;
/** Matches below this score are noise (e.g. text-only overlap of the shared " — POST /api/checkout"). */
export const MIN_MATCH_SCORE = 0.3;
/** Recurrence needs a strong match: same signature (1.0) or same component (0.6). */
export const RECURRING_SCORE = 0.5;

/** Drops the trailing " — METHOD /path" of incident titles: every checkout incident shares it. */
export function stripRequestSuffix(text: string): string {
  return text.replace(/\s+[—–-]\s+[A-Z]{3,7}\s+\/\S*\s*$/, '').trim() || text.trim();
}

/** Normalizes JSONata-collapsed values: `null` → [], `"x"` → ["x"], arrays keep their non-empty strings. */
export function toStringList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return items.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean);
}

const ref = (n: KGNode) => ({ key: n.key, label: n.label });

export const brainSimilarIncidents: Connector = async (input, ctx) => {
  const signature = typeof input?.signature === 'string' && input.signature.trim() ? input.signature.trim() : undefined;
  const text = typeof input?.text === 'string' && input.text.trim() ? stripRequestSuffix(input.text).slice(0, TEXT_MAX) : undefined;
  const components = toStringList(input?.components);
  const excludeKeys = toStringList(input?.excludeKeys);

  let similar;
  try {
    similar = await ctx.brain.findSimilarIncidents({ signature, components, text, excludeKeys, limit: LIMIT });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConnectorError(`Brain similar-incidents lookup failed: ${msg}`, 'BRAIN_UNAVAILABLE', true);
  }

  const exclude = new Set(excludeKeys);
  const matches = (similar ?? [])
    .filter((s) => s?.node && !exclude.has(s.node.key) && Number(s.score) >= MIN_MATCH_SCORE)
    .slice(0, LIMIT)
    .map((s) => ({
      key: s.node.key,
      title: s.node.label,
      score: s.score,
      reason: s.reason,
      solutions: (s.solutions ?? []).map(ref),
      patterns: (s.patterns ?? []).map(ref),
    }));

  return { matches, count: matches.length, recurring: matches.some((m) => m.score >= RECURRING_SCORE) };
};
