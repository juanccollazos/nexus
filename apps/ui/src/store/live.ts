/**
 * Hydration (REST) + live stream (SSE `/api/stream`, reconnect with `?after=<lastSeq>`).
 * In mock mode the stream is fed by the in-browser simulator.
 */
import type { NexusEvent, NexusEventType } from '@nexus/contracts';
import { api } from '../lib/api';
import { isMockMode } from '../lib/mode';
import { actions, applyEvent, registerDetailFetcher, sortedRootRuns, useNexus } from './store';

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
// stream
// ---------------------------------------------------------------------------------------------
let es: EventSource | null = null;
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let stopped = false;

function handleRaw(data: string) {
  try {
    const ev = JSON.parse(data) as NexusEvent;
    if (ev && typeof ev === 'object' && 'type' in ev) applyEvent(ev);
  } catch (e) {
    console.warn('[nexus] bad SSE frame', e);
  }
}

function openRealStream() {
  if (stopped) return;
  const after = useNexus.getState().lastSeq;
  const url = after > 0 ? `/api/stream?after=${after}` : '/api/stream';
  actions.setConnection(retry === 0 ? 'connecting' : 'reconnecting');
  es = new EventSource(url);
  es.onopen = () => {
    // core came back (or was down at boot): re-hydrate so registry/runs/settings are fresh
    if (retry > 0 || useNexus.getState().hydrateError) void hydrate();
    retry = 0;
    actions.setConnection('open');
  };
  const onFrame = (e: MessageEvent) => handleRaw(e.data);
  es.onmessage = onFrame;
  for (const t of EVENT_TYPES) es.addEventListener(t, onFrame as EventListener);
  es.onerror = () => {
    es?.close();
    es = null;
    if (stopped) return;
    actions.setConnection('reconnecting');
    retry += 1;
    const delay = Math.min(10_000, 500 * 2 ** Math.min(retry, 5));
    retryTimer = setTimeout(() => {
      openRealStream();
    }, delay);
  };
}

export async function startLive(): Promise<void> {
  stopped = false;
  if (isMockMode()) {
    const mock = await import('../dev/mockBackend');
    await hydrate();
    mock.subscribe((ev) => applyEvent(ev));
    actions.setConnection('open');
    mock.startSimulation();
    return;
  }
  await hydrate();
  openRealStream();
  // agents' heartbeat-driven status is not always evented; refresh the registry periodically
  setInterval(() => {
    if (useNexus.getState().connection !== 'open') return;
    api
      .listAgents()
      .then((agents) => useNexus.setState({ agents: Object.fromEntries(agents.map((a) => [a.id, a])) }))
      .catch(() => undefined);
  }, 15_000);
}

export function stopLive() {
  stopped = true;
  es?.close();
  if (retryTimer) clearTimeout(retryTimer);
  actions.setConnection('closed');
}
