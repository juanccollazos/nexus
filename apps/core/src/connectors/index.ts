/**
 * Built-in connectors (INTEGRATION §6), registered under their workflow `uses` ids.
 */
import { ConnectorRegistry } from './types.ts';
import { incidentTriage } from './triage.ts';
import { httpReplay } from './http-replay.ts';
import { brainSimilarIncidents } from './similar-incidents.ts';
import { scopeCheck } from './scope-check.ts';
import { deployVerify } from './deploy-verify.ts';

export function createDefaultConnectors(): ConnectorRegistry {
  return new ConnectorRegistry()
    .register('incident.triage', incidentTriage)
    .register('http.replay', httpReplay)
    .register('brain.similar_incidents', brainSimilarIncidents)
    .register('scope.check', scopeCheck)
    .register('deploy.verify', deployVerify);
}

export { analyzeReport, incidentTitle, incidentTriage } from './triage.ts';
export type { AnalyzedFrame, AnalyzeOptions, ReportAnalysis } from './triage.ts';
export { httpReplay, replayRequest } from './http-replay.ts';
export type { ReplayOptions, ReplayRequestSpec, ReplayResponse } from './http-replay.ts';
export { brainSimilarIncidents } from './similar-incidents.ts';
export { scopeCheck } from './scope-check.ts';
export { deployVerify, shaMatches } from './deploy-verify.ts';
export { ConnectorError, ConnectorRegistry } from './types.ts';
export type { Connector, ConnectorConfig, ConnectorContext, LogLevel } from './types.ts';
