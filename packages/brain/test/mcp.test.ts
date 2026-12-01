/**
 * Smoke test for the Company Brain MCP server: spawns `src/mcp/server.ts` over stdio with the official
 * MCP SDK client (exactly what Claude Code does) against a throw-away SQLite file.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AgentCardSchema, getNexusProfile } from '@nexus/contracts';
import { afterAll, describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '../../..');
const SERVER = resolve(here, '../src/mcp/server.ts');
const TSX = join(REPO_ROOT, 'node_modules/.bin/tsx');
const TIMEOUT = 60_000;

const READ_TOOLS = ['brain_search', 'brain_get_node', 'brain_similar_incidents', 'brain_stats', 'brain_context'];
const WRITE_TOOL = 'brain_propose_changeset';

const tmp = mkdtempSync(join(tmpdir(), 'nexus-brain-mcp-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Session {
  client: Client;
  call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  callRaw: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>;
  close: () => Promise<void>;
}

async function startServer(dbName: string, extraArgs: string[] = []): Promise<Session> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.NODE_OPTIONS = '--disable-warning=ExperimentalWarning';

  const transport = new StdioClientTransport({
    command: TSX,
    args: [SERVER, '--db', join(tmp, dbName), ...extraArgs],
    env,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });

  const client = new Client({ name: 'nexus-brain-mcp-test', version: '0.0.0' });
  try {
    await client.connect(transport);
  } catch (err) {
    throw new Error(`MCP server failed to start: ${(err as Error).message}\n--- server stderr ---\n${stderr}`);
  }

  const callRaw = async (name: string, args: Record<string, unknown> = {}) =>
    (await client.callTool({ name, arguments: args })) as CallToolResult;

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await callRaw(name, args);
    const text = res.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
    if (res.isError) throw new Error(`${name} returned an error: ${text}\n--- server stderr (tail) ---\n${stderr.slice(-4000)}`);
    if (res.structuredContent) return res.structuredContent;
    const first = res.content[0];
    return JSON.parse(first && first.type === 'text' ? first.text : '{}') as Record<string, unknown>;
  };

  return { client, call, callRaw, close: () => client.close() };
}

async function toolNames(client: Client): Promise<string[]> {
  return (await client.listTools()).tools.map((t) => t.name);
}

const SMOKE_CHANGESET = {
  summary: 'MCP smoke test: register a pattern',
  ops: [
    {
      op: 'upsert_node',
      type: 'Pattern',
      key: 'pattern:mcp-smoke',
      label: 'MCP smoke pattern',
      properties: { description: 'Created by the brain MCP smoke test' },
    },
  ],
  provenance: { source: 'agent', agentId: 'green', evidence: ['mcp-test'] },
};

describe('brain MCP server (stdio)', () => {
  it('exposes read-only tools by default and answers queries', { timeout: TIMEOUT }, async () => {
    const s = await startServer('read.db');
    try {
      const names = await toolNames(s.client);
      for (const t of READ_TOOLS) expect(names).toContain(t);
      expect(names).not.toContain(WRITE_TOOL);

      const stats = await s.call('brain_stats');
      expect(stats.nodes as number).toBeGreaterThan(0);

      const search = await s.call('brain_search', { text: 'pricing' });
      const hits = search.hits as Array<{ id: string; type: string; key: string }>;
      expect(Array.isArray(hits)).toBe(true);
      expect(hits.length).toBeGreaterThan(0);

      // Node detail by (type, key) of the first hit.
      const detail = await s.call('brain_get_node', { type: hits[0]!.type, key: hits[0]!.key });
      expect((detail.node as { key: string }).key).toBe(hits[0]!.key);
      expect(Array.isArray(detail.versions)).toBe(true);

      const similar = await s.call('brain_similar_incidents', { components: ['pricing'] });
      expect(Array.isArray(similar.incidents)).toBe(true);

      // Context scoped to YELLOW's knowledge scope.
      const yellowCard = AgentCardSchema.parse(
        JSON.parse(readFileSync(join(REPO_ROOT, 'agents/yellow/agent-card.json'), 'utf8')),
      );
      const yellowTypes = getNexusProfile(yellowCard).knowledgeScope.nodeTypes as string[];
      const ctx = await s.call('brain_context', { agentCard: 'yellow', seeds: { components: ['pricing'] } });
      expect(ctx.agentId).toBe('yellow');
      expect(typeof ctx.digest).toBe('string');
      expect(Array.isArray(ctx.trace)).toBe(true);
      const ctxNodes = ctx.nodes as Array<{ type: string; key: string }>;
      expect(ctxNodes.length).toBeGreaterThan(0);
      for (const n of ctxNodes) expect(yellowTypes).toContain(n.type);

      // agentCard or scope is mandatory.
      const missing = await s.callRaw('brain_context', { seeds: { components: ['pricing'] } });
      expect(missing.isError).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('registers brain_propose_changeset for --allow-write --principal green and applies it', { timeout: TIMEOUT }, async () => {
    const s = await startServer('green.db', ['--allow-write', '--principal', 'green']);
    try {
      expect(await toolNames(s.client)).toContain(WRITE_TOOL);

      const res = await s.call(WRITE_TOOL, SMOKE_CHANGESET);
      expect(res.ok, JSON.stringify(res.issues)).toBe(true);
      expect(res.status).toBe('applied');
      expect(typeof res.id).toBe('string');

      const detail = await s.call('brain_get_node', { type: 'Pattern', key: 'pattern:mcp-smoke' });
      expect((detail.node as { label: string }).label).toBe('MCP smoke pattern');
    } finally {
      await s.close();
    }
  });

  it('lets the Gatekeeper reject writes from a principal without brain:write (blue)', { timeout: TIMEOUT }, async () => {
    const s = await startServer('blue.db', ['--allow-write', '--principal', 'blue']);
    try {
      expect(await toolNames(s.client)).toContain(WRITE_TOOL);

      const res = await s.call(WRITE_TOOL, {
        ...SMOKE_CHANGESET,
        provenance: { source: 'agent', agentId: 'blue', evidence: ['mcp-test'] },
      });
      expect(res.ok).toBe(false);
      expect(res.status).toBe('rejected');
      const codes = (res.issues as Array<{ code: string }>).map((i) => i.code);
      expect(codes).toContain('FORBIDDEN');
    } finally {
      await s.close();
    }
  });
});
