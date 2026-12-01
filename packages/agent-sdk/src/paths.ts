/**
 * Repository path hygiene shared by RepoTool and the agents: every path coming from an LLM or a
 * workflow input is normalized FIRST and only then checked (no `..`, no absolute paths, no .git/.github).
 */
import path from 'node:path';

export type NormalizedPath = { ok: true; path: string } | { ok: false; reason: string };

/** Segments that are never writable by an agent, wherever they appear (case-insensitive). */
const FORBIDDEN_SEGMENTS = new Set(['.git']);
/** First segments that are never writable (CI workflows, git internals). */
const FORBIDDEN_ROOTS = new Set(['.git', '.github']);

/**
 * Normalizes a repo-relative path: trims, converts `\` to `/`, strips leading `./`, collapses `//` and `/./`.
 * Rejects empty paths, absolute paths (POSIX or `C:`), any `..` segment, NUL bytes and .git/.github.
 */
export function normalizeRepoPath(raw: string): NormalizedPath {
  if (typeof raw !== 'string') return { ok: false, reason: 'la ruta no es un texto' };
  const s = raw.trim().replace(/\\/g, '/');
  if (!s) return { ok: false, reason: 'ruta vacía' };
  if (s.includes('\0')) return { ok: false, reason: `ruta con carácter NUL "${raw}"` };
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.startsWith('~')) return { ok: false, reason: `ruta absoluta "${raw}" (usa rutas relativas al repositorio)` };
  if (s.split('/').includes('..')) return { ok: false, reason: `ruta con ".." "${raw}" (fuera del repositorio)` };
  const norm = path.posix.normalize(s).replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!norm || norm === '.') return { ok: false, reason: `ruta vacía "${raw}"` };
  const segs = norm.split('/');
  const lower = segs.map((x) => x.toLowerCase());
  if (FORBIDDEN_ROOTS.has(lower[0]!) || lower.some((x) => FORBIDDEN_SEGMENTS.has(x)))
    return { ok: false, reason: `"${norm}" está protegido (.git/ y .github/ no se pueden modificar)` };
  return { ok: true, path: norm };
}
