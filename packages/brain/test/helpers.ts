/** Test helpers: temp brains, principals and GREEN-style writes (honouring the README property conventions). */
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentCardSchema, getNexusProfile, type ChangeOp, type NexusAgentProfile, type Principal, type Provenance } from '@nexus/contracts';
import { createBrainService, type SqliteBrain } from '../src/index.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '../../..');

const dirs: string[] = [];
export function tmpDbPath(name = 'brain.db'): string {
  const d = mkdtempSync(join(tmpdir(), 'nexus-brain-test-'));
  dirs.push(d);
  return join(d, name);
}
export function cleanupTmp() {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
}

export async function seededBrain(): Promise<SqliteBrain> {
  return (await createBrainService({ dbPath: tmpDbPath(), seed: true })) as SqliteBrain;
}

export const GREEN: Principal = { kind: 'agent', id: 'green', permissions: ['brain:read', 'brain:write', 'runs:read', 'bus:send'] };
export const BLUE: Principal = { kind: 'agent', id: 'blue', permissions: ['repo:read', 'brain:read', 'bus:send'] };

export const greenProv = (runId = 'run_test1'): Provenance => ({
  source: 'agent',
  agentId: 'green',
  runId,
  evidence: [`run:${runId}`, 'https://github.com/juanccollazos/nexus-demo-shop/pull/1'],
});

/** Loads every real agent card (agents/<id>/agent-card.json) and returns its validated NEXUS profile. */
export function loadAgentProfiles(): NexusAgentProfile[] {
  const base = join(REPO_ROOT, 'agents');
  return readdirSync(base)
    .map((d) => join(base, d, 'agent-card.json'))
    .filter((p) => existsSync(p))
    .map((p) => getNexusProfile(AgentCardSchema.parse(JSON.parse(readFileSync(p, 'utf8')))));
}

export interface IncidentSpec {
  id: string;
  runId: string;
  title: string;
  signature: string;
  signatureText: string;
  errorName: string;
  errorMessage: string;
  component: string;
  file: string;
  rootCause: string;
  solutionSummary: string;
  strategy: 'patch' | 'structural';
  pattern?: { slug: string; name: string; description: string };
  recurrenceOf?: string;
}

/** Writes a resolved incident exactly as GREEN would (incident + solution + pattern + edges) in one change set. */
export function greenIncidentOps(s: IncidentSpec): ChangeOp[] {
  const inc = { type: 'Incident' as const, key: `incident:${s.id}` };
  const sol = { type: 'Solution' as const, key: `solution:${s.runId}` };
  const ops: ChangeOp[] = [
    {
      op: 'upsert_node',
      type: 'Solution',
      key: sol.key,
      label: s.solutionSummary,
      properties: {
        summary: s.solutionSummary,
        strategy: s.strategy,
        prUrl: 'https://github.com/juanccollazos/nexus-demo-shop/pull/1',
        mergeSha: 'abc123def4567890',
        files: [s.file, `tests/${s.component}.test.ts`],
        runId: s.runId,
      },
    },
    {
      op: 'upsert_node',
      type: 'Incident',
      key: inc.key,
      label: s.title,
      properties: {
        title: s.title,
        signature: s.signature,
        signatureText: s.signatureText,
        errorName: s.errorName,
        errorMessage: s.errorMessage,
        severity: 'high',
        occurredAt: new Date().toISOString(),
        status: 'resolved',
        runId: s.runId,
        rootCause: s.rootCause,
        prUrl: 'https://github.com/juanccollazos/nexus-demo-shop/pull/1',
        mergeSha: 'abc123def4567890',
        iterations: 2,
        components: [s.component],
      },
    },
    { op: 'add_edge', type: 'AFFECTS', from: inc, to: { type: 'Component', key: `component:${s.component}` }, properties: {} },
    { op: 'add_edge', type: 'AFFECTS', from: inc, to: { type: 'File', key: `file:${s.file}` }, properties: {} },
    { op: 'add_edge', type: 'RESOLVED_BY', from: inc, to: sol, properties: {} },
    { op: 'add_edge', type: 'MODIFIES', from: sol, to: { type: 'File', key: `file:${s.file}` }, properties: {} },
    { op: 'add_edge', type: 'PRODUCED_BY', from: sol, to: { type: 'Agent', key: 'agent:red' }, properties: {} },
  ];
  if (s.pattern) {
    ops.push(
      {
        op: 'upsert_node',
        type: 'Pattern',
        key: `pattern:${s.pattern.slug}`,
        label: s.pattern.name,
        properties: { name: s.pattern.name, description: s.pattern.description, occurrences: 1 },
      },
      { op: 'add_edge', type: 'INSTANCE_OF', from: inc, to: { type: 'Pattern', key: `pattern:${s.pattern.slug}` }, properties: {} },
    );
  }
  if (s.recurrenceOf) ops.push({ op: 'add_edge', type: 'RECURRENCE_OF', from: inc, to: { type: 'Incident', key: s.recurrenceOf }, properties: {} });
  return ops;
}

export const B1: IncidentSpec = {
  id: 'inc_b1',
  runId: 'run_b1',
  title: "TypeError en applyCoupon con cupón desconocido",
  signature: 'sig_b1aaaaaaaaaa',
  signatureText: "typeerror|cannot read properties of undefined (reading '#')|src/pricing.ts#applycoupon",
  errorName: 'TypeError',
  errorMessage: "Cannot read properties of undefined (reading 'percent')",
  component: 'pricing',
  file: 'src/pricing.ts',
  rootCause: 'applyCoupon lee COUPONS[code].percent sin validar que el cupón exista.',
  solutionSummary: 'Ignorar cupones desconocidos con advertencia en warnings[]',
  strategy: 'patch',
  pattern: { slug: 'unvalidated-lookup', name: 'Lookup sin validar', description: 'Acceso a obj[key].prop sin comprobar que la clave exista.' },
};

export const B3: IncidentSpec = {
  id: 'inc_b3',
  runId: 'run_b3',
  title: 'TypeError en formatMoney con moneda EUR',
  signature: 'sig_b3cccccccccc',
  signatureText: "typeerror|cannot read properties of undefined (reading '#')|src/currency.ts#formatmoney",
  errorName: 'TypeError',
  errorMessage: "Cannot read properties of undefined (reading 'symbol')",
  component: 'currency',
  file: 'src/currency.ts',
  rootCause: 'formatMoney lee CURRENCIES[c].symbol para monedas no soportadas.',
  solutionSummary: 'Responder 400 para monedas no soportadas',
  strategy: 'patch',
};
