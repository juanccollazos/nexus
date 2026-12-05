/**
 * Hydration (REST) + live stream (SSE `/api/stream`, reconnect with `?after=<lastSeq>`).
 * In mock mode the stream is fed by the in-browser simulator.
 */
import type { AgentView, NexusEvent, NexusEventType, NexusSettings } from '@nexus/contracts';
import { api } from '../lib/api';
import { isMockMode } from '../lib/mode';
import { actions, applyEvents, registerDetailFetcher, sortedRootRuns, useNexus } from './store';

const EVENT_TYPES: NexusEventType[] = [
  'run.created',
  'run.updated',
  'node.updated',
  'node.progress',
  'loop.iteration',
  'message.created',
  'message.updated',
  'agent.updated',
  'context.injected',
  'approval.created',
  'gate.evaluated',
  'incident.created',
  'incident.updated',
  'brain.changeset',
  'llm.call',
  'log',
  'workflow.draft.updated',
  'workflow.published',
];

const inflight = new Map<string, Promise<void>>();

export async function fetchRunDetail(runId: string): Promise<void> {
  const existing = inflight.get(runId);
  if (existing) return existing;
  const p = (async () => {
    try {
      const d = await api.getRun(runId);
      actions.setRunDetail(d);
    } catch (e) {
      console.warn('[nexus] getRun failed', runId, e);
    } finally {
      inflight.delete(runId);
    }
  })();
  inflight.set(runId, p);
  return p;
}
registerDetailFetcher(fetchRunDetail);

const loadedRunExtras = new Set<string>();
/** Detail + event history + messages + approvals for a root run (once; live events keep it fresh). */
export async function ensureRun(runId: string, force = false): Promise<void> {
  const st = useNexus.getState();
  const tasks: Promise<unknown>[] = [];
  if (force || !st.runDetails[runId]) tasks.push(fetchRunDetail(runId));
  if (force || !loadedRunExtras.has(runId)) {
    loadedRunExtras.add(runId);
    tasks.push(
      api
        .runEvents(runId)
        .then((evs) => actions.setRunEvents(runId, evs))
        .catch(() => undefined),
      api
        .runMessages(runId)
        .then((ms) => actions.setMessages(ms))
        .catch(() => undefined),
      api
        .listApprovals(runId)
        .then((as) => actions.setApprovals(as))
        .catch(() => undefined),
    );
  }
  await Promise.all(tasks);
}

export async function hydrate(): Promise<void> {
  const settle = <T,>(p: Promise<T>) => p.then((v) => v, () => null);
  const [agents, workflows, runs, settings, scenarios, changesets, incidents, messages] = await Promise.all([
    settle(api.listAgents()),
    settle(api.listWorkflows()),
    settle(api.listRuns({ limit: 100 })),
    settle(api.getSettings()),
    settle(api.demoScenarios()),
    settle(api.listChangeSets({ limit: 100 })),
    settle(api.listIncidents()),
    settle(api.listMessages({ limit: 1000 })),
  ]);
  const patch: Partial<ReturnType<typeof useNexus.getState>> = { hydrated: true };
  if (agents) patch.agents = Object.fromEntries(agents.map((a) => [a.id, a]));
  if (workflows) patch.workflows = workflows;
  if (settings) patch.settings = settings;
  if (scenarios) patch.scenarios = scenarios;
  if (incidents) patch.incidents = Object.fromEntries(incidents.map((i) => [i.id, i]));
  if (!agents && !workflows && !runs) patch.hydrateError = 'No se pudo contactar el core de NEXUS (http://localhost:4000).';
  else patch.hydrateError = null;
  useNexus.setState(patch);
  if (runs) actions.setRuns(runs);
  if (changesets) actions.setChangesets(changesets);
  if (messages) actions.setMessages(messages);

  const st = useNexus.getState();
  const latest = sortedRootRuns(st.runs)[0];
  if (latest && st.followLatest && !st.selectedRunId) actions.selectRun(latest.id, true);
  const sel = useNexus.getState().selectedRunId;
  if (sel) await ensureRun(sel);
}

// ---------------------------------------------------------------------------------------------
// settings (chaos switch): optimistic writes + refetch after incidents consume `chaosNextIncident`
// ---------------------------------------------------------------------------------------------
let settingsEpoch = 0;
let settingsTimer: ReturnType<typeof setTimeout> | null = null;

/** Re-reads /api/settings (the core resets `chaosNextIncident` without emitting an event). */
export function scheduleSettingsRefresh(delay = 400) {
  if (settingsTimer) clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => {
    settingsTimer = null;
    const epoch = settingsEpoch;
    api
      .getSettings()
      .then((s) => {
        // a PUT started meanwhile → its response is the fresher truth
        if (epoch === settingsEpoch) useNexus.setState({ settings: s });
      })
      .catch(() => undefined);
  }, delay);
}

export async function updateSettings(patch: Partial<NexusSettings>): Promise<NexusSettings> {
  settingsEpoch += 1;
  const prev = useNexus.getState().settings;
  if (prev) useNexus.setState({ settings: { ...prev, ...patch } }); // optimistic: the switch reacts instantly
  try {
    const next = await api.putSettings(patch);
    settingsEpoch += 1;
    useNexus.setState({ settings: next });
    return next;
  } catch (e) {
    if (prev) useNexus.setState({ settings: prev });
    throw e;
  }
}

