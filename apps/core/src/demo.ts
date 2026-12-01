/**
 * Demo scenarios (INTEGRATION §10): loaded from `config/demo-scenarios.yaml` and triggered as REAL requests
 * against the deployed demo app (`DEMO_APP_URL`). Routes are wired by the API layer.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import type { DemoScenario } from '@nexus/contracts';

export interface DemoScenarioDef extends DemoScenario {}

export const DEMO_SCENARIOS_FILE = 'config/demo-scenarios.yaml';

const DemoScenarioSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'id must be kebab-case'),
  title: z.string().min(1),
  description: z.string().default(''),
  request: z.object({
    method: z
      .string()
      .min(1)
      .transform((m) => m.toUpperCase()),
    path: z.string().startsWith('/'),
    body: z.unknown().optional(),
  }),
});

const DemoScenariosFileSchema = z.union([
  z.object({ scenarios: z.array(DemoScenarioSchema) }),
  z.array(DemoScenarioSchema).transform((scenarios) => ({ scenarios })),
]);

/** Reads `<rootDir>/config/demo-scenarios.yaml`. Missing file ⇒ []; invalid content ⇒ throws. */
export function loadDemoScenarios(rootDir: string): DemoScenario[] {
  const file = join(rootDir, DEMO_SCENARIOS_FILE);
  if (!existsSync(file)) return [];
  const parsed = DemoScenariosFileSchema.safeParse(parse(readFileSync(file, 'utf8')) ?? { scenarios: [] });
  if (!parsed.success) {
    throw new Error(`Invalid ${DEMO_SCENARIOS_FILE}: ${z.prettifyError(parsed.error)}`);
  }
  const seen = new Set<string>();
  for (const s of parsed.data.scenarios) {
    if (seen.has(s.id)) throw new Error(`Invalid ${DEMO_SCENARIOS_FILE}: duplicate scenario id "${s.id}"`);
    seen.add(s.id);
  }
  return parsed.data.scenarios.map((s) => ({
    id: s.id,
    title: s.title,
    description: s.description,
    request: { method: s.request.method, path: s.request.path, ...(s.request.body !== undefined ? { body: s.request.body } : {}) },
  }));
}

export interface DemoTriggerResult {
  status: number;
  body: unknown;
  url: string;
  durationMs: number;
}

/** Performs the scenario's real HTTP request against the demo app. Network errors/timeouts throw. */
export async function triggerDemoScenario(
  scenario: DemoScenario,
  appUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 20_000,
): Promise<DemoTriggerResult> {
  if (!appUrl || !appUrl.trim()) throw new Error('Demo app URL is not configured (DEMO_APP_URL)');
  const path = scenario.request.path.startsWith('/') ? scenario.request.path : `/${scenario.request.path}`;
  const url = `${appUrl.trim().replace(/\/+$/, '')}${path}`;
  const method = (scenario.request.method || 'GET').toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD' && scenario.request.body !== undefined;
  const started = Date.now();

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method,
      headers: { accept: 'application/json', ...(hasBody ? { 'content-type': 'application/json' } : {}) },
      body: hasBody ? JSON.stringify(scenario.request.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
        ? `timed out after ${timeoutMs} ms`
        : err instanceof Error
          ? `${err.message}${err.cause instanceof Error ? ` (${err.cause.message})` : ''}`
          : String(err);
    throw new Error(`Demo scenario "${scenario.id}": request ${method} ${url} failed: ${reason}`, { cause: err });
  }

  const text = await res.text().catch(() => '');
  let body: unknown = text;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body, url, durationMs: Date.now() - started };
}
