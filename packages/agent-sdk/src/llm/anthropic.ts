/**
 * AnthropicProvider — minimal raw-HTTP Messages API client with structured JSON output.
 * Used only when the agent card says provider "anthropic" AND ANTHROPIC_API_KEY is set.
 * (Current Sonnet/Opus models reject forced tool_choice, so we use `output_config.format`.)
 */
import { z } from 'zod';
import type { LLMCallRecord } from '@nexus/contracts';
import { AgentError } from '../errors.ts';
import { Semaphore, clip } from '../util.ts';
import { jsonSchemaFor } from './claude-cli.ts';
import { MAX_PROMPT_CHARS, type GenerateRequest, type LLMProvider } from './types.ts';

const MODEL_ALIASES: Record<string, string> = {
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
  haiku: 'claude-haiku-5-5',
};

export interface AnthropicOptions {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  maxConcurrency?: number;
  timeoutSec?: number;
}

export class AnthropicProvider implements LLMProvider {
  readonly id = 'anthropic';
  private readonly sem: Semaphore;
  constructor(private readonly opts: AnthropicOptions) {
    this.sem = new Semaphore(Math.max(1, opts.maxConcurrency ?? 3));
  }

  async generate<T>(req: GenerateRequest<T>): Promise<T> {
    const model = MODEL_ALIASES[req.model || this.opts.model || 'sonnet'] ?? req.model ?? this.opts.model ?? 'claude-sonnet-5-5';
    const schema = jsonSchemaFor(req.schema);
    let prompt = clip(req.prompt, MAX_PROMPT_CHARS);
    let lastError = '';
    for (let attempt = 1; attempt <= 2; attempt++) {
      const release = await this.sem.acquire(req.signal);
      const started = Date.now();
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
      try {
        req.onProgress?.(`Consultando LLM (${req.purpose})…`);
        const timeout = AbortSignal.timeout((req.timeoutSec ?? this.opts.timeoutSec ?? 300) * 1000);
        const res = await fetch(`${this.opts.baseUrl ?? 'https://api.anthropic.com'}/v1/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-api-key': this.opts.apiKey, 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({
            model,
            max_tokens: 16000,
            system: req.system,
            messages: [{ role: 'user', content: prompt }],
            output_config: { format: { type: 'json_schema', schema } },
          }),
          signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
        });
        record.durationMs = Date.now() - started;
        const body = (await res.json().catch(() => ({}))) as {
          content?: Array<{ type: string; text?: string }>;
          usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number };
          stop_reason?: string;
          error?: { message?: string };
        };
        record.inputTokens = body.usage?.input_tokens ?? 0;
        record.outputTokens = body.usage?.output_tokens ?? 0;
        record.cacheReadTokens = body.usage?.cache_read_input_tokens ?? 0;
        if (res.status === 429 || res.status === 529) {
          record.error = `HTTP ${res.status}`;
          req.onRecord?.(record);
          throw new AgentError('LLM_QUOTA_UNAVAILABLE', `Anthropic API ${res.status}: ${body.error?.message ?? ''}`, { retryable: true });
        }
        if (!res.ok) {
          lastError = `HTTP ${res.status}: ${body.error?.message ?? ''}`;
          record.error = lastError.slice(0, 300);
          req.onRecord?.(record);
          if (res.status >= 400 && res.status < 500) break;
          continue;
        }
        const text = (body.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
        let value: unknown = null;
        try {
          value = JSON.parse(text);
        } catch {
          lastError = `non-JSON output (stop_reason=${body.stop_reason})`;
        }
        const parsed = value == null ? null : req.schema.safeParse(value);
        if (parsed?.success) {
          record.ok = true;
          req.onRecord?.(record);
          return parsed.data;
        }
        if (parsed && !parsed.success) lastError = z.prettifyError(parsed.error).slice(0, 1500);
        record.error = lastError.slice(0, 300);
        req.onRecord?.(record);
        prompt = `${prompt}\n\n---\nIMPORTANTE: tu respuesta anterior fue inválida (${lastError}). Responde de nuevo cumpliendo exactamente el esquema.`;
      } catch (e) {
        if (e instanceof AgentError) throw e;
        if (req.signal?.aborted) throw new AgentError('CANCELLED', 'Task cancelled', { retryable: false });
        throw new AgentError('LLM_FAILED', `Anthropic API call failed: ${(e as Error).message}`, { retryable: true });
      } finally {
        release();
      }
    }
    throw new AgentError('LLM_INVALID_OUTPUT', `LLM output invalid after repair (${req.purpose}): ${lastError.slice(0, 800)}`, { retryable: true });
  }
}
