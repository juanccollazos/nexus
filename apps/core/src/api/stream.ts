/**
 * SSE hub: GET /api/stream[?runId=&after=] — frames `id: <seq>\nevent: <type>\ndata: <json>\n\n`,
 * replay from `Last-Event-ID` / `?after=`, heartbeat comment every 15 s.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { NexusEvent } from '@nexus/contracts';
import type { EventStore } from '../events.ts';

export interface StreamOptions {
  heartbeatMs?: number;
}

export function registerStream(app: FastifyInstance, events: EventStore, opts: StreamOptions = {}) {
  const heartbeatMs = opts.heartbeatMs ?? 15_000;

  app.get('/api/stream', async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as { runId?: string; after?: string };
    const lastIdHeader = req.headers['last-event-id'];
    const afterRaw = (Array.isArray(lastIdHeader) ? lastIdHeader[0] : lastIdHeader) ?? q.after;
    let after = afterRaw !== undefined && afterRaw !== '' && Number.isFinite(Number(afterRaw)) ? Number(afterRaw) : null;
    // A cursor beyond the newest event comes from before a data reset (seq restarted): replay everything,
    // otherwise `seq <= lastSent` would silently drop every live event until seq catches up.
    if (after !== null && after > events.lastSeq()) after = 0;
    const runId = q.runId || null;

    const headers: Record<string, string | number | string[]> = {};
    for (const [k, v] of Object.entries(reply.getHeaders())) if (v !== undefined) headers[k] = v as string | number | string[];
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      ...headers,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 2000\n\n');

    let lastSent = after ?? 0;
    let replaying = after !== null;
    const buffer: NexusEvent[] = [];
    const matches = (ev: NexusEvent) => !runId || ev.runId === runId;
    const send = (ev: NexusEvent) => {
      if (ev.seq <= lastSent) return;
      lastSent = ev.seq;
      res.write(`id: ${ev.seq}\nevent: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    };

    const unsubscribe = events.subscribe((ev) => {
      if (!matches(ev)) return;
      if (replaying) buffer.push(ev);
      else send(ev);
    });

    if (after !== null) {
      // replay persisted events in pages, then flush whatever arrived meanwhile
      let cursor = after;
      for (;;) {
        const page = events.list({ after: cursor, runId, limit: 2000 });
        for (const ev of page) send(ev);
        if (page.length < 2000) break;
        cursor = page.at(-1)!.seq;
      }
      replaying = false;
      for (const ev of buffer) send(ev);
      buffer.length = 0;
    }

    const hb = setInterval(() => res.write(`: ping ${Date.now()}\n\n`), heartbeatMs);
    const close = () => {
      clearInterval(hb);
      unsubscribe();
    };
    req.raw.on('close', close);
    res.on('error', close);
  });
}
