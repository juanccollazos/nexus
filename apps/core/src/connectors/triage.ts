/**
 * `incident.triage` connector + the reusable incident analysis used by ingestion (same signature everywhere).
 *
 * Parses V8 stack frames into repo-relative files (mapping compiled `.js` back to `.ts` when the Brain knows the
 * source file), resolves the owning Components through the Brain (`Component -CONTAINS-> File`) and builds a
 * stable error signature: `sig_` + sha1("<name>|<normalized message>|<top repo file>#<function>")[0..12].
 */
import { createHash } from 'node:crypto';
import type { BrainService, IncidentReport, IncidentView, KGNode } from '@nexus/contracts';
import { ConnectorError, type Connector, type LogLevel } from './types.ts';

export interface AnalyzedFrame {
  /** Function name without receiver/async prefixes (`<anonymous>` when none). */
  fn: string;
  /** Repo-relative path (mapped to `.ts` when the Brain has the source file). */
  file: string;
  line: number;
  col: number;
}

export interface ReportAnalysis {
  signature: string;
  signatureText: string;
  /** Distinct repo files in stack order. */
  files: string[];
  /** Distinct component names (without the `component:` prefix) owning those files. */
  components: string[];
  /** Repo frames only (node_modules / node internals are dropped), in stack order. */
  frames: AnalyzedFrame[];
}

export interface AnalyzeOptions {
  demoRepo?: string;
  log?: (level: LogLevel, msg: string) => void;
  /** Repo files treated as infrastructure (dropped unless they are the only frames). */
  infraFilePattern?: RegExp;
}

/** Generic naming of error-reporting / instrumentation wrappers. */
export const INFRA_FILE_RE =
  /(^|\/)(monitor|monitoring|with-?monitoring|instrumentation|middleware|sentry|tracing|telemetry|error-?reporter)\.(c|m)?[jt]sx?$/i;

interface RawFrame {
  fn: string;
  path: string;
  line: number;
  col: number;
}

const TITLE_MAX = 160;
const MESSAGE_MAX = 300;

// ---------------------------------------------------------------- stack parsing

function cleanFunctionName(raw: string): string {
  let s = raw.trim().replace(/\s*\[as [^\]]*\]$/, '');
  s = s.replace(/^(?:async\s+|new\s+)+/, '').trim();
  if (!s) return '<anonymous>';
  const last = s.split('.').filter(Boolean).pop() ?? '';
  return last || '<anonymous>';
}

function parseStack(stack: string): RawFrame[] {
  const frames: RawFrame[] = [];
  for (const line of stack.split('\n')) {
    const m = /^\s*at\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const body = m[1]!;
    let fn = '';
    let loc = body;
    const withFn = /^(.*?)\s+\((.*)\)$/.exec(body);
    if (withFn) {
      fn = withFn[1]!;
      loc = withFn[2]!;
    } else {
      loc = loc.replace(/^async\s+/, '');
    }
    const pos = /^(.*):(\d+):(\d+)$/.exec(loc);
    if (!pos) continue; // native frames like `(<anonymous>)` or `(index 0)`
    frames.push({ fn: cleanFunctionName(fn), path: pos[1]!, line: Number(pos[2]), col: Number(pos[3]) });
  }
  return frames;
}

/** Deployment roots that precede repo-relative paths (Vercel Functions / builds). */
const DEPLOY_ROOT_RE = /^\/(?:var\/task|vercel\/path\d*|vercel\/output\/functions\/[^/]+\.func)\/(.*)$/;

