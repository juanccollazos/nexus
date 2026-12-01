import type { TaskError } from '@nexus/contracts';

/** Well-known error codes surfaced to NEXUS in `TaskError.code`. */
export type AgentErrorCode =
  | 'LLM_QUOTA_UNAVAILABLE'
  | 'LLM_INVALID_OUTPUT'
  | 'LLM_FAILED'
  | 'LLM_BUDGET_EXCEEDED'
  | 'PERMISSION_DENIED'
  | 'TOOL_FAILED'
  | 'INVALID_INPUT'
  | 'INVALID_OUTPUT'
  | 'HEAD_MISMATCH'
  | 'NOT_FOUND'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'INTERNAL'
  | (string & {});

/** Error thrown by handlers/tools; converted verbatim into a `TaskError`. */
export class AgentError extends Error {
  readonly code: AgentErrorCode;
  readonly retryable: boolean;
  readonly details?: unknown;

  constructor(code: AgentErrorCode, message: string, opts: { retryable?: boolean; details?: unknown; cause?: unknown } = {}) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'AgentError';
    this.code = code;
    this.retryable = opts.retryable ?? true;
    this.details = opts.details;
  }

  toTaskError(): TaskError {
    return { code: this.code, message: this.message, retryable: this.retryable, details: this.details };
  }
}

export const permissionDenied = (message: string, details?: unknown) =>
  new AgentError('PERMISSION_DENIED', message, { retryable: false, details });

/** Normalises anything thrown into a TaskError. */
export function toTaskError(err: unknown): TaskError {
  if (err instanceof AgentError) return err.toTaskError();
  if (err && typeof err === 'object' && (err as { name?: string }).name === 'AbortError') {
    return { code: 'CANCELLED', message: 'Task cancelled', retryable: false };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { code: 'INTERNAL', message, retryable: true };
}
