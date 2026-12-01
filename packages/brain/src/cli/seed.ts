/**
 * Seed CLI:  pnpm --filter @nexus/brain seed -- [--reset] [--db <path>]
 *
 * Default db: <NEXUS_DATA_DIR or <repo>/.nexus-data>/brain.db. Without --reset it only seeds an empty database.
 */
import { existsSync, rmSync } from 'node:fs';
import { createBrainService } from '../index.ts';
import { parseArgs, resolveDbPath } from '../paths.ts';

const args = parseArgs(process.argv.slice(2));
const dbPath = resolveDbPath(typeof args.db === 'string' ? args.db : undefined);

if (args.help || args.h) {
  console.log('Usage: pnpm --filter @nexus/brain seed -- [--reset] [--db <path>]');
  process.exit(0);
}

if (args.reset) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(dbPath + suffix)) rmSync(dbPath + suffix, { force: true });
  }
  console.log(`[brain] reset ${dbPath}`);
}

const brain = await createBrainService({ dbPath, seed: true });
const stats = await brain.stats();
console.log(`[brain] ${dbPath}`);
console.log(
  `[brain] version v${stats.brainVersion} · ${stats.nodes} nodes · ${stats.edges} edges · change sets ${stats.changesets.applied} applied / ${stats.changesets.rejected} rejected`,
);
console.log(
  `[brain] by type: ${Object.entries(stats.byType)
    .map(([t, c]) => `${t}=${c}`)
    .join(' ')}`,
);
await brain.close();
