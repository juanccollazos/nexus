/** config/policies.yaml loader: grants (effective = requested ∩ grant), scope narrowing, gate settings. */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import {
  ContextScopeSchema,
  PERMISSIONS,
  type AgentPolicy,
  type ContextScope,
  type Permission,
} from '@nexus/contracts';

const PolicySchema = z.object({
  grant: z.array(z.string()).default([]),
  knowledgeScope: z.record(z.string(), z.unknown()).optional(),
  secrets: z.array(z.string()).optional(),
});

const PoliciesFileSchema = z.object({
  default: PolicySchema.default({ grant: ['brain:read'] }),
  agents: z.record(z.string(), PolicySchema).default({}),
  gates: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
});

export interface Policies {
  default: AgentPolicy;
  agents: Record<string, AgentPolicy>;
  gates: Record<string, Record<string, unknown>>;
}

const isPermission = (p: string): p is Permission => (PERMISSIONS as readonly string[]).includes(p);

function toPolicy(p: z.infer<typeof PolicySchema>): AgentPolicy {
  return {
    grant: p.grant.filter(isPermission),
    knowledgeScope: p.knowledgeScope as AgentPolicy['knowledgeScope'],
    secrets: p.secrets,
  };
}

export function parsePolicies(text: string): Policies {
  const raw = PoliciesFileSchema.parse(parseYaml(text) ?? {});
  return {
    default: toPolicy(raw.default),
    agents: Object.fromEntries(Object.entries(raw.agents).map(([k, v]) => [k, toPolicy(v)])),
    gates: raw.gates,
  };
}

export function loadPolicies(rootDir: string): Policies {
  const file = path.join(rootDir, 'config/policies.yaml');
  if (!fs.existsSync(file)) return { default: { grant: ['brain:read'] }, agents: {}, gates: {} };
  return parsePolicies(fs.readFileSync(file, 'utf8'));
}

export function policyFor(policies: Policies, agentId: string): AgentPolicy {
  return policies.agents[agentId] ?? policies.default;
}

export function computePermissions(requested: Permission[], policy: AgentPolicy) {
  const grant = new Set(policy.grant);
  const effective = requested.filter((p) => grant.has(p));
  const denied = requested.filter((p) => !grant.has(p));
  return { effective: [...new Set(effective)], denied: [...new Set(denied)] };
}

/** Card scope narrowed by the policy's optional knowledgeScope (never widened). */
export function narrowScope(card: ContextScope, policy?: AgentPolicy['knowledgeScope']): ContextScope {
  if (!policy) return card;
  const out: ContextScope = { ...card, fields: { ...card.fields } };
  if (policy.nodeTypes?.length) {
    const allowed = new Set(policy.nodeTypes);
    const nt = card.nodeTypes.filter((t) => allowed.has(t));
    out.nodeTypes = nt.length ? nt : card.nodeTypes.slice(0, 1);
    if (!nt.length) out.maxNodes = 1;
  }
  if (policy.edgeTypes?.length) {
    out.edgeTypes = card.edgeTypes.length ? card.edgeTypes.filter((t) => policy.edgeTypes!.includes(t)) : [...policy.edgeTypes];
  }
  if (typeof policy.maxHops === 'number') out.maxHops = Math.min(card.maxHops, policy.maxHops);
  if (typeof policy.maxNodes === 'number') out.maxNodes = Math.min(out.maxNodes, policy.maxNodes);
  if (policy.includeSimilarIncidents === false) out.includeSimilarIncidents = false;
  if (policy.includeHistory === false) out.includeHistory = false;
  if (policy.fields) Object.assign(out.fields, policy.fields);
  return ContextScopeSchema.parse(out);
}
