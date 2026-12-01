/**
 * Initial Company Brain content (INTEGRATION §10–§11): FunnelChat's demo project, the architecture of
 * nexus-demo-shop, business rules, decisions, agents and existing tests. NO incidents — history is built by GREEN.
 *
 * Applied only when the database is empty, through the Gatekeeper (author "seed", provenance.source "seed"),
 * as several themed change sets so the UI timeline shows how the initial knowledge was assembled.
 */
import type { BrainService, ChangeOp, ChangeSet, ChangeSetInput, KGEdgeType, KGNodeType, Principal, Provenance } from '@nexus/contracts';
import { refFromKey, typeForKey } from './keys.ts';

export const SEED_PRINCIPAL: Principal = { kind: 'system', id: 'seed', permissions: ['brain:read', 'brain:write'] };

const PROVENANCE: Provenance = {
  source: 'seed',
  evidence: ['docs/INTEGRATION.md#10-demo-app-contract', 'docs/INTEGRATION.md#11-brain-seed'],
  note: 'Contexto inicial de FunnelChat para la demo de mantenimiento autónomo',
};

const REPO = 'juanccollazos/nexus-demo-shop';

function node(key: string, label: string, properties: Record<string, unknown> = {}): ChangeOp {
  const type = typeForKey(key) as KGNodeType;
  if (!type) throw new Error(`seed: bad key ${key}`);
  return { op: 'upsert_node', type, key, label, properties };
}
function edge(type: KGEdgeType, from: string, to: string, properties: Record<string, unknown> = {}): ChangeOp {
  return { op: 'add_edge', type, from: refFromKey(from), to: refFromKey(to), properties };
}

// ---- 1. Organization ---------------------------------------------------------------------------
const organization: ChangeOp[] = [
  node('company:funnelchat', 'FunnelChat', {
    name: 'FunnelChat',
    description: 'Plataforma SaaS de automatización de marketing y ventas conversacionales por WhatsApp para LATAM.',
    industry: 'SaaS / MarTech',
    headquarters: 'Colombia',
    engineeringGoal: 'Pasar el desarrollo y el mantenimiento a workflows de agentes de IA coordinados por NEXUS.',
  }),
  node('project:nexus-demo', 'NEXUS Demo — mantenimiento autónomo', {
    description:
      'Demostración de mantenimiento autónomo: un error real en producción dispara análisis, corrección, QA, merge protegido, despliegue verificado y aprendizaje.',
    status: 'active',
    startedAt: '2026-11-25',
  }),
  node('user:juanccollazos', 'Juan Collazos', {
    login: 'juanccollazos',
    role: 'Tech Lead y dueño del repositorio de la demo',
    description: 'Aprueba políticas de agentes y es el responsable humano de nexus-demo-shop.',
  }),
  node('process:autonomous-maintenance', 'Mantenimiento autónomo de software', {
    description:
      'Incidente → análisis (BLUE) → corrección (RED) → QA (YELLOW, con retorno a BLUE si falla) → merge protegido → despliegue verificado → aprendizaje (GREEN).',
    workflow: 'autonomous-maintenance',
    steps: ['triage', 'similar_incidents', 'analyze', 'implement', 'qa', 'release', 'verify_deploy', 'learn'],
    sla: 'Incidente resuelto y verificado en producción sin intervención humana salvo la política de merge.',
  }),
  edge('OWNS', 'company:funnelchat', 'project:nexus-demo'),
  edge('OWNS', 'user:juanccollazos', 'project:nexus-demo', { role: 'tech-lead' }),
  edge('RELATES_TO', 'process:autonomous-maintenance', 'project:nexus-demo', { relation: 'applies_to' }),
];

