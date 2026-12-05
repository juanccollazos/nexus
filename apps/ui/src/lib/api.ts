/**
 * REST client for every endpoint in `@nexus/contracts` API (UI-relevant ones).
 * In mock mode (`?mock=1`) requests are answered by the in-browser simulator (src/dev/mockBackend.ts).
 */
import type {
  AgentView,
  Approval,
  BrainStats,
  ChangeSet,
  ContextPacket,
  CreateDraftRequest,
  DemoScenario,
  DraftRevision,
  DraftSummary,
  DraftView,
  Envelope,
  GraphSnapshot,
  IncidentView,
  NexusEvent,
  NexusSettings,
  NodeDetail,
  NodeEditOp,
  RunDetail,
  RunRecord,
  RunSummary,
  SearchHit,
  StartRunRequest,
  WorkflowCatalog,
  WorkflowDiff,
  WorkflowSummary,
  WorkflowValidationReport,
  WorkflowView,
} from '@nexus/contracts';
import { isMockMode } from './mode';

export class ApiRequestError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** `details` of the error body (e.g. validation issues of a 422). */
    public details?: unknown,
  ) {
    super(message);
  }
}

type Query = Record<string, string | number | boolean | undefined | null>;

function qs(q?: Query): string {
  if (!q) return '';
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : '';
}

async function request<T>(method: string, path: string, query?: Query, body?: unknown): Promise<T> {
  if (isMockMode()) {
    const { mockRequest } = await import('../dev/mockBackend');
    return mockRequest<T>(method, path, query ?? {}, body);
  }
  const res = await fetch(`${path}${qs(query)}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const err = (data ?? {}) as { error?: string; message?: string; details?: unknown };
    throw new ApiRequestError(res.status, err.error ?? 'HTTP', err.message ?? `HTTP ${res.status}`, err.details);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  /** `lastEventSeq` = seq of the newest persisted event (resume cursor for /api/stream?after=). */
  health: () => request<{ ok: boolean; lastEventSeq?: number }>('GET', '/api/health'),
  // registry
  listAgents: () => request<AgentView[]>('GET', '/api/agents'),
  getAgent: (id: string) => request<AgentView>('GET', `/api/agents/${enc(id)}`),
  // workflows
  listWorkflows: () => request<WorkflowSummary[]>('GET', '/api/workflows'),
  getWorkflow: (id: string, version?: number) => request<WorkflowView>('GET', `/api/workflows/${enc(id)}`, { version }),
  /** Exact YAML text of a published version (download / export). */
  workflowYamlUrl: (id: string, version?: number) => `/api/workflows/${enc(id)}/yaml${qs({ version })}`,
  validateWorkflow: (body: { yaml: string; mode?: 'create' | 'modify' | null; targetId?: string | null; declaredMissing?: Array<{ kind: string; id: string }> }) =>
    request<WorkflowValidationReport>('POST', '/api/workflows/validate', undefined, body),
  workflowCatalog: () => request<WorkflowCatalog>('GET', '/api/workflow-catalog'),
  // workflow builder (ADR-0008)
  listDrafts: (status?: 'open' | 'published' | 'discarded') => request<DraftSummary[]>('GET', '/api/workflow-drafts', { status }),
  createDraft: (body: CreateDraftRequest) => request<{ draft: DraftView; runId: string | null }>('POST', '/api/workflow-drafts', undefined, body),
  getDraft: (id: string) => request<DraftView>('GET', `/api/workflow-drafts/${enc(id)}`),
  promptDraft: (id: string, prompt: string, author?: string) =>
    request<{ revision: DraftRevision; runId: string }>('POST', `/api/workflow-drafts/${enc(id)}/prompt`, undefined, { prompt, author }),
  saveDraft: (id: string, yaml: string, baseRevision: number, author?: string) =>
    request<DraftRevision>('PUT', `/api/workflow-drafts/${enc(id)}`, undefined, { yaml, baseRevision, author }),
  editDraft: (id: string, baseRevision: number, ops: NodeEditOp[], author?: string) =>
    request<DraftRevision>('POST', `/api/workflow-drafts/${enc(id)}/edits`, undefined, { baseRevision, ops, author }),
  draftDiff: (id: string, from: 'base' | number = 'base', to?: number) => request<WorkflowDiff>('GET', `/api/workflow-drafts/${enc(id)}/diff`, { from, to }),
  publishDraft: (id: string, body: { revision: number; author?: string; note?: string; force?: boolean }) =>
    request<{ workflowId: string; version: number; hash: string }>('POST', `/api/workflow-drafts/${enc(id)}/publish`, undefined, body),
  discardDraft: (id: string) => request<{ ok: boolean }>('POST', `/api/workflow-drafts/${enc(id)}/discard`, undefined, {}),
  // runs
  startRun: (body: StartRunRequest) => request<{ runId: string }>('POST', '/api/runs', undefined, body),
  listRuns: (q?: { limit?: number; status?: string; workflowId?: string }) => request<RunSummary[]>('GET', '/api/runs', q),
  getRun: (id: string) => request<RunDetail>('GET', `/api/runs/${enc(id)}`),
  runEvents: (id: string, after?: number) => request<NexusEvent[]>('GET', `/api/runs/${enc(id)}/events`, { after }),
  runMessages: (id: string) => request<Envelope[]>('GET', `/api/runs/${enc(id)}/messages`),
  runRecord: (id: string) => request<RunRecord>('GET', `/api/runs/${enc(id)}/record`),
  cancelRun: (id: string) => request<{ ok: boolean }>('POST', `/api/runs/${enc(id)}/cancel`, undefined, {}),
  // bus
  listMessages: (q?: { runId?: string; agentId?: string; limit?: number }) => request<Envelope[]>('GET', '/api/messages', q),
  // incidents
  listIncidents: () => request<IncidentView[]>('GET', '/api/incidents'),
  // approvals
  listApprovals: (runId?: string) => request<Approval[]>('GET', '/api/approvals', { runId }),
  // context / brain
  getContextPacket: (id: string) => request<ContextPacket>('GET', `/api/context-packets/${enc(id)}`),
  brainGraph: (q?: { types?: string; around?: string; depth?: number; changesetId?: string }) =>
    request<GraphSnapshot>('GET', '/api/brain/graph', q),
  brainNode: (id: string) => request<NodeDetail>('GET', `/api/brain/nodes/${enc(id)}`),
  brainSearch: (q: string, types?: string) => request<SearchHit[]>('GET', '/api/brain/search', { q, types }),
  brainStats: () => request<BrainStats>('GET', '/api/brain/stats'),
  listChangeSets: (q?: { limit?: number; runId?: string }) => request<ChangeSet[]>('GET', '/api/brain/changesets', q),
  getChangeSet: (id: string) => request<ChangeSet>('GET', `/api/brain/changesets/${enc(id)}`),
  // settings & demo
  getSettings: () => request<NexusSettings>('GET', '/api/settings'),
  putSettings: (patch: Partial<NexusSettings>) => request<NexusSettings>('PUT', '/api/settings', undefined, patch),
  demoScenarios: () => request<DemoScenario[]>('GET', '/api/demo/scenarios'),
  demoTrigger: (scenarioId: string) =>
    request<{ status: number; body: unknown }>('POST', '/api/demo/trigger', undefined, { scenarioId }),
};

export type Api = typeof api;
