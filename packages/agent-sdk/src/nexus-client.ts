/** Typed client for the NEXUS core REST API (agent side, bearer auth). */
import type {
  AgentContextQuery,
  AgentView,
  Approval,
  ChangeSetInput,
  ChangeSetResult,
  ContextPacket,
  CreateApprovalRequest,
  Envelope,
  KGNode,
  NodeDetail,
  OutboundMessage,
  RedeemMergeTokenRequest,
  RedeemMergeTokenResponse,
  RunDetail,
  RunRecord,
} from '@nexus/contracts';
import { AgentError } from './errors.ts';

export class NexusApiError extends AgentError {
  constructor(
    readonly status: number,
    readonly apiCode: string,
    message: string,
    details?: unknown,
  ) {
    super(status === 403 ? 'PERMISSION_DENIED' : status === 404 ? 'NOT_FOUND' : 'TOOL_FAILED', message, {
      retryable: status >= 500 || status === 0 || status === 429,
      details,
    });
  }
}

export class NexusClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly opts: { timeoutMs?: number } = {},
  ) {}

  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 30_000);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      throw new NexusApiError(0, 'UNREACHABLE', `NEXUS ${method} ${path} unreachable: ${(e as Error).message}`);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const err = (data ?? {}) as { error?: string; message?: string; details?: unknown };
      throw new NexusApiError(
        res.status,
        err.error ?? 'HTTP_' + res.status,
        `NEXUS ${method} ${path} → ${res.status}: ${err.message ?? (typeof data === 'string' ? data.slice(0, 300) : '')}`,
        err.details,
      );
    }
    return data as T;
  }

  register(url: string) {
    return this.request<AgentView>('POST', '/api/agents/register', { url });
  }
  heartbeat(agentId: string, body: { status: 'online' | 'busy'; resources?: { rssMb: number; cpuPct: number; uptimeSec: number } }) {
    return this.request<{ ok: boolean }>('POST', `/api/agents/${encodeURIComponent(agentId)}/heartbeat`, body);
  }
  queryContext(q: AgentContextQuery, signal?: AbortSignal) {
    return this.request<ContextPacket>('POST', '/api/context', q, signal);
  }
  sendMessage(msg: Partial<OutboundMessage> & Pick<OutboundMessage, 'to' | 'type' | 'summary'> & { runId?: string }, signal?: AbortSignal) {
    return this.request<Envelope>('POST', '/api/bus/send', { artifacts: [], ...msg }, signal);
  }
  createApproval(req: CreateApprovalRequest, signal?: AbortSignal) {
    return this.request<Approval>('POST', '/api/approvals', req, signal);
  }
  redeemMergeToken(req: RedeemMergeTokenRequest, signal?: AbortSignal) {
    return this.request<RedeemMergeTokenResponse>('POST', '/api/gates/merge/redeem', req, signal);
  }
  getRunRecord(runId: string, signal?: AbortSignal) {
    return this.request<RunRecord>('GET', `/api/runs/${encodeURIComponent(runId)}/record`, undefined, signal);
  }
  getRun(runId: string, signal?: AbortSignal) {
    return this.request<RunDetail>('GET', `/api/runs/${encodeURIComponent(runId)}`, undefined, signal);
  }
  proposeChangeSet(input: ChangeSetInput, signal?: AbortSignal) {
    return this.request<ChangeSetResult>('POST', '/api/brain/changesets', input, signal);
  }
  getNode(id: string, signal?: AbortSignal) {
    return this.request<NodeDetail>('GET', `/api/brain/nodes/${encodeURIComponent(id)}`, undefined, signal);
  }
  /**
   * GET /api/brain/nodes/by-key?type=&key= → NodeDetail, or null when the node does not exist.
   * Throws if the endpoint itself is missing (route-level 404) so callers do not mistake it for "absent".
   */
  async getNodeByKey(type: string, key: string, signal?: AbortSignal): Promise<NodeDetail | null> {
    const qs = new URLSearchParams({ type, key });
    try {
      return await this.request<NodeDetail>('GET', `/api/brain/nodes/by-key?${qs}`, undefined, signal);
    } catch (e) {
      if (e instanceof NexusApiError && e.status === 404 && !/Route .* not found/i.test(e.message)) return null;
      throw e;
    }
  }
  /** Brain full-text search (read endpoint). */
  searchBrain(q: string, types?: string[], signal?: AbortSignal) {
    const qs = new URLSearchParams({ q, ...(types?.length ? { types: types.join(',') } : {}) });
    return this.request<Array<{ node: KGNode; score: number; snippet: string }>>('GET', `/api/brain/search?${qs}`, undefined, signal);
  }
}
