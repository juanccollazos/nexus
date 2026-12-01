/**
 * Realistic fixtures typed with the contracts, used by mock mode (`?mock=1`).
 * Agent identities come straight from the real agent cards; the Brain seed mirrors INTEGRATION.md §11.
 */
import type {
  AgentCard,
  AgentView,
  CompiledGraph,
  DemoScenario,
  GraphEdge,
  GraphNode,
  KGEdge,
  KGEdgeType,
  KGNode,
  KGNodeType,
  NexusAgentProfile,
  NexusSettings,
  Permission,
  Provenance,
  WorkflowSummary,
} from '@nexus/contracts';
import { NEXUS_PROFILE_EXT_URI } from '@nexus/contracts';
import blueCard from '../../../../agents/blue/agent-card.json';
import redCard from '../../../../agents/red/agent-card.json';
import yellowCard from '../../../../agents/yellow/agent-card.json';
import greenCard from '../../../../agents/green/agent-card.json';
import violetCard from '../../../../agents/violet/agent-card.json';

// ---------------------------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------------------------
const GRANTS: Record<string, Permission[]> = {
  blue: ['repo:read', 'brain:read', 'bus:send'],
  red: ['repo:read', 'repo:write', 'repo:merge', 'brain:read', 'bus:send', 'deploy:trigger'],
  yellow: ['repo:read', 'repo:tests:write', 'repo:status:write', 'qa:approve', 'brain:read', 'bus:send'],
  green: ['brain:read', 'brain:write', 'runs:read', 'bus:send'],
  violet: ['repo:read', 'brain:read'],
};

function profileOf(card: AgentCard): NexusAgentProfile {
  const ext = card.capabilities.extensions?.find((e) => e.uri === NEXUS_PROFILE_EXT_URI);
  return ext?.params as NexusAgentProfile;
}

export function buildAgents(now: string): AgentView[] {
  const cards = [blueCard, redCard, yellowCard, greenCard, violetCard] as unknown as AgentCard[];
  return cards.map((card) => {
    const profile = profileOf(card);
    const grant = GRANTS[profile.id] ?? ['brain:read'];
    return {
      id: profile.id,
      card,
      profile,
      effectivePermissions: profile.permissions.filter((p) => grant.includes(p)),
      deniedPermissions: profile.permissions.filter((p) => !grant.includes(p)),
      status: 'online',
      currentTask: null,
      registeredAt: now,
      lastSeenAt: now,
      lastActivityAt: null,
      lastActivity: null,
      stats: {
        tasksCompleted: 0,
        tasksFailed: 0,
        messagesSent: 0,
        messagesReceived: 0,
        llmCalls: 0,
        llmCostUsd: 0,
        llmInputTokens: 0,
        llmOutputTokens: 0,
      },
      resources: {
        rssMb: profile.runtime.language === 'go' ? 14 : 92 + Math.round(Math.random() * 30),
        cpuPct: 1,
        uptimeSec: 60,
      },
    } satisfies AgentView;
  });
}

// ---------------------------------------------------------------------------------------------
// Workflows (compiled graphs as core would serve them)
// ---------------------------------------------------------------------------------------------
export const WORKFLOW_SUMMARIES: WorkflowSummary[] = [
  {
    id: 'autonomous-maintenance',
    name: 'Mantenimiento autónomo de software',
    description:
      'Un incidente de producción dispara el análisis (BLUE), la corrección (RED), la validación (YELLOW) con retroalimentación hacia BLUE si falla, el release protegido y la actualización del Company Brain (GREEN).',
    latestVersion: 2,
    versions: [1, 2],
    trigger: { event: 'incident.created' },
  },
  {
    id: 'release',
    name: 'Release protegido',
    description: 'Autorización (aprobación de QA ligada al SHA) → merge en main → verificación del despliegue automático.',
    latestVersion: 1,
    versions: [1],
  },
];

const n = (p: Partial<GraphNode> & Pick<GraphNode, 'id' | 'kind' | 'name' | 'level'>): GraphNode => ({
  trigger: 'all_success',
  ...p,
});
const e = (source: string, target: string, kind: GraphEdge['kind'] = 'dependency', extra: Partial<GraphEdge> = {}): GraphEdge => ({
  id: `${source}->${target}${kind === 'loop' ? ':loop' : ''}`,
  source,
  target,
  kind,
  ...extra,
});

