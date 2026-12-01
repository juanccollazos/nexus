/**
 * Used only when @nexus/brain fails to load/start: every call rejects with a clear error (endpoints answer
 * 503, context injection degrades to `context: null` + warning). Nothing is simulated.
 */
import type { BrainService } from '@nexus/contracts';

export function createUnavailableBrain(reason: string): BrainService {
  const fail = async (): Promise<never> => {
    throw new Error(`Company Brain unavailable: ${reason}`);
  };
  return {
    stats: fail,
    getGraph: fail,
    getNode: fail,
    getNodeByKey: fail,
    search: fail,
    findSimilarIncidents: fail,
    buildContext: fail,
    proposeChangeSet: fail,
    listChangeSets: fail,
    getChangeSet: fail,
    onChangeSet: () => () => {},
    close: async () => {},
  };
}