// ---- 2. Architecture -----------------------------------------------------------------------------
const components: Array<{ name: string; file: string; description: string; criticality: string; functions: string[] }> = [
  {
    name: 'pricing',
    file: 'src/pricing.ts',
    description: 'Cálculo del carrito: parseo de cantidades, cupones de descuento, subtotal, descuento y total.',
    criticality: 'alta',
    functions: ['parseQuantity', 'applyCoupon', 'computeTotals'],
  },
  {
    name: 'currency',
    file: 'src/currency.ts',
    description: 'Monedas soportadas (tabla CURRENCIES) y formateo de montos para la respuesta del checkout.',
    criticality: 'alta',
    functions: ['formatMoney'],
  },
  {
    name: 'catalog',
    file: 'src/catalog.ts',
    description: 'Catálogo de productos: SKU, nombre y precio unitario.',
    criticality: 'media',
    functions: ['getProduct'],
  },
  {
    name: 'monitoring',
    file: 'src/monitor.ts',
    description: 'withMonitoring(handler): captura errores no controlados, arma un IncidentReport y lo envía a NEXUS.',
    criticality: 'media',
    functions: ['withMonitoring'],
  },
  {
    name: 'checkout-endpoint',
    file: 'api/checkout.ts',
    description: 'POST /api/checkout: recibe {items, couponCode?, currency?} y responde {subtotal, discount, total, currency, formatted, warnings[]}.',
    criticality: 'alta',
    functions: ['handler'],
  },
];

const extraFiles: Array<{ path: string; description: string; component?: string }> = [
  { path: 'api/version.ts', description: 'GET /api/version → {sha, ref, deployedAt, env}; usado para verificar despliegues.', component: 'monitoring' },
  { path: 'api/health.ts', description: 'GET /api/health → {ok:true}.', component: 'monitoring' },
  { path: 'public/index.html', description: 'UI estática en español de la tienda (carrito, cupón, moneda) y relay de incidentes desde el navegador.' },
  { path: 'tests/pricing.test.ts', description: 'Pruebas unitarias de pricing (Vitest).' },
  { path: 'tests/currency.test.ts', description: 'Pruebas unitarias de currency (Vitest).' },
  { path: 'tests/checkout.test.ts', description: 'Pruebas del endpoint de checkout (Vitest).' },
  { path: 'package.json', description: 'Scripts: npm test = vitest run; typecheck = tsc --noEmit.' },
];

const architecture: ChangeOp[] = [
  node('app:nexus-demo-shop', 'nexus-demo-shop', {
    name: 'nexus-demo-shop',
    description: 'Tienda de demostración (checkout) desplegada en Vercel, monitoreada y mantenida por NEXUS.',
    platform: 'Vercel',
    language: 'TypeScript',
    environment: 'production',
  }),
  node(`repo:${REPO}`, REPO, {
    name: REPO,
    url: `https://github.com/${REPO}`,
    defaultBranch: 'main',
    visibility: 'public',
    branchProtection: 'main: check requerido nexus/qa, enforce_admins, sin revisiones obligatorias',
    testCommand: 'npm test',
  }),
  node('service:checkout-api', 'checkout-api', {
    name: 'checkout-api',
    description: 'Vercel Functions del checkout de la tienda.',
    endpoints: ['POST /api/checkout', 'GET /api/version', 'GET /api/health'],
    runtime: 'Node.js 22 (Vercel Functions)',
  }),
  edge('HAS_APPLICATION', 'project:nexus-demo', 'app:nexus-demo-shop'),
  edge('HAS_REPOSITORY', 'app:nexus-demo-shop', `repo:${REPO}`),
  edge('EXPOSES', 'app:nexus-demo-shop', 'service:checkout-api'),
];
for (const c of components) {
  architecture.push(
    node(`component:${c.name}`, c.name, { name: c.name, path: c.file, description: c.description, criticality: c.criticality, functions: c.functions }),
    node(`file:${c.file}`, c.file, { path: c.file, language: 'typescript', description: c.description, exports: c.functions }),
  );
}
for (const f of extraFiles) {
  architecture.push(node(`file:${f.path}`, f.path, { path: f.path, language: f.path.endsWith('.ts') ? 'typescript' : f.path.split('.').pop(), description: f.description }));
}
for (const c of components) {
  architecture.push(edge('CONTAINS', `repo:${REPO}`, `component:${c.name}`), edge('CONTAINS', `component:${c.name}`, `file:${c.file}`));
}
for (const f of extraFiles) {
  architecture.push(f.component ? edge('CONTAINS', `component:${f.component}`, `file:${f.path}`) : edge('CONTAINS', `repo:${REPO}`, `file:${f.path}`));
}
architecture.push(
  edge('CONTAINS', 'service:checkout-api', 'component:checkout-endpoint'),
  edge('DEPENDS_ON', 'component:checkout-endpoint', 'component:pricing'),
  edge('DEPENDS_ON', 'component:checkout-endpoint', 'component:currency'),
  edge('DEPENDS_ON', 'component:checkout-endpoint', 'component:catalog'),
  edge('DEPENDS_ON', 'component:checkout-endpoint', 'component:monitoring'),
  edge('DEPENDS_ON', 'component:pricing', 'component:catalog'),
);

