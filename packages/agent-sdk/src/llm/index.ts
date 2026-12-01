import type { NexusAgentProfile } from '@nexus/contracts';
import type { AgentEnv } from '../env.ts';
import { AnthropicProvider } from './anthropic.ts';
import { ClaudeCliProvider } from './claude-cli.ts';
import type { LLMProvider } from './types.ts';

export * from './types.ts';
export { ClaudeCliProvider, cliEnv, effortFrom, jsonSchemaFor, parseCliStdout } from './claude-cli.ts';
export { AnthropicProvider } from './anthropic.ts';

/** Picks the provider from the card (`profile.model`) and the environment. */
export function createProvider(profile: NexusAgentProfile, env: AgentEnv): LLMProvider | null {
  if (profile.model.provider === 'none') return null;
  if (profile.model.provider === 'anthropic' && env.anthropicApiKey) {
    return new AnthropicProvider({
      apiKey: env.anthropicApiKey,
      model: profile.model.model,
      maxConcurrency: env.llmMaxConcurrency,
      timeoutSec: env.llmTimeoutSec,
    });
  }
  return new ClaudeCliProvider({
    agentId: profile.id,
    bin: env.claudeBin,
    // NEXUS_LLM_MODEL (launcher) wins over the card so the operator can switch models globally.
    model: process.env.NEXUS_LLM_MODEL || profile.model.model || env.llmModel,
    maxConcurrency: env.llmMaxConcurrency,
    timeoutSec: env.llmTimeoutSec,
    effort: process.env.NEXUS_LLM_EFFORT ?? null,
  });
}
