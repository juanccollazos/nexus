/**
 * Global live store: hydrated from REST, kept live by the SSE stream (`applyEvent`).
 * Child-run (subworkflow) node events are folded into the ROOT run detail with ids "<parentNodeId>/<childNodeId>",
 * mirroring how GET /api/runs/:id flattens them.
 */
import { create } from 'zustand';
import { BUILDER_WORKFLOW_ID } from '@nexus/contracts';
import type {
  AgentView,
  Approval,
  ChangeSet,
  DemoScenario,
  DraftSummary,
  Envelope,
  IncidentView,
  NexusEvent,
  NexusSettings,
  NodeRunView,
  RunDetail,
  RunSummary,
  WorkflowSummary,
  WorkflowView,
} from '@nexus/contracts';

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface LoopInfo {
  loopId: string;
  from: string;
  to: string;
  iteration: number;
  maxIterations: number;
  reason: string;
  exhausted: boolean;
  at: number; // Date.now() when received (for flash animations)
  region: string[];
}

export interface GateInfo {
  nodeId: string;
  gate: string;
  allowed: boolean;
  reason: string;
  ts: string;
}

export interface ContextRef {
  packetId: string;
  nodeId: string;
  agentId: string;
  iteration: number;
  stats: { nodes: number; edges: number; similarIncidents: number; approxTokens: number };
  ts: string;
}

export interface NexusState {
  connection: ConnectionState;
  lastSeq: number;
  lastEventAt: number | null;
  hydrated: boolean;
  hydrateError: string | null;

  agents: Record<string, AgentView>;
  workflows: WorkflowSummary[];
  workflowViews: Record<string, WorkflowView>; // key "id@version"
  runs: Record<string, RunSummary>; // includes child runs
  runDetails: Record<string, RunDetail>; // root runs (flattened)
  messages: Record<string, Envelope>;
  events: NexusEvent[]; // global ring buffer
  runEvents: Record<string, NexusEvent[]>; // per ROOT run
  incidents: Record<string, IncidentView>;
  approvals: Record<string, Approval>;
  changesets: ChangeSet[]; // newest first
  brainVersion: number;
  lastChangeset: { id: string; at: number } | null;
  settings: NexusSettings | null;
  scenarios: DemoScenario[];

  loops: Record<string, LoopInfo>; // by root run id (latest loop event)
  gates: Record<string, GateInfo[]>; // by root run id
  contexts: Record<string, ContextRef[]>; // by root run id

  selectedRunId: string | null;
  followLatest: boolean;
  /** Message pulses (for network animation). */
  messagePulse: { id: string; at: number } | null;
  /** Last root run created live (drives the «nueva ejecución» toast). */
  runToast: { runId: string; at: number } | null;
  /** Workflow builder drafts seen live (`workflow.draft.updated`): the Constructor refetches on change. */
  drafts: Record<string, DraftSummary & { headStatus: string; seq: number }>;
}

export const useNexus = create<NexusState>(() => ({
  connection: 'connecting',
  lastSeq: 0,
  lastEventAt: null,
  hydrated: false,
  hydrateError: null,
  agents: {},
  workflows: [],
  workflowViews: {},
  runs: {},
  runDetails: {},
  messages: {},
  events: [],
  runEvents: {},
  incidents: {},
  approvals: {},
  changesets: [],
  brainVersion: 0,
  lastChangeset: null,
  settings: null,
  scenarios: [],
  loops: {},
  gates: {},
  contexts: {},
  selectedRunId: null,
  followLatest: true,
  messagePulse: null,
  runToast: null,
  drafts: {},
}));

const set = useNexus.setState;
const get = useNexus.getState;

// dev-only handle for debugging / visual QA scripts (stripped from production builds)
if (import.meta.env.DEV) (window as unknown as { __nexus: unknown }).__nexus = { useNexus, sortedRootRuns: (r: Record<string, RunSummary>) => sortedRootRuns(r) };

const GLOBAL_EVENTS_CAP = 400;
const RUN_EVENTS_CAP = 3000;

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------
export function rootRunId(runId: string | null | undefined, runs = get().runs): string | null {
  if (!runId) return null;
  let cur = runs[runId];
  let id = runId;
  let guard = 0;
  while (cur?.parentRunId && guard++ < 10) {
    id = cur.parentRunId;
    cur = runs[id];
  }
  return id;
}

