/** A2A JSON-RPC 2.0 client (core → agent): message/send, tasks/get, tasks/cancel + TaskResult parsing. */
import {
  LLMCallRecordSchema,
  type LLMCallRecord,
  NEXUS_RESULT_ARTIFACT,
  TaskErrorSchema,
  TaskResultSchema,
  type A2AMessage,
  type A2ATask,
  type A2ATaskState,
  type JsonRpcResponse,
  type TaskDispatch,
  type TaskError,
  type TaskResult,
} from '@nexus/contracts';
import { errorMessage, truncate } from '../util.ts';

export class A2AError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly retryable = true,
  ) {
    super(message);
    this.name = 'A2AError';
  }
}

let rpcId = 0;

/** Sent as the `A2A-Version` header on every JSON-RPC call to agents. */
export const A2A_WIRE_VERSION = '0.3';

/** JSON-RPC error codes used by the agent SDK → [error code, retryable]. */
const RPC_ERRORS: Record<number, [string, boolean]> = {
  [-32001]: ['TASK_NOT_FOUND', true], // agent restarted (tasks are in-memory) → retry the attempt
  [-32002]: ['TASK_NOT_CANCELABLE', false],
  [-32004]: ['UNSUPPORTED_SKILL', false],
  [-32010]: ['AGENT_AUTH', false],
};

export class A2AClient {
  constructor(
    private fetchImpl: typeof fetch = fetch,
    private timeoutMs = 15_000,
  ) {}

  async call<R>(url: string, token: string, method: string, params: unknown, signal?: AbortSignal): Promise<R> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: 'POST',
        // Our wire contract is A2A 0.3 (message/send, tasks/get, tasks/cancel); make the version explicit.
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'A2A-Version': A2A_WIRE_VERSION },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
        signal: sig,
      });
    } catch (e) {
      throw new A2AError(`A2A ${method} to ${url} failed: ${errorMessage(e)}`, 'AGENT_UNREACHABLE');
    }
    const text = await res.text();
    if (!res.ok) {
      throw new A2AError(
        `A2A ${method} HTTP ${res.status}: ${truncate(text, 300)}`,
        res.status === 401 || res.status === 403 ? 'AGENT_AUTH' : 'AGENT_HTTP',
        res.status >= 500 || res.status === 429,
      );
    }
    let body: JsonRpcResponse<R>;
    try {
      body = JSON.parse(text) as JsonRpcResponse<R>;
    } catch {
      throw new A2AError(`A2A ${method}: invalid JSON response`, 'AGENT_PROTOCOL');
    }
    if (body.error) {
      const [code, retryable] = RPC_ERRORS[body.error.code] ?? ['AGENT_RPC_ERROR', true];
      throw new A2AError(`A2A ${method} error ${body.error.code}: ${body.error.message}`, code, retryable);
    }
    if (body.result === undefined) throw new A2AError(`A2A ${method}: empty result`, 'AGENT_PROTOCOL');
    return body.result;
  }

  async sendMessage(url: string, token: string, dispatch: TaskDispatch, signal?: AbortSignal): Promise<A2ATask> {
    const message: A2AMessage = {
      kind: 'message',
      role: 'user',
      messageId: dispatch.envelope.id,
      contextId: dispatch.run.runId,
      parts: [{ kind: 'data', data: { nexus: dispatch } }],
      metadata: { 'nexus/skill': dispatch.skill },
    };
    const result = await this.call<A2ATask | A2AMessage>(url, token, 'message/send', { message, configuration: { blocking: false } }, signal);
    if (!result || (result as A2ATask).kind !== 'task' || !(result as A2ATask).id) {
      throw new A2AError('A2A message/send did not return a Task', 'AGENT_PROTOCOL');
    }
    return result as A2ATask;
  }

  getTask(url: string, token: string, id: string, signal?: AbortSignal): Promise<A2ATask> {
    return this.call<A2ATask>(url, token, 'tasks/get', { id }, signal);
  }

  async cancelTask(url: string, token: string, id: string): Promise<A2ATask | null> {
    try {
      return await this.call<A2ATask>(url, token, 'tasks/cancel', { id });
    } catch {
      return null;
    }
  }
}

export type TaskOutcome =
  | { kind: 'pending'; state: A2ATaskState; progress: string | null; waiting: boolean }
  | { kind: 'completed'; result: TaskResult; progress: string | null }
  | { kind: 'failed'; error: TaskError; progress: string | null; llmCalls: LLMCallRecord[]; logs: string[] };

/** A failed task's `nexus-result` artifact is `{error, usage?, logs?}`: keep its LLM usage and logs too. */
function failedExtras(data: unknown): { llmCalls: LLMCallRecord[]; logs: string[] } {
  const d = (data ?? {}) as { usage?: { llmCalls?: unknown[] }; logs?: unknown[] };
  const llmCalls = (Array.isArray(d.usage?.llmCalls) ? d.usage!.llmCalls : [])
    .map((c) => LLMCallRecordSchema.safeParse(c))
    .filter((r) => r.success)
    .map((r) => r.data!);
  const logs = (Array.isArray(d.logs) ? d.logs : []).filter((l): l is string => typeof l === 'string');
  return { llmCalls, logs };
}

function textOf(msg: A2AMessage | undefined): string | null {
  if (!msg?.parts) return null;
  const t = msg.parts.filter((p) => p.kind === 'text').map((p) => (p as { text: string }).text);
  return t.length ? t.join('\n') : null;
}

function resultData(task: A2ATask): unknown {
  const art = task.artifacts?.find((a) => a.name === NEXUS_RESULT_ARTIFACT) ?? task.artifacts?.[0];
  const part = art?.parts.find((p) => p.kind === 'data') as { data: unknown } | undefined;
  return part?.data;
}

export function interpretTask(task: A2ATask): TaskOutcome {
  const progress = textOf(task.status?.message);
  const state = task.status?.state ?? 'unknown';
  switch (state) {
    case 'completed': {
      const parsed = TaskResultSchema.safeParse(resultData(task));
      if (!parsed.success) {
        return {
          kind: 'failed',
          progress,
          llmCalls: [],
          logs: [],
          error: {
            code: 'INVALID_RESULT',
            message: `Agent returned an invalid TaskResult: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
            retryable: true,
          },
        };
      }
      return { kind: 'completed', result: parsed.data, progress };
    }
    case 'failed':
    case 'rejected':
    case 'canceled': {
      const data = resultData(task) as { error?: unknown } | undefined;
      const parsed = TaskErrorSchema.safeParse(data?.error);
      const error: TaskError = parsed.success
        ? parsed.data
        : {
            code: state === 'canceled' ? 'CANCELLED' : state === 'rejected' ? 'REJECTED' : 'TASK_FAILED',
            message: progress ?? `Agent task ${state}`,
            retryable: state === 'failed',
          };
      return { kind: 'failed', error, progress, ...failedExtras(data) };
    }
    default: {
      const waiting =
        task.status?.message?.metadata?.['nexus/waiting'] === true || state === 'input-required' || state === 'auth-required';
      return { kind: 'pending', state, progress, waiting };
    }
  }
}
