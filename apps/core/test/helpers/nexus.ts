/** Boots a real core (Fastify on port 0, in-memory SQLite, fake Brain) for tests. */
import type { RunSummary } from '@nexus/contracts';
import { createNexus, type CreateNexusOptions, type Nexus, type NexusConfig } from '../../src/app.ts';
import { ConnectorRegistry, type Connector } from '../../src/connectors/types.ts';
import { createFakeBrain, type FakeBrain } from '../fakes/brain.ts';
import { REPO_ROOT } from './fake-agent.ts';

export const MASTER = 'test-master-secret';
export const INGEST = 'test-ingest-token';

export interface TestNexus {
  nx: Nexus;
  url: string;
  brain: FakeBrain;
  close(): Promise<void>;
  waitRun(runId: string, timeoutMs?: number): Promise<RunSummary>;
}

export async function startNexus(
  opts: {
    connectors?: Record<string, Connector>;
    useDefaultConnectors?: boolean;
    workflowsDir?: string;
    extra?: Partial<CreateNexusOptions>;
    /** Overrides of the NexusConfig below (dbFile, demoAppUrl, publicApi, allowedRepos…). */
    config?: Partial<NexusConfig>;
  } = {},
): Promise<TestNexus> {
  const brain = createFakeBrain({ seedDemo: true });
  let connectors: ConnectorRegistry | undefined;
  if (opts.connectors) {
    const { createDefaultConnectors } = await import('../../src/connectors/index.ts');
    connectors = opts.useDefaultConnectors === false ? new ConnectorRegistry() : createDefaultConnectors();
    for (const [k, fn] of Object.entries(opts.connectors)) connectors.register(k, fn);
  }
  const nx = await createNexus(
    {
      nexusUrl: 'http://127.0.0.1:0',
      dataDir: '/nonexistent',
      dbFile: ':memory:',
      rootDir: REPO_ROOT,
      masterSecret: MASTER,
      ingestToken: INGEST,
      demoRepo: 'juanccollazos/nexus-demo-shop',
      workflowsDir: opts.workflowsDir,
      // explicit values: tests must not depend on NEXUS_* env vars of the shell (pass `undefined` to use env)
      publicApi: false,
      allowRemoteAgents: false,
      allowedRepos: ['juanccollazos/nexus-demo-shop'],
      agentWaitSec: 60,
      ...opts.config,
    },
    {
      brain,
      connectors,
      engine: { pollIntervalMs: 15, gatePollMs: 15, agentWaitPollMs: 15 },
      ...opts.extra,
    },
  );
  const url = await nx.listen(0, '127.0.0.1');
  const waitRun = (runId: string, timeoutMs = 15_000) =>
    new Promise<RunSummary>((resolve, reject) => {
      const s = nx.views.summary(runId);
      if (s && s.status !== 'running' && s.status !== 'pending') return resolve(s);
      const t = setTimeout(() => {
        off();
        reject(new Error(`run ${runId} did not finish in ${timeoutMs}ms (status ${nx.views.summary(runId)?.status})`));
      }, timeoutMs);
      const off = nx.engine.onRunFinished((r) => {
        if (r.id !== runId) return;
        clearTimeout(t);
        off();
        resolve(r);
      });
    });
  return { nx, url, brain, waitRun, close: () => nx.close() };
}

/** Real-world Vercel B1 stack (from the deployed demo app). */
export const B1_STACK = `TypeError: Cannot read properties of undefined (reading 'percent')
    at applyCoupon (/vercel/path0/src/pricing.ts:48:35)
    at computeTotals (/vercel/path0/src/pricing.ts:71:33)
    at <anonymous> (/vercel/path0/api/checkout.ts:37:31)
    at process.processTicksAndRejections (node:internal/process/task_queues:104:5)
    at async Object.POST (/vercel/path0/src/monitor.ts:45:14)`;

export function b1Report(id?: string) {
  return {
    ...(id ? { id } : {}),
    source: {
      app: 'nexus-demo-shop',
      baseUrl: 'https://nexus-demo-shop.vercel.app',
      repo: 'juanccollazos/nexus-demo-shop',
      commitSha: 'aaaaaaa1111111',
    },
    occurredAt: new Date().toISOString(),
    error: { name: 'TypeError', message: "Cannot read properties of undefined (reading 'percent')", stack: B1_STACK },
    request: { method: 'POST', path: '/api/checkout', body: { items: [{ sku: 'CAM-001', quantity: 1 }], couponCode: 'NOEXISTE' } },
  };
}

/** Workflow YAML text for a test (id must match /^[a-z][a-z0-9-]+$/). */
export const yaml = (s: string) => s.replace(/^\n/, '');
