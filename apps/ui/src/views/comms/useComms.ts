/** Derives the filtered message timeline, lanes and type counts for the Communications view. */
import { useMemo } from 'react';
import type { Envelope, NexusEvent } from '@nexus/contracts';
import { identityOf, SWIMLANE_ORDER, type Identity } from '../../lib/meta';
import { rootRunId, sortedRootRuns, useNexus } from '../../store/store';
import { isPlumbing, ts, type LoopEvent, type TimelineItem } from './shared';

export interface CommsFilters {
  /** null = auto (selected / latest root run), 'all' = every run, otherwise a root run id. */
  runSel: string | null;
  hidePlumbing: boolean;
  types: Set<string>;
}

export interface CommsData {
  effectiveRunId: string | null; // null ⇒ all runs
  lanes: Identity[];
  /** Messages after run + plumbing + type filters, chronological. */
  visible: Envelope[];
  /** Counts by type after run + plumbing filters (before the type filter). */
  typeCounts: Array<[string, number]>;
  items: TimelineItem[];
  totalInRun: number;
}

const BASE_LANES = new Set(['monitor', 'nexus']);

export function useComms(f: CommsFilters): CommsData {
  const messages = useNexus((s) => s.messages);
  const runs = useNexus((s) => s.runs);
  const agents = useNexus((s) => s.agents);
  const selectedRunId = useNexus((s) => s.selectedRunId);
  const events = useNexus((s) => s.events);
  const runEvents = useNexus((s) => s.runEvents);

  const effectiveRunId = useMemo(() => {
    if (f.runSel === 'all') return null;
    if (f.runSel) return f.runSel;
    const sel = selectedRunId ? rootRunId(selectedRunId, runs) : null;
    return sel ?? sortedRootRuns(runs)[0]?.id ?? null;
  }, [f.runSel, selectedRunId, runs]);

  return useMemo(() => {
    const all = Object.values(messages)
      .map((m, i) => ({ m, i, t: ts(m.createdAt) }))
      .sort((a, b) => a.t - b.t || a.i - b.i)
      .map((x) => x.m);
    const rootOf = (m: Envelope) => rootRunId(m.runId, runs);
    const inRun = effectiveRunId ? all.filter((m) => rootOf(m) === effectiveRunId) : all;
    const noPlumbing = f.hidePlumbing ? inRun.filter((m) => !isPlumbing(m.type)) : inRun;
    const counts = new Map<string, number>();
    for (const m of noPlumbing) counts.set(m.type, (counts.get(m.type) ?? 0) + 1);
    const visible = f.types.size ? noPlumbing.filter((m) => f.types.has(m.type)) : noPlumbing;

    // lanes: canonical order, then any other participant seen
    const seen = new Set<string>();
    for (const m of inRun) {
      seen.add(m.from);
      seen.add(m.to);
    }
    const laneIds = SWIMLANE_ORDER.filter((id) => BASE_LANES.has(id) || agents[id] || seen.has(id));
    for (const id of seen) if (!laneIds.includes(id)) laneIds.push(id);
    const lanes = laneIds.map((id) => identityOf(id, agents));

    // loop events for the included runs (global ring buffer + per-run history), deduped by seq
    const loopBySeq = new Map<number, LoopEvent>();
    const consider = (e: NexusEvent) => {
      if (e.type !== 'loop.iteration') return;
      const r = rootRunId(e.runId, runs);
      if (effectiveRunId && r !== effectiveRunId) return;
      loopBySeq.set(e.seq, e);
    };
    for (const e of events) consider(e);
    if (effectiveRunId) for (const e of runEvents[effectiveRunId] ?? []) consider(e);
    else for (const list of Object.values(runEvents)) for (const e of list) consider(e);
    const loops = [...loopBySeq.values()].sort((a, b) => ts(a.ts) - ts(b.ts) || a.seq - b.seq);

    // timeline: messages + loop separators, run separators in "all" mode, iteration-change fallback
    type Entry = { t: number; order: number; item: TimelineItem; root: string | null; iter?: number };
    const entries: Entry[] = [];
    visible.forEach((m, i) => entries.push({ t: ts(m.createdAt), order: 1 + i, item: { kind: 'msg', key: m.id, m, root: rootOf(m) }, root: rootOf(m) }));
    for (const e of loops) {
      const p = e.payload;
      const root = rootRunId(e.runId, runs);
      entries.push({
        t: ts(e.ts),
        order: 0,
        root,
        iter: p.exhausted ? undefined : p.iteration,
        item: p.exhausted
          ? { kind: 'sep', key: `loop-${e.seq}`, variant: 'exhausted', label: `Iteraciones agotadas (${p.maxIterations}/${p.maxIterations})`, sub: p.reason }
          : { kind: 'sep', key: `loop-${e.seq}`, variant: 'iter', label: `Iteración ${p.iteration}/${p.maxIterations}`, sub: `${p.reason} · ${p.from} → ${p.to}` },
      });
    }
    entries.sort((a, b) => a.t - b.t || a.order - b.order);

    const items: TimelineItem[] = [];
    const lastIter = new Map<string, number>();
    const announced = new Set<string>();
    let lastRoot: string | null | undefined = undefined;
    for (const en of entries) {
      const rootKey = en.root ?? '∅';
      if (!effectiveRunId && en.item.kind === 'msg' && en.root !== lastRoot) {
        const r = en.root ? runs[en.root] : null;
        items.push({ kind: 'sep', key: `run-${rootKey}-${items.length}`, variant: 'run', label: r?.title ?? (en.root ? en.root : 'Sin ejecución'), sub: r ? `${r.workflowId}@v${r.workflowVersion} · ${en.root}` : undefined });
        lastRoot = en.root;
      }
      if (en.item.kind === 'sep') {
        if (en.iter) {
          announced.add(`${rootKey}:${en.iter}`);
          lastIter.set(rootKey, Math.max(lastIter.get(rootKey) ?? 1, en.iter));
        }
        items.push(en.item);
        continue;
      }
      const it = en.item.m.iteration;
      if (it != null) {
        const prev = lastIter.get(rootKey);
        if (prev != null && it > prev && !announced.has(`${rootKey}:${it}`)) {
          announced.add(`${rootKey}:${it}`);
          items.push({ kind: 'sep', key: `iter-${rootKey}-${it}`, variant: 'iter', label: `Iteración ${it}` });
        }
        lastIter.set(rootKey, Math.max(prev ?? it, it));
      }
      items.push(en.item);
    }

    return {
      effectiveRunId,
      lanes,
      visible,
      typeCounts: [...counts.entries()].sort((a, b) => b[1] - a[1]),
      items,
      totalInRun: inRun.length,
    };
  }, [messages, runs, agents, events, runEvents, effectiveRunId, f.hidePlumbing, f.types]);
}