// ---- 3. Libraries & decisions ----------------------------------------------------------------------
const decisions: ChangeOp[] = [
  node('library:typescript', 'TypeScript', { name: 'typescript', version: '~5.9.3', purpose: 'Tipado estático (strict) de todo el código.' }),
  node('library:vitest', 'Vitest', { name: 'vitest', version: '^5.1.2', purpose: 'Framework de pruebas (npm test = vitest run).' }),
  node('decision:vercel-functions', 'Backend en Vercel Functions', {
    topic: 'runtime',
    status: 'accepted',
    rationale:
      'Despliegue automático en cada merge a main, cero servidores que operar, y /api/version expone el SHA desplegado para verificar que un fix llegó a producción.',
    decidedAt: '2026-11-25',
    decidedBy: 'juanccollazos',
  }),
  node('decision:vitest', 'Pruebas automatizadas con Vitest', {
    topic: 'testing',
    status: 'accepted',
    rationale: 'Rápido, nativo para TypeScript/ESM y sin configuración. npm test debe pasar en main antes de cualquier merge.',
    decidedAt: '2026-11-25',
    decidedBy: 'juanccollazos',
  }),
  node('decision:monitoring-to-nexus', 'Monitoreo propio que reporta a NEXUS', {
    topic: 'monitoring',
    status: 'accepted',
    rationale:
      'withMonitoring envía un IncidentReport a NEXUS (token de ingesta, timeout de 3 s) para disparar el mantenimiento autónomo sin depender de un APM externo; responde 500 con incidentId.',
    decidedAt: '2026-11-26',
    decidedBy: 'juanccollazos',
  }),
  node('decision:typescript-strict', 'TypeScript en modo estricto', {
    topic: 'language',
    status: 'accepted',
    rationale: 'strict:true en todo el repositorio: los errores de tipos se detectan antes del despliegue (npm run typecheck).',
    decidedAt: '2026-11-25',
    decidedBy: 'juanccollazos',
  }),
  edge('DECIDED_FOR', 'decision:vercel-functions', 'project:nexus-demo'),
  edge('DECIDED_FOR', 'decision:vercel-functions', 'component:checkout-endpoint'),
  edge('DECIDED_FOR', 'decision:vitest', 'project:nexus-demo'),
  edge('RELATES_TO', 'decision:vitest', 'library:vitest', { relation: 'adopts' }),
  edge('DECIDED_FOR', 'decision:monitoring-to-nexus', 'component:monitoring'),
  edge('DECIDED_FOR', 'decision:typescript-strict', 'project:nexus-demo'),
  edge('RELATES_TO', 'decision:typescript-strict', 'library:typescript', { relation: 'adopts' }),
  ...components.map((c) => edge('DEPENDS_ON', `component:${c.name}`, 'library:typescript')),
];