// ---------------------------------------------------------------------------------------------
// event batching: frames are queued and applied in ONE store update per animation frame
// (100 ms timer while the tab is hidden, where rAF is paused)
// ---------------------------------------------------------------------------------------------
let queue: NexusEvent[] = [];
let rafId: number | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function flush() {
  if (rafId != null) cancelAnimationFrame(rafId);
  if (flushTimer != null) clearTimeout(flushTimer);
  rafId = null;
  flushTimer = null;
  if (!queue.length) return;
  const batch = queue;
  queue = [];
  applyEvents(batch);
  if (batch.some((e) => e.type === 'incident.created' || (e.type === 'run.created' && !e.payload.run.parentRunId))) scheduleSettingsRefresh();
}

function enqueue(ev: NexusEvent) {
  queue.push(ev);
  if (rafId != null || flushTimer != null) return;
  if (typeof document !== 'undefined' && document.hidden) {
    flushTimer = setTimeout(flush, 100);
  } else {
    rafId = requestAnimationFrame(flush);
    flushTimer = setTimeout(flush, 250); // safety net if rAF gets throttled (tab hidden mid-frame)
  }
}

// ---------------------------------------------------------------------------------------------
// stream
// ---------------------------------------------------------------------------------------------
let es: EventSource | null = null;
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;
/** true once the resume cursor came from GET /api/health (so the stream can replay with ?after=). */
let synced = false;

function handleRaw(data: string) {
  try {
    const ev = JSON.parse(data) as NexusEvent;
    if (ev && typeof ev === 'object' && 'type' in ev) enqueue(ev);
  } catch (e) {
    console.warn('[nexus] bad SSE frame', e);
  }
}

/** Server event cursor. `reachable: false` = core down; `seq: null` = core without `lastEventSeq`. */
async function probe(): Promise<{ reachable: boolean; seq: number | null }> {
  try {
    const h = await api.health();
    return { reachable: true, seq: typeof h?.lastEventSeq === 'number' ? h.lastEventSeq : null };
  } catch {
    return { reachable: false, seq: null };
  }
}

function scheduleReconnect() {
  if (stopped) return;
  actions.setConnection('reconnecting');
  retry += 1;
  const delay = Math.min(10_000, 500 * 2 ** Math.min(retry, 5));
  retryTimer = setTimeout(() => void openRealStream(), delay);
}

async function openRealStream() {
  if (stopped) return;
  actions.setConnection(retry === 0 ? 'connecting' : 'reconnecting');
  let rehydrateOnOpen = retry > 0 || !!useNexus.getState().hydrateError;
  if (retry > 0 || !synced) {
    const p = await probe();
    if (stopped) return;
    if (!p.reachable) return scheduleReconnect();
    const ours = useNexus.getState().lastSeq;
    if (p.seq != null && (!synced || p.seq < ours)) {
      if (synced && p.seq < ours) {
        // the core's event log went backwards (DB wiped / fresh demo): start over from its cursor
        console.info('[nexus] core event log reset (lastEventSeq %d < %d): re-hydrating', p.seq, ours);
        actions.resetData();
        loadedRunExtras.clear();
      }
      actions.setCursor(p.seq);
      synced = true;
      await hydrate();
      rehydrateOnOpen = false;
      if (stopped) return;
    }
  }
  const after = useNexus.getState().lastSeq;
  const url = after > 0 ? `/api/stream?after=${after}` : '/api/stream';
  es = new EventSource(url);
  es.onopen = () => {
    // core came back (or was down at boot): re-hydrate so registry/runs/settings are fresh
    if (rehydrateOnOpen) void hydrate();
    rehydrateOnOpen = false;
    retry = 0;
    actions.setConnection('open');
  };
  const onFrame = (e: MessageEvent) => handleRaw(e.data);
  es.onmessage = onFrame;
  for (const t of EVENT_TYPES) es.addEventListener(t, onFrame as EventListener);
  es.onerror = () => {
    es?.close();
    es = null;
    scheduleReconnect();
  };
}

/** Replaces the agents map only when something actually changed (keeps unchanged agent objects stable). */
function mergeAgents(list: AgentView[]) {
  const prev = useNexus.getState().agents;
  let changed = Object.keys(prev).length !== list.length;
  const next: Record<string, AgentView> = {};
  for (const a of list) {
    const old = prev[a.id];
    if (old && JSON.stringify(old) === JSON.stringify(a)) next[a.id] = old;
    else {
      next[a.id] = a;
      changed = true;
    }
  }
  if (changed) useNexus.setState({ agents: next });
}

export async function startLive(): Promise<void> {
  stopped = false;
  // Read the event cursor BEFORE hydrating: everything after it is replayed by the stream (deduped by
  // seq), so events emitted while the REST snapshots load are not lost.
  const p = await probe();
  if (p.seq != null) {
    actions.setCursor(p.seq);
    synced = true;
  }
  if (isMockMode()) {
    const mock = await import('../dev/mockBackend');
    await hydrate();
    mock.subscribe(enqueue, useNexus.getState().lastSeq);
    actions.setConnection('open');
    mock.startSimulation();
    return;
  }
  await hydrate();
  void openRealStream();
  // agents' heartbeat-driven status is not always evented; refresh the registry periodically
  setInterval(() => {
    if (useNexus.getState().connection !== 'open') return;
    api
      .listAgents()
      .then(mergeAgents)
      .catch(() => undefined);
  }, 15_000);
}

export function stopLive() {
  stopped = true;
  es?.close();
  if (retryTimer) clearTimeout(retryTimer);
  actions.setConnection('closed');
}
