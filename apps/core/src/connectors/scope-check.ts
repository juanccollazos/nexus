/**
 * `scope.check` connector: every changed file must be planned (allowed ∪ expected), live under an always-allowed
 * prefix, or carry an explicit justification.
 */
import type { Connector } from './types.ts';
import { toStringList } from './similar-incidents.ts';

/** Repo-relative form: trims, uses `/`, strips leading `./` and `/`. */
export function normalizeRepoPath(p: string): string {
  return p
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/|\/)+/, '');
}

function toPathList(value: unknown): string[] {
  return [...new Set(toStringList(value).map(normalizeRepoPath).filter(Boolean))];
}

function toJustifications(value: unknown): Map<string, string> {
  const items = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const out = new Map<string, string>();
  for (const item of items) {
    let file: unknown;
    let justification: unknown;
    if (typeof item === 'string') file = item;
    else if (item && typeof item === 'object') ({ file, justification } = item as Record<string, unknown>);
    if (typeof file !== 'string' || !normalizeRepoPath(file)) continue;
    const key = normalizeRepoPath(file);
    const text = typeof justification === 'string' ? justification.trim() : '';
    if (text || !out.has(key)) out.set(key, text || out.get(key) || '');
  }
  return out;
}

export const scopeCheck: Connector = async (input) => {
  const planned = new Set([...toPathList(input?.allowed), ...toPathList(input?.expected)]);
  const prefixes = toPathList(input?.alwaysAllowed);
  const changed = toPathList(input?.changed);
  const justified = toJustifications(input?.justified);

  const outOfScope = changed
    .filter((file) => !planned.has(file) && !prefixes.some((prefix) => file.startsWith(prefix)))
    .map((file) => {
      const justification = justified.get(file) || null;
      return { file, justified: justification !== null, justification };
    });

  return {
    ok: outOfScope.every((f) => f.justified),
    checked: changed.length,
    outOfScope,
  };
};
