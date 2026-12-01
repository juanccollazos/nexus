/**
 * ClaudeCliProvider — runs Claude Code in print mode with a JSON schema (INTEGRATION §8).
 *
 *   <bin> [if claude-tarea: "nexus:<agent>:<purpose>" --tipo nexus --estimado 1 --]
 *     -p --output-format json --json-schema '<schema>' --model <model> --system-prompt '<system>'
 *     --tools "" --setting-sources "" --strict-mcp-config --disable-slash-commands
 *     --no-session-persistence --max-turns 1
 *   stdin = prompt · cwd = fresh temp dir · detached process group (killed on timeout/abort)
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { LLMCallRecord } from '@nexus/contracts';
import { AgentError } from '../errors.ts';
import { Semaphore, clip, killGroup, stripAnsi } from '../util.ts';
import { MAX_PROMPT_CHARS, type GenerateRequest, type LLMProvider } from './types.ts';

export interface ClaudeCliOptions {
  agentId: string;
  bin?: string;
  model?: string;
  maxConcurrency?: number;
  timeoutSec?: number;
  /** Extra env for the child (defaults: CLAUDE_RESERVAS_AGENTE=nexus-<agent>, CLAUDE_RESERVAS_ESPERA_MAX_MIN=10). */
  env?: NodeJS.ProcessEnv;
  /** Extra claude flags appended at the end (tests / tuning). */
  extraArgs?: string[];
  /** Reasoning effort passed as `--effort <v>` (low|medium|high). Default: NEXUS_LLM_EFFORT; unset ⇒ flag omitted. */
  effort?: string | null;
  /** Base environment for the child (default process.env); secrets are always stripped (see cliEnv). */
  baseEnv?: NodeJS.ProcessEnv;
}

const EFFORTS = new Set(['low', 'medium', 'high']);
/** Valid `--effort` value or null (unset/invalid ⇒ current behaviour, no flag). */
export function effortFrom(v: string | null | undefined): string | null {
  const e = (v ?? '').trim().toLowerCase();
  return EFFORTS.has(e) ? e : null;
}

/** Credentials the LLM CLI never needs (the model must not be able to exfiltrate them via the environment). */
const SECRET_ENV_KEYS = new Set([
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITHUB_PAT',
  'NEXUS_AGENT_TOKEN',
  'NEXUS_MASTER_SECRET',
  'NEXUS_INGEST_TOKEN',
  'VERCEL_TOKEN',
  'NGROK_AUTHTOKEN',
]);
const SECRET_ENV_RE = /^(NEXUS_.*(TOKEN|SECRET)|(GITHUB|GH)_.*TOKEN)$/i;

/**
 * Environment for the CLI child: the base env minus NEXUS/GitHub credentials, plus the claude-tarea
 * reservation variables. What claude-tarea needs (HOME, PATH, CLAUDE_RESERVAS_*, XDG_CONFIG_HOME,
 * CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_* …) is kept.
 */
export function cliEnv(agentId: string, base: NodeJS.ProcessEnv = process.env, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined || SECRET_ENV_KEYS.has(k.toUpperCase()) || SECRET_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  env.CLAUDE_RESERVAS_AGENTE = base.CLAUDE_RESERVAS_AGENTE || `nexus-${agentId}`;
  env.CLAUDE_RESERVAS_ESPERA_MAX_MIN = base.CLAUDE_RESERVAS_ESPERA_MAX_MIN || '10';
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) env[k] = v;
  return env;
}

interface CliResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
  structured_output?: unknown;
  total_cost_usd?: number;
  duration_ms?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  modelUsage?: Record<string, { outputTokens?: number; costUSD?: number }>;
}

const WAITING_RE = /(en cola|cola\b|esper|waiting|queue|sin margen|reintento)/i;
const QUOTA_EXIT_CODES = new Set([75, 77]);

export function jsonSchemaFor(schema: z.ZodType): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { unrepresentable: 'any' }) as Record<string, unknown>;
  delete js.$schema;
  return js;
}

/** Extracts the result object from the CLI stdout (one JSON object; tolerant to stray lines). */
export function parseCliStdout(stdout: string): CliResult | null {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as CliResult;
  } catch {}
  const lines = text.split('\n').reverse();
  for (const l of lines) {
    const t = l.trim();
    if (!t.startsWith('{')) continue;
    try {
      const obj = JSON.parse(t) as CliResult;
      if (obj && typeof obj === 'object' && ('structured_output' in obj || obj.type === 'result')) return obj;
    } catch {}
  }
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a >= 0 && b > a) {
    try {
      return JSON.parse(text.slice(a, b + 1)) as CliResult;
    } catch {}
  }
  return null;
}