export function maintenanceGraph(version: 1 | 2): CompiledGraph {
  const nodes: GraphNode[] = [
    n({ id: 'triage', kind: 'system', name: 'Triage del incidente', uses: 'incident.triage', level: 0, description: 'Normaliza el incidente, calcula su firma y ubica componentes y archivos afectados.' }),
    n({ id: 'reproduce', kind: 'system', name: 'Reproducir en producción', uses: 'http.replay', level: 1, description: 'Repite la petición que falló contra la app desplegada para confirmar el error.' }),
    n({ id: 'similar_incidents', kind: 'system', name: 'Buscar incidentes similares', uses: 'brain.similar_incidents', level: 1, description: 'Consulta el Company Brain por incidentes con la misma firma o el mismo componente.' }),
    n({ id: 'analyze', kind: 'agent', name: 'Analizar y planificar', skill: 'incident.analyze', agentId: 'blue', level: 2, description: 'BLUE analiza la causa raíz, consulta el historial y produce un plan estructurado.' }),
    n({ id: 'implement', kind: 'agent', name: 'Implementar solución', skill: 'code.implement', agentId: 'red', level: 3, description: 'RED aplica el plan en una rama, hace commit y abre/actualiza el PR.' }),
    n({ id: 'qa', kind: 'agent', name: 'Validar calidad', skill: 'qa.validate', agentId: 'yellow', level: 4, description: 'YELLOW ejecuta la suite, genera pruebas de regresión y emite aprobación o informe de fallos.' }),
    n({ id: 'scope_check', kind: 'system', name: 'Verificar alcance', uses: 'scope.check', level: 4, description: 'Comprueba que RED solo modificó archivos del plan (o justificó lo contrario).' }),
    n({
      id: 'decide',
      kind: 'condition',
      name: '¿Criterios cumplidos?',
      level: 5,
      condition:
        version === 2
          ? "nodes.qa.output.verdict = 'pass' and nodes.scope_check.output.ok = true and nodes.security.output.verdict != 'fail'"
          : "nodes.qa.output.verdict = 'pass' and nodes.scope_check.output.ok = true",
    }),
    n({ id: 'release', kind: 'subworkflow', name: 'Release protegido', workflowRef: 'release@1', level: 6, when: 'nodes.decide.output.result = true', description: 'Gate de aprobación QA ligado al SHA → merge en main → verificación del auto-deploy.' }),
    n({ id: 'release/authorize', kind: 'gate', name: 'Autorizar merge', gate: 'merge.authorize', parentId: 'release', level: 0, description: 'Policy gate — exige una aprobación con qa:approve para este PR y este SHA; emite un token de un solo uso.' }),
    n({ id: 'release/merge', kind: 'agent', name: 'Merge a main', skill: 'code.merge', agentId: 'red', parentId: 'release', level: 1, description: 'RED canjea el token y hace merge exigiendo el SHA aprobado.' }),
    n({ id: 'release/verify_deploy', kind: 'system', name: 'Verificar despliegue', uses: 'deploy.verify', parentId: 'release', level: 2, description: 'Espera a que producción sirva el SHA del merge y repite la petición del incidente.' }),
    n({ id: 'learn', kind: 'agent', name: 'Actualizar Company Brain', skill: 'knowledge.update', agentId: 'green', level: 7, trigger: 'all_done', description: 'GREEN registra incidente, causa raíz, solución, pruebas, decisiones y patrones.' }),
  ];
  const edges: GraphEdge[] = [
    e('triage', 'reproduce', 'inferred'),
    e('triage', 'similar_incidents', 'inferred'),
    e('reproduce', 'analyze'),
    e('similar_incidents', 'analyze'),
    e('triage', 'analyze', 'inferred'),
    e('analyze', 'implement', 'inferred'),
    e('triage', 'implement', 'inferred'),
    e('implement', 'qa', 'inferred'),
    e('analyze', 'qa', 'inferred'),
    e('triage', 'qa', 'inferred'),
    e('analyze', 'scope_check', 'inferred'),
    e('implement', 'scope_check', 'inferred'),
    e('qa', 'decide'),
    e('scope_check', 'decide'),
    e('decide', 'release', 'inferred', { conditional: true, label: 'result = true' }),
    e('qa', 'release', 'inferred', { conditional: true }),
    e('triage', 'release', 'inferred', { conditional: true }),
    e('release', 'learn'),
    e('triage', 'learn', 'inferred'),
    e('release/authorize', 'release/merge', 'inferred'),
    e('release/merge', 'release/verify_deploy', 'inferred'),
    e('decide', 'analyze', 'loop', { label: 'máx 3', loopId: 'qa_feedback' }),
  ];
  if (version === 2) {
    nodes.splice(
      7,
      0,
      n({ id: 'security', kind: 'agent', name: 'Revisión de seguridad', skill: 'security.review', agentId: 'violet', level: 4, description: 'VIOLET (agente en Go) revisa el diff del PR en busca de vulnerabilidades, en paralelo con QA.' }),
    );
    edges.push(e('implement', 'security', 'inferred'), e('analyze', 'security', 'inferred'), e('triage', 'security', 'inferred'), e('security', 'decide'));
  }
  return {
    workflowId: 'autonomous-maintenance',
    version,
    nodes,
    edges,
    loops: [
      {
        id: 'qa_feedback',
        name: 'Retroalimentación QA → análisis',
        from: 'decide',
        to: 'analyze',
        when: 'nodes.decide.output.result = false',
        maxIterations: 3,
        feedback: { node: 'qa', messageType: 'qa.report' },
      },
    ],
    levels: [
      ['triage'],
      ['reproduce', 'similar_incidents'],
      ['analyze'],
      ['implement'],
      version === 2 ? ['qa', 'scope_check', 'security'] : ['qa', 'scope_check'],
      ['decide'],
      ['release'],
      ['learn'],
    ],
    warnings: [],
  };
}