/** Prefix chain for a (possibly nested) child run: "release" or "a/b". */
function childPrefix(runId: string, runs: Record<string, RunSummary>): string | null {
  const parts: string[] = [];
  let cur = runs[runId];
  let guard = 0;
  while (cur?.parentRunId && guard++ < 10) {
    if (cur.parentNodeId) parts.unshift(cur.parentNodeId);
    cur = runs[cur.parentRunId];
  }
  return parts.length ? parts.join('/') : null;
}

function mapNodeId(runId: string | null, nodeId: string, runs: Record<string, RunSummary>): string {
  if (!runId || nodeId.includes('/')) return nodeId;
  const prefix = childPrefix(runId, runs);
  return prefix ? `${prefix}/${nodeId}` : nodeId;
}

export function isRootRun(r: RunSummary) {
  return !r.parentRunId;
}

/** Runs of the workflow builder (ARQUITECTO): they never take over the Workflow view («seguir última», toast). */
export function isBuilderRun(r: RunSummary) {
  return r.workflowId === BUILDER_WORKFLOW_ID;
}

/** Root runs, newest first. Builder runs are left out unless `includeBuilder` (Ejecuciones, Comunicaciones, «En curso»). */
export function sortedRootRuns(runs: Record<string, RunSummary>, opts: { includeBuilder?: boolean } = {}): RunSummary[] {
  return Object.values(runs)
    .filter((r) => isRootRun(r) && (opts.includeBuilder || !isBuilderRun(r)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

// ---------------------------------------------------------------------------------------------
// refetch scheduling (keeps optimistic state consistent with the server)
// ---------------------------------------------------------------------------------------------
type Fetcher = (runId: string) => Promise<void>;
let detailFetcher: Fetcher | null = null;
export function registerDetailFetcher(f: Fetcher) {
  detailFetcher = f;
}
const refetchTimers = new Map<string, ReturnType<typeof setTimeout>>();
export function scheduleRunRefetch(runId: string | null, delay = 400) {
  if (!runId || !detailFetcher) return;
  const prev = refetchTimers.get(runId);
  if (prev) clearTimeout(prev);
  refetchTimers.set(
    runId,
    setTimeout(() => {
      refetchTimers.delete(runId);
      void detailFetcher?.(runId);
    }, delay),
  );
}

/** Region reset by a loop = `to` + all DAG descendants (dependency/inferred edges, top-level). */
export function loopRegion(detail: RunDetail | undefined, to: string): string[] {
  if (!detail) return [to];
  const out = new Map<string, string[]>();
  for (const e of detail.graph.edges) {
    if (e.kind === 'loop') continue;
    (out.get(e.source) ?? out.set(e.source, []).get(e.source)!).push(e.target);
  }
  const seen = new Set<string>([to]);
  const stack = [to];
  while (stack.length) {
    const n = stack.pop()!;
    for (const t of out.get(n) ?? []) if (!seen.has(t)) (seen.add(t), stack.push(t));
  }
  // include children of subworkflow groups in the region
  for (const n of detail.graph.nodes) if (n.parentId && seen.has(n.parentId)) seen.add(n.id);
  return [...seen];
}

function upsertNode(detail: RunDetail, node: NodeRunView): RunDetail {
  const idx = detail.nodes.findIndex((n) => n.nodeId === node.nodeId);
  const nodes = detail.nodes.slice();
  if (idx >= 0) nodes[idx] = { ...nodes[idx], ...node };
  else nodes.push(node);
  return { ...detail, nodes };
}

// ---------------------------------------------------------------------------------------------
// event application
// ---------------------------------------------------------------------------------------------
const seenSeqs = new Set<number>();

/**
 * Append `adds` to an event list, skipping seqs already present (REST history and the SSE replay
 * after `?after=` overlap) and keeping the newest `cap` entries.
 */
function appendDedup(list: NexusEvent[], adds: NexusEvent[], cap: number): NexusEvent[] {
  if (!adds.length) return list;
  let minSeq = Infinity;
  for (const a of adds) if (a.seq < minSeq) minSeq = a.seq;
  // lists are (nearly) seq-ordered: only the tail can overlap with the new events
  const present = new Set<number>();
  for (let i = list.length - 1; i >= 0 && list[i].seq >= minSeq; i--) present.add(list[i].seq);
  const fresh = present.size ? adds.filter((a) => !present.has(a.seq)) : adds;
  if (!fresh.length) return list;
  const out = list.concat(fresh);
  return out.length > cap ? out.slice(out.length - cap) : out;
}

/**
 * Applies a batch of stream events in ONE store update (live.ts queues SSE frames per animation frame).
 * Each event is reduced against the state produced by the previous ones.
 */
export function applyEvents(evs: NexusEvent[]) {
  if (!evs.length) return;
  let cur = get();
  const patch: Partial<NexusState> = {};
  const globalAdd: NexusEvent[] = [];
  const runAdd = new Map<string, NexusEvent[]>();
  let lastSeq = cur.lastSeq;
  for (const ev of evs) {
    if (ev.seq) {
      if (seenSeqs.has(ev.seq)) continue; // duplicate (reconnect replay)
      seenSeqs.add(ev.seq);
      if (seenSeqs.size > 5000) seenSeqs.delete(seenSeqs.values().next().value as number);
      if (ev.seq > lastSeq) lastSeq = ev.seq;
    }
    const { patch: p, rootId } = reduceEvent(cur, ev);
    Object.assign(patch, p);
    cur = { ...cur, ...p };
    globalAdd.push(ev);
    if (rootId) (runAdd.get(rootId) ?? runAdd.set(rootId, []).get(rootId)!).push(ev);
  }
  if (!globalAdd.length) return;
  patch.lastSeq = lastSeq;
  patch.lastEventAt = Date.now();
  patch.events = appendDedup(cur.events, globalAdd, GLOBAL_EVENTS_CAP);
  if (runAdd.size) {
    const runEvents = { ...cur.runEvents };
    for (const [id, list] of runAdd) runEvents[id] = appendDedup(runEvents[id] ?? [], list, RUN_EVENTS_CAP);
    patch.runEvents = runEvents;
  }
  set(patch);
}

export function applyEvent(ev: NexusEvent) {
  applyEvents([ev]);
}

/** Pure-ish reducer: state patch for one event (+ the root run it belongs to). Side effects: refetch timers only. */
function reduceEvent(s: NexusState, ev: NexusEvent): { patch: Partial<NexusState>; rootId: string | null } {
  const runs = s.runs;
  const patch: Partial<NexusState> = {};

  let rootId: string | null = rootRunId(ev.runId, runs);

  switch (ev.type) {
    case 'run.created':
    case 'run.updated': {
      const run = ev.payload.run;
      const nextRuns = { ...runs, [run.id]: run };
      patch.runs = nextRuns;
      rootId = rootRunId(run.id, nextRuns);
      if (!run.parentRunId) {
        const d = s.runDetails[run.id];
        if (d) patch.runDetails = { ...s.runDetails, [run.id]: { ...d, run } };
        if (ev.type === 'run.created' && s.followLatest && !isBuilderRun(run)) patch.selectedRunId = run.id;
        if (ev.type === 'run.created') {
          scheduleRunRefetch(run.id, 250);
          // The core consumes `chaosNextIncident` when an incident starts a run and resets it without
          // emitting an event: mirror the reset locally (live.ts also refetches /api/settings).
          if (run.trigger?.kind === 'event' && s.settings?.chaosNextIncident) patch.settings = { ...s.settings, chaosNextIncident: false };
          const age = Date.now() - Date.parse(run.createdAt);
          if (!(age > 60_000) && !isBuilderRun(run)) patch.runToast = { runId: run.id, at: Date.now() };
        }
        if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') scheduleRunRefetch(run.id, 600);
      } else {
        // a child run (subworkflow) appeared: the root graph/nodes will include its nodes
        scheduleRunRefetch(rootId, 300);
        if (rootId && s.runDetails[rootId]) {
          const d = s.runDetails[rootId];
          const children = d.children.filter((c) => c.id !== run.id).concat(run);
          patch.runDetails = { ...(patch.runDetails ?? s.runDetails), [rootId]: { ...d, children } };
        }
      }
      break;
    }
    case 'node.updated': {
      if (!rootId) break;
      const d = s.runDetails[rootId];
      if (!ev.runId || !runs[ev.runId]) scheduleRunRefetch(rootId);
      if (!d) break;
      const nodeId = mapNodeId(ev.runId, ev.payload.node.nodeId, runs);
      const parentNodeId = nodeId.includes('/') ? nodeId.slice(0, nodeId.lastIndexOf('/')) : ev.payload.node.parentNodeId;
      const node = { ...ev.payload.node, nodeId, parentNodeId };
      if (!d.graph.nodes.some((n) => n.id === nodeId)) scheduleRunRefetch(rootId);
      patch.runDetails = { ...s.runDetails, [rootId]: upsertNode(d, node) };
      break;
    }
    case 'node.progress': {
      if (!rootId) break;
      const d = s.runDetails[rootId];
      if (!d) break;
      const nodeId = mapNodeId(ev.runId, ev.payload.nodeId, runs);
      const cur = d.nodes.find((n) => n.nodeId === nodeId);
      if (cur) patch.runDetails = { ...s.runDetails, [rootId]: upsertNode(d, { ...cur, progress: ev.payload.text }) };
      break;
    }
    case 'loop.iteration': {
      if (!rootId) break;
      const p = ev.payload;
      const d = s.runDetails[rootId];
      patch.loops = {
        ...s.loops,
        [rootId]: { ...p, at: Date.now(), region: loopRegion(d, mapNodeId(ev.runId, p.to, runs)) },
      };
      if (d && !p.exhausted) {
        patch.runDetails = { ...s.runDetails, [rootId]: { ...d, run: { ...d.run, iteration: Math.max(d.run.iteration, p.iteration) } } };
      }
      scheduleRunRefetch(rootId, 900);
      break;
    }
    case 'message.created': {
      const m = ev.payload.message;
      patch.messages = { ...s.messages, [m.id]: m };
      patch.messagePulse = { id: m.id, at: Date.now() };
      break;
    }
    case 'message.updated': {
      const m = s.messages[ev.payload.messageId];
      if (m) {
        const at = ev.payload.at;
        const st = ev.payload.status;
        patch.messages = {
          ...s.messages,
          [m.id]: {
            ...m,
            status: st,
            deliveredAt: st === 'delivered' ? (m.deliveredAt ?? at) : st === 'acknowledged' ? (m.deliveredAt ?? at) : m.deliveredAt,
            acknowledgedAt: st === 'acknowledged' ? (m.acknowledgedAt ?? at) : m.acknowledgedAt,
          },
        };
      }
      break;
    }
    case 'agent.updated': {
      const a = ev.payload.agent;
      patch.agents = { ...s.agents, [a.id]: a };
      break;
    }
    case 'context.injected': {
      if (!rootId) break;
      const p = ev.payload;
      const ref: ContextRef = { ...p, nodeId: mapNodeId(ev.runId, p.nodeId, runs), ts: ev.ts };
      patch.contexts = { ...s.contexts, [rootId]: [...(s.contexts[rootId] ?? []), ref] };
      break;
    }
    case 'approval.created': {
      const a = ev.payload.approval;
      patch.approvals = { ...s.approvals, [a.id]: a };
      break;
    }
    case 'gate.evaluated': {
      if (!rootId) break;
      const g: GateInfo = { ...ev.payload, nodeId: mapNodeId(ev.runId, ev.payload.nodeId, runs), ts: ev.ts };
      patch.gates = { ...s.gates, [rootId]: [...(s.gates[rootId] ?? []), g] };
      break;
    }
    case 'incident.created':
    case 'incident.updated': {
      const i = ev.payload.incident;
      patch.incidents = { ...s.incidents, [i.id]: i };
      break;
    }
    case 'workflow.published': {
      const w = ev.payload.workflow;
      patch.workflows = s.workflows.some((x) => x.id === w.id) ? s.workflows.map((x) => (x.id === w.id ? w : x)) : [...s.workflows, w];
      break;
    }
    case 'workflow.draft.updated': {
      const d = ev.payload.draft;
      patch.drafts = { ...s.drafts, [d.id]: { ...d, headStatus: ev.payload.revision.status, seq: ev.seq } };
      break;
    }
    case 'brain.changeset': {
      const cs = ev.payload.changeset;
      patch.changesets = [cs, ...s.changesets.filter((c) => c.id !== cs.id)];
      patch.brainVersion = s.brainVersion + 1;
      patch.lastChangeset = { id: cs.id, at: Date.now() };
      break;
    }
    default:
      break;
  }

  return { patch, rootId };
}

// ---------------------------------------------------------------------------------------------
// setters used by hydration / views
// ---------------------------------------------------------------------------------------------
export const actions = {
  setConnection: (c: ConnectionState) => set({ connection: c }),
  /** Resume cursor for the SSE stream (`?after=`), read from GET /api/health before hydrating. */
  setCursor: (seq: number) => set({ lastSeq: seq }),
  /** The core's event log was wiped (lastEventSeq went backwards): drop everything run-scoped. */
  resetData: () => {
    seenSeqs.clear();
    set({
      lastSeq: 0,
      runs: {},
      runDetails: {},
      runEvents: {},
      events: [],
      messages: {},
      incidents: {},
      approvals: {},
      changesets: [],
      loops: {},
      gates: {},
      contexts: {},
      selectedRunId: null,
      followLatest: true,
      runToast: null,
    });
  },
  dismissRunToast: () => set({ runToast: null }),
  selectRun: (runId: string | null, follow = false) => set({ selectedRunId: runId, followLatest: follow }),
  setFollowLatest: (f: boolean) => {
    const st = get();
    const latest = sortedRootRuns(st.runs)[0];
    set({ followLatest: f, selectedRunId: f && latest ? latest.id : st.selectedRunId });
  },
  setRunDetail: (d: RunDetail) => {
    const s = get();
    const runs = { ...s.runs, [d.run.id]: d.run };
    for (const c of d.children) runs[c.id] = c;
    set({ runDetails: { ...s.runDetails, [d.run.id]: d }, runs });
  },
  setRuns: (list: RunSummary[]) => {
    const s = get();
    const runs = { ...s.runs };
    for (const r of list) runs[r.id] = r;
    set({ runs });
  },
  setRunEvents: (rootId: string, evs: NexusEvent[]) => {
    const s = get();
    // merge with live ones (dedupe by seq)
    const live = s.runEvents[rootId] ?? [];
    const bySeq = new Map<number, NexusEvent>();
    for (const e of [...evs, ...live]) bySeq.set(e.seq, e);
    const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    // derive loops / gates / contexts from history when not yet known
    const patch: Partial<NexusState> = { runEvents: { ...s.runEvents, [rootId]: merged } };
    // after a reload the global buffer is empty: seed it with this run's history (agent feeds, ticker)
    if (s.events.length < 50) {
      const g = new Map<number, NexusEvent>();
      for (const e of [...merged, ...s.events]) g.set(e.seq, e);
      patch.events = [...g.values()].sort((a, b) => a.seq - b.seq).slice(-GLOBAL_EVENTS_CAP);
    }
    if (!s.contexts[rootId]) {
      patch.contexts = {
        ...s.contexts,
        [rootId]: merged
          .filter((e): e is Extract<NexusEvent, { type: 'context.injected' }> => e.type === 'context.injected')
          .map((e) => ({ ...e.payload, nodeId: mapNodeId(e.runId, e.payload.nodeId, s.runs), ts: e.ts })),
      };
    }
    if (!s.gates[rootId]) {
      patch.gates = {
        ...s.gates,
        [rootId]: merged
          .filter((e): e is Extract<NexusEvent, { type: 'gate.evaluated' }> => e.type === 'gate.evaluated')
          .map((e) => ({ ...e.payload, nodeId: mapNodeId(e.runId, e.payload.nodeId, s.runs), ts: e.ts })),
      };
    }
    if (!s.loops[rootId]) {
      const last = [...merged].reverse().find((e): e is Extract<NexusEvent, { type: 'loop.iteration' }> => e.type === 'loop.iteration');
      if (last) {
        patch.loops = {
          ...s.loops,
          [rootId]: { ...last.payload, at: 0, region: loopRegion(s.runDetails[rootId], last.payload.to) },
        };
      }
    }
    set(patch);
  },
  setMessages: (list: Envelope[]) => {
    const s = get();
    const messages = { ...s.messages };
    for (const m of list) messages[m.id] = m;
    set({ messages });
  },
  setApprovals: (list: Approval[]) => {
    const s = get();
    const approvals = { ...s.approvals };
    for (const a of list) approvals[a.id] = a;
    set({ approvals });
  },
  setChangesets: (list: ChangeSet[]) => {
    const s = get();
    const byId = new Map<string, ChangeSet>();
    for (const c of [...list, ...s.changesets]) if (!byId.has(c.id)) byId.set(c.id, c);
    set({ changesets: [...byId.values()].sort((a, b) => b.seq - a.seq) });
  },
  setWorkflowView: (key: string, v: WorkflowView) => set({ workflowViews: { ...get().workflowViews, [key]: v } }),
};
