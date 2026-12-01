/**
 * RED — deterministic validation of the LLM's code edits.
 *
 * Runs as a zod refinement of CodeEditsSchema (`codeEditsSchemaFor`), so a violation makes the SDK provider's
 * existing repair attempt re-ask the LLM once with the exact errors. Every path is normalized BEFORE any check.
 *   - paths: no `..`, no absolute paths, never .git/ or .github/ (normalizeRepoPath)
 *   - refused unless the plan lists them: tests/**, package.json, lockfiles, config (vitest/vite/tsconfig/vercel/.npmrc/.env)
 *   - tests/nexus/** (QA-owned) is dropped, never written
 *   - content: no elision markers ("// ...", "rest of the file", "existing code"…), no >70 % shrink of a >40-line file
 *   - .ts/.tsx/.js/.jsx/.mjs/.cjs/.mts/.cts: syntax check with ts.transpileModule (reportDiagnostics); .json: JSON.parse
 */
import path from 'node:path';
import ts from 'typescript';
import { normalizeRepoPath } from '@nexus/agent-sdk';
import { CodeEditsSchema } from '@nexus/contracts/skills/maintenance';

export interface EditPolicy {
  /** Paths the plan allows explicitly (filesInvolved ∪ expectedChanges[].file); normalized here. */
  planFiles: Iterable<string>;
  /** Current content of a (normalized) repo path; null when the file does not exist yet. */
  readCurrent: (path: string) => string | null;
}

export type PathCheck = { ok: true; path: string; skip: string | null } | { ok: false; path: string; error: string };

export const QA_TESTS_PREFIX = 'tests/nexus/';
const SHRINK_MIN_LINES = 40;
const SHRINK_MAX_RATIO = 0.3; // new/old < 0.3 ⇔ shrinks by more than 70 %
const SYNTAX_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock']);
const CONFIG_RE = /^(?:vitest|vite)\.(?:config|workspace)\.[cm]?[jt]s$|^vitest\.workspace\.(?:json|[cm]?[jt]s)$|^[tj]sconfig(?:\..+)?\.json$|^vercel\.json$|^\.npmrc$|^\.env(?:\..*)?$/i;

const normPlan = (files: Iterable<string>) => {
  const out = new Set<string>();
  for (const f of files) {
    const n = normalizeRepoPath(f);
    if (n.ok) out.add(n.path);
  }
  return out;
};

/** Category of a path that RED may only touch when the plan lists it (null = ordinary source file). */
export function protectedCategory(p: string): string | null {
  const base = path.posix.basename(p);
  if (p.startsWith('tests/') || p === 'tests') return 'pruebas (tests/)';
  if (base === 'package.json') return 'package.json';
  if (LOCKFILES.has(base)) return 'lockfile de dependencias';
  if (CONFIG_RE.test(base)) return 'archivo de configuración';
  return null;
}

/** Normalizes an edit path and applies the path policy. */
export function checkEditPath(raw: string, planFiles: Set<string>): PathCheck {
  const n = normalizeRepoPath(raw);
  if (!n.ok) return { ok: false, path: String(raw), error: `Ruta inválida "${raw}": ${n.reason}.` };
  const p = n.path;
  if (p.startsWith(QA_TESTS_PREFIX)) return { ok: true, path: p, skip: 'prueba de regresión de QA (la gestiona YELLOW)' };
  const cat = protectedCategory(p);
  if (cat && !planFiles.has(p))
    return { ok: false, path: p, error: `"${p}" es ${cat}: no se puede modificar porque el plan no lo incluye en filesInvolved/expectedChanges. Quita esa edición.` };
  return { ok: true, path: p, skip: null };
}

