/** Append-only event store (global monotonically increasing seq) + in-process pub/sub for SSE. */
import type { NexusEvent, NexusEventType } from '@nexus/contracts';
import type { Db } from './db.ts';
import { redact, parseJson } from './util.ts';

export type PayloadOf<T extends NexusEventType> = Extract<NexusEvent, { type: T }>['payload'];
export type EventListener = (ev: NexusEvent) => void;

export class EventStore {
  private listeners = new Set<EventListener>();
  private insert;
  constructor(private db: Db) {
    this.insert = db.prepare('INSERT INTO events(type, ts, run_id, payload) VALUES (?, ?, ?, ?)');
  }

  /** Persists (redacted) and broadcasts an event. `runId` = root run id of the run tree (or null). */
  emit<T extends NexusEventType>(type: T, runId: string | null, payload: PayloadOf<T>): NexusEvent {
    const ts = new Date().toISOString();
    const safe = redact(payload);
    const r = this.insert.run(type, ts, runId, JSON.stringify(safe));
    const ev = { seq: Number(r.lastInsertRowid), type, ts, runId, payload: safe } as NexusEvent;
    for (const l of this.listeners) {
      try {
        l(ev);
      } catch {
        /* listener errors never break emitters */
      }
    }
    return ev;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  list(opts: { after?: number; runId?: string | null; limit?: number; types?: string[] } = {}): NexusEvent[] {
    const where: string[] = ['seq > ?'];
    const args: Array<string | number> = [opts.after ?? 0];
    if (opts.runId) {
      where.push('run_id = ?');
      args.push(opts.runId);
    }
    if (opts.types?.length) {
      where.push(`type IN (${opts.types.map(() => '?').join(',')})`);
      args.push(...opts.types);
    }
    const limit = Math.min(Math.max(opts.limit ?? 5000, 1), 20000);
    const rows = this.db
      .prepare(`SELECT seq, type, ts, run_id, payload FROM events WHERE ${where.join(' AND ')} ORDER BY seq ASC LIMIT ${limit}`)
      .all(...args) as Array<{ seq: number; type: string; ts: string; run_id: string | null; payload: string }>;
    return rows.map(
      (r) => ({ seq: Number(r.seq), type: r.type, ts: r.ts, runId: r.run_id, payload: parseJson(r.payload, {}) }) as NexusEvent,
    );
  }

  /** Deletes global events (run_id NULL: logs, agent.updated…) older than `maxAgeMs`. Returns the count. */
  pruneGlobal(maxAgeMs: number, now = Date.now()): number {
    const cutoff = new Date(now - maxAgeMs).toISOString();
    const r = this.db.prepare('DELETE FROM events WHERE run_id IS NULL AND ts < ?').run(cutoff);
    return Number(r.changes);
  }

  lastSeq(): number {
    const r = this.db.prepare('SELECT MAX(seq) AS s FROM events').get() as { s: number | null };
    return Number(r.s ?? 0);
  }
}
