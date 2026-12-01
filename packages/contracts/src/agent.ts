/**
 * Agent Registry contracts.
 *
 * Every agent publishes an A2A-compliant Agent Card at `/.well-known/agent-card.json`.
 * NEXUS-specific metadata (permissions, knowledge scope, identity, constraints…) travels inside
 * the standard A2A extension mechanism: `capabilities.extensions[{ uri: NEXUS_PROFILE_EXT_URI, params }]`.
 * NEXUS never assumes how an agent is implemented: it only reads the card.
 */
import { z } from 'zod';
import { ContextScopeSchema } from './brain.ts';

export const NEXUS_PROFILE_EXT_URI = 'https://nexus.funnelchat.dev/extensions/agent-profile/v1';
export const A2A_PROTOCOL_VERSION = '0.3.0';

/** Permissions an agent may *request* in its card. Effective permissions = requested ∩ granted (config/policies.yaml). */
export const PERMISSIONS = [
  'repo:read', // clone / read source code
  'repo:write', // push commits to non-production branches, open/update PRs
  'repo:tests:write', // push ONLY files under tests/** to non-production branches
  'repo:merge', // merge a PR into the production branch (requires a valid merge token)
  'repo:status:write', // post commit statuses (e.g. nexus/qa)
  'qa:approve', // record QA approvals in NEXUS
  'brain:read', // query the Company Brain (always limited by knowledge scope)
  'brain:write', // submit change sets to the Brain gatekeeper
  'bus:send', // send ad-hoc messages through the NEXUS bus
  'runs:read', // read full execution records
  'deploy:trigger', // trigger / verify deployments
] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const PermissionSchema = z.enum(PERMISSIONS);

export const LLMProviderIdSchema = z.enum(['claude-cli', 'anthropic', 'none']);
export type LLMProviderId = z.infer<typeof LLMProviderIdSchema>;

export const AgentConstraintsSchema = z.object({
  timeoutSec: z.number().int().positive().default(600),
  maxConcurrency: z.number().int().positive().default(1),
  maxLlmCallsPerTask: z.number().int().positive().default(6),
  /** Branches the agent may never write to (enforced in tools). */
  protectedBranches: z.array(z.string()).default(['main']),
  /** Path prefixes the agent may write (enforced in tools). Empty = no file writes. "*" = any. */
  writablePaths: z.array(z.string()).default([]),
});

export const NexusAgentProfileSchema = z.object({
  /** Stable id, lowercase. Used as address on the bus and as principal in the policy engine. */
  id: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
  displayName: z.string(),
  role: z.string(),
  /** Hex color used for the agent's visual identity in the UI. */
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  /** lucide-react icon name, e.g. "search", "wrench", "flask-conical", "brain". */
  icon: z.string().default('bot'),
  responsibility: z.string(),
  /** Skill ids this agent can execute (must match card.skills[].id). */
  capabilities: z.array(z.string()).min(1),
  tools: z.array(z.object({ id: z.string(), description: z.string() })).default([]),
  protocol: z.literal('a2a-jsonrpc').default('a2a-jsonrpc'),
  permissions: z.array(PermissionSchema),
  knowledgeScope: ContextScopeSchema,
  constraints: AgentConstraintsSchema.default(AgentConstraintsSchema.parse({})),
  model: z.object({ provider: LLMProviderIdSchema, model: z.string() }),
  runtime: z.object({ language: z.string(), framework: z.string().optional() }),
  /** JSON Schemas of the input/output of each skill, keyed by skill id. */
  io: z.record(z.string(), z.object({ input: z.unknown(), output: z.unknown() })).default({}),
});
export type NexusAgentProfile = z.infer<typeof NexusAgentProfileSchema>;

/** Subset of the A2A AgentSkill object. */
export const A2AAgentSkillSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  tags: z.array(z.string()).default([]),
  examples: z.array(z.string()).optional(),
  inputModes: z.array(z.string()).optional(),
  outputModes: z.array(z.string()).optional(),
});

/** A2A AgentCard (protocol 0.3.x) — fields NEXUS uses; unknown fields are preserved. */
export const AgentCardSchema = z.looseObject({
  protocolVersion: z.string().default(A2A_PROTOCOL_VERSION),
  name: z.string(),
  description: z.string(),
  url: z.string(),
  preferredTransport: z.string().default('JSONRPC'),
  version: z.string(),
  capabilities: z.looseObject({
    streaming: z.boolean().default(false),
    pushNotifications: z.boolean().default(false),
    stateTransitionHistory: z.boolean().default(false),
    extensions: z
      .array(
        z.object({
          uri: z.string(),
          description: z.string().optional(),
          required: z.boolean().optional(),
          params: z.unknown().optional(),
        }),
      )
      .default([]),
  }),
  defaultInputModes: z.array(z.string()).default(['application/json']),
  defaultOutputModes: z.array(z.string()).default(['application/json']),
  skills: z.array(A2AAgentSkillSchema).min(1),
});
export type AgentCard = z.infer<typeof AgentCardSchema>;

/** Extracts and validates the NEXUS profile from an A2A card. Throws if missing/invalid. */
export function getNexusProfile(card: AgentCard): NexusAgentProfile {
  const ext = card.capabilities.extensions?.find((e) => e.uri === NEXUS_PROFILE_EXT_URI);
  if (!ext) throw new Error(`Agent card "${card.name}" lacks the NEXUS profile extension (${NEXUS_PROFILE_EXT_URI})`);
  return NexusAgentProfileSchema.parse(ext.params);
}

export type AgentStatus = 'online' | 'busy' | 'offline' | 'error';

export interface AgentCurrentTask {
  runId: string;
  nodeId: string;
  skill: string;
  iteration: number;
  startedAt: string;
  progress?: string;
}

/** What the registry exposes to the UI (GET /api/agents). */
export interface AgentView {
  id: string;
  card: AgentCard;
  profile: NexusAgentProfile;
  /** requested ∩ granted by policy. */
  effectivePermissions: Permission[];
  /** Permissions requested in the card but denied by policy (shown in UI). */
  deniedPermissions: Permission[];
  status: AgentStatus;
  currentTask: AgentCurrentTask | null;
  registeredAt: string;
  lastSeenAt: string | null;
  lastActivityAt: string | null;
  lastActivity: string | null;
  stats: {
    tasksCompleted: number;
    tasksFailed: number;
    messagesSent: number;
    messagesReceived: number;
    llmCalls: number;
    llmCostUsd: number;
    llmInputTokens: number;
    llmOutputTokens: number;
  };
  resources: { rssMb: number; cpuPct: number; uptimeSec: number } | null;
}

/** Policy file entry (config/policies.yaml → agents.<id>). */
export interface AgentPolicy {
  grant: Permission[];
  /** Optional narrowing of the knowledge scope requested by the card. */
  knowledgeScope?: Partial<z.infer<typeof ContextScopeSchema>>;
  /** Env var names the launcher hands to this agent's process (e.g. GITHUB_TOKEN). */
  secrets?: string[];
}
