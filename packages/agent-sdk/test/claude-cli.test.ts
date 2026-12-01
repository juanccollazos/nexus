import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { LLMCallRecord } from '@nexus/contracts';
import { AgentError, ClaudeCliProvider, cliEnv, effortFrom, parseCliStdout } from '../src/index.ts';

/**
 * Fake CLI named `claude-tarea`: records argv/stdin and behaves according to FAKE_MODE.
 * Modes: ok | invalid-then-ok | is_error | null-output | quota | waiting | hang | text-json
 */
const FAKE = String.raw`#!/usr/bin/env node
const fs = require('fs');
const dir = process.env.FAKE_DIR;
const n = fs.existsSync(dir + '/count') ? Number(fs.readFileSync(dir + '/count', 'utf8')) + 1 : 1;
fs.writeFileSync(dir + '/count', String(n));
let stdin = '';
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  fs.writeFileSync(dir + '/call' + n + '.json', JSON.stringify({ argv: process.argv.slice(2), stdin, env: { agente: process.env.CLAUDE_RESERVAS_AGENTE }, envAll: process.env }));
  const mode = process.env.FAKE_MODE;
  const base = { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0.0123, duration_ms: 900,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 },
    modelUsage: { 'claude-sonnet-5-5': { outputTokens: 20, costUSD: 0.0123 } } };
  const out = (o) => process.stdout.write(JSON.stringify({ ...base, ...o }) + '\n');
  if (mode === 'ok') return out({ structured_output: { answer: 42 } });
  if (mode === 'invalid-then-ok') return out({ structured_output: n === 1 ? { answer: 'forty-two' } : { answer: 42 } });
  if (mode === 'is_error') return out({ is_error: true, subtype: 'error_max_turns', result: 'max turns reached' });
  if (mode === 'null-output') return out({ structured_output: null });
  if (mode === 'text-json') return out({ structured_output: null, result: '{"answer": 7}' });
  if (mode === 'quota') { process.stderr.write('ERROR: no queda ninguna cuenta con cupo\n'); process.exit(75); }
  if (mode === 'waiting') { process.stderr.write('en cola: ninguna cuenta tiene margen ahora. Reintento con espera creciente\n'); setTimeout(() => out({ structured_output: { answer: 1 } }), 100); return; }
  if (mode === 'hang') { fs.writeFileSync(dir + '/pid', String(process.pid)); setInterval(() => {}, 1000); return; }
});
`;

const schema = z.object({ answer: z.number().int() });
let binDir: string;

beforeAll(() => {
  binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-'));
  fs.writeFileSync(path.join(binDir, 'claude-tarea'), FAKE, { mode: 0o755 });
});

function provider(mode: string, timeoutSec = 30, extra: { effort?: string | null; baseEnv?: NodeJS.ProcessEnv } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-run-'));
  const p = new ClaudeCliProvider({
    agentId: 'blue',
    bin: path.join(binDir, 'claude-tarea'),
    model: 'sonnet',
    timeoutSec,
    maxConcurrency: 2,
    env: { FAKE_MODE: mode, FAKE_DIR: dir },
    effort: extra.effort === undefined ? null : extra.effort,
    ...(extra.baseEnv ? { baseEnv: extra.baseEnv } : {}),
  });
  const records: LLMCallRecord[] = [];
  const progress: Array<{ text: string; waiting?: boolean }> = [];
  const call = (signal?: AbortSignal) =>
    p.generate({
      system: 'SYS',
      prompt: 'PROMPT',
      schema,
      purpose: 'plan',
      signal,
      onRecord: (r) => records.push(r),
      onProgress: (text, o) => progress.push({ text, waiting: o?.waiting }),
    });
  return { dir, call, records, progress };
}

