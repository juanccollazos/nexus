/**
 * Pure helpers to interpret Vitest's JSON reporter output (Jest-compatible shape),
 * map test cases to acceptance criteria and compute the QA verdict.
 */
import path from 'node:path';

export interface VitestAssertion {
  ancestorTitles?: string[];
  fullName?: string;
  title?: string;
  status?: string; // passed | failed | skipped | pending | todo
  duration?: number | null;
  failureMessages?: string[];
  location?: { line?: number; column?: number } | null;
}

export interface VitestFileResult {
  name?: string; // absolute path of the test file
  status?: string; // passed | failed
  message?: string;
  assertionResults?: VitestAssertion[];
  startTime?: number;
  endTime?: number;
}

export interface VitestJsonReport {
  numTotalTests?: number;
  numPassedTests?: number;
  numFailedTests?: number;
  numPendingTests?: number;
  numTodoTests?: number;
  startTime?: number;
  success?: boolean;
  testResults?: VitestFileResult[];
}

export interface TestFailure {
  test: string;
  file: string;
  line: number | null;
  message: string;
  expected: string | null;
  actual: string | null;
}

export interface TestCaseResult {
  file: string;
  fullName: string;
  title: string;
  status: string;
}

export interface SuiteError {
  file: string;
  message: string;
}

export interface ParsedReport {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: TestFailure[];
  suiteErrors: SuiteError[];
  cases: TestCaseResult[];
  /** Repo-relative paths of the test files Vitest executed. */
  files: string[];
}

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const stripAnsi = (s: string) => s.replace(ANSI_RE, '');

