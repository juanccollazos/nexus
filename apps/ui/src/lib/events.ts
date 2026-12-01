/** Human (Spanish) one-liners for NexusEvents — used by the live ticker and the run timeline. */
import type { AgentView, NexusEvent } from '@nexus/contracts';
import { fmtCost, fmtDuration } from './format';
import { identityOf, messageTypeMeta, runStatusMeta, statusMeta, MESSAGE_STATUS_LABELS } from './meta';

export interface EventLine {
  text: string;
  color: string;
  nodeId?: string | null;
  agentId?: string | null;
  important?: boolean;
}

export function describeEvent(ev: NexusEvent, agents: Record<string, AgentView>): EventLine {
  const who = (id: string | null | undefined) => identityOf(id, agents).name;
  switch (ev.type) {
    case 'run.created':
      return { text: `Ejecución creada: ${ev.payload.run.title || ev.payload.run.workflowName}${ev.payload.run.parentRunId ? ' (subworkflow)' : ''}`, color: '#38bdf8', important: true };
    case 'run.updated': {
      const m = runStatusMeta(ev.payload.run.status);
      return { text: `Ejecución ${m.label.toLowerCase()}${ev.payload.run.outcome ? ` · ${ev.payload.run.outcome}` : ''}`, color: m.color, important: ev.payload.run.status !== 'running' };
    }
    case 'node.updated': {
      const n = ev.payload.node;
      const m = statusMeta(n.status);
      return {
        text: `${n.name} → ${m.label}${n.iteration > 1 ? ` (iter ${n.iteration})` : ''}${n.status === 'failed' && n.error ? `: ${n.error}` : ''}`,
        color: m.color,
        nodeId: n.nodeId,
        agentId: n.agentId,
        important: n.status === 'failed' || n.status === 'completed',
      };
    }
    case 'node.progress':
      return { text: `${ev.payload.agentId ? who(ev.payload.agentId) + ': ' : ''}${ev.payload.text}`, color: identityOf(ev.payload.agentId ?? 'nexus', agents).color, nodeId: ev.payload.nodeId, agentId: ev.payload.agentId };
    case 'loop.iteration':
      return ev.payload.exhausted
        ? { text: `Loop ${ev.payload.loopId} agotado (${ev.payload.maxIterations} iteraciones)`, color: '#f59e0b', important: true, nodeId: ev.payload.to }
        : { text: `↺ ${ev.payload.reason || 'Loop'} · iteración ${ev.payload.iteration}/${ev.payload.maxIterations} (${ev.payload.from} → ${ev.payload.to})`, color: '#f59e0b', important: true, nodeId: ev.payload.to };
    case 'message.created': {
      const m = ev.payload.message;
      const t = messageTypeMeta(m.type);
      return { text: `${who(m.from)} → ${who(m.to)} · ${t.label}: ${m.content.summary}`, color: t.color, agentId: m.from, important: !t.plumbing };
    }
    case 'message.updated':
      return { text: `Mensaje ${MESSAGE_STATUS_LABELS[ev.payload.status] ?? ev.payload.status}`, color: '#64748b' };
    case 'agent.updated': {
      const a = ev.payload.agent;
      return { text: `${a.profile.displayName}: ${a.status === 'busy' ? 'trabajando' : a.status === 'online' ? 'disponible' : a.status}${a.currentTask ? ` en ${a.currentTask.skill}` : ''}`, color: a.profile.color, agentId: a.id };
    }
    case 'context.injected':
      return {
        text: `Contexto inyectado a ${who(ev.payload.agentId)}: ${ev.payload.stats.nodes} nodos, ${ev.payload.stats.edges} aristas${ev.payload.stats.similarIncidents ? `, ${ev.payload.stats.similarIncidents} incidentes similares` : ''} (~${ev.payload.stats.approxTokens} tokens)`,
        color: '#c084fc',
        nodeId: ev.payload.nodeId,
        agentId: ev.payload.agentId,
      };
    case 'approval.created': {
      const a = ev.payload.approval;
      return { text: `Aprobación ${a.decision === 'approved' ? 'concedida' : 'rechazada'} por ${who(a.approver)}: PR #${a.subject.prNumber} @ ${a.subject.headSha.slice(0, 7)}`, color: a.decision === 'approved' ? '#22c55e' : '#ef4444', important: true, agentId: a.approver };
    }
    case 'gate.evaluated':
      return { text: `Gate ${ev.payload.gate}: ${ev.payload.allowed ? 'permitido' : 'denegado'} — ${ev.payload.reason}`, color: ev.payload.allowed ? '#22c55e' : '#f97316', nodeId: ev.payload.nodeId, important: true };
    case 'incident.created':
      return { text: `Incidente detectado: ${ev.payload.incident.title}`, color: '#f43f5e', important: true };
    case 'incident.updated':
      return { text: `Incidente ${ev.payload.incident.status}: ${ev.payload.incident.title}`, color: '#f43f5e' };
    case 'brain.changeset': {
      const c = ev.payload.changeset;
      return { text: `Brain: change set ${c.status === 'applied' ? 'aplicado' : 'rechazado'} por ${who(c.author)} (+${c.stats.nodesCreated} nodos, +${c.stats.edgesCreated} aristas)`, color: '#22c55e', important: true, agentId: c.author };
    }
    case 'llm.call':
      return {
        text: `LLM ${ev.payload.model} · ${who(ev.payload.agentId)} · ${ev.payload.purpose} · ${ev.payload.inputTokens}→${ev.payload.outputTokens} tok · ${fmtCost(ev.payload.costUsd)} · ${fmtDuration(ev.payload.durationMs)}`,
        color: '#818cf8',
        nodeId: ev.payload.nodeId,
        agentId: ev.payload.agentId,
      };
    case 'log':
      return { text: `[${ev.payload.source}] ${ev.payload.message}`, color: ev.payload.level === 'error' ? '#ef4444' : ev.payload.level === 'warn' ? '#f59e0b' : '#64748b', nodeId: ev.payload.nodeId };
    default:
      return { text: (ev as NexusEvent).type, color: '#64748b' };
  }
}
