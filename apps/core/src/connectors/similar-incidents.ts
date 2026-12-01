/**
 * `brain.similar_incidents` connector: recurrence detection through `BrainService.findSimilarIncidents`.
 */
import type { KGNode } from '@nexus/contracts';
import { ConnectorError, type Connector } from './types.ts';

const LIMIT = 5;
const TEXT_MAX = 2000;

/** Normalizes JSONata-collapsed values: `null` → [], `"x"` → ["x"], arrays keep their non-empty strings. */
export function toStringList(value: unknown): string[] {
  const items = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return items.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean);
}

const ref = (n: KGNode) => ({ key: n.key, label: n.label });

export const brainSimilarIncidents: Connector = async (input, ctx) => {
  const signature = typeof input?.signature === 'string' && input.signature.trim() ? input.signature.trim() : undefined;
  const text = typeof input?.text === 'string' && input.text.trim() ? input.text.trim().slice(0, TEXT_MAX) : undefined;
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
    .filter((s) => s?.node && !exclude.has(s.node.key))
    .slice(0, LIMIT)
    .map((s) => ({
      key: s.node.key,
      title: s.node.label,
      score: s.score,
      reason: s.reason,
      solutions: (s.solutions ?? []).map(ref),
      patterns: (s.patterns ?? []).map(ref),
    }));

  return { matches, count: matches.length, recurring: matches.length >= 1 };
};
