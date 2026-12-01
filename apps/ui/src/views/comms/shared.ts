import type { Envelope, NexusEvent } from '@nexus/contracts';

/** Plumbing = the dispatch/result envelopes NEXUS exchanges for every task (hidden by default). */
export const PLUMBING_TYPES = new Set(['task.request', 'task.result']);
export const isPlumbing = (t: string) => PLUMBING_TYPES.has(t);

export const DELIVERY_COLORS: Record<string, string> = {
  queued: '#f59e0b',
  delivered: '#3b82f6',
  acknowledged: '#22c55e',
  failed: '#ef4444',
  expired: '#64748b',
};

export type LoopEvent = Extract<NexusEvent, { type: 'loop.iteration' }>;

export type TimelineItem =
  | { kind: 'msg'; key: string; m: Envelope; root: string | null }
  | { kind: 'sep'; key: string; variant: 'iter' | 'run' | 'exhausted'; label: string; sub?: string };

export const ts = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NaN);