// ---- 4. Business rules (§10) -----------------------------------------------------------------------
const rules: Array<{ slug: string; label: string; statement: string; scope: string; governs: string[] }> = [
  {
    slug: 'unknown-coupon-ignored',
    label: 'Cupones desconocidos se ignoran',
    statement: 'Un cupón desconocido se ignora con una advertencia en warnings[] y nunca rompe el checkout.',
    scope: 'checkout',
    governs: ['component:pricing', 'component:checkout-endpoint'],
  },
  {
    slug: 'max-discount-50',
    label: 'Descuento máximo del 50 %',
    statement: 'El descuento aplicado a un carrito nunca supera el 50 % del subtotal.',
    scope: 'pricing',
    governs: ['component:pricing'],
  },
  {
    slug: 'quantity-integer-1-99',
    label: 'Cantidades enteras entre 1 y 99',
    statement: 'Las cantidades por ítem son números enteros entre 1 y 99.',
    scope: 'checkout',
    governs: ['component:pricing', 'component:checkout-endpoint'],
  },
  {
    slug: 'supported-currencies',
    label: 'Monedas soportadas: COP y USD',
    statement: 'Solo se soportan las monedas COP y USD; cualquier otra responde HTTP 400 con un mensaje claro.',
    scope: 'currency',
    governs: ['component:currency', 'component:checkout-endpoint'],
  },
  {
    slug: 'invalid-input-is-4xx',
    label: 'Entrada inválida nunca produce 500',
    statement: 'Una entrada inválida del cliente se responde con 4xx (o se ignora con advertencia); un 500 siempre indica un defecto del sistema.',
    scope: 'api',
    governs: ['component:checkout-endpoint'],
  },
  {
    slug: 'errors-reported-to-nexus',
    label: 'Todo error se reporta a NEXUS',
    statement: 'Todo error no controlado en una función se captura con withMonitoring y se reporta a NEXUS con request, stack y commitSha.',
    scope: 'observability',
    governs: ['component:monitoring', 'component:checkout-endpoint'],
  },
  {
    slug: 'regression-test-required',
    label: 'Toda corrección incluye prueba de regresión',
    statement: 'Cada corrección de un incidente incluye al menos una prueba de regresión que falla antes del fix y pasa después.',
    scope: 'quality',
    governs: ['component:pricing', 'component:currency', 'component:checkout-endpoint'],
  },
  {
    slug: 'merge-requires-qa',
    label: 'Merge a main solo con QA aprobado',
    statement: 'Solo se fusiona a main con el check nexus/qa en verde y una aprobación de QA ligada al SHA exacto del PR.',
    scope: 'delivery',
    governs: [`repo:${REPO}`],
  },
];
const businessRules: ChangeOp[] = [];
for (const r of rules) {
  businessRules.push(node(`rule:${r.slug}`, r.label, { statement: r.statement, scope: r.scope, owner: 'juanccollazos' }));
  for (const g of r.governs) businessRules.push(edge('GOVERNS', `rule:${r.slug}`, g));
}

// ---- 5. Agents ---------------------------------------------------------------------------------------
const agents: Array<{ id: string; role: string; color: string; responsibility: string; step: string }> = [
  { id: 'blue', role: 'Software Analyst', color: '#3B82F6', responsibility: 'Analiza incidentes, detecta recurrencias con el Company Brain y redacta el plan de corrección.', step: 'analyze' },
  { id: 'red', role: 'Software Engineer', color: '#EF4444', responsibility: 'Implementa el plan en una rama nexus/<runId>, abre el PR y fusiona solo con token del gate.', step: 'implement' },
  { id: 'yellow', role: 'Quality Assurance Engineer', color: '#EAB308', responsibility: 'Escribe pruebas de regresión, ejecuta la suite y aprueba el SHA exacto (nexus/qa).', step: 'qa' },
  { id: 'green', role: 'Knowledge Engineer', color: '#22C55E', responsibility: 'Registra incidentes, soluciones y patrones en el Company Brain mediante changesets.', step: 'learn' },
  { id: 'violet', role: 'Security Reviewer', color: '#8B5CF6', responsibility: 'Revisa la seguridad de los cambios propuestos antes del merge.', step: 'security_review' },
];
const team: ChangeOp[] = [];
for (const a of agents) {
  team.push(
    node(`agent:${a.id}`, a.id.toUpperCase(), { id: a.id, displayName: a.id.toUpperCase(), role: a.role, color: a.color, responsibility: a.responsibility }),
    edge('RELATES_TO', 'process:autonomous-maintenance', `agent:${a.id}`, { relation: 'participant', step: a.step }),
  );
}
for (const c of components) {
  team.push(
    edge('MAINTAINED_BY', `component:${c.name}`, 'agent:red', { responsibility: 'code' }),
    edge('MAINTAINED_BY', `component:${c.name}`, 'user:juanccollazos', { responsibility: 'owner' }),
  );
  if (c.name !== 'catalog') team.push(edge('OWNS', 'user:juanccollazos', `component:${c.name}`));
}

