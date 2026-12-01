/**
 * YELLOW — qa.validate
 * Checkout del PR → dependencias → pruebas de regresión (LLM, solo tests/nexus/<incidentId>.test.ts) → Vitest (JSON)
 * → commit+push de tests/** → PASS: status nexus/qa success + Approval + mensaje qa.approval a RED
 *                           → FAIL: status failure + informe (vuelve a BLUE por el loop de NEXUS).
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentError, exec, type HandlerContext, type HandlerResult, type RepoTool } from '@nexus/agent-sdk';
import type { ArtifactRef, OutboundMessage } from '@nexus/contracts';
import { GeneratedTestsSchema, type QAOutput } from '@nexus/contracts/skills/maintenance';
import { hashCriteria, parseMeta, withMeta, type TestFileMeta } from './meta.ts';
import { SYSTEM_PROMPT, buildTestPrompt, type PromptFiles } from './prompts.ts';
import type { QaInput } from './schemas.ts';
import {
  buildLogsExcerpt,
  computeVerdict,
  evaluateCriteria,
  failuresForOutput,
  parseVitestReport,
  type CriterionMapping,
  type CriterionResult,
  type ParsedReport,
} from './vitest-report.ts';

const SECRET_ENV = ['GITHUB_TOKEN', 'GH_TOKEN', 'NEXUS_AGENT_TOKEN', 'NEXUS_MASTER_SECRET', 'NEXUS_INGEST_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'VERCEL_TOKEN'];
const SECRET_RE = /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY|CREDENTIAL)/i;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
const VITEST_TIMEOUT_MS = 5 * 60_000;

/**
 * Env for `npm ci`: the agent env minus every credential, with the real HOME (so the npm cache works).
 * npm lifecycle scripts run here too, so nothing secret may reach it.
 */
export function installEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !SECRET_ENV.includes(k) && !SECRET_RE.test(k)) env[k] = v;
  delete env.NODE_OPTIONS;
  return { ...env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' };
}

/**
 * Minimal env for running untrusted code (LLM-written tests + the PR's code under Vitest): only PATH, LANG,
 * CI=1 and a throw-away HOME; NODE_OPTIONS unset; no agent/GitHub credentials, no user config.
 */
export function testEnv(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // The node running this agent first, so `#!/usr/bin/env node` (vitest bin) resolves to the same runtime.
  const nodeDir = path.dirname(process.execPath);
  const basePath = base.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  return {
    PATH: basePath.split(path.delimiter).includes(nodeDir) ? basePath : `${nodeDir}${path.delimiter}${basePath}`,
    LANG: base.LANG || 'C.UTF-8',
    HOME: home,
    CI: '1',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  };
}

export function testPathFor(incidentId: string | undefined, fallback: string): string {
  const raw = (incidentId || fallback || 'incident').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return `tests/nexus/${raw || 'incident'}.test.ts`;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Runs two independent steps concurrently and waits for BOTH to settle before returning or throwing, so a failing
 * step never leaves the other (npm ci writing node_modules, or an LLM call) running behind a retried task.
 * When both fail, the first step's error wins.
 */
export async function inParallel<A, B>(a: () => Promise<A>, b: () => Promise<B>): Promise<[A, B]> {
  const [ra, rb] = await Promise.allSettled([Promise.resolve().then(a), Promise.resolve().then(b)]);
  if (ra.status === 'rejected') throw ra.reason;
  if (rb.status === 'rejected') throw rb.reason;
  return [ra.value, rb.value];
}

/** `npm ci` (or `npm install` without lockfile), skipped when node_modules matches the lockfile hash. */
export async function installDeps(dir: string, ctx: Pick<HandlerContext, 'log' | 'progress' | 'signal'>): Promise<'reused' | 'installed' | 'none'> {
  const pkg = path.join(dir, 'package.json');
  if (!fs.existsSync(pkg)) return 'none';
  const lockPath = path.join(dir, 'package-lock.json');
  const hasLock = fs.existsSync(lockPath);
  const hash = sha256(fs.readFileSync(hasLock ? lockPath : pkg, 'utf8'));
  const marker = path.join(dir, 'node_modules', '.nexus-lock-hash');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === hash) {
    ctx.log('node_modules reused (lockfile unchanged)');
    return 'reused';
  }
  ctx.progress(hasLock ? 'Instalando dependencias (npm ci)…' : 'Instalando dependencias (npm install)…');
  const args = hasLock ? ['ci', '--no-audit', '--no-fund', '--prefer-offline'] : ['install', '--no-audit', '--no-fund'];
  const t0 = Date.now();
  await exec('npm', args, { cwd: dir, env: installEnv(), timeoutMs: INSTALL_TIMEOUT_MS, signal: ctx.signal });
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, hash);
  ctx.log(`npm ${args[0]} done in ${Date.now() - t0} ms`);
  return 'installed';
}