/** Converts an absolute test-file path into a repo-relative POSIX path. */
export function toRepoRelative(file: string, repoDir: string): string {
  if (!file) return '';
  const norm = file.replace(/\\/g, '/');
  if (path.isAbsolute(file)) {
    const rel = path.relative(repoDir, file).replace(/\\/g, '/');
    if (!rel.startsWith('..')) return rel;
  }
  return norm.replace(/^\.\//, '');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Finds `<file>:<line>:<col>` for the given test file in a stack trace. */
export function lineFromStack(text: string, relFile: string): number | null {
  if (!text || !relFile) return null;
  const candidates = [relFile, path.posix.basename(relFile)];
  for (const c of candidates) {
    const m = text.match(new RegExp(`${escapeRe(c)}:(\\d+):\\d+`));
    if (m) return Number(m[1]);
  }
  return null;
}

const VERB =
  '(?:not\\s+)?(?:strictly equal|deeply equal|deep equal|equal|eql|be greater than or equal to|be greater than|be less than or equal to|be less than|be at least|be at most|be close to|be an instance of|be an|be a|be|have length|have a length of|have property|include|contain|match)';

/** Extracts expected/actual from chai/vitest assertion messages ("expected 5 to be 4 // Object.is equality"). */
export function extractExpectedActual(message: string): { expected: string | null; actual: string | null } {
  const line = stripAnsi(message).split('\n')[0] ?? '';
  const body = line.replace(/^[A-Za-z]*Error:\s*/, '');
  const m = body.match(new RegExp(`expected ([\\s\\S]+?) to (${VERB})\\s+([\\s\\S]+?)(?:\\s+//\\s.*)?$`));
  if (m) {
    const verb = m[2]!.trim();
    const value = m[3]!.trim();
    const isEquality = /^(?:not\s+)?(?:strictly equal|deeply equal|deep equal|equal|eql|be)$/.test(verb);
    return { actual: m[1]!.trim(), expected: isEquality && !verb.startsWith('not') ? value : `${verb} ${value}` };
  }
  const t = body.match(/expected ([\s\S]+?) to (not\s+)?throw([\s\S]*)$/);
  if (t) {
    const rest = (t[3] ?? '').replace(/\s+\/\/.*$/, '').replace(/^\s*(?:an?\s+)?error\b/, '').trim();
    return { actual: t[2] ? 'lanzó un error' : 'no lanzó error', expected: `${t[2] ? 'no ' : ''}lanzar un error${rest ? ' ' + rest : ''}` };
  }
  // Jest-style diff blocks: "Expected: X" / "Received: Y"
  const full = stripAnsi(message);
  const e = full.match(/^\s*Expected:?\s+(.+)$/m);
  const r = full.match(/^\s*Received:?\s+(.+)$/m);
  if (e || r) return { expected: e?.[1]?.trim() ?? null, actual: r?.[1]?.trim() ?? null };
  return { expected: null, actual: null };
}

/** Parses the Vitest JSON report into the QA view. */
export function parseVitestReport(raw: unknown, repoDir: string, wallMs?: number): ParsedReport {
  const rep = (raw ?? {}) as VitestJsonReport;
  const failures: TestFailure[] = [];
  const suiteErrors: SuiteError[] = [];
  const cases: TestCaseResult[] = [];
  const files: string[] = [];
  let total = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let minStart = Infinity;
  let maxEnd = 0;
  for (const fr of rep.testResults ?? []) {
    const file = toRepoRelative(fr.name ?? '', repoDir);
    files.push(file);
    if (typeof fr.startTime === 'number') minStart = Math.min(minStart, fr.startTime);
    if (typeof fr.endTime === 'number') maxEnd = Math.max(maxEnd, fr.endTime);
    const asserts = fr.assertionResults ?? [];
    if (fr.status === 'failed' && (asserts.length === 0 || (fr.message && !asserts.some((a) => a.status === 'failed')))) {
      suiteErrors.push({ file, message: stripAnsi(fr.message || 'El archivo de pruebas falló al cargarse').trim() });
    }
    for (const a of asserts) {
      const title = a.title ?? '';
      const fullName = a.fullName ?? [...(a.ancestorTitles ?? []), title].filter(Boolean).join(' ');
      const status = a.status ?? 'unknown';
      cases.push({ file, fullName, title, status });
      if (status === 'passed') {
        total++;
        passed++;
      } else if (status === 'failed') {
        total++;
        failed++;
        const msgs = (a.failureMessages ?? []).map(stripAnsi);
        const all = msgs.join('\n');
        const message = (msgs[0] ?? 'Fallo sin mensaje').split('\n')[0]!.trim().slice(0, 600);
        const { expected, actual } = extractExpectedActual(msgs[0] ?? '');
        failures.push({ test: fullName, file, line: a.location?.line ?? lineFromStack(all, file), message, expected, actual });
      } else {
        skipped++;
      }
    }
  }
  const durationMs = wallMs ?? (Number.isFinite(minStart) && maxEnd > 0 ? maxEnd - minStart : 0);
  return { total, passed, failed, skipped, durationMs, failures, suiteErrors, cases, files };
}

export interface CriterionMapping {
  criterion: string;
  cases: string[];
}

export interface CriterionResult {
  criterion: string;
  met: boolean;
  evidence: string;
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Finds the executed test results that correspond to a case name produced by the generator. */
export function matchCase(caseName: string, results: TestCaseResult[], preferFile?: string): TestCaseResult[] {
  const n = norm(caseName);
  if (!n) return [];
  const pool = preferFile && results.some((r) => r.file === preferFile) ? results.filter((r) => r.file === preferFile) : results;
  const exact = pool.filter((r) => norm(r.title) === n || norm(r.fullName) === n);
  if (exact.length) return exact;
  return pool.filter((r) => norm(r.fullName).endsWith(n) || (norm(r.title).length > 8 && n.endsWith(norm(r.title))));
}

/** criteria met = every mapped case was found and passed; unmapped criteria ⇒ met = suite passed. */
export function evaluateCriteria(
  criteria: string[],
  mapping: CriterionMapping[],
  report: ParsedReport,
  testFile?: string,
): CriterionResult[] {
  const suiteOk = report.failed === 0 && report.suiteErrors.length === 0 && report.total > 0;
  const list = criteria.length ? criteria : mapping.map((m) => m.criterion);
  return list.map((criterion) => {
    const m = mapping.find((x) => norm(x.criterion) === norm(criterion)) ?? mapping.find((x) => norm(x.criterion).includes(norm(criterion)) || norm(criterion).includes(norm(x.criterion)));
    if (!m || m.cases.length === 0) {
      return {
        criterion,
        met: suiteOk,
        evidence: `Sin casos mapeados; cubierto por la suite completa (${report.passed}/${report.total} pruebas pasan${report.suiteErrors.length ? `, ${report.suiteErrors.length} archivo(s) con error de carga` : ''}).`,
      };
    }
    const found = m.cases.map((c) => ({ c, r: matchCase(c, report.cases, testFile) }));
    const missing = found.filter((f) => f.r.length === 0).map((f) => f.c);
    const failedCases = found.filter((f) => f.r.some((x) => x.status !== 'passed')).map((f) => f.c);
    const passedCases = found.filter((f) => f.r.length > 0 && f.r.every((x) => x.status === 'passed')).map((f) => f.c);
    const met = missing.length === 0 && failedCases.length === 0;
    const parts: string[] = [];
    if (passedCases.length) parts.push(`Pasan: ${passedCases.map((c) => `"${c}"`).join(', ')}`);
    if (failedCases.length) parts.push(`Fallan: ${failedCases.map((c) => `"${c}"`).join(', ')}`);
    if (missing.length) parts.push(`No ejecutados: ${missing.map((c) => `"${c}"`).join(', ')}`);
    return { criterion, met, evidence: parts.join('. ') + '.' };
  });
}

/** pass iff no failed tests, at least one test ran and no file failed to load. */
export function computeVerdict(report: ParsedReport): 'pass' | 'fail' {
  return report.failed === 0 && report.total > 0 && report.suiteErrors.length === 0 ? 'pass' : 'fail';
}

/** Failures as QAOutput entries (suite load errors included as failures). */
export function failuresForOutput(report: ParsedReport): TestFailure[] {
  return [
    ...report.suiteErrors.map((s) => ({
      test: '(carga del archivo de pruebas)',
      file: s.file,
      line: lineFromStack(s.message, s.file),
      message: s.message.split('\n')[0]!.slice(0, 600),
      expected: null,
      actual: null,
    })),
    ...report.failures,
  ];
}

/** Builds an ANSI-free log excerpt of at most `max` characters. */
export function buildLogsExcerpt(report: ParsedReport, extra = '', max = 4096): string {
  const lines: string[] = [];
  lines.push(`Vitest: ${report.passed}/${report.total} pruebas pasan, ${report.failed} fallan, ${report.skipped} omitidas, ${report.suiteErrors.length} archivo(s) con error de carga.`);
  for (const s of report.suiteErrors) lines.push(`✗ [carga] ${s.file}: ${s.message.slice(0, 800)}`);
  for (const f of report.failures)
    lines.push(`✗ ${f.test} (${f.file}${f.line ? ':' + f.line : ''})\n  ${f.message}${f.expected || f.actual ? `\n  esperado: ${f.expected ?? '?'} · obtenido: ${f.actual ?? '?'}` : ''}`);
  if (extra.trim()) lines.push('--- salida ---', stripAnsi(extra).trim());
  const text = stripAnsi(lines.join('\n'));
  if (text.length <= max) return text;
  const marker = '\n…[recortado]…\n';
  const head = Math.floor((max - marker.length) * 0.75);
  return text.slice(0, head) + marker + text.slice(text.length - (max - marker.length - head));
}