// ---- 6. Existing tests ---------------------------------------------------------------------------------
const testCases: Array<{ file: string; slug: string; name: string; component: string; target: string }> = [
  { file: 'tests/pricing.test.ts', slug: 'subtotal', name: 'calcula el subtotal del carrito', component: 'pricing', target: 'src/pricing.ts' },
  { file: 'tests/pricing.test.ts', slug: 'valid-coupon', name: 'aplica un cupón válido', component: 'pricing', target: 'src/pricing.ts' },
  { file: 'tests/pricing.test.ts', slug: 'max-discount', name: 'limita el descuento al 50 %', component: 'pricing', target: 'src/pricing.ts' },
  { file: 'tests/currency.test.ts', slug: 'format-cop', name: 'formatea montos en COP', component: 'currency', target: 'src/currency.ts' },
  { file: 'tests/currency.test.ts', slug: 'format-usd', name: 'formatea montos en USD', component: 'currency', target: 'src/currency.ts' },
  { file: 'tests/checkout.test.ts', slug: 'happy-path', name: 'checkout válido responde 200 con totales y formato', component: 'checkout-endpoint', target: 'api/checkout.ts' },
  { file: 'tests/checkout.test.ts', slug: 'usd-currency', name: 'checkout en USD devuelve el monto formateado en dólares', component: 'checkout-endpoint', target: 'api/checkout.ts' },
];
const tests: ChangeOp[] = [];
for (const t of testCases) {
  const key = `testcase:${t.file}#${t.slug}`;
  tests.push(
    node(key, t.name, { path: t.file, name: t.name, kind: 'unit' }),
    edge('TESTS', key, `component:${t.component}`),
    edge('TESTS', key, `file:${t.target}`),
    edge('RELATES_TO', key, `file:${t.file}`, { relation: 'defined_in' }),
    edge('MAINTAINED_BY', key, 'agent:yellow'),
  );
}

export const SEED_CHANGESETS: ChangeSetInput[] = [
  { summary: 'Seed: organización, proyecto y proceso de mantenimiento autónomo', ops: organization, provenance: PROVENANCE },
  { summary: 'Seed: arquitectura de nexus-demo-shop (aplicación, repositorio, servicio, componentes y archivos)', ops: architecture, provenance: PROVENANCE },
  { summary: 'Seed: librerías y decisiones de arquitectura', ops: decisions, provenance: PROVENANCE },
  { summary: 'Seed: reglas de negocio del checkout', ops: businessRules, provenance: PROVENANCE },
  { summary: 'Seed: equipo de agentes NEXUS y responsables', ops: team, provenance: PROVENANCE },
  { summary: 'Seed: casos de prueba existentes', ops: tests, provenance: PROVENANCE },
];

/** Applies the seed change sets. Throws if any is rejected. Caller decides whether the DB is empty. */
export async function seedBrain(brain: BrainService): Promise<ChangeSet[]> {
  const applied: ChangeSet[] = [];
  for (const input of SEED_CHANGESETS) {
    const res = await brain.proposeChangeSet(SEED_PRINCIPAL, input);
    if (!res.ok) throw new Error(`Seed change set rejected ("${input.summary}"): ${res.issues.map((i) => `${i.code} ${i.message}`).join('; ')}`);
    applied.push(res.changeset);
  }
  return applied;
}