export class ClaudeCliProvider implements LLMProvider {
  readonly id = 'claude-cli';
  private readonly bin: string;
  private readonly model: string;
  private readonly timeoutSec: number;
  private readonly effort: string | null;
  private readonly sem: Semaphore;

  constructor(private readonly opts: ClaudeCliOptions) {
    this.bin = opts.bin || 'claude-tarea';
    this.model = opts.model || 'sonnet';
    this.timeoutSec = opts.timeoutSec ?? 300;
    this.effort = effortFrom(opts.effort !== undefined ? opts.effort : process.env.NEXUS_LLM_EFFORT);
    this.sem = new Semaphore(Math.max(1, opts.maxConcurrency ?? 3));
  }

  buildArgs(req: { system: string; purpose: string; jsonSchema: string; model?: string }): string[] {
    const claudeArgs = [
      '-p',
      '--output-format',
      'json',
      '--json-schema',
      req.jsonSchema,
      '--model',
      req.model || this.model,
      '--system-prompt',
      req.system,
      '--tools',
      '',
      '--setting-sources',
      '',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-session-persistence',
      // >1 lets the CLI retry internally when the model's first structured output fails schema validation
      // (with --max-turns 1 large schemas end in subtype "error_max_turns", exit 1).
      '--max-turns',
      process.env.NEXUS_LLM_MAX_TURNS || '4',
      ...(this.effort ? ['--effort', this.effort] : []),
      ...(this.opts.extraArgs ?? []),
    ];
    if (path.basename(this.bin) === 'claude-tarea') {
      const purpose = req.purpose.replace(/\s+/g, '-').slice(0, 40);
      return [`nexus:${this.opts.agentId}:${purpose}`, '--tipo', 'nexus', '--estimado', '1', '--', ...claudeArgs];
    }
    return claudeArgs;
  }

