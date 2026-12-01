/**
 * NEXUS core bootstrap. Env (scripts/dev.mjs): NEXUS_PORT, NEXUS_URL, NEXUS_DATA_DIR, NEXUS_ROOT,
 * NEXUS_MASTER_SECRET, NEXUS_INGEST_TOKEN, GITHUB_TOKEN, DEMO_REPO, DEMO_APP_URL (+ optional NEXUS_HOST).
 * Optional hardening knobs: NEXUS_PUBLIC_API=1 (disable the tunnel guard), NEXUS_ALLOWED_REPOS (ingest allow-list,
 * default DEMO_REPO), NEXUS_ALLOW_REMOTE_AGENTS=1, NEXUS_AGENT_WAIT_SEC (default 60).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { BrainService } from '@nexus/contracts';
import { createNexus } from './app.ts';
import { createUnavailableBrain } from './brain-unavailable.ts';

const env = process.env;
const ROOT = path.resolve(env.NEXUS_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '../../..'));
const DATA_DIR = path.resolve(ROOT, env.NEXUS_DATA_DIR || '.nexus-data');
const PORT = Number(env.NEXUS_PORT || 4000);
const HOST = env.NEXUS_HOST || 'localhost';
const NEXUS_URL = env.NEXUS_URL || `http://localhost:${PORT}`;
fs.mkdirSync(DATA_DIR, { recursive: true });

/** Secrets come from the launcher; standalone boots fall back to .nexus-data/secrets.json (same file dev.mjs writes). */
function secret(name: 'NEXUS_MASTER_SECRET' | 'NEXUS_INGEST_TOKEN'): string {
  if (env[name]) return env[name]!;
  const file = path.join(DATA_DIR, 'secrets.json');
  const stored = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>) : {};
  if (!stored[name]) {
    stored[name] = randomBytes(24).toString('hex');
    fs.writeFileSync(file, JSON.stringify(stored, null, 2), { mode: 0o600 });
    console.warn(`[core] ${name} not set — generated one in ${file}`);
  }
  return stored[name]!;
}

async function createBrain(): Promise<BrainService> {
  try {
    const mod = (await import('@nexus/brain')) as { createBrainService?: (o: { dbPath: string; seed?: boolean }) => Promise<BrainService> };
    if (typeof mod.createBrainService !== 'function') throw new Error('@nexus/brain does not export createBrainService');
    return await mod.createBrainService({ dbPath: path.join(DATA_DIR, 'brain.db'), seed: true });
  } catch (e) {
    const reason = (e as Error).message;
    console.error(`[core] Company Brain failed to start: ${reason}. Brain endpoints will answer 503.`);
    return createUnavailableBrain(reason);
  }
}

const brain = await createBrain();
const nx = await createNexus(
  {
    nexusUrl: NEXUS_URL,
    dataDir: DATA_DIR,
    rootDir: ROOT,
    masterSecret: secret('NEXUS_MASTER_SECRET'),
    ingestToken: secret('NEXUS_INGEST_TOKEN'),
    demoRepo: env.DEMO_REPO || undefined,
    demoAppUrl: env.DEMO_APP_URL || 'https://nexus-demo-shop.vercel.app',
    corsOrigins: (env.NEXUS_CORS_ORIGINS || '').split(',').filter(Boolean),
  },
  { brain },
);
const address = await nx.listen(PORT, HOST);
console.log(
  `[core] NEXUS core listening on ${address} (url ${NEXUS_URL}) · workflows: ${nx.workflows
    .list()
    .map((w) => `${w.id}@${w.versions.join(',')}`)
    .join(' ')} · data: ${DATA_DIR}`,
);

let closing = false;
const shutdown = async (sig: string) => {
  if (closing) return;
  closing = true;
  console.log(`[core] ${sig} received, shutting down`);
  try {
    await nx.close();
    await brain.close();
  } finally {
    process.exit(0);
  }
};
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
