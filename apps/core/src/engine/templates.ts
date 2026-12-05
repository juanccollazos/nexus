/**
 * Template engine: "{{ <JSONata> }}" inside strings, recursively through arrays/objects.
 * A string that is exactly one template yields the raw value (object/array/number…), otherwise the
 * string is interpolated. undefined ⇒ null. Conditions are bare JSONata expressions. Never uses eval.
 */
import jsonata from 'jsonata';

type Expr = ReturnType<typeof jsonata>;
const cache = new Map<string, Expr>();
/** Matches each `{{ expr }}` template (global: use with matchAll). */
export const TEMPLATE_RE = /\{\{([\s\S]+?)\}\}/g;
const SINGLE_RE = /^\s*\{\{([\s\S]+?)\}\}\s*$/;

export class TemplateError extends Error {
  constructor(
    public readonly expression: string,
    message: string,
  ) {
    super(`Template error in "${expression}": ${message}`);
    this.name = 'TemplateError';
  }
}

function compile(expr: string): Expr {
  let c = cache.get(expr);
  if (!c) {
    try {
      c = jsonata(expr);
    } catch (e) {
      throw new TemplateError(expr, (e as { message?: string }).message ?? String(e));
    }
    if (cache.size > 2000) cache.clear();
    cache.set(expr, c);
  }
  return c;
}

/** JSONata sequences are arrays with extra flags; normalize to plain JSON (undefined ⇒ null). */
function normalize(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'function') return null;
  if (v === null || typeof v !== 'object') return v;
  return JSON.parse(JSON.stringify(v)) ?? null;
}

export async function evaluate(expr: string, scope: unknown): Promise<unknown> {
  const e = compile(expr.trim());
  try {
    return normalize(await e.evaluate(scope));
  } catch (err) {
    throw new TemplateError(expr, (err as { message?: string }).message ?? String(err));
  }
}

/** Bare JSONata condition → boolean (empty arrays/undefined/null ⇒ false). */
export async function evaluateCondition(expr: string, scope: unknown): Promise<{ result: boolean; value: unknown }> {
  const value = await evaluate(expr, scope);
  const result = Array.isArray(value) ? value.length > 0 && value.some(Boolean) : Boolean(value);
  return { result, value };
}

function stringify(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export async function resolveTemplates(value: unknown, scope: unknown): Promise<unknown> {
  if (typeof value === 'string') {
    if (!value.includes('{{')) return value;
    const single = SINGLE_RE.exec(value);
    if (single && !single[1]!.includes('{{')) return evaluate(single[1]!, scope);
    const parts: string[] = [];
    let last = 0;
    for (const m of value.matchAll(TEMPLATE_RE)) {
      parts.push(value.slice(last, m.index));
      parts.push(stringify(await evaluate(m[1]!, scope)));
      last = m.index! + m[0].length;
    }
    parts.push(value.slice(last));
    return parts.join('');
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const v of value) out.push(await resolveTemplates(v, scope));
    return out;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = await resolveTemplates(v, scope);
    return out;
  }
  return value === undefined ? null : value;
}