/** Runs the full suite with the JSON reporter and parses it. */
export async function runVitest(
  dir: string,
  ctx: Pick<HandlerContext, 'log' | 'signal'>,
): Promise<{ report: ParsedReport; output: string }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-vitest-'));
  const outFile = path.join(tmp, 'report.json');
  const home = path.join(tmp, 'home'); // throw-away HOME for untrusted code
  fs.mkdirSync(home);
  const local = path.join(dir, 'node_modules', '.bin', 'vitest');
  const [cmd, pre] = fs.existsSync(local) ? [local, []] : ['npx', ['--yes', 'vitest']];
  const t0 = Date.now();
  try {
    const res = await exec(cmd, [...pre, 'run', '--reporter=json', `--outputFile=${outFile}`], {
      cwd: dir,
      env: testEnv(home),
      timeoutMs: VITEST_TIMEOUT_MS,
      signal: ctx.signal,
      allowFailure: true,
    });
    const wall = Date.now() - t0;
    const output = `${res.stdout}\n${res.stderr}`.trim();
    if (!fs.existsSync(outFile)) {
      throw new AgentError('TOOL_FAILED', `Vitest did not produce a JSON report (exit ${res.code}): ${output.slice(-1500)}`, { retryable: true });
    }
    let json: unknown;
    try {
      json = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    } catch (e) {
      throw new AgentError('TOOL_FAILED', `Invalid Vitest JSON report: ${(e as Error).message}`, { retryable: true });
    }
    ctx.log(`vitest exit ${res.code} in ${wall} ms`);
    // stdout carries little with an outputFile; keep stderr/stdout tail for the excerpt.
    return { report: parseVitestReport(json, dir, wall), output: output.slice(-3000) };
  } finally {
    fs.rm(tmp, { recursive: true, force: true }, () => {});
  }
}

const TEXT_FILE = /\.(?:[cm]?[jt]sx?|json|md|ya?ml|html|css)$/i;

/** Source files to show the LLM (PR changes + plan files), an existing test as style example, package.json. */
export async function collectPromptFiles(tool: RepoTool, input: QaInput, testPath: string): Promise<PromptFiles> {
  const wanted = [
    ...input.changes.changedFiles.filter((f) => !f.startsWith('tests/')),
    ...input.plan.filesInvolved.filter((f) => !f.startsWith('tests/')),
    ...input.plan.expectedChanges.map((c) => c.file).filter((f) => !f.startsWith('tests/')),
  ];
  const sources: Array<{ path: string; content: string }> = [];
  for (const f of [...new Set(wanted)]) {
    if (!TEXT_FILE.test(f)) continue;
    const content = tool.readFile(f);
    if (content != null) sources.push({ path: f, content });
  }
  const tests = (await tool.listFiles('tests')).filter((f) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(f) && !f.startsWith('tests/nexus/') && f !== testPath);
  const bases = sources.map((s) => path.posix.basename(s.path).replace(/\.[^.]+$/, ''));
  const example = tests.find((t) => bases.some((b) => path.posix.basename(t).startsWith(b + '.'))) ?? tests[0];
  return {
    sources,
    exampleTest: example ? { path: example, content: tool.readFile(example) ?? '' } : null,
    packageJson: tool.readFile('package.json'),
  };
}

