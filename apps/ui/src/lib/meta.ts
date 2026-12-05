/**
 * Visual vocabulary shared by every view: status colours/labels, message types, agent identities,
 * Brain node-type palette. Everything user-facing is Spanish.
 */
import type { AgentView, KGNodeType, MessageType, NodeStatus, RunOutcome, RunStatus } from '@nexus/contracts';
import { NODE_STATUS_LABELS_ES } from '@nexus/contracts';

export interface StatusMeta {
  label: string;
  color: string;
  /** Animated (running / waiting). */
  live: boolean;
  terminal: boolean;
}

export const STATUS_META: Record<NodeStatus, StatusMeta> = {
  pending: { label: NODE_STATUS_LABELS_ES.pending, color: '#6b7280', live: false, terminal: false },
  ready: { label: NODE_STATUS_LABELS_ES.ready, color: '#94a3b8', live: false, terminal: false },
  running: { label: NODE_STATUS_LABELS_ES.running, color: '#3b82f6', live: true, terminal: false },
  waiting: { label: NODE_STATUS_LABELS_ES.waiting, color: '#f59e0b', live: true, terminal: false },
  completed: { label: NODE_STATUS_LABELS_ES.completed, color: '#22c55e', live: false, terminal: true },
  failed: { label: NODE_STATUS_LABELS_ES.failed, color: '#ef4444', live: false, terminal: true },
  skipped: { label: NODE_STATUS_LABELS_ES.skipped, color: '#64748b', live: false, terminal: true },
  upstream_failed: { label: NODE_STATUS_LABELS_ES.upstream_failed, color: '#f97316', live: false, terminal: true },
  blocked: { label: NODE_STATUS_LABELS_ES.blocked, color: '#f97316', live: false, terminal: true },
  cancelled: { label: NODE_STATUS_LABELS_ES.cancelled, color: '#475569', live: false, terminal: true },
};

export const statusMeta = (s: string | null | undefined): StatusMeta =>
  STATUS_META[(s ?? 'pending') as NodeStatus] ?? STATUS_META.pending;

export const RUN_STATUS_META: Record<RunStatus, { label: string; color: string; live: boolean }> = {
  pending: { label: 'En cola', color: '#94a3b8', live: false },
  running: { label: 'En ejecución', color: '#3b82f6', live: true },
  completed: { label: 'Completada', color: '#22c55e', live: false },
  failed: { label: 'Fallida', color: '#ef4444', live: false },
  cancelled: { label: 'Cancelada', color: '#475569', live: false },
};
export const runStatusMeta = (s: string | null | undefined) =>
  RUN_STATUS_META[(s ?? 'pending') as RunStatus] ?? RUN_STATUS_META.pending;

export const OUTCOME_META: Record<Exclude<RunOutcome, null>, { label: string; color: string }> = {
  resolved: { label: 'Resuelto', color: '#22c55e' },
  unresolved: { label: 'No resuelto', color: '#f97316' },
  exhausted: { label: 'Iteraciones agotadas', color: '#f59e0b' },
  error: { label: 'Error', color: '#ef4444' },
};

// --------------------------------------------------------------------------------------------
// Message types
// --------------------------------------------------------------------------------------------
export interface MessageTypeMeta {
  label: string;
  color: string;
  plumbing: boolean;
}
export const MESSAGE_TYPE_META: Record<MessageType, MessageTypeMeta> = {
  incident: { label: 'Incidente', color: '#f43f5e', plumbing: false },
  'task.request': { label: 'Solicitud de tarea', color: '#64748b', plumbing: true },
  'task.result': { label: 'Resultado de tarea', color: '#64748b', plumbing: true },
  'task.error': { label: 'Error de tarea', color: '#ef4444', plumbing: true },
  plan: { label: 'Plan', color: '#3b82f6', plumbing: false },
  changes: { label: 'Cambios', color: '#ef4444', plumbing: false },
  'qa.report': { label: 'Informe QA', color: '#f59e0b', plumbing: false },
  'qa.approval': { label: 'Aprobación QA', color: '#eab308', plumbing: false },
  'merge.authorization': { label: 'Autorización de merge', color: '#a78bfa', plumbing: false },
  'merge.result': { label: 'Resultado del merge', color: '#f472b6', plumbing: false },
  'deploy.result': { label: 'Resultado del deploy', color: '#2dd4bf', plumbing: false },
  'knowledge.update': { label: 'Actualización de conocimiento', color: '#22c55e', plumbing: false },
  'info.request': { label: 'Consulta', color: '#38bdf8', plumbing: false },
  'info.response': { label: 'Respuesta', color: '#38bdf8', plumbing: false },
  notification: { label: 'Notificación', color: '#94a3b8', plumbing: false },
  'workflow.draft': { label: 'Propuesta de workflow', color: '#14b8a6', plumbing: false },
  'workflow.validation': { label: 'Informe de validación', color: '#f59e0b', plumbing: false },
};
export const messageTypeMeta = (t: string): MessageTypeMeta =>
  MESSAGE_TYPE_META[t as MessageType] ?? { label: t, color: '#94a3b8', plumbing: false };

export const MESSAGE_STATUS_LABELS: Record<string, string> = {
  queued: 'En cola',
  delivered: 'Entregado',
  acknowledged: 'Confirmado',
  failed: 'Fallido',
  expired: 'Expirado',
};

// --------------------------------------------------------------------------------------------
// Agent identities (from the agent card profile; pseudo-participants for nexus / monitor)
// --------------------------------------------------------------------------------------------
export interface Identity {
  id: string;
  name: string;
  role: string;
  color: string;
  icon: string;
}