/** Comment text of a line (best effort; `://` in URLs is not a comment). */
function commentOf(line: string): string | null {
  const t = line.trim();
  if (/^(?:\/\/|\/\*|\*|#|<!--|\{\s*\/\*)/.test(t)) return t;
  const m = line.match(/(?<![:"'`\\])\/\/(.*)$/) ?? line.match(/\/\*(.*?)(?:\*\/|$)/);
  return m ? m[0] : null;
}

const ELLIPSIS = /\.{3}|…/;
const ELIDED_WORDS = /(?:\b(?:rest|remaining|existing|unchanged|omitted|resto|dem[aá]s|existente|omitid[oa]s?)\b|sin cambios)/i;
/** A comment that consists of an elision phrase (optionally + "unchanged/here/…"), e.g. "// existing code", "// rest of the file unchanged". */
const ELIDED_COMMENT = new RegExp(
  '^(?:the\\s+)?(?:' +
    [
      'rest of (?:the )?(?:file|code|module|implementation|function|class|component|exports?|logic)',
      '(?:existing|remaining|unchanged|previous|original|other) (?:code|implementation|functions?|methods?|logic|exports?|content)',
      'code unchanged',
      'resto del? (?:c[oó]digo|archivo|m[oó]dulo|implementaci[oó]n|funciones)',
      'c[oó]digo (?:existente|anterior|original|sin cambios)',
      '(?:el )?resto',
    ].join('|') +
    ')(?:\\s+(?:is |are |remains? |stays? |goes |kept |left |se mantiene |queda |permanece )?(?:unchanged|here|omitted|as is|as before|the same|intact|sin cambios|aqu[ií]|igual|omitid[oa]s?|del archivo|del c[oó]digo))?[\\s.…)\\]]*$',
  'i',
);

/** First line that looks like an elision placeholder ("// ...", "// rest of the file", "... existing code"), or null. */
export function findElision(content: string): { line: number; text: string } | null {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const t = raw.trim();
    if (!t) continue;
    // Bare placeholder lines outside comments: "...", "…", "... rest of code".
    if (/^(?:\.{3}|…)\s*$/.test(t) || /^(?:\.{3}|…)\s*(?:rest|remaining|existing|resto)\b/i.test(t)) return { line: i + 1, text: t.slice(0, 120) };
    const c = commentOf(raw);
    if (!c) continue;
    const text = c
      .replace(/^\{?\s*(?:\/\/+|\/\*+|\*+|#+|<!--)/, '')
      .replace(/(?:\*+\/\s*\}?|-->)\s*$/, '')
      .trim();
    const bare = text.replace(/[\s()[\]{}.…,;:\-–—'"`]+/g, '');
    if (ELLIPSIS.test(text) && bare === '') return { line: i + 1, text: t.slice(0, 120) };
    if (ELLIPSIS.test(text) && ELIDED_WORDS.test(text)) return { line: i + 1, text: t.slice(0, 120) };
    if (ELIDED_COMMENT.test(text.replace(/^[\s.…(\[-]+/, ''))) return { line: i + 1, text: t.slice(0, 120) };
  }
  return null;
}

const lineCount = (s: string) => (s.endsWith('\n') ? s.slice(0, -1) : s).split('\n').length;

/** Error when a >40-line file shrinks by more than 70 % (typical truncated rewrite), else null. */
export function checkShrink(p: string, before: string | null, after: string): string | null {
  if (before == null) return null;
  const a = lineCount(before);
  const b = lineCount(after);
  if (a > SHRINK_MIN_LINES && b < a * SHRINK_MAX_RATIO)
    return `"${p}" pasaría de ${a} a ${b} líneas (−${Math.round((1 - b / a) * 100)} %): parece truncado. Devuelve el contenido COMPLETO del archivo conservando el código que no cambia.`;
  return null;
}

/** Syntax errors of a TS/JS file (ts.transpileModule, syntactic diagnostics only) or invalid JSON; [] when fine. */
export function syntaxErrors(p: string, content: string, max = 5): string[] {
  if (SYNTAX_EXT.test(p)) {
    const out = ts.transpileModule(content, {
      fileName: path.posix.basename(p),
      reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve, isolatedModules: true },
    });
    return (out.diagnostics ?? [])
      .filter((d) => d.category === ts.DiagnosticCategory.Error)
      .slice(0, max)
      .map((d) => {
        const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
        if (d.file && d.start !== undefined) {
          const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
          return `${p}:${line + 1}:${character + 1} TS${d.code}: ${msg}`;
        }
        return `${p}: TS${d.code}: ${msg}`;
      });
  }
  if (/\.json$/i.test(p) && !/(?:^|\/)[tj]sconfig(?:\..+)?\.json$/i.test(p)) {
    try {
      JSON.parse(content);
    } catch (e) {
      return [`${p}: JSON inválido: ${(e as Error).message}`];
    }
  }
  return [];
}

export interface EditIssue {
  index: number;
  field: 'path' | 'content';
  message: string;
}

/** All policy violations of an edit list (empty ⇒ valid). */
export function validateEdits(edits: Array<{ path: string; content: string }>, policy: EditPolicy): EditIssue[] {
  const plan = normPlan(policy.planFiles);
  const issues: EditIssue[] = [];
  const seen = new Map<string, number>();
  edits.forEach((e, index) => {
    const pc = checkEditPath(e.path, plan);
    if (!pc.ok) return void issues.push({ index, field: 'path', message: pc.error });
    if (pc.skip) return; // dropped later, never written
    const p = pc.path;
    if (seen.has(p)) return void issues.push({ index, field: 'path', message: `"${p}" aparece en varias ediciones (también en la #${seen.get(p)! + 1}): devuelve UNA sola edición con el contenido completo.` });
    seen.set(p, index);
    const el = findElision(e.content);
    if (el)
      issues.push({ index, field: 'content', message: `"${p}" línea ${el.line} contiene un marcador de código omitido (${JSON.stringify(el.text)}): devuelve el archivo COMPLETO, sin "..." ni comentarios del tipo "código existente".` });
    const shrink = checkShrink(p, policy.readCurrent(p), e.content);
    if (shrink) issues.push({ index, field: 'content', message: shrink });
    const syn = syntaxErrors(p, e.content);
    if (syn.length) issues.push({ index, field: 'content', message: `Error de sintaxis — ${syn.join(' | ')}` });
  });
  return issues;
}

/** CodeEditsSchema + policy refinement: violations become zod issues ⇒ the provider repairs once with them. */
export function codeEditsSchemaFor(policy: EditPolicy) {
  return CodeEditsSchema.superRefine((value, ctx) => {
    for (const i of validateEdits(value.edits, policy)) ctx.addIssue({ code: 'custom', message: i.message, path: ['edits', i.index, i.field] });
  });
}
