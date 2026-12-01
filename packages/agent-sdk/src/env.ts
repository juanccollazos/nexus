import path from 'node:path';

/** Runtime configuration of an agent process (from the env set by scripts/dev.mjs). */
export interface AgentEnv {
  agentId: string;
  port: number;
  /** Public base URL of this agent (card url = agentUrl + '/a2a'). */
  agentUrl: string;
  nexusUrl: string;
  agentToken: string;
  dataDir: string;
  rootDir: string;
  claudeBin: string;
  llmModel: string;
  llmMaxConcurrency: number;
  llmTimeoutSec: number;
  gitAuthorEmail: string;
  gitRemoteBase: string;
  githubApiBase: string;
  githubToken: string | null;
  anthropicApiKey: string | null;
  demoRepo: string | null;
  demoAppUrl: string | null;
  uiBaseUrl: string;
}

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};

export function loadEnv(overrides: Partial<AgentEnv> = {}, env: NodeJS.ProcessEnv = process.env): AgentEnv {
  const port = overrides.port ?? num(env.AGENT_PORT, 4100);
  const root = env.NEXUS_ROOT ? path.resolve(env.NEXUS_ROOT) : process.cwd();
  return {
    agentId: env.AGENT_ID ?? '',
    port,
    agentUrl: (env.AGENT_URL ?? `http://localhost:${port}`).replace(/\/+$/, ''),
    nexusUrl: (env.NEXUS_URL ?? 'http://localhost:4000').replace(/\/+$/, ''),
    agentToken: env.NEXUS_AGENT_TOKEN ?? '',
    dataDir: path.resolve(env.NEXUS_DATA_DIR ?? path.join(root, '.nexus-data')),
    rootDir: root,
    claudeBin: env.NEXUS_CLAUDE_BIN || 'claude-tarea',
    llmModel: env.NEXUS_LLM_MODEL || 'sonnet',
    llmMaxConcurrency: num(env.NEXUS_LLM_MAX_CONCURRENCY, 3),
    llmTimeoutSec: num(env.NEXUS_LLM_TIMEOUT_SEC, 300),
    gitAuthorEmail: env.NEXUS_GIT_AUTHOR_EMAIL || 'nexus@users.noreply.github.com',
    gitRemoteBase: (env.NEXUS_GIT_REMOTE_BASE || 'https://github.com').replace(/\/+$/, ''),
    githubApiBase: (env.NEXUS_GITHUB_API || 'https://api.github.com').replace(/\/+$/, ''),
    githubToken: env.GITHUB_TOKEN || null,
    anthropicApiKey: env.ANTHROPIC_API_KEY || null,
    demoRepo: env.DEMO_REPO || null,
    demoAppUrl: env.DEMO_APP_URL || null,
    uiBaseUrl: (env.NEXUS_UI_URL || 'http://localhost:5173').replace(/\/+$/, ''),
    ...overrides,
  };
}