export const PSEUDO_IDENTITIES: Record<string, Identity> = {
  nexus: { id: 'nexus', name: 'NEXUS', role: 'Orquestador', color: '#38bdf8', icon: 'hexagon' },
  monitor: { id: 'monitor', name: 'Monitor', role: 'Monitoreo de producción', color: '#f43f5e', icon: 'radar' },
};

/** Fallback identities so the UI is coherent even before agents register. */
const FALLBACK: Record<string, Identity> = {
  blue: { id: 'blue', name: 'BLUE', role: 'Software Analyst', color: '#3B82F6', icon: 'scan-search' },
  red: { id: 'red', name: 'RED', role: 'Software Engineer', color: '#EF4444', icon: 'wrench' },
  yellow: { id: 'yellow', name: 'YELLOW', role: 'Quality Assurance Engineer', color: '#EAB308', icon: 'flask-conical' },
  green: { id: 'green', name: 'GREEN', role: 'Knowledge Engineer', color: '#22C55E', icon: 'brain-circuit' },
  violet: { id: 'violet', name: 'VIOLET', role: 'Security Reviewer', color: '#8B5CF6', icon: 'shield-check' },
  architect: { id: 'architect', name: 'ARQUITECTO', role: 'Workflow Architect', color: '#14B8A6', icon: 'drafting-compass' },
};

export function identityOf(id: string | null | undefined, agents: Record<string, AgentView>): Identity {
  if (!id) return PSEUDO_IDENTITIES.nexus;
  if (id.startsWith('role:')) return { id, name: id.slice(5), role: 'Rol', color: '#94a3b8', icon: 'bot' };
  const a = agents[id];
  if (a) {
    return {
      id,
      name: a.profile.displayName,
      role: a.profile.role,
      color: a.profile.color,
      icon: a.profile.icon,
    };
  }
  return PSEUDO_IDENTITIES[id] ?? FALLBACK[id] ?? { id, name: id.toUpperCase(), role: 'Agente', color: '#94a3b8', icon: 'bot' };
}

export const SWIMLANE_ORDER = ['monitor', 'nexus', 'architect', 'blue', 'red', 'yellow', 'violet', 'green'];

// --------------------------------------------------------------------------------------------
// Company Brain node types
// --------------------------------------------------------------------------------------------
export const KG_TYPE_META: Record<KGNodeType, { label: string; color: string }> = {
  Company: { label: 'Empresa', color: '#f8fafc' },
  Project: { label: 'Proyecto', color: '#cbd5e1' },
  Application: { label: 'Aplicación', color: '#38bdf8' },
  Repository: { label: 'Repositorio', color: '#a78bfa' },
  Service: { label: 'Servicio', color: '#22d3ee' },
  Component: { label: 'Componente', color: '#60a5fa' },
  File: { label: 'Archivo', color: '#64748b' },
  Agent: { label: 'Agente', color: '#c084fc' },
  User: { label: 'Usuario', color: '#f9a8d4' },
  Process: { label: 'Proceso', color: '#5eead4' },
  BusinessRule: { label: 'Regla de negocio', color: '#fbbf24' },
  Decision: { label: 'Decisión', color: '#fb923c' },
  Incident: { label: 'Incidente', color: '#f43f5e' },
  KnownIssue: { label: 'Problema conocido', color: '#fb7185' },
  Solution: { label: 'Solución', color: '#22c55e' },
  Pattern: { label: 'Patrón', color: '#e879f9' },
  TestCase: { label: 'Caso de prueba', color: '#facc15' },
  Deployment: { label: 'Despliegue', color: '#2dd4bf' },
  Library: { label: 'Librería', color: '#94a3b8' },
};
export const kgTypeMeta = (t: string) => KG_TYPE_META[t as KGNodeType] ?? { label: t, color: '#94a3b8' };

export const NODE_KIND_LABELS: Record<string, string> = {
  agent: 'Agente',
  system: 'Sistema',
  condition: 'Condición',
  gate: 'Gate de política',
  subworkflow: 'Subworkflow',
};

export const PERMISSION_LABELS: Record<string, string> = {
  'repo:read': 'Leer repositorio',
  'repo:write': 'Escribir en ramas / PR',
  'repo:tests:write': 'Escribir solo tests/',
  'repo:merge': 'Merge a producción',
  'repo:status:write': 'Publicar commit status',
  'qa:approve': 'Aprobar QA',
  'brain:read': 'Leer Company Brain',
  'brain:write': 'Escribir Company Brain',
  'bus:send': 'Enviar mensajes',
  'runs:read': 'Leer ejecuciones',
  'deploy:trigger': 'Disparar / verificar deploy',
};

export const EVENT_LABELS: Record<string, string> = {
  'run.created': 'Ejecución creada',
  'run.updated': 'Ejecución',
  'node.updated': 'Nodo',
  'node.progress': 'Progreso',
  'loop.iteration': 'Iteración',
  'message.created': 'Mensaje',
  'message.updated': 'Entrega',
  'agent.updated': 'Agente',
  'context.injected': 'Contexto',
  'approval.created': 'Aprobación',
  'gate.evaluated': 'Gate',
  'incident.created': 'Incidente',
  'incident.updated': 'Incidente',
  'brain.changeset': 'Brain',
  'llm.call': 'LLM',
  log: 'Log',
  'workflow.draft.updated': 'Borrador',
  'workflow.published': 'Publicación',
};