/** Returns the repo-relative path for a frame, or null for node internals / dependencies / non-file frames. */
function toRepoPath(rawPath: string, repoName: string | null): { path: string; absoluteUnknown: boolean } | null {
  let p = rawPath.trim();
  if (!p) return null;
  if (p.startsWith('node:') || p.startsWith('internal/')) return null;
  p = p.replace(/^webpack-internal:\/\/\/?/, '');
  if (p.startsWith('file://')) {
    p = p.slice('file://'.length);
    try {
      p = decodeURIComponent(p);
    } catch {
      /* keep as is */
    }
  }
  p = p.replace(/\\/g, '/');
  if (/[<>()]/.test(p) || p.startsWith('eval ')) return null;
  if (/(^|\/)node_modules\//.test(p)) return null;

  let absoluteUnknown = false;
  const root = DEPLOY_ROOT_RE.exec(p);
  if (root) {
    p = root[1]!;
  } else if (p.startsWith('/')) {
    const marker = repoName ? `/${repoName}/` : null;
    const idx = marker ? p.lastIndexOf(marker) : -1;
    if (marker && idx >= 0) p = p.slice(idx + marker.length);
    else absoluteUnknown = true;
  }
  p = p.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
  return p ? { path: p, absoluteUnknown } : null;
}

const JS_EXT_RE = /\.(?:m|c)?js$/;

// ---------------------------------------------------------------- brain access (never fails the analysis)

function createBrainLookup(brain: BrainService | null, log: (level: LogLevel, msg: string) => void) {
  let active = brain;
  const fileCache = new Map<string, KGNode | null>();

  const disable = (op: string, err: unknown) => {
    if (!active) return;
    active = null;
    const msg = err instanceof Error ? err.message : String(err);
    log('warn', `Brain unavailable during incident triage (${op}): ${msg}; continuing without file mapping/components`);
  };

  return {
    async file(path: string): Promise<KGNode | null> {
      if (fileCache.has(path)) return fileCache.get(path)!;
      if (!active) return null;
      try {
        const node = await active.getNodeByKey('File', `file:${path}`);
        const found = node && node.status !== 'retracted' ? node : null;
        fileCache.set(path, found);
        return found;
      } catch (err) {
        disable('getNodeByKey', err);
        return null;
      }
    },
    async components(fileNode: KGNode): Promise<string[]> {
      if (!active) return [];
      try {
        const detail = await active.getNode(fileNode.id);
        if (!detail) return [];
        return detail.incoming
          .filter(
            ({ edge, node }) =>
              edge.type === 'CONTAINS' && !edge.validTo && node.type === 'Component' && node.status !== 'retracted',
          )
          .map(({ node }) => node.key.replace(/^component:/, ''));
      } catch (err) {
        disable('getNode', err);
        return [];
      }
    },
  };
}

type BrainLookup = ReturnType<typeof createBrainLookup>;

async function resolveFile(rawPath: string, repoName: string | null, lookup: BrainLookup): Promise<string | null> {
  const repo = toRepoPath(rawPath, repoName);
  if (!repo) return null;
  const { path, absoluteUnknown } = repo;

  if (absoluteUnknown) {
    // Local/unknown absolute path: try the most specific suffix the Brain knows (max 4 segments).
    const segs = path.split('/');
    for (let k = Math.min(4, segs.length - 1); k >= 1; k--) {
      const suffix = segs.slice(-k).join('/');
      if (JS_EXT_RE.test(suffix)) {
        const ts = suffix.replace(JS_EXT_RE, '.ts');
        if (await lookup.file(ts)) return ts;
      }
      if (await lookup.file(suffix)) return suffix;
    }
    return path;
  }

  if (JS_EXT_RE.test(path)) {
    const ts = path.replace(JS_EXT_RE, '.ts');
    if (await lookup.file(ts)) return ts;
  }
  return path;
}

// ---------------------------------------------------------------- signature

function normalizeMessage(message: string): string {
  let s = String(message ?? '').toLowerCase();
  s = s.replace(/(?<!\w)'[^'\n]*'/g, '#');
  s = s.replace(/(?<!\w)"[^"\n]*"/g, '#');
  s = s.replace(/`[^`\n]*`/g, '#');
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, '#');
  s = s.replace(/\b0x[0-9a-f]+\b/g, '#');
  s = s.replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/g, '#');
  s = s.replace(/-?\d+(?:[.,]\d+)*(?:e[+-]?\d+)?/g, '#');
  s = s.replace(/-?\b(?:nan|infinity)\b/g, '#');
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > MESSAGE_MAX ? s.slice(0, MESSAGE_MAX) : s;
}

function sha1(text: string): string {
  return createHash('sha1').update(text).digest('hex');
}

function unique<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function repoNameOf(repo: string | null | undefined): string | null {
  if (!repo) return null;
  const name = repo.split('/').filter(Boolean).pop();
  return name || null;
}

/**
 * Analyzes an incident report: repo frames, files, components and the stable signature.
 * Brain errors never fail the analysis (a warning is logged and mapping/components are skipped).
 */
export async function analyzeReport(
  report: IncidentReport,
  brain: BrainService | null,
  opts: AnalyzeOptions = {},
): Promise<ReportAnalysis> {
  const log = opts.log ?? (() => {});
  const error = (report?.error ?? {}) as Partial<IncidentReport['error']>;
  const repoName = repoNameOf(report?.source?.repo ?? opts.demoRepo);
  const lookup = createBrainLookup(brain, log);

  const allFrames: AnalyzedFrame[] = [];
  for (const raw of parseStack(typeof error.stack === 'string' ? error.stack : '')) {
    const file = await resolveFile(raw.path, repoName, lookup);
    if (file) allFrames.push({ fn: raw.fn, file, line: raw.line, col: raw.col });
  }
  // Error-reporting wrappers (monitor/instrumentation/middleware…) are infrastructure, not the cause:
  // drop them unless they are the only repo frames.
  const infra = opts.infraFilePattern ?? INFRA_FILE_RE;
  const appFrames = allFrames.filter((f) => !infra.test(f.file));
  const frames = appFrames.length ? appFrames : allFrames;
  const files = unique(frames.map((f) => f.file));

  const components: string[] = [];
  for (const file of files) {
    const node = await lookup.file(file);
    if (node) components.push(...(await lookup.components(node)));
  }

  const name = (typeof error.name === 'string' && error.name.trim()) || 'Error';
  const top = frames[0];
  const where = top ? `${top.file}#${top.fn}` : 'unknown#unknown';
  const signatureText = `${name}|${normalizeMessage(error.message ?? '')}|${where}`.toLowerCase();
  return {
    signature: `sig_${sha1(signatureText).slice(0, 12)}`,
    signatureText,
    files,
    components: unique(components),
    frames,
  };
}

/** Human title, e.g. `TypeError: Cannot read properties of undefined (reading 'percent') — POST /api/checkout`. */
export function incidentTitle(report: IncidentReport): string {
  const name = (report?.error?.name ?? '').trim() || 'Error';
  const message = String(report?.error?.message ?? '')
    .split('\n')[0]!
    .replace(/\s+/g, ' ')
    .trim();
  const head = message ? `${name}: ${message}` : name;
  const req = report?.request;
  const where = req?.path ? `${(req.method || 'GET').toUpperCase()} ${req.path}` : (report?.route ?? '');
  const suffix = where ? ` — ${where}` : '';
  if (head.length + suffix.length <= TITLE_MAX) return head + suffix;
  const room = TITLE_MAX - suffix.length;
  if (room < 40) {
    const all = head + suffix;
    return `${all.slice(0, TITLE_MAX - 1)}…`;
  }
  return `${head.slice(0, room - 1)}…${suffix}`;
}

// ---------------------------------------------------------------- connector

export const incidentTriage: Connector = async (input, ctx) => {
  const incident = (input?.incident ?? null) as IncidentView | null;
  if (!incident || typeof incident !== 'object' || !incident.report || typeof incident.report !== 'object') {
    throw new ConnectorError('incident.triage requires input.incident with a report', 'INVALID_INPUT', false);
  }
  const report = incident.report;
  const analysis = await analyzeReport(report, ctx.brain ?? null, { demoRepo: ctx.config?.demoRepo, log: ctx.log });
  const error = (report.error ?? {}) as Partial<IncidentReport['error']>;

  return {
    incidentId: incident.id,
    incidentKey: `incident:${incident.id}`,
    title: incident.title || incidentTitle(report),
    signature: analysis.signature,
    signatureText: analysis.signatureText,
    components: analysis.components,
    files: analysis.files,
    repo: report.source?.repo ?? ctx.config?.demoRepo ?? null,
    baseUrl: report.source?.baseUrl ?? null,
    request: report.request ?? null,
    error: {
      name: error.name ?? 'Error',
      message: error.message ?? '',
      stack: error.stack ?? null,
    },
    severity: report.severity ?? 'high',
    occurredAt: report.occurredAt ?? incident.createdAt ?? null,
    commitSha: report.source?.commitSha ?? null,
  };
};