function businessContext(ctx: HandlerContext): string | null {
  const c = ctx.context;
  if (!c) return null;
  if (c.digest?.trim()) return c.digest;
  const rules = c.nodes.filter((n) => n.type === 'BusinessRule');
  return rules.length ? rules.map((r) => `- ${r.label}: ${JSON.stringify(r.properties)}`).join('\n') : null;
}

const casesFromContent = (content: string) => [...content.matchAll(/\b(?:it|test)\(\s*(['"`])((?:\\.|(?!\1).)+)\1/g)].map((m) => m[2]!);

async function generateTests(
  ctx: HandlerContext,
  input: QaInput,
  testPath: string,
  files: PromptFiles,
  previous?: { error: string; content: string | null },
): Promise<{ content: string; cases: string[]; mapping: CriterionMapping[] }> {
  ctx.progress(previous ? 'Corrigiendo las pruebas de regresión generadas…' : 'Generando pruebas de regresión desde los criterios de aceptación…');
  const prompt = buildTestPrompt(input, {
    testPath,
    files,
    businessContext: businessContext(ctx),
    previousError: previous?.error ?? null,
    previousContent: previous?.content ?? null,
  });
  const gen = await ctx.llm.generate({ system: SYSTEM_PROMPT, prompt, schema: GeneratedTestsSchema, purpose: previous ? 'tests-fix' : 'tests' });
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/^\.\//, '');
  const file = gen.files.find((f) => norm(f.path) === testPath) ?? gen.files[0]!;
  if (gen.files.length > 1 || norm(file.path) !== testPath)
    ctx.log(`LLM returned ${gen.files.length} file(s) (${gen.files.map((f) => f.path).join(', ')}); only ${testPath} is written`);
  const cases = file.cases.length ? file.cases : casesFromContent(file.content);
  return { content: file.content, cases, mapping: gen.criteriaMapping };
}

/** Deterministic Spanish diagnosis for the QA report. */
export function diagnose(
  verdict: 'pass' | 'fail',
  report: ParsedReport,
  criteria: CriterionResult[],
  testPath: string,
  headSha: string,
): { suspectedCause: string | null; recommendation: string } {
  const sha8 = headSha.slice(0, 8);
  if (verdict === 'pass') {
    return {
      suspectedCause: null,
      recommendation: `Aprobado: ${report.passed}/${report.total} pruebas pasan sobre ${sha8}. RED puede hacer merge con el token del gate merge.authorize.`,
    };
  }
  if (report.total === 0 && report.suiteErrors.length === 0) {
    return { suspectedCause: 'Vitest no ejecutó ninguna prueba.', recommendation: 'Revisar la configuración de Vitest del repositorio (include / scripts de prueba).' };
  }
  const ownLoad = report.suiteErrors.find((s) => s.file === testPath);
  const otherLoad = report.suiteErrors.find((s) => s.file !== testPath);
  if (ownLoad || otherLoad) {
    const s = (ownLoad ?? otherLoad)!;
    return {
      suspectedCause: `El archivo de pruebas ${s.file} no se pudo cargar: ${s.message.split('\n')[0]!.slice(0, 300)}`,
      recommendation:
        'Verificar que el código del PR compile y exporte la API que usan las pruebas; si el plan cambió la API pública, BLUE debe reflejarlo en los criterios de aceptación.',
    };
  }
  const existing = report.failures.filter((f) => f.file !== testPath);
  if (existing.length) {
    const f = existing[0]!;
    return {
      suspectedCause: `La corrección rompió pruebas existentes: "${f.test}" (${f.file}${f.line ? ':' + f.line : ''}): ${f.message}`,
      recommendation: `BLUE debe revisar el plan para no romper el comportamiento existente cubierto por ${[...new Set(existing.map((x) => x.file))].join(', ')}.`,
    };
  }
  const unmet = criteria.filter((c) => !c.met);
  const f = report.failures[0];
  return {
    suspectedCause:
      `La corrección no cumple ${unmet.length || 'algunos'} criterio(s) de aceptación${unmet.length ? `: ${unmet.map((c) => `"${c.criterion}"`).join('; ')}` : ''}.` +
      (f ? ` Ejemplo: "${f.test}" — ${f.message}${f.expected || f.actual ? ` (esperado ${f.expected ?? '?'}, obtenido ${f.actual ?? '?'})` : ''}.` : ''),
    recommendation:
      'BLUE debe revisar el plan: la solución actual solo cubre parte de los casos. Reemplazar el parche puntual por una corrección general y robusta ' +
      'de la causa raíz que maneje toda la clase de entradas inválidas respetando las reglas de negocio, y volver a implementar.',
  };
}

export async function handleQa(ctx: HandlerContext): Promise<HandlerResult> {
  const input = ctx.input as unknown as QaInput;
  const { changes, plan } = input;
  const repoName = changes.repo;
  const testPath = testPathFor(input.incident?.incidentId, ctx.run.runId);

  // 1. Workspace on the PR branch
  ctx.progress(`Preparando la rama ${changes.branch} del PR #${changes.prNumber}…`);
  const tool = ctx.repo(repoName);
  await tool.clone({ auth: true });
  const branchSha = await tool.checkoutRemote(changes.branch);
  if (changes.headSha && branchSha !== changes.headSha)
    ctx.log(`branch head ${branchSha.slice(0, 8)} differs from implement headSha ${changes.headSha.slice(0, 8)} — validating the current head`);

  // 2+3. Dependencies (npm ci) and regression tests (LLM) in parallel; tests are reused when the criteria did not change.
  const criteriaHash = hashCriteria(plan.acceptanceCriteria);
  const existing = tool.readFile(testPath);
  const existingMeta = parseMeta(existing);
  let meta: TestFileMeta;
  let content: string;
  let files: PromptFiles | null = null;
  let generated = false;
  if (existing && existingMeta && existingMeta.criteriaHash === criteriaHash) {
    ctx.log(`reusing ${testPath} (criteria unchanged, ${existingMeta.cases.length} cases)`);
    ctx.progress('Reutilizando las pruebas de regresión de la iteración anterior (criterios sin cambios)…');
    await installDeps(tool.dir, ctx);
    meta = existingMeta;
    content = existing;
  } else {
    ctx.progress('Instalando dependencias y generando las pruebas de regresión en paralelo…');
    const [, g] = await inParallel(
      () => installDeps(tool.dir, ctx),
      async () => {
        files = await collectPromptFiles(tool, input, testPath);
        return generateTests(ctx, input, testPath, files);
      },
    );
    meta = { criteriaHash, mapping: g.mapping, cases: g.cases, incidentId: input.incident?.incidentId, planVersion: plan.version ?? input.iteration };
    content = withMeta(g.content, meta);
    tool.writeFile(testPath, content);
    generated = true;
  }

  // 4. Run the suite (one regeneration if our own file fails to load)
  ctx.progress('Ejecutando la suite de pruebas (Vitest)…');
  let { report, output: vitestOut } = await runVitest(tool.dir, ctx);
  const ownLoadError = () => report.suiteErrors.find((s) => s.file === testPath);
  const loadErr = ownLoadError();
  if (loadErr) {
    ctx.log(`generated test file failed to load: ${loadErr.message.split('\n')[0]}`);
    files ??= await collectPromptFiles(tool, input, testPath);
    const g = await generateTests(ctx, input, testPath, files, { error: loadErr.message, content });
    meta = { criteriaHash, mapping: g.mapping, cases: g.cases, incidentId: input.incident?.incidentId, planVersion: plan.version ?? input.iteration };
    content = withMeta(g.content, meta);
    tool.writeFile(testPath, content);
    generated = true;
    ctx.progress('Ejecutando de nuevo la suite de pruebas (Vitest)…');
    ({ report, output: vitestOut } = await runVitest(tool.dir, ctx));
  }
  if (!report.files.includes(testPath) && !ownLoadError()) {
    report.suiteErrors.push({
      file: testPath,
      message: 'Vitest no ejecutó el archivo de pruebas generado (revisar `include` en la configuración de Vitest).',
    });
  }

  // 5. Commit + push tests/** only → final head SHA
  ctx.progress('Publicando las pruebas de regresión en la rama del PR…');
  const committed = await tool.commit(`test(nexus): regresión para ${input.incident?.incidentId ?? ctx.run.runId}`, [testPath], 'YELLOW');
  const finalSha = committed ? await tool.push(changes.branch) : await tool.headSha();
  if (!committed) ctx.log(`${testPath} unchanged — no commit (head ${finalSha.slice(0, 8)})`);

  // 6. Verdict, criteria and report
  const verdict = computeVerdict(report);
  const criteria = evaluateCriteria(plan.acceptanceCriteria, meta.mapping, report, testPath);
  const { suspectedCause, recommendation } = diagnose(verdict, report, criteria, testPath, finalSha);
  const failures = failuresForOutput(report);
  const summaryCounts = {
    total: report.total + report.suiteErrors.length,
    passed: report.passed,
    failed: report.failed + report.suiteErrors.length,
    durationMs: report.durationMs,
  };
  const targetUrl = `${ctx.env.uiBaseUrl}/runs/${ctx.run.runId}`;
  const sha8 = finalSha.slice(0, 8);
  const messages: OutboundMessage[] = [];
  let approvalId: string | null = null;

  if (verdict === 'pass') {
    ctx.progress('Publicando estado nexus/qa=success y registrando la aprobación…');
    await tool.createCommitStatus(finalSha, {
      state: 'success',
      context: 'nexus/qa',
      description: `QA NEXUS: ${report.passed}/${report.total} pruebas pasan`,
      target_url: targetUrl,
    });
    const approval = await ctx.nexus.createApproval(
      {
        runId: ctx.run.runId,
        nodeId: ctx.run.nodeId,
        decision: 'approved',
        subject: { kind: 'pull_request', repo: repoName, prNumber: changes.prNumber, headSha: finalSha },
        evidence: {
          verdict,
          summary: summaryCounts,
          testsAdded: [{ path: testPath, cases: meta.cases }],
          criteria,
          prUrl: changes.prUrl ?? null,
          iteration: input.iteration,
          taskId: ctx.run.taskId,
        },
      },
      ctx.signal,
    );
    approvalId = approval.id;
    messages.push({
      to: 'role:code.merge',
      type: 'qa.approval',
      summary: `QA aprobó el PR #${changes.prNumber} en ${sha8} (${report.passed}/${report.total} pruebas)`,
      data: { repo: repoName, prNumber: changes.prNumber, headSha: finalSha, approvalId },
      artifacts: [],
    });
  } else {
    try {
      await tool.createCommitStatus(finalSha, {
        state: 'failure',
        context: 'nexus/qa',
        description: `QA NEXUS: ${summaryCounts.failed} fallo(s) de ${summaryCounts.total}`,
        target_url: targetUrl,
      });
    } catch (e) {
      ctx.log(`could not post failure status: ${(e as Error).message}`);
    }
  }

  const output: QAOutput = {
    verdict,
    repo: repoName,
    prNumber: changes.prNumber,
    headSha: finalSha,
    approvalId,
    summary: summaryCounts,
    failures,
    criteria,
    testsAdded: [{ path: testPath, cases: meta.cases }],
    logsExcerpt: buildLogsExcerpt(report, verdict === 'fail' ? vitestOut : '', 4096),
    suspectedCause,
    recommendation,
  };

  const artifacts: ArtifactRef[] = [
    {
      id: `test_${sha8}`,
      kind: 'test_report',
      name: testPath,
      uri: `https://github.com/${repoName}/blob/${finalSha}/${testPath}`,
      sha: finalSha,
      inline: { generated, criteriaHash, cases: meta.cases },
    },
  ];
  const summary =
    verdict === 'pass'
      ? `QA aprobado: ${report.passed}/${report.total} pruebas pasan (PR #${changes.prNumber} @ ${sha8})`
      : `QA rechazado: ${summaryCounts.failed} de ${summaryCounts.total} pruebas fallan (PR #${changes.prNumber} @ ${sha8})`;
  return { output: output as unknown as Record<string, unknown>, summary, messages, artifacts };
}