export function releaseGraph(): CompiledGraph {
  return {
    workflowId: 'release',
    version: 1,
    nodes: [
      n({ id: 'authorize', kind: 'gate', name: 'Autorizar merge', gate: 'merge.authorize', level: 0 }),
      n({ id: 'merge', kind: 'agent', name: 'Merge a main', skill: 'code.merge', agentId: 'red', level: 1 }),
      n({ id: 'verify_deploy', kind: 'system', name: 'Verificar despliegue', uses: 'deploy.verify', level: 2 }),
    ],
    edges: [e('authorize', 'merge', 'inferred'), e('merge', 'verify_deploy', 'inferred')],
    loops: [],
    levels: [['authorize'], ['merge'], ['verify_deploy']],
    warnings: [],
  };
}

// ---------------------------------------------------------------------------------------------
// Demo scenarios & settings
// ---------------------------------------------------------------------------------------------
export const SCENARIOS: DemoScenario[] = [
  {
    id: 'b1-coupon',
    title: 'B1 · Cupón inexistente rompe el checkout',
    description: 'POST /api/checkout con couponCode "NOEXISTE" → TypeError en applyCoupon.',
    request: { method: 'POST', path: '/api/checkout', body: { items: [{ sku: 'TSHIRT-01', quantity: 2 }], couponCode: 'NOEXISTE' } },
  },
  {
    id: 'b2-quantity',
    title: 'B2 · Cantidad decimal produce total inválido',
    description: 'POST /api/checkout con quantity "2,5" → RangeError en computeTotals (mismo componente pricing → recurrencia).',
    request: { method: 'POST', path: '/api/checkout', body: { items: [{ sku: 'MUG-02', quantity: '2,5' }] } },
  },
  {
    id: 'b3-currency',
    title: 'B3 · Moneda EUR no soportada',
    description: 'POST /api/checkout con currency "EUR" → TypeError en formatMoney.',
    request: { method: 'POST', path: '/api/checkout', body: { items: [{ sku: 'CAP-03', quantity: 1 }], currency: 'EUR' } },
  },
];

export const DEFAULT_SETTINGS: NexusSettings = { chaosNextIncident: true, autoTrigger: true, maxIterations: 3 };

// ---------------------------------------------------------------------------------------------
// Company Brain seed
// ---------------------------------------------------------------------------------------------
let nodeCounter = 0;
let edgeCounter = 0;
const seedProv: Provenance = { source: 'seed', evidence: [] };

export interface BrainFixture {
  nodes: KGNode[];
  edges: KGEdge[];
}

