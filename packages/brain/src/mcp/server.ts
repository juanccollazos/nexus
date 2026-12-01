/**
 * NEXUS Company Brain — MCP server (stdio).
 *
 * Lets any MCP client (Claude Code, Claude Desktop, IDE agents…) query the Company Brain through
 * the very same `BrainService` interface that core and the agents use, so every answer is subject to
 * the same knowledge scopes and every write goes through the same Gatekeeper.
 *
 * Read tools (always): brain_search, brain_get_node, brain_similar_incidents, brain_stats, brain_context.
 * Write tool (opt-in): brain_propose_changeset — registered ONLY with `--allow-write --principal <agentId>`.
 * The principal's permissions come from `<repoRoot>/agents/<agentId>/agent-card.json` when it exists
 * (so `--principal blue` is rejected FORBIDDEN by the Gatekeeper: governance in action), otherwise
 * `['brain:read', 'brain:write']`.
 *
 * CLI:
 *   --db <path>             SQLite file (default: <repoRoot>/.nexus-data/brain.db). Relative paths resolve
 *                           against INIT_CWD (the dir pnpm was invoked from) or the process cwd.
 *   --no-seed               do not seed an empty database (default: seed when empty)
 *   --allow-write           expose brain_propose_changeset (requires --principal)
 *   --principal <agentId>   identity used for change sets, e.g. green
 *
 * stdout is reserved for JSON-RPC: every log line goes to stderr.
 *
 * Register it in Claude Code:
 *   claude mcp add nexus-brain -- pnpm --silent --dir /home/jucollas/nexus --filter @nexus/brain mcp -- --db /home/jucollas/nexus/.nexus-data/brain.db
 *   # read/write as GREEN (the Knowledge Engineer):
 *   claude mcp add nexus-brain-green -- pnpm --silent --dir /home/jucollas/nexus --filter @nexus/brain mcp -- --allow-write --principal green
 *
 * or in a project `.mcp.json`:
 *   {
 *     "mcpServers": {
 *       "nexus-brain": {
 *         "command": "pnpm",
 *         "args": ["--silent", "--dir", "/home/jucollas/nexus", "--filter", "@nexus/brain", "mcp", "--",
 *                  "--db", "/home/jucollas/nexus/.nexus-data/brain.db"]
 *       }
 *     }
 *   }
 * (equivalent without pnpm: command `/home/jucollas/nexus/node_modules/.bin/tsx`,
 *  args `["/home/jucollas/nexus/packages/brain/src/mcp/server.ts", "--db", "..."]`)
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  AgentCardSchema,
  ChangeSetInputSchema,
  ContextScopeSchema,
  KG_NODE_TYPES,
  KGNodeTypeSchema,
  getNexusProfile,
  type BrainService,
  type ChangeSet,
  type ContextRequest,
  type ContextScope,
  type KGEdge,
  type KGNode,
  type KGNodeType,
  type NexusAgentProfile,
  type NodeDetail,
  type Principal,
  type SimilarIncident,
} from '@nexus/contracts';
import { createBrainService } from '../index.ts';
import { typeForKey } from '../keys.ts';
import { parseArgs, repoRoot, resolveDbPath } from '../paths.ts';

const SERVER_NAME = 'nexus-brain';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PERMISSIONS = ['brain:read', 'brain:write'];

// ---------------------------------------------------------------------------------------------
// logging — stdout belongs to JSON-RPC, so route every console method to stderr.
// ---------------------------------------------------------------------------------------------
function log(...args: unknown[]): void {
  console.error(`[${SERVER_NAME}]`, ...args);
}
console.log = (...args: unknown[]) => console.error(...args);
console.info = (...args: unknown[]) => console.error(...args);
console.debug = (...args: unknown[]) => console.error(...args);

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------
function errorMessage(err: unknown): string {
  if (err instanceof z.ZodError) return `Invalid input:\n${z.prettifyError(err)}`;
  return err instanceof Error ? err.message : String(err);
}

function textResult(data: Record<string, unknown>, extraText?: string): CallToolResult {
  const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(data, null, 2) }];
  if (extraText) content.push({ type: 'text', text: extraText });
  return { content, structuredContent: data };
}

function errorResult(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

// In-flight tool calls, so shutdown can let them finish before closing the brain underneath them.
let inFlight = 0;
const idleWaiters: Array<() => void> = [];

function whenIdle(maxWaitMs: number): Promise<void> {
  if (inFlight === 0) return Promise.resolve();
  return new Promise((done) => {
    idleWaiters.push(done);
    setTimeout(done, maxWaitMs).unref();
  });
}

/** Runs a tool body, turning thrown errors into `isError` results (and logging them to stderr). */
async function run(tool: string, body: () => Promise<CallToolResult>): Promise<CallToolResult> {
  inFlight++;
  try {
    return await body();
  } catch (err) {
    const message = errorMessage(err);
    log(`${tool} failed: ${message}`);
    return errorResult(message);
  } finally {
    inFlight--;
    if (inFlight === 0) for (const done of idleWaiters.splice(0)) done();
  }
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function nodeRef(n: KGNode) {
  return { id: n.id, type: n.type, key: n.key, label: n.label };
}

function hasKeys(o: Record<string, unknown> | undefined): o is Record<string, unknown> {
  return !!o && Object.keys(o).length > 0;
}

function edgeView(edge: KGEdge, other: KGNode, side: 'to' | 'from') {
  return {
    edge: edge.type,
    [side]: nodeRef(other),
    ...(hasKeys(edge.properties) ? { properties: edge.properties } : {}),
    ...(edge.validTo ? { validTo: edge.validTo } : {}),
  };
}

function changesetRef(cs: ChangeSet) {
  return { id: cs.id, seq: cs.seq, author: cs.author, status: cs.status, summary: cs.summary, createdAt: cs.createdAt };
}

function nodeDetailView(d: NodeDetail, maxEdges: number) {
  const n = d.node;
  return {
    node: {
      id: n.id,
      type: n.type,
      key: n.key,
      label: n.label,
      version: n.version,
      status: n.status,
      validFrom: n.validFrom,
      validTo: n.validTo,
      changesetId: n.changesetId,
      properties: n.properties,
      provenance: n.provenance,
    },
    versions: d.versions.map((v) => ({
      version: v.version,
      status: v.status,
      label: v.label,
      validFrom: v.validFrom,
      validTo: v.validTo,
      changesetId: v.changesetId,
    })),
    outgoing: {
      total: d.outgoing.length,
      edges: d.outgoing.slice(0, maxEdges).map(({ edge, node }) => edgeView(edge, node, 'to')),
    },
    incoming: {
      total: d.incoming.length,
      edges: d.incoming.slice(0, maxEdges).map(({ edge, node }) => edgeView(edge, node, 'from')),
    },
    changesets: d.changesets.map(changesetRef),
  };
}

function similarIncidentView(s: SimilarIncident) {
  return {
    key: s.node.key,
    title: s.node.label,
    score: round(s.score),
    reason: s.reason,
    solutions: s.solutions.map((n) => ({ key: n.key, label: n.label })),
    patterns: s.patterns.map((n) => ({ key: n.key, label: n.label })),
  };
}

/** Base dir for user-supplied relative paths: where pnpm was invoked from, else the process cwd. */
function invocationDir(): string {
  return process.env.INIT_CWD ? resolve(process.env.INIT_CWD) : process.cwd();
}

function agentCardPathForId(id: string): string {
  return join(repoRoot(), 'agents', id, 'agent-card.json');
}

/** `ref` is an agent id ("yellow") or a path to an agent-card.json (or to the agent's directory). */
function resolveAgentCardPath(ref: string): string {
  if (/^[a-z][a-z0-9-]{1,30}$/.test(ref) && existsSync(agentCardPathForId(ref))) return agentCardPathForId(ref);
  const candidates = isAbsolute(ref) ? [ref] : [resolve(invocationDir(), ref), resolve(repoRoot(), ref)];
  for (const c of candidates) {
    if (!existsSync(c)) continue;
    if (statSync(c).isDirectory()) {
      const inDir = join(c, 'agent-card.json');
      if (existsSync(inDir)) return inDir;
      continue;
    }
    return c;
  }
  throw new Error(`Agent card not found: "${ref}" (expected an agent id under ${join(repoRoot(), 'agents')} or a path)`);
}

function loadAgentProfile(cardPath: string): NexusAgentProfile {
  const card = AgentCardSchema.parse(JSON.parse(readFileSync(cardPath, 'utf8')));
  return getNexusProfile(card);
}

function intersect<T>(a: readonly T[], b: readonly T[]): T[] {
  return a.filter((x) => b.includes(x));
}

/**
 * When both an agent card and an explicit scope are given, the explicit scope can only NARROW the
 * card's knowledge scope (never widen it) — same rule as policy narrowing in core.
 */
function narrowScope(card: ContextScope, req: ContextScope): ContextScope {
  const nodeTypes = intersect(req.nodeTypes, card.nodeTypes);
  if (nodeTypes.length === 0) {
    throw new Error(`scope.nodeTypes has no overlap with the agent's knowledge scope (${card.nodeTypes.join(', ')})`);
  }
  let edgeTypes = card.edgeTypes;
  if (card.edgeTypes.length === 0) edgeTypes = req.edgeTypes;
  else if (req.edgeTypes.length > 0) {
    const both = intersect(req.edgeTypes, card.edgeTypes);
    edgeTypes = both.length > 0 ? both : card.edgeTypes;
  }
  const fields: Record<string, string[]> = { ...req.fields, ...card.fields };
  for (const t of Object.keys(card.fields)) {
    const r = req.fields[t];
    if (r) fields[t] = intersect(r, card.fields[t]!);
  }
  return {
    nodeTypes,
    edgeTypes,
    maxHops: Math.min(card.maxHops, req.maxHops),
    maxNodes: Math.min(card.maxNodes, req.maxNodes),
    fields,
    includeSimilarIncidents: card.includeSimilarIncidents && req.includeSimilarIncidents,
    includeHistory: card.includeHistory && req.includeHistory,
  };
}

async function findNodeByKey(brain: BrainService, key: string, type?: KGNodeType): Promise<KGNode | null> {
  if (type) return brain.getNodeByKey(type, key);
  const inferred = typeForKey(key); // conventional "<prefix>:<id>" keys
  if (inferred) {
    const n = await brain.getNodeByKey(inferred, key);
    if (n) return n;
  }
  for (const t of KG_NODE_TYPES) {
    if (t === inferred) continue;
    const n = await brain.getNodeByKey(t, key);
    if (n) return n;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// tools
// ---------------------------------------------------------------------------------------------
const SeedsSchema = z.object({
  nodeIds: z.array(z.string()).optional().describe('Node ids to start from'),
  keys: z.array(z.string()).optional().describe('Node keys, e.g. ["component:pricing"]'),
  files: z.array(z.string()).optional().describe('Repo-relative file paths (→ File nodes "file:<path>")'),
  components: z.array(z.string()).optional().describe('Component names (→ "component:<name>")'),
  text: z.string().optional().describe('Free text for full-text search (error message, plan summary…)'),
  signature: z.string().optional().describe('Normalized error signature (recurrence detection)'),
});

function registerReadTools(server: McpServer, brain: BrainService): void {
  server.registerTool(
    'brain_search',
    {
      title: 'Search the Company Brain',
      description: 'Full-text search over active knowledge-graph nodes (components, incidents, rules, decisions…).',
      inputSchema: {
        text: z.string().min(1).describe('Search text'),
        types: z.array(KGNodeTypeSchema).min(1).optional().describe('Restrict to these node types'),
        limit: z.number().int().min(1).max(100).optional().describe('Max hits (default: service default)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ text, types, limit }) =>
      run('brain_search', async () => {
        const hits = await brain.search(text, { ...(types ? { types } : {}), ...(limit ? { limit } : {}) });
        return textResult({
          query: text,
          count: hits.length,
          hits: hits.map((h) => ({ ...nodeRef(h.node), score: round(h.score), snippet: h.snippet })),
        });
      }),
  );

  server.registerTool(
    'brain_get_node',
    {
      title: 'Get a knowledge-graph node',
      description:
        'Node detail: current properties + provenance, version history, incoming/outgoing relations and the change sets that touched it. ' +
        'Pass {id}, or {type, key}, or just {key} (all types are tried).',
      inputSchema: {
        id: z.string().optional().describe('Node id (node_…)'),
        type: KGNodeTypeSchema.optional().describe('Node type, used with key'),
        key: z.string().optional().describe('Node key, e.g. "component:pricing"'),
        maxEdges: z.number().int().min(1).max(500).optional().describe('Max relations listed per direction (default 50)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ id, type, key, maxEdges }) =>
      run('brain_get_node', async () => {
        let nodeId = id;
        if (!nodeId) {
          if (!key) return errorResult('Provide either "id" or "key" (optionally with "type").');
          const found = await findNodeByKey(brain, key, type);
          if (!found) return errorResult(`Node not found: ${type ? `${type} ` : ''}"${key}"`);
          nodeId = found.id;
        }
        const detail = await brain.getNode(nodeId);
        if (!detail) return errorResult(`Node not found: ${nodeId}`);
        return textResult(nodeDetailView(detail, maxEdges ?? 50));
      }),
  );

  server.registerTool(
    'brain_similar_incidents',
    {
      title: 'Find similar past incidents',
      description:
        'Past incidents similar to an error (same signature, same component or similar text), with the solutions and patterns linked to them.',
      inputSchema: {
        signature: z.string().optional().describe('Normalized error signature'),
        components: z.array(z.string()).optional().describe('Affected component names'),
        text: z.string().optional().describe('Error message / description'),
        excludeKeys: z.array(z.string()).optional().describe('Incident keys to exclude (e.g. the current one)'),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async (input) =>
      run('brain_similar_incidents', async () => {
        if (!input.signature && !input.text && !input.components?.length) {
          return errorResult('Provide at least one of "signature", "components" or "text".');
        }
        const incidents = await brain.findSimilarIncidents(input);
        return textResult({ count: incidents.length, incidents: incidents.map(similarIncidentView) });
      }),
  );

  server.registerTool(
    'brain_stats',
    {
      title: 'Company Brain stats',
      description: 'Brain version (last applied change-set seq), node/edge counts by type, change-set counts.',
      annotations: { readOnlyHint: true },
    },
    async () => run('brain_stats', async () => textResult({ ...(await brain.stats()) })),
  );

  server.registerTool(
    'brain_context',
    {
      title: 'Build a scoped context packet',
      description:
        'Builds the same context packet an agent receives (ContextEngine), limited to a knowledge scope. ' +
        'Requires "agentCard" (agent id such as "yellow", or a path to an agent-card.json) and/or an explicit "scope"; ' +
        'with both, the scope can only narrow the card. Returns the markdown digest, node keys, stats and assembly trace.',
      inputSchema: {
        agentCard: z.string().optional().describe('Agent id (e.g. "yellow") or path to an agent-card.json'),
        scope: ContextScopeSchema.optional().describe('Explicit knowledge scope'),
        seeds: SeedsSchema.describe('Where to start expanding the graph from'),
        skill: z.string().optional().describe('Skill id recorded in the packet (default "mcp.query")'),
        runId: z.string().optional().describe('Run id recorded in the packet (default "mcp")'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ agentCard, scope, seeds, skill, runId }) =>
      run('brain_context', async () => {
        if (!agentCard && !scope) {
          return errorResult('brain_context requires "agentCard" (agent id or card path) or an explicit "scope".');
        }
        let agentId = 'mcp-client';
        let effective: ContextScope;
        if (agentCard) {
          const profile = loadAgentProfile(resolveAgentCardPath(agentCard));
          agentId = profile.id;
          effective = scope ? narrowScope(profile.knowledgeScope, ContextScopeSchema.parse(scope)) : profile.knowledgeScope;
        } else {
          effective = ContextScopeSchema.parse(scope);
        }
        const req: ContextRequest = {
          agentId,
          scope: effective,
          runId: runId ?? 'mcp',
          nodeId: 'mcp',
          iteration: 1,
          skill: skill ?? 'mcp.query',
          seeds,
        };
        const packet = await brain.buildContext(req);
        const summary = {
          packetId: packet.id,
          agentId: packet.agentId,
          brainVersion: packet.brainVersion,
          scope: {
            nodeTypes: packet.scope.nodeTypes,
            maxHops: packet.scope.maxHops,
            maxNodes: packet.scope.maxNodes,
            includeSimilarIncidents: packet.scope.includeSimilarIncidents,
            includeHistory: packet.scope.includeHistory,
          },
          stats: packet.stats,
          nodes: packet.nodes.map((n) => ({ type: n.type, key: n.key, label: n.label })),
          similarIncidents: packet.similarIncidents.map(similarIncidentView),
          trace: packet.trace,
        };
        // Text: JSON summary + the digest as readable markdown; structured: everything incl. digest.
        const result = textResult(summary, packet.digest);
        result.structuredContent = { ...summary, digest: packet.digest };
        return result;
      }),
  );
}

function registerWriteTool(server: McpServer, brain: BrainService, principal: Principal): void {
  server.registerTool(
    'brain_propose_changeset',
    {
      title: 'Propose a change set to the Gatekeeper',
      description:
        `Submits a change set (upsert_node, add_edge, supersede_node, retract_node, retract_edge) as principal "${principal.id}". ` +
        'The Gatekeeper validates schema, references, optimistic concurrency (baseVersion), contradictions, provenance and ' +
        'permissions (brain:write); rejected change sets are recorded too.',
      inputSchema: ChangeSetInputSchema.shape,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) =>
      run('brain_propose_changeset', async () => {
        const input = ChangeSetInputSchema.parse(args);
        const res = await brain.proposeChangeSet(principal, input);
        const cs = res.changeset;
        log(`change set ${cs.id} by ${principal.id}: ${cs.status}${res.ok ? '' : ` (${res.issues.map((i) => i.code).join(', ')})`}`);
        return textResult({
          ok: res.ok,
          id: cs.id,
          seq: cs.seq,
          status: cs.status,
          issues: res.ok ? cs.issues : res.issues,
          stats: cs.stats,
          touchedNodeIds: cs.touchedNodeIds,
        });
      }),
  );
}

function buildPrincipal(id: string): Principal {
  const cardPath = agentCardPathForId(id);
  if (existsSync(cardPath)) {
    const profile = loadAgentProfile(cardPath);
    log(`principal "${id}" uses permissions from ${cardPath}: ${profile.permissions.join(', ')}`);
    return { kind: 'agent', id, permissions: [...profile.permissions] };
  }
  log(`principal "${id}" has no agent card; using default permissions: ${DEFAULT_PERMISSIONS.join(', ')}`);
  return { kind: 'agent', id, permissions: [...DEFAULT_PERMISSIONS] };
}

// ---------------------------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.db === true) throw new Error('--db requires a path');
  const dbArg = typeof args.db === 'string' ? resolve(invocationDir(), args.db) : undefined;
  const dbPath = resolveDbPath(dbArg);
  const seed = !args['no-seed'];
  const allowWrite = args['allow-write'] === true;
  const principalId = typeof args.principal === 'string' ? args.principal : undefined;

  let principal: Principal | null = null;
  if (allowWrite && principalId) principal = buildPrincipal(principalId);
  else if (allowWrite) log('--allow-write ignored: it requires --principal <agentId>; running read-only');
  else if (principalId) log(`--principal ${principalId} ignored without --allow-write; running read-only`);

  log(`opening brain at ${dbPath} (seed when empty: ${seed})`);
  const brain = await createBrainService({ dbPath, seed });

  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions:
        'NEXUS Company Brain: a versioned knowledge graph of the company (projects, components, files, business rules, ' +
        'decisions, incidents, solutions, patterns, tests). Use brain_search / brain_get_node to explore, ' +
        'brain_similar_incidents for past fixes, brain_context for an agent-scoped context packet.' +
        (principal ? ` Writes go through brain_propose_changeset as "${principal.id}".` : ' This server is read-only.'),
    },
  );
  registerReadTools(server, brain);
  if (principal) registerWriteTool(server, brain, principal);

  let closing = false;
  const shutdown = async (reason: string, code = 0): Promise<void> => {
    if (closing) return;
    closing = true;
    log(`shutting down (${reason})`);
    await whenIdle(5000);
    await new Promise((done) => setImmediate(done)); // let the last responses flush
    try {
      await server.close();
    } catch (err) {
      log(`error closing MCP server: ${errorMessage(err)}`);
    }
    try {
      await brain.close();
    } catch (err) {
      log(`error closing brain: ${errorMessage(err)}`);
      code = code || 1;
    }
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.stdin.on('end', () => void shutdown('stdin end'));
  process.stdin.on('close', () => void shutdown('stdin closed'));
  server.server.onclose = () => void shutdown('transport closed');

  await server.connect(new StdioServerTransport());
  const stats = await brain.stats();
  log(
    `ready on stdio — brain v${stats.brainVersion}, ${stats.nodes} nodes, ${stats.edges} edges; ` +
      (principal ? `write enabled as "${principal.id}"` : 'read-only'),
  );
}

process.on('unhandledRejection', (err) => log('unhandled rejection:', err));

main().catch((err) => {
  log(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
