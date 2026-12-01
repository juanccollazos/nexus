/** Reconstructs node states at any point of a run by replaying its events (Execution History scrubber). */
import type { NexusEvent, NodeRunView, RunDetail, RunSummary } from '@nexus/contracts';
import type { GateInfo, LoopInfo } from '../store/store';
import { loopRegion } from '../store/store';

export interface ReplayState {
  nodes: NodeRunView[];
  iteration: number;
  loop: LoopInfo | null;
  gates: GateInfo[];
  runStatus: string;
}

function resetNode(n: NodeRunView): NodeRunView {
  return {
    ...n,
    status: 'pending',
    iteration: 1,
    attempt: 1,
    taskId: null,
    startedAt: null,
    endedAt: null,
    durationMs: null,
    input: null,
    output: null,
    summary: null,
    error: null,
    progress: null,
    contextPacketId: null,
    messageIds: [],
    llm: { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
    history: [],
  };
}

export function childPrefixes(detail: RunDetail, runs: Record<string, RunSummary>): Map<string, string> {
  const m = new Map<string, string>();
  for (const c of detail.children) if (c.parentNodeId) m.set(c.id, c.parentNodeId);
  for (const r of Object.values(runs)) if (r.parentRunId === detail.run.id && r.parentNodeId) m.set(r.id, r.parentNodeId);
  return m;
}

export function replayRun(detail: RunDetail, events: NexusEvent[], upto: number, runs: Record<string, RunSummary>): ReplayState {
  const prefixes = childPrefixes(detail, runs);
  const map = (runId: string | null, nodeId: string) => (runId && prefixes.has(runId) && !nodeId.includes('/') ? `${prefixes.get(runId)}/${nodeId}` : nodeId);
  const nodes = new Map<string, NodeRunView>(detail.nodes.map((n) => [n.nodeId, resetNode(n)]));
  // nodes present in the graph but not in detail.nodes
  for (const g of detail.graph.nodes) {
    if (!nodes.has(g.id))
      nodes.set(
        g.id,
        resetNode({
          nodeId: g.id,
          parentNodeId: g.parentId ?? null,
          kind: g.kind,
          name: g.name,
          agentId: g.agentId ?? null,
          skill: g.skill ?? null,
        } as NodeRunView),
      );
  }
  let iteration = 1;
  let loop: LoopInfo | null = null;
  const gates: GateInfo[] = [];
  let runStatus = 'pending';
  for (let i = 0; i <= upto && i < events.length; i++) {
    const ev = events[i];
    switch (ev.type) {
      case 'node.updated': {
        const id = map(ev.runId, ev.payload.node.nodeId);
        const cur = nodes.get(id);
        nodes.set(id, { ...(cur ?? ev.payload.node), ...ev.payload.node, nodeId: id });
        iteration = Math.max(iteration, ev.payload.node.iteration);
        break;
      }
      case 'node.progress': {
        const id = map(ev.runId, ev.payload.nodeId);
        const cur = nodes.get(id);
        if (cur) nodes.set(id, { ...cur, progress: ev.payload.text });
        break;
      }
      case 'loop.iteration':
        loop = { ...ev.payload, at: 0, region: loopRegion(detail, ev.payload.to) };
        if (!ev.payload.exhausted) iteration = Math.max(iteration, ev.payload.iteration);
        break;
      case 'gate.evaluated':
        gates.push({ ...ev.payload, nodeId: map(ev.runId, ev.payload.nodeId), ts: ev.ts });
        break;
      case 'run.created':
      case 'run.updated':
        if (ev.payload.run.id === detail.run.id) runStatus = ev.payload.run.status;
        break;
      default:
        break;
    }
  }
  return { nodes: [...nodes.values()], iteration, loop, gates, runStatus };
}