export function kgNode(type: KGNodeType, key: string, label: string, properties: Record<string, unknown>, ts: string, changesetId: string | null, provenance = seedProv): KGNode {
  nodeCounter += 1;
  return {
    id: `node_${String(nodeCounter).padStart(4, '0')}${key.replace(/[^a-z0-9]/gi, '').slice(0, 10).toLowerCase()}`,
    type,
    key,
    label,
    properties,
    version: 1,
    status: 'active',
    validFrom: ts,
    validTo: null,
    changesetId,
    provenance,
  };
}
export function kgEdge(type: KGEdgeType, from: KGNode, to: KGNode, ts: string, changesetId: string | null, provenance = seedProv): KGEdge {
  edgeCounter += 1;
  return {
    id: `edge_${String(edgeCounter).padStart(4, '0')}`,
    type,
    from: from.id,
    to: to.id,
    properties: {},
    validFrom: ts,
    validTo: null,
    changesetId,
    provenance,
  };
}

export function buildBrainSeed(ts: string, csId: string): BrainFixture {
  const N = (type: KGNodeType, key: string, label: string, props: Record<string, unknown> = {}) => kgNode(type, key, label, props, ts, csId);
  const company = N('Company', 'company:funnelchat', 'FunnelChat', { industry: 'SaaS conversacional', country: 'CO' });
  const project = N('Project', 'project:nexus-demo', 'NEXUS demo', { goal: 'Mantenimiento autónomo de software' });
  const app = N('Application', 'app:nexus-demo-shop', 'nexus-demo-shop', { url: 'https://nexus-demo-shop.vercel.app', platform: 'Vercel' });
  const repo = N('Repository', 'repo:juanccollazos/nexus-demo-shop', 'juanccollazos/nexus-demo-shop', { defaultBranch: 'main', visibility: 'public', protection: 'nexus/qa requerido' });
  const service = N('Service', 'service:checkout-api', 'checkout-api', { runtime: 'Vercel Functions', endpoint: 'POST /api/checkout' });
  const comps = {
    pricing: N('Component', 'component:pricing', 'pricing', { path: 'src/pricing.ts', criticality: 'alta', description: 'Cupones, cantidades y totales' }),
    currency: N('Component', 'component:currency', 'currency', { path: 'src/currency.ts', criticality: 'media', description: 'Formato de moneda' }),
    catalog: N('Component', 'component:catalog', 'catalog', { path: 'src/catalog.ts', criticality: 'media' }),
    monitoring: N('Component', 'component:monitoring', 'monitoring', { path: 'src/monitor.ts', description: 'Reporta incidentes a NEXUS' }),
    endpoint: N('Component', 'component:checkout-endpoint', 'checkout-endpoint', { path: 'api/checkout.ts' }),
  };
  const files = {
    pricing: N('File', 'file:src/pricing.ts', 'src/pricing.ts', { language: 'typescript', loc: 118 }),
    currency: N('File', 'file:src/currency.ts', 'src/currency.ts', { language: 'typescript', loc: 46 }),
    catalog: N('File', 'file:src/catalog.ts', 'src/catalog.ts', { language: 'typescript', loc: 52 }),
    monitor: N('File', 'file:src/monitor.ts', 'src/monitor.ts', { language: 'typescript', loc: 74 }),
    checkout: N('File', 'file:api/checkout.ts', 'api/checkout.ts', { language: 'typescript', loc: 39 }),
    pricingTest: N('File', 'file:tests/pricing.test.ts', 'tests/pricing.test.ts', { language: 'typescript' }),
    currencyTest: N('File', 'file:tests/currency.test.ts', 'tests/currency.test.ts', { language: 'typescript' }),
  };
  const rules = {
    coupons: N('BusinessRule', 'rule:unknown-coupons-ignored', 'Cupones desconocidos se ignoran', { statement: 'Un cupón desconocido se ignora con una advertencia y nunca rompe el checkout.' }),
    maxDiscount: N('BusinessRule', 'rule:max-discount-50', 'Descuento máximo 50 %', { statement: 'El descuento total nunca supera el 50 % del subtotal.' }),
    quantities: N('BusinessRule', 'rule:quantity-integer-1-99', 'Cantidades enteras 1–99', { statement: 'Las cantidades son enteros entre 1 y 99.' }),
    currencies: N('BusinessRule', 'rule:supported-currencies', 'Monedas soportadas COP y USD', { statement: 'Otras monedas ⇒ HTTP 400 con mensaje claro.' }),
  };
  const decisions = {
    vercel: N('Decision', 'decision:vercel-functions', 'Vercel Functions para la API', { date: '2026-09-02', rationale: 'Despliegue automático por merge a main.' }),
    vitest: N('Decision', 'decision:vitest', 'Vitest como framework de pruebas', { rationale: 'Rápido, TypeScript nativo.' }),
    monitoring: N('Decision', 'decision:monitoring-to-nexus', 'Errores de producción se reportan a NEXUS', { rationale: 'Detección autónoma de incidentes.' }),
  };
  const libs = {
    vitest: N('Library', 'library:vitest', 'vitest', { version: '3.x' }),
    ts: N('Library', 'library:typescript', 'typescript', { version: '5.9' }),
  };
  const agents = ['blue', 'red', 'yellow', 'green', 'violet'].map((id) =>
    N('Agent', `agent:${id}`, id.toUpperCase(), { role: { blue: 'Software Analyst', red: 'Software Engineer', yellow: 'QA Engineer', green: 'Knowledge Engineer', violet: 'Security Reviewer' }[id] }),
  );
  const user = N('User', 'user:juanccollazos', 'juanccollazos', { role: 'Tech lead' });
  const process = N('Process', 'process:autonomous-maintenance', 'Mantenimiento autónomo', { workflow: 'autonomous-maintenance' });
  const tests = {
    pricing: N('TestCase', 'testcase:tests/pricing.test.ts#totals', 'pricing › calcula totales', { file: 'tests/pricing.test.ts' }),
    currency: N('TestCase', 'testcase:tests/currency.test.ts#format-cop', 'currency › formatea COP', { file: 'tests/currency.test.ts' }),
  };

  const nodes = [company, project, app, repo, service, ...Object.values(comps), ...Object.values(files), ...Object.values(rules), ...Object.values(decisions), ...Object.values(libs), ...agents, user, process, ...Object.values(tests)];
  const E = (type: KGEdgeType, a: KGNode, b: KGNode) => kgEdge(type, a, b, ts, csId);
  const edges = [
    E('OWNS', company, project),
    E('HAS_APPLICATION', project, app),
    E('HAS_REPOSITORY', app, repo),
    E('EXPOSES', app, service),
    ...Object.values(comps).map((c) => E('CONTAINS', repo, c)),
    E('CONTAINS', comps.pricing, files.pricing),
    E('CONTAINS', comps.currency, files.currency),
    E('CONTAINS', comps.catalog, files.catalog),
    E('CONTAINS', comps.monitoring, files.monitor),
    E('CONTAINS', comps.endpoint, files.checkout),
    E('DEPENDS_ON', comps.endpoint, comps.pricing),
    E('DEPENDS_ON', comps.endpoint, comps.currency),
    E('DEPENDS_ON', comps.pricing, comps.catalog),
    E('DEPENDS_ON', comps.endpoint, comps.monitoring),
    E('DEPENDS_ON', comps.pricing, libs.ts),
    E('GOVERNS', rules.coupons, comps.pricing),
    E('GOVERNS', rules.maxDiscount, comps.pricing),
    E('GOVERNS', rules.quantities, comps.pricing),
    E('GOVERNS', rules.currencies, comps.currency),
    E('DECIDED_FOR', decisions.vercel, project),
    E('DECIDED_FOR', decisions.vitest, project),
    E('DECIDED_FOR', decisions.monitoring, comps.monitoring),
    E('TESTS', tests.pricing, files.pricing),
    E('TESTS', tests.currency, files.currency),
    E('CONTAINS', files.pricingTest, tests.pricing),
    E('CONTAINS', files.currencyTest, tests.currency),
    E('DEPENDS_ON', tests.pricing, libs.vitest),
    E('MAINTAINED_BY', comps.pricing, user),
    E('MAINTAINED_BY', comps.currency, user),
    E('OWNS', user, comps.endpoint),
    E('RELATES_TO', process, project),
    ...agents.map((a) => E('RELATES_TO', a, process)),
    E('MAINTAINED_BY', comps.pricing, agents[1]),
  ];
  return { nodes, edges };
}
