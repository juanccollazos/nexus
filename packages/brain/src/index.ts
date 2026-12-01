/**
 * @nexus/brain — Central Knowledge System (Company Brain).
 *
 * Consumers (core, MCP server, UI via core) use ONLY the `BrainService` interface from @nexus/contracts.
 *   const brain = await createBrainService({ dbPath: '.nexus-data/brain.db', seed: true });
 */
import type { BrainService, CreateBrainService } from '@nexus/contracts';
import { seedBrain } from './seed.ts';
import { SqliteBrain } from './sqlite-brain.ts';

export const createBrainService: CreateBrainService = async ({ dbPath, seed = false }): Promise<BrainService> => {
  const brain = new SqliteBrain(dbPath);
  if (seed && brain.isEmpty()) {
    try {
      await seedBrain(brain);
    } catch (err) {
      await brain.close();
      throw err;
    }
  }
  return brain;
};

export { SqliteBrain } from './sqlite-brain.ts';
export { seedBrain, SEED_CHANGESETS, SEED_PRINCIPAL } from './seed.ts';
export { findSimilarIncidents, REASON_COMPONENT, REASON_SIGNATURE, REASON_TEXT } from './similar.ts';
export { buildContextPacket, redactProperties } from './context.ts';
export { KEY_PREFIX, refFromKey, typeForKey } from './keys.ts';
export { resolveDbPath, dataDir, repoRoot } from './paths.ts';
