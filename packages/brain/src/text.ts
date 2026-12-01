/** Text helpers: tokenization for FTS queries / similarity, property flattening, truncation. */

const STOPWORDS = new Set(
  (
    'a an and are as at be by for from has have in into is it its of on or that the this to was were will with ' +
    'not no can cannot reading read undefined null ' +
    'al con de del el en es la las lo los no o para por que se sin su sus un una uno unos unas y ya'
  ).split(/\s+/),
);

/** Lowercase, strip diacritics, split on anything that isn't a letter/number. Drops stopwords and 1-char tokens. */
export function tokenize(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 1 && !STOPWORDS.has(t) && !/^\d+$/.test(t));
}

export function uniqueTokens(text: string, max = 24): string[] {
  return [...new Set(tokenize(text))].slice(0, max);
}

/**
 * Builds a safe FTS5 MATCH expression (OR of quoted tokens, optional prefix match).
 * Returns null when the text has no usable tokens.
 */
export function ftsQuery(text: string, opts: { prefix?: boolean; max?: number } = {}): string | null {
  const toks = uniqueTokens(text, opts.max ?? 24);
  if (toks.length === 0) return null;
  return toks.map((t) => `"${t.replace(/"/g, '')}"${opts.prefix ? '*' : ''}`).join(' OR ');
}

/** Flattens property values (strings, numbers, booleans, nested arrays/objects) into one searchable string. */
export function flattenProperties(props: Record<string, unknown>): string {
  const out: string[] = [];
  const walk = (v: unknown, depth: number) => {
    if (v == null || depth > 4) return;
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'number' || typeof v === 'boolean') out.push(String(v));
    else if (Array.isArray(v)) v.forEach((x) => walk(x, depth + 1));
    else if (typeof v === 'object') Object.values(v as Record<string, unknown>).forEach((x) => walk(x, depth + 1));
  };
  walk(props, 0);
  return out.join(' \n ');
}

export function truncate(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/** Stable deep equality for JSON-like values (key order independent). */
export function jsonEqual(a: unknown, b: unknown): boolean {
  return stableStringify(a) === stableStringify(b);
}

export function stableStringify(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
    .join(',')}}`;
}
