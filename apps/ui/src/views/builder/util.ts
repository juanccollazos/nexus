/** Workflow builder helpers: node flags for the preview, labels, the author remembered in the browser. */
import type { DraftRevision, DraftView, RevisionStatus, ValidationIssue, WorkflowDiff, WorkflowValidationReport } from '@nexus/contracts';
import type { NodeFlag } from '../workflow/nodes';
import { ApiRequestError } from '../../lib/api';

export const REVISION_STATUS_META: Record<RevisionStatus, { label: string; color: string }> = {
  generating: { label: 'Generando', color: '#38bdf8' },
  ready: { label: 'Lista', color: '#22c55e' },
  invalid: { label: 'Con errores', color: '#ef4444' },
  failed: { label: 'Falló', color: '#f97316' },
};

export const ORIGIN_LABELS: Record<string, string> = {
  base: 'Versión publicada',
  ai: 'ARQUITECTO',
  manual: 'Edición manual',
  seed: 'Archivo semilla',
  mixed: 'IA + edición manual',
};

export const SEVERITY_META: Record<ValidationIssue['severity'], { label: string; color: string }> = {
  error: { label: 'Error', color: '#ef4444' },
  blocker: { label: 'Falta capacidad', color: '#f59e0b' },
  warning: { label: 'Aviso', color: '#94a3b8' },
};

/** nuevo / modificado (from the structural diff) overridden by faltante / error (from validation issues). */
export function nodeFlags(report: WorkflowValidationReport | null | undefined, diff: WorkflowDiff | null | undefined): Record<string, NodeFlag> {
  const flags: Record<string, NodeFlag> = {};
  for (const id of diff?.structural?.nodesAdded ?? []) flags[id] = 'added';
  for (const c of diff?.structural?.nodesChanged ?? []) flags[c.id] = 'modified';
  for (const i of report?.issues ?? []) {
    if (!i.nodeId) continue;
    if (i.severity === 'blocker') flags[i.nodeId] = 'missing';
    else if (i.severity === 'error') flags[i.nodeId] = 'error';
  }
  return flags;
}

/** Latest revision that has a YAML (the head may still be generating). */
export function lastYamlRevision(view: DraftView | null): DraftRevision | null {
  if (!view) return null;
  return [...view.revisions].reverse().find((r) => r.yaml !== null) ?? null;
}

export function issueCounts(report: WorkflowValidationReport | null | undefined) {
  const issues = report?.issues ?? [];
  return {
    errors: issues.filter((i) => i.severity === 'error').length,
    blockers: issues.filter((i) => i.severity === 'blocker').length,
    warnings: issues.filter((i) => i.severity === 'warning').length,
  };
}

const AUTHOR_KEY = 'nexus.author';
export function getAuthor(): string {
  try {
    return localStorage.getItem(AUTHOR_KEY) ?? '';
  } catch {
    return '';
  }
}
export function setAuthor(v: string) {
  try {
    localStorage.setItem(AUTHOR_KEY, v.trim());
  } catch {
    /* private mode */
  }
}

/** Spanish, human message for an API error (with the core's own message when it has one). */
export function errorText(e: unknown): string {
  if (e instanceof ApiRequestError) {
    if (e.code === 'ARCHITECT_OFFLINE') return e.message;
    return `${e.message}${e.status ? ` (${e.status})` : ''}`;
  }
  return e instanceof Error ? e.message : String(e);
}