describe('ClaudeCliProvider', () => {
  it('builds the claude-tarea command line, sends the prompt via stdin and parses structured_output', async () => {
    const t = provider('ok');
    expect(await t.call()).toEqual({ answer: 42 });
    const call = JSON.parse(fs.readFileSync(path.join(t.dir, 'call1.json'), 'utf8'));
    expect(call.stdin).toBe('PROMPT');
    expect(call.argv.slice(0, 6)).toEqual(['nexus:blue:plan', '--tipo', 'nexus', '--estimado', '1', '--']);
    const a = call.argv.slice(6) as string[];
    expect(a).toContain('-p');
    expect(a[a.indexOf('--output-format') + 1]).toBe('json');
    expect(JSON.parse(a[a.indexOf('--json-schema') + 1]!).properties.answer.type).toBe('integer');
    expect(a[a.indexOf('--model') + 1]).toBe('sonnet');
    expect(a[a.indexOf('--system-prompt') + 1]).toBe('SYS');
    expect(a[a.indexOf('--tools') + 1]).toBe('');
    expect(a[a.indexOf('--setting-sources') + 1]).toBe('');
    expect(a).toEqual(expect.arrayContaining(['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']));
    expect(a[a.indexOf('--max-turns') + 1]).toBe('4');
    expect(call.env.agente).toBeTruthy();
    expect(t.records).toHaveLength(1);
    expect(t.records[0]).toMatchObject({ provider: 'claude-cli', model: 'claude-sonnet-5-5', inputTokens: 110, outputTokens: 20, cacheReadTokens: 50, costUsd: 0.0123, ok: true });
  });

  it('does not prepend wrapper args for a plain claude binary', () => {
    const p = new ClaudeCliProvider({ agentId: 'red', bin: '/usr/bin/claude' });
    expect(p.buildArgs({ system: 's', purpose: 'x', jsonSchema: '{}' })[0]).toBe('-p');
  });

  it('repairs once when the output does not match the schema', async () => {
    const t = provider('invalid-then-ok');
    expect(await t.call()).toEqual({ answer: 42 });
    const second = JSON.parse(fs.readFileSync(path.join(t.dir, 'call2.json'), 'utf8'));
    expect(second.stdin).toContain('IMPORTANTE: tu respuesta anterior fue inválida');
    expect(t.records.map((r) => [r.purpose, r.ok])).toEqual([
      ['plan', false],
      ['plan:repair', true],
    ]);
  });

  it('fails with LLM_INVALID_OUTPUT after is_error twice', async () => {
    const t = provider('is_error');
    await expect(t.call()).rejects.toMatchObject({ code: 'LLM_INVALID_OUTPUT' });
    expect(t.records).toHaveLength(2);
  });

  it('fails with LLM_INVALID_OUTPUT when structured_output stays null', async () => {
    await expect(provider('null-output').call()).rejects.toMatchObject({ code: 'LLM_INVALID_OUTPUT' });
  });

  it('accepts JSON returned as text when structured_output is missing', async () => {
    expect(await provider('text-json').call()).toEqual({ answer: 7 });
  });

  it('maps exit 75 to LLM_QUOTA_UNAVAILABLE (retryable, no repair)', async () => {
    const t = provider('quota');
    const err = (await t.call().catch((e) => e)) as AgentError;
    expect(err.code).toBe('LLM_QUOTA_UNAVAILABLE');
    expect(err.retryable).toBe(true);
    expect(fs.readFileSync(path.join(t.dir, 'count'), 'utf8')).toBe('1');
  });

  it('forwards queue messages from stderr as waiting progress', async () => {
    const t = provider('waiting');
    expect(await t.call()).toEqual({ answer: 1 });
    expect(t.progress.some((p) => p.waiting === true && p.text.includes('en cola'))).toBe(true);
  });

  it('kills the process group on abort', async () => {
    const t = provider('hang');
    const ac = new AbortController();
    const pending = t.call(ac.signal);
    for (let i = 0; i < 100 && !fs.existsSync(path.join(t.dir, 'pid')); i++) await new Promise((r) => setTimeout(r, 30));
    const pid = Number(fs.readFileSync(path.join(t.dir, 'pid'), 'utf8'));
    ac.abort();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('times out and kills a hung CLI, still reporting the usage record', async () => {
    const t = provider('hang', 1);
    await expect(t.call()).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(t.records).toHaveLength(1);
    expect(t.records[0]).toMatchObject({ purpose: 'plan', ok: false, error: 'timeout' });
    expect(t.records[0]!.durationMs).toBeGreaterThanOrEqual(900);
  });

  it('passes --effort only when NEXUS_LLM_EFFORT is a valid level', async () => {
    const t = provider('ok', 30, { effort: 'high' });
    await t.call();
    const a = JSON.parse(fs.readFileSync(path.join(t.dir, 'call1.json'), 'utf8')).argv as string[];
    expect(a[a.indexOf('--effort') + 1]).toBe('high');
    const none = new ClaudeCliProvider({ agentId: 'red', bin: '/usr/bin/claude', effort: null });
    expect(none.buildArgs({ system: 's', purpose: 'x', jsonSchema: '{}' })).not.toContain('--effort');
    const bad = new ClaudeCliProvider({ agentId: 'red', bin: '/usr/bin/claude', effort: 'turbo' });
    expect(bad.buildArgs({ system: 's', purpose: 'x', jsonSchema: '{}' })).not.toContain('--effort');
    expect([effortFrom('LOW'), effortFrom(' medium '), effortFrom(''), effortFrom(undefined)]).toEqual(['low', 'medium', null, null]);
  });

  it('never passes NEXUS/GitHub credentials to the CLI process', async () => {
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: '/home/demo',
      XDG_CONFIG_HOME: '/home/demo/.config',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-keep',
      CLAUDE_RESERVAS_AGENTE: 'nexus-blue-custom',
      GITHUB_TOKEN: 'ghp_secret',
      GH_TOKEN: 'gh_secret',
      NEXUS_AGENT_TOKEN: 'agent-secret',
      NEXUS_MASTER_SECRET: 'master-secret',
      NEXUS_INGEST_TOKEN: 'ingest-secret',
      NEXUS_LLM_MODEL: 'sonnet',
    };
    const t = provider('ok', 30, { baseEnv });
    await t.call();
    const env = JSON.parse(fs.readFileSync(path.join(t.dir, 'call1.json'), 'utf8')).envAll as Record<string, string>;
    for (const k of ['GITHUB_TOKEN', 'GH_TOKEN', 'NEXUS_AGENT_TOKEN', 'NEXUS_MASTER_SECRET', 'NEXUS_INGEST_TOKEN']) expect(env).not.toHaveProperty(k);
    expect(env).toMatchObject({
      HOME: '/home/demo',
      XDG_CONFIG_HOME: '/home/demo/.config',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-keep',
      CLAUDE_RESERVAS_AGENTE: 'nexus-blue-custom',
      CLAUDE_RESERVAS_ESPERA_MAX_MIN: '10',
      NEXUS_LLM_MODEL: 'sonnet',
    });
    expect(JSON.stringify(env)).not.toMatch(/secret/);
  });

  it('cliEnv strips secrets, keeps the rest and applies explicit extras', () => {
    const env = cliEnv('red', { PATH: '/bin', HOME: '/h', GITHUB_TOKEN: 'x', NEXUS_FOO_SECRET: 'y', ANTHROPIC_API_KEY: 'k' }, { EXTRA: '1' });
    expect(env).toEqual({ PATH: '/bin', HOME: '/h', ANTHROPIC_API_KEY: 'k', EXTRA: '1', CLAUDE_RESERVAS_AGENTE: 'nexus-red', CLAUDE_RESERVAS_ESPERA_MAX_MIN: '10' });
  });

  it('parses stdout with stray lines', () => {
    expect(parseCliStdout('warning\n{"type":"result","structured_output":{"a":1}}\n')).toMatchObject({ structured_output: { a: 1 } });
    expect(parseCliStdout('')).toBeNull();
  });
});
