/** Per-agent recent activity derived from the global event ring buffer. */
import type { NexusEvent } from '@nexus/contracts';
import { messageTypeMeta } from '../../lib/meta';
import { fmtCost, fmtTokens } from '../../lib/format';

export type ActivityKind = 'progress' | 'llm' | 'msg-out' | 'msg-in' | 'context' | 'approval' | 'gate';

export interface ActivityItem {
  key: string;
  ts: string;
  kind: ActivityKind;
  text: string;
  detail?: string;
  color?: string;
  peer?: string;
  runId: string | null;
}

export function agentActivity(events: NexusEvent[], agentId: string, limit = 5): ActivityItem[] {
  const out: ActivityItem[] = [];
  for (let i = events.length - 1; i >= 0 && out.length < limit; i--) {
    const ev = events[i];
    const base = { key: `${ev.seq}-${ev.type}`, ts: ev.ts, runId: ev.runId };
    switch (ev.type) {
      case 'node.progress':
        if (ev.payload.agentId === agentId)
          out.push({ ...base, kind: 'progress', text: ev.payload.text, detail: `${ev.payload.nodeId} · iter ${ev.payload.iteration}` });
        break;
      case 'llm.call':
        if (ev.payload.agentId === agentId)
          out.push({
            ...base,
            kind: 'llm',
            text: `LLM · ${ev.payload.purpose}`,
            detail: `${ev.payload.model} · ${fmtTokens(ev.payload.inputTokens)}→${fmtTokens(ev.payload.outputTokens)} tok · ${fmtCost(ev.payload.costUsd)}`,
            color: ev.payload.ok ? '#a78bfa' : '#ef4444',
          });
        break;
      case 'message.created': {
        const m = ev.payload.message;
        const meta = messageTypeMeta(m.type);
        if (m.from === agentId)
          out.push({ ...base, kind: 'msg-out', text: m.content.summary || meta.label, detail: meta.label, color: meta.color, peer: m.to });
        else if (m.to === agentId)
          out.push({ ...base, kind: 'msg-in', text: m.content.summary || meta.label, detail: meta.label, color: meta.color, peer: m.from });
        break;
      }
      case 'context.injected':
        if (ev.payload.agentId === agentId)
          out.push({
            ...base,
            kind: 'context',
            text: `Contexto inyectado · ${ev.payload.stats.nodes} nodos`,
            detail: `${ev.payload.nodeId} · ~${fmtTokens(ev.payload.stats.approxTokens)} tok · ${ev.payload.stats.similarIncidents} similares`,
            color: '#22d3ee',
          });
        break;
      case 'approval.created':
        if (ev.payload.approval.approver === agentId)
          out.push({
            ...base,
            kind: 'approval',
            text: `${ev.payload.approval.decision === 'approved' ? 'Aprobó' : 'Rechazó'} PR #${ev.payload.approval.subject.prNumber}`,
            detail: `SHA ${ev.payload.approval.subject.headSha.slice(0, 7)}`,
            color: ev.payload.approval.decision === 'approved' ? '#22c55e' : '#ef4444',
          });
        break;
      default:
        break;
    }
  }
  return out;
}
