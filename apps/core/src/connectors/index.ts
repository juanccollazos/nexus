/**
 * Built-in connectors (INTEGRATION §6), registered under their workflow `uses` ids.
 */
import { ConnectorRegistry, type ConnectorMeta } from './types.ts';
import { incidentTriage } from './triage.ts';
import { httpReplay } from './http-replay.ts';
import { brainSimilarIncidents } from './similar-incidents.ts';
import { scopeCheck } from './scope-check.ts';
import { deployVerify } from './deploy-verify.ts';

/** Catalog descriptions (Spanish) — what the Arquitecto reads to decide which connector to use. */
export const DEFAULT_CONNECTOR_META: Record<string, ConnectorMeta> = {
  'incident.triage': {
    description: 'Normaliza un incidente: calcula su firma estable, ubica archivos y componentes afectados (vía Brain) y arma la petición a repetir.',
    input: '{ incident: IncidentView }',
    output: '{ incidentId, incidentKey, title, signature, components[], files[], repo, baseUrl, request, error{name,message,stack}, severity, occurredAt, commitSha }',
  },
  'http.replay': {
    description: 'Repite una petición HTTP contra la app desplegada para confirmar un error (expect: failure) o su arreglo (expect: success). No lanza error por respuestas HTTP.',
    input: "{ baseUrl, request{method,path,query?,body?}, expect: 'failure'|'success' }",
    output: '{ reproduced, status, bodyExcerpt, durationMs, error? }',
  },
  'brain.similar_incidents': {
    description: 'Busca en el Company Brain incidentes parecidos (misma firma o componente) con sus soluciones y patrones. recurring = hay uno muy parecido.',
    input: '{ signature, components[], text, excludeKeys[] }',
    output: '{ matches[{key,title,score,reason,solutions[],patterns[]}], count, recurring }',
  },
  'scope.check': {
    description: 'Verifica que los archivos cambiados estén dentro del plan (permitidos, esperados, prefijos siempre permitidos o justificados).',
    input: '{ allowed[], expected[], changed[], justified[{file,justification}], alwaysAllowed[] }',
    output: '{ ok, checked, outOfScope[{file,justified,justification}] }',
  },
  'deploy.verify': {
    description: 'Espera a que producción sirva el SHA esperado (/api/version) y repite la petición del incidente: debe responder < 500.',
    input: '{ baseUrl, expectedSha, replay }',
    output: '{ verified, deployedSha, url, waitedMs, replay{status,ok,bodyExcerpt} }',
  },
};

export function createDefaultConnectors(): ConnectorRegistry {
  const m = DEFAULT_CONNECTOR_META;
  return new ConnectorRegistry()
    .register('incident.triage', incidentTriage, m['incident.triage'])
    .register('http.replay', httpReplay, m['http.replay'])
    .register('brain.similar_incidents', brainSimilarIncidents, m['brain.similar_incidents'])
    .register('scope.check', scopeCheck, m['scope.check'])
    .register('deploy.verify', deployVerify, m['deploy.verify']);
}

export { analyzeReport, incidentTitle, incidentTriage } from './triage.ts';
export type { AnalyzedFrame, AnalyzeOptions, ReportAnalysis } from './triage.ts';
export { httpReplay, replayRequest } from './http-replay.ts';
export type { ReplayOptions, ReplayRequestSpec, ReplayResponse } from './http-replay.ts';
export { brainSimilarIncidents } from './similar-incidents.ts';
export { scopeCheck } from './scope-check.ts';
export { deployVerify, shaMatches } from './deploy-verify.ts';
export { ConnectorError, ConnectorRegistry } from './types.ts';
export type { Connector, ConnectorConfig, ConnectorContext, ConnectorMeta, LogLevel } from './types.ts';