  async generate<T>(req: GenerateRequest<T>): Promise<T> {
    const jsonSchema = JSON.stringify(jsonSchemaFor(req.schema));
    let prompt = req.prompt.length > MAX_PROMPT_CHARS ? clip(req.prompt, MAX_PROMPT_CHARS) : req.prompt;
    let lastError = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      const out = await this.runOnce({ ...req, prompt }, jsonSchema, attempt);
      if (out.ok) {
        const parsed = req.schema.safeParse(out.value);
        if (parsed.success) {
          req.onRecord?.(out.record);
          return parsed.data;
        }
        lastError = `La salida no cumple el esquema: ${z.prettifyError(parsed.error).slice(0, 1500)}`;
        out.record.ok = false;
        out.record.error = lastError.slice(0, 300);
      } else {
        lastError = out.error;
      }
      req.onRecord?.(out.record);
      if (out.ok === false && out.fatal) break;
      if (attempt === 1) {
        prompt =
          `${prompt}\n\n---\nIMPORTANTE: tu respuesta anterior fue inválida (${lastError.slice(0, 1500)}).\n` +
          'Responde de nuevo produciendo ÚNICAMENTE el objeto estructurado que cumple exactamente el JSON Schema indicado.';
        req.onProgress?.(`Reparando salida del LLM (${req.purpose})…`);
      }
    }
    throw new AgentError('LLM_INVALID_OUTPUT', `LLM output invalid after repair (${req.purpose}): ${lastError.slice(0, 800)}`, {
      retryable: true,
    });
  }

  private async runOnce<T>(
    req: GenerateRequest<T>,
    jsonSchema: string,
    attempt: number,
  ): Promise<
    | { ok: true; value: unknown; record: LLMCallRecord }
    | { ok: false; error: string; fatal: boolean; record: LLMCallRecord }
  > {
    const release = await this.sem.acquire(req.signal);
    const started = Date.now();
    const model = req.model || this.model;
    const record: LLMCallRecord = {
      provider: this.id,
      model,
      purpose: attempt > 1 ? `${req.purpose}:repair` : req.purpose,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      costUsd: 0,
      durationMs: 0,
      ok: false,
    };
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-llm-'));
    try {
      const args = this.buildArgs({ system: req.system, purpose: req.purpose, jsonSchema, model });
      const env = cliEnv(this.opts.agentId, this.opts.baseEnv ?? process.env, this.opts.env);
      req.onProgress?.(`Consultando LLM (${req.purpose})…`, { waiting: false });
      let res: { code: number; stdout: string; stderr: string };
      try {
        res = await this.spawnCli(args, req.prompt, cwd, env, req);
      } catch (e) {
        // A timed-out call still consumed quota/time: always report its usage record.
        if (e instanceof AgentError && e.code === 'TIMEOUT') {
          record.durationMs = Date.now() - started;
          record.error = 'timeout';
          req.onRecord?.(record);
        }
        throw e;
      }
      record.durationMs = Date.now() - started;
      if (QUOTA_EXIT_CODES.has(res.code)) {
        record.error = `exit ${res.code}`;
        req.onRecord?.(record);
        throw new AgentError('LLM_QUOTA_UNAVAILABLE', `No LLM quota available (claude-tarea exit ${res.code}): ${lastLine(res.stderr)}`, {
          retryable: true,
        });
      }
      const parsed = parseCliStdout(res.stdout);
      if (parsed) fillRecord(record, parsed, model);
      if (res.code !== 0) {
        const detail = parsed?.result ? String(parsed.result) : lastLine(res.stderr) || lastLine(res.stdout);
        const subtype = parsed?.subtype ? ` [${parsed.subtype}]` : '';
        return {
          ok: false,
          error: `CLI exit ${res.code}${subtype}: ${detail.slice(0, 600)}`,
          fatal: !parsed,
          record: { ...record, error: `exit ${res.code}${subtype}` },
        };
      }
      if (!parsed) return { ok: false, error: `CLI produced no JSON result: ${clip(res.stdout, 300)}`, fatal: false, record };
      if (parsed.is_error) {
        return {
          ok: false,
          error: `CLI is_error (${parsed.subtype ?? 'error'}): ${String(parsed.result ?? '').slice(0, 600)}`,
          fatal: false,
          record: { ...record, error: parsed.subtype ?? 'is_error' },
        };
      }
      let value = parsed.structured_output;
      if (value == null && typeof parsed.result === 'string') {
        // Fallback: the model may have answered with the JSON as plain text.
        value = tryParseJson(parsed.result);
      }
      if (value == null) return { ok: false, error: 'structured_output is null', fatal: false, record: { ...record, error: 'no structured_output' } };
      record.ok = true;
      return { ok: true, value, record };
    } finally {
      release();
      fs.rm(cwd, { recursive: true, force: true }, () => {});
    }
  }

  private spawnCli(args: string[], prompt: string, cwd: string, env: NodeJS.ProcessEnv, req: GenerateRequest<unknown>) {
    return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      if (req.signal?.aborted) return reject(new AgentError('CANCELLED', 'Task cancelled', { retryable: false }));
      const child = spawn(this.bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      let stdout = '';
      let stderr = '';
      let stderrBuf = '';
      let killedBy: 'timeout' | 'abort' | null = null;
      let extended = false;
      const timeoutMs = (req.timeoutSec ?? this.timeoutSec) * 1000;
      let timer = setTimeout(() => onTimeout(), timeoutMs);
      const onTimeout = () => {
        killedBy = 'timeout';
        killGroup(child.pid);
      };
      const onAbort = () => {
        killedBy = 'abort';
        killGroup(child.pid);
      };
      req.signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        const s = d.toString();
        stderr += s;
        stderrBuf += s;
        const lines = stderrBuf.split('\n');
        stderrBuf = lines.pop() ?? '';
        for (const raw of lines) {
          const line = stripAnsi(raw).trim();
          if (!line) continue;
          if (WAITING_RE.test(line)) {
            req.onProgress?.(`Esperando cupo del LLM: ${line.slice(0, 200)}`, { waiting: true });
            if (!extended) {
              // Time spent in the quota queue must not count against the LLM timeout.
              extended = true;
              clearTimeout(timer);
              const waitMin = Number(env.CLAUDE_RESERVAS_ESPERA_MAX_MIN) || 10;
              timer = setTimeout(() => onTimeout(), timeoutMs + waitMin * 60_000);
            }
          }
        }
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        reject(new AgentError('LLM_FAILED', `Cannot start ${this.bin}: ${e.message}`, { retryable: false }));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        if (killedBy === 'abort') return reject(new AgentError('CANCELLED', 'Task cancelled', { retryable: false }));
        if (killedBy === 'timeout')
          return reject(new AgentError('TIMEOUT', `LLM call timed out after ${Math.round(timeoutMs / 1000)} s (${req.purpose})`, { retryable: true }));
        resolve({ code: code ?? -1, stdout, stderr });
      });
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    });
  }
}

function fillRecord(record: LLMCallRecord, r: CliResult, fallbackModel: string) {
  const u = r.usage ?? {};
  record.inputTokens = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  record.outputTokens = u.output_tokens ?? 0;
  record.cacheReadTokens = u.cache_read_input_tokens ?? 0;
  record.costUsd = r.total_cost_usd ?? 0;
  const models = Object.entries(r.modelUsage ?? {});
  if (models.length) {
    models.sort((a, b) => (b[1].costUSD ?? b[1].outputTokens ?? 0) - (a[1].costUSD ?? a[1].outputTokens ?? 0));
    record.model = models[0]![0];
  } else record.model = fallbackModel;
}

function lastLine(s: string) {
  const lines = stripAnsi(s).trim().split('\n').filter(Boolean);
  return lines.slice(-3).join(' | ').slice(0, 500);
}

function tryParseJson(s: string): unknown {
  const t = s.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}
