import type { z } from 'zod';
import type { LLMCallRecord } from '@nexus/contracts';

export type ProgressFn = (text: string, opts?: { waiting?: boolean }) => void;

export interface GenerateRequest<T> {
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  /** Short label (e.g. "plan", "edits", "tests"); used for the claude-tarea description and usage records. */
  purpose: string;
  model?: string;
  timeoutSec?: number;
  signal?: AbortSignal;
  onProgress?: ProgressFn;
  /** Receives one record per underlying call (including the repair attempt). */
  onRecord?: (record: LLMCallRecord) => void;
}

export interface LLMProvider {
  readonly id: 'claude-cli' | 'anthropic' | string;
  generate<T>(req: GenerateRequest<T>): Promise<T>;
}

/** What handlers see as `ctx.llm`: usage, progress and cancellation are wired automatically. */
export interface BoundLLM {
  readonly provider: string;
  generate<T>(req: Omit<GenerateRequest<T>, 'signal' | 'onProgress' | 'onRecord'>): Promise<T>;
}

/** Max prompt size sent to any provider (INTEGRATION §8). */
export const MAX_PROMPT_CHARS = 100_000;
