/**
 * ContextEngine — builds per-agent, scope-bounded context packets.
 *
 * seeds → BFS expansion (maxHops, edgeTypes) → keep scope.nodeTypes only → rank → cap maxNodes
 * → redact fields (scope.fields allow-lists + secret-looking keys) → similar incidents → history → digest.
 *
 * Invariant: a packet NEVER contains nodes (in `nodes`, `similarIncidents[*].node|solutions|patterns`, or the digest)
 * whose type is outside `scope.nodeTypes`.
 */
import {
  ContextScopeSchema,
  newId,
  nowIso,
  type ContextPacket,
  type ContextRequest,
  type ContextScope,
  type KGEdge,
  type KGNode,
  type KGNodeType,
  type SimilarIncident,
} from '@nexus/contracts';
import type { GraphReader } from './graph.ts';
import { typeForKey } from './keys.ts';
import { findSimilarIncidents } from './similar.ts';
import { truncate } from './text.ts';

const SECRET_KEYS = new Set(['token', 'mergetoken', 'secret', 'authorization']);
const MAX_VISITED = 2000;

export function redactProperties(type: KGNodeType, props: Record<string, unknown>, scope: ContextScope): { props: Record<string, unknown>; redacted: number } {
  const allow = scope.fields?.[type];
  let redacted = 0;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) {
    if (allow && !allow.includes(k)) {
      redacted++;
      continue;
    }
    out[k] = SECRET_KEYS.has(k.toLowerCase()) ? '•••' : v;
  }
  return { props: out, redacted };
}

export function buildContextPacket(r: GraphReader, req: ContextRequest): ContextPacket {
  const scope = ContextScopeSchema.parse(req.scope ?? {});
  const allowed = new Set<KGNodeType>(scope.nodeTypes);
  const edgeTypes = new Set(scope.edgeTypes);
  const seeds = req.seeds ?? {};
  const trace: string[] = [];
  const brainVersion = r.brainVersion();
  trace.push(
    `scope: types=[${scope.nodeTypes.join(', ')}] edges=${scope.edgeTypes.length ? scope.edgeTypes.join(',') : 'all'} maxHops=${scope.maxHops} maxNodes=${scope.maxNodes} history=${scope.includeHistory} similar=${scope.includeSimilarIncidents}`,
  );

  // ---- 1. resolve seeds -----------------------------------------------------------------------
  const seedPriority = new Map<string, number>(); // node id → priority (higher first)
  const missing: string[] = [];
  const addSeed = (n: KGNode | null, prio: number, label: string) => {
    if (!n || n.status === 'retracted' || (n.status === 'superseded' && !scope.includeHistory)) {
      missing.push(label);
      return;
    }
    seedPriority.set(n.id, Math.max(seedPriority.get(n.id) ?? 0, prio));
  };
  for (const id of seeds.nodeIds ?? []) addSeed(r.nodeById(id), 1000, id);
  for (const key of seeds.keys ?? []) addSeed(r.nodesByKey(key)[0] ?? null, 1000, key);
  for (const f of seeds.files ?? []) {
    const path = f.trim().replace(/^\.\//, '').replace(/^\/+/, '');
    addSeed(r.nodeByTypeKey('File', `file:${path}`), 1000, `file:${path}`);
  }
  for (const c of seeds.components ?? []) {
    const name = c.trim().replace(/^component:/, '');
    addSeed(r.nodeByTypeKey('Component', `component:${name}`), 1000, `component:${name}`);
  }
  if (seeds.signature) {
    const incs = r.incidentsBySignature(seeds.signature);
    incs.forEach((n) => addSeed(n, 950, `signature:${seeds.signature}`));
    if (!incs.length) trace.push(`seeds: signature ${seeds.signature} has no known incident (first occurrence)`);
  }
  if (seeds.text?.trim()) {
    const hits = r.fts(seeds.text, { limit: 5 });
    hits.forEach((h, i) => addSeed(r.nodeById(h.nodeId), 900 - i * 10, `text#${i}`));
    trace.push(`seeds: text "${truncate(seeds.text, 80)}" → ${hits.length} FTS hit(s)`);
  }
  const seedNodes = r.nodesByIds([...seedPriority.keys()]);
  // Only in-scope keys are named in the trace (the trace travels with the packet).
  const seedsInScope = seedNodes.filter((n) => allowed.has(n.type));
  // Requested-but-missing seeds are echoed only for in-scope types (no hints about out-of-scope knowledge).
  const notFound = missing.filter((m) => {
    if (m.startsWith('text#') || m.startsWith('signature:')) return false;
    const t = typeForKey(m);
    return t === null || allowed.has(t);
  });
  trace.push(
    `seeds: ${seedNodes.length} node(s) [${seedsInScope.map((n) => n.key).join(', ')}]${seedNodes.length > seedsInScope.length ? ` + ${seedNodes.length - seedsInScope.length} outside scope (used only for traversal)` : ''}${notFound.length ? `; not found: ${notFound.join(', ')}` : ''}`,
  );

  // ---- 2. BFS expansion -----------------------------------------------------------------------
  const dist = new Map<string, number>();
  const nodes = new Map<string, KGNode>();
  let frontier: string[] = [];
  for (const n of seedNodes) {
    dist.set(n.id, 0);
    nodes.set(n.id, n);
    frontier.push(n.id);
  }
  const traversable = (n: KGNode | null): n is KGNode => !!n && (n.status === 'active' || (scope.includeHistory && n.status === 'superseded'));
  for (let hop = 1; hop <= scope.maxHops && frontier.length && nodes.size < MAX_VISITED; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const e of r.edgesOf(id, { direction: 'both', activeOnly: true })) {
        if (edgeTypes.size && !edgeTypes.has(e.type)) continue;
        const other = e.from === id ? e.to : e.from;
        if (dist.has(other)) continue;
        const n = r.nodeById(other);
        if (!traversable(n)) continue;
        dist.set(other, hop);
        nodes.set(other, n);
        next.push(other);
        if (nodes.size >= MAX_VISITED) break;
      }
    }
    frontier = next;
  }
  trace.push(`expand: reached ${nodes.size} node(s) within ${scope.maxHops} hop(s)`);

  // ---- 3. scope filter --------------------------------------------------------------------------
  const excludedTypes = new Map<string, number>();
  const inScope: KGNode[] = [];
  for (const n of nodes.values()) {
    if (allowed.has(n.type)) inScope.push(n);
    else excludedTypes.set(n.type, (excludedTypes.get(n.type) ?? 0) + 1);
  }
  const excludedByScope = [...excludedTypes.values()].reduce((a, b) => a + b, 0);
  trace.push(
    `scope: kept ${inScope.length}, excluded ${excludedByScope}${excludedByScope ? ` (${[...excludedTypes].map(([t, c]) => `${t}×${c}`).join(', ')})` : ''}`,
  );

  // ---- 4. rank + cap ----------------------------------------------------------------------------
  const incidentsByRecency = inScope
    .filter((n) => n.type === 'Incident')
    .sort((a, b) => String(b.properties.occurredAt ?? b.validFrom).localeCompare(String(a.properties.occurredAt ?? a.validFrom)));
  const recency = new Map(incidentsByRecency.map((n, i) => [n.id, Math.max(0, 15 - i * 3)]));
  const score = (n: KGNode) => {
    const seed = seedPriority.get(n.id);
    if (seed !== undefined) return seed;
    let s = 100 - 20 * (dist.get(n.id) ?? 4);
    if (n.type === 'BusinessRule' || n.type === 'Decision') s += 25;
    if (n.type === 'Incident') s += 5 + (recency.get(n.id) ?? 0);
    if (n.type === 'Solution' || n.type === 'Pattern' || n.type === 'KnownIssue') s += 5;
    if (n.status !== 'active') s -= 30;
    return s;
  };
  const ranked = inScope.sort((a, b) => score(b) - score(a) || a.type.localeCompare(b.type) || a.key.localeCompare(b.key));
  const kept = ranked.slice(0, scope.maxNodes);
  if (ranked.length > kept.length) trace.push(`rank: capped to maxNodes=${scope.maxNodes} (dropped ${ranked.length - kept.length})`);
  else trace.push(`rank: ${kept.length} node(s) (seeds first, then distance; rules/decisions/recent incidents boosted)`);

  // ---- 5. redact --------------------------------------------------------------------------------
  let redactedFields = 0;
  const redact = (n: KGNode): KGNode => {
    const { props, redacted } = redactProperties(n.type, n.properties, scope);
    redactedFields += redacted;
    return { ...n, properties: props };
  };
  const outNodes = kept.map(redact);
  const keptIds = new Set(outNodes.map((n) => n.id));
  const edgeMap = new Map<string, KGEdge>();
  for (const id of keptIds) {
    for (const e of r.edgesOf(id, { direction: 'out', activeOnly: true })) {
      if (keptIds.has(e.to) && (!edgeTypes.size || edgeTypes.has(e.type))) edgeMap.set(e.id, e);
    }
  }
  const outEdges = [...edgeMap.values()];
  if (redactedFields) trace.push(`redact: ${redactedFields} field(s) removed by scope.fields allow-lists`);

  // ---- 6. similar incidents -----------------------------------------------------------------------
  let similar: SimilarIncident[] = [];
  if (scope.includeSimilarIncidents && allowed.has('Incident')) {
    const comps = new Set<string>((seeds.components ?? []).map((c) => c.replace(/^component:/, '')));
    for (const n of seedNodes) {
      if (n.type === 'Component') comps.add(n.key.replace(/^component:/, ''));
      if (n.type === 'File') {
        for (const e of r.edgesOf(n.id, { direction: 'in', activeOnly: true, types: ['CONTAINS'] })) {
          const c = r.nodeById(e.from);
          if (c?.type === 'Component') comps.add(c.key.replace(/^component:/, ''));
        }
      }
    }
    const hasQuery = !!seeds.signature || !!seeds.text?.trim() || comps.size > 0;
    if (hasQuery) {
      const excludeKeys = [...(seeds.keys ?? []).filter((k) => k.startsWith('incident:'))];
      const raw = findSimilarIncidents(r, { signature: seeds.signature, components: [...comps], text: seeds.text, excludeKeys, limit: 5 });
      similar = raw.map((s) => ({
        ...s,
        node: redact(s.node),
        solutions: s.solutions.filter((x) => allowed.has(x.type)).map(redact),
        patterns: s.patterns.filter((x) => allowed.has(x.type)).map(redact),
      }));
      trace.push(
        `similar: ${similar.length} incident(s)${similar.length ? ` [${similar.map((s) => `${s.node.key} ${s.score.toFixed(2)} ${s.reason}`).join('; ')}]` : ''}`,
      );
    } else trace.push('similar: skipped (no signature/text/components in seeds)');
  } else if (scope.includeSimilarIncidents) {
    trace.push('similar: skipped (Incident not in scope.nodeTypes)');
  }

  // ---- 7. history ---------------------------------------------------------------------------------
  const history: Array<{ node: KGNode; previous: KGNode[] }> = [];
  if (scope.includeHistory) {
    for (const n of kept) {
      if (n.version > 1) history.push({ node: n, previous: r.versions(n.id).filter((v) => v.version < n.version).map(redact) });
    }
    trace.push(`history: ${history.length} node(s) with previous versions (${history.reduce((a, h) => a + h.previous.length, 0)} version(s))`);
  }

  // ---- 8. digest ----------------------------------------------------------------------------------
  const digest = renderDigest({ req, scope, brainVersion, nodes: outNodes, edges: outEdges, similar, history });
  const approxTokens = Math.ceil(digest.length / 4);
  trace.push(`digest: ${digest.length} chars ≈ ${approxTokens} tokens`);

  return {
    id: newId('ctx'),
    agentId: req.agentId,
    runId: req.runId,
    nodeId: req.nodeId,
    iteration: req.iteration,
    skill: req.skill,
    scope,
    seeds,
    brainVersion,
    nodes: outNodes,
    edges: outEdges,
    similarIncidents: similar,
    digest,
    trace,
    stats: { nodes: outNodes.length, edges: outEdges.length, similarIncidents: similar.length, approxTokens, excludedByScope },
    createdAt: nowIso(),
  };
}

// ---- digest rendering ---------------------------------------------------------------------------

interface DigestInput {
  req: ContextRequest;
  scope: ContextScope;
  brainVersion: number;
  nodes: KGNode[];
  edges: KGEdge[];
  similar: SimilarIncident[];
  history: Array<{ node: KGNode; previous: KGNode[] }>;
}

const str = (v: unknown, max = 220): string => {
  if (v == null) return '';
  if (Array.isArray(v)) return truncate(v.map((x) => String(x)).join(', '), max);
  if (typeof v === 'object') return truncate(JSON.stringify(v), max);
  return truncate(String(v), max);
};

function renderDigest(d: DigestInput): string {
  const byId = new Map(d.nodes.map((n) => [n.id, n]));
  const out = (id: string, type: string) => d.edges.filter((e) => e.from === id && e.type === type).map((e) => byId.get(e.to)).filter(Boolean) as KGNode[];
  const inc = (id: string, type: string) => d.edges.filter((e) => e.to === id && e.type === type).map((e) => byId.get(e.from)).filter(Boolean) as KGNode[];
  const of = (...types: KGNodeType[]) => d.nodes.filter((n) => types.includes(n.type));
  const names = (ns: KGNode[]) => ns.map((n) => n.label).join(', ');

  const lines: string[] = [];
  lines.push(`## Company Brain · contexto para ${d.req.agentId} (${d.req.skill})`);
  lines.push(`Versión del Brain v${d.brainVersion} · ${d.nodes.length} nodos · tipos permitidos: ${d.scope.nodeTypes.join(', ')}`);

  // Componentes y archivos
  const arch: string[] = [];
  for (const n of of('Company', 'Project', 'Application', 'Repository', 'Service')) {
    const p = n.properties;
    arch.push(`- ${n.type} **${n.label}** (\`${n.key}\`)${p.description ? ` — ${str(p.description, 160)}` : ''}${p.url ? ` · ${str(p.url)}` : ''}`);
  }
  for (const n of of('Component')) {
    const files = out(n.id, 'CONTAINS').filter((x) => x.type === 'File');
    const deps = out(n.id, 'DEPENDS_ON');
    const p = n.properties;
    arch.push(
      `- Componente **${n.label}** (\`${n.key}\`)${p.description ? ` — ${str(p.description, 160)}` : ''}${files.length ? ` · archivos: ${files.map((f) => `\`${f.properties.path ?? f.label}\``).join(', ')}` : ''}${deps.length ? ` · depende de: ${names(deps)}` : ''}${p.criticality ? ` · criticidad: ${str(p.criticality)}` : ''}`,
    );
  }
  for (const n of of('File')) {
    const p = n.properties;
    arch.push(`- Archivo \`${str(p.path ?? n.label)}\`${p.description ? ` — ${str(p.description, 140)}` : ''}${p.exports ? ` · exports: ${str(p.exports, 120)}` : ''}`);
  }
  for (const n of of('Library')) arch.push(`- Librería **${n.label}**${n.properties.version ? ` ${str(n.properties.version)}` : ''}${n.properties.purpose ? ` — ${str(n.properties.purpose, 120)}` : ''}`);
  if (arch.length) lines.push('', '### Componentes y archivos', ...arch);

  // Reglas de negocio
  const rules = of('BusinessRule');
  if (rules.length) {
    lines.push('', '### Reglas de negocio');
    for (const n of rules) {
      const gov = out(n.id, 'GOVERNS');
      lines.push(
        `- **${n.label}** (\`${n.key}\`${n.status !== 'active' ? `, ${n.status}` : ''}): ${str(n.properties.statement ?? '', 300)}${n.properties.scope ? ` _[ámbito: ${str(n.properties.scope)}]_` : ''}${gov.length ? ` · aplica a: ${names(gov)}` : ''}`,
      );
    }
  }

  // Decisiones
  const decisions = of('Decision');
  if (decisions.length) {
    lines.push('', '### Decisiones');
    for (const n of decisions) {
      const p = n.properties;
      lines.push(
        `- **${n.label}** (\`${n.key}\`)${p.topic ? ` [${str(p.topic)}${p.status ? ` · ${str(p.status)}` : ''}]` : ''}${p.rationale ? ` — ${str(p.rationale, 260)}` : ''}`,
      );
    }
  }

  // Incidentes similares y soluciones
  const incLines: string[] = [];
  const seenInc = new Set<string>();
  const renderIncident = (n: KGNode, extra: string, solutions: KGNode[], patterns: KGNode[]) => {
    seenInc.add(n.id);
    const p = n.properties;
    incLines.push(
      `- **${str(p.title ?? n.label, 140)}** (\`${n.key}\`)${extra}${p.status ? ` · estado: ${str(p.status)}` : ''}${p.severity ? ` · severidad: ${str(p.severity)}` : ''}${p.occurredAt ? ` · ${str(p.occurredAt)}` : ''}`,
    );
    if (p.errorName || p.errorMessage) incLines.push(`  - Error: ${str(p.errorName ?? '')}${p.errorMessage ? `: ${str(p.errorMessage, 200)}` : ''}`);
    if (p.signature) incLines.push(`  - Firma: \`${str(p.signature)}\`${p.signatureText ? ` (${str(p.signatureText, 160)})` : ''}`);
    if (p.components) incLines.push(`  - Componentes: ${str(p.components)}`);
    if (p.rootCause) incLines.push(`  - Causa raíz: ${str(p.rootCause, 300)}`);
    if (p.iterations !== undefined) incLines.push(`  - Iteraciones hasta resolverlo: ${str(p.iterations)}`);
    for (const s of solutions) {
      const sp = s.properties;
      incLines.push(
        `  - Solución \`${s.key}\`${sp.strategy ? ` (${str(sp.strategy)})` : ''}: ${str(sp.summary ?? s.label, 280)}${sp.files ? ` · archivos: ${str(sp.files, 160)}` : ''}${sp.prUrl ? ` · PR: ${str(sp.prUrl)}` : ''}${sp.mergeSha ? ` · merge ${str(sp.mergeSha).slice(0, 12)}` : ''}`,
      );
    }
    for (const pt of patterns) incLines.push(`  - Patrón: **${str(pt.properties.name ?? pt.label)}** — ${str(pt.properties.description ?? '', 200)}`);
    if (p.prUrl && !solutions.length) incLines.push(`  - PR: ${str(p.prUrl)}`);
  };
  for (const s of d.similar) renderIncident(s.node, ` — similitud ${s.score.toFixed(2)} (${s.reason})`, s.solutions, s.patterns);
  for (const n of of('Incident')) {
    if (seenInc.has(n.id)) continue;
    renderIncident(
      n,
      '',
      out(n.id, 'RESOLVED_BY'),
      [...out(n.id, 'INSTANCE_OF'), ...out(n.id, 'CAUSED_BY')],
    );
  }
  if (incLines.length) {
    const recurring = d.similar.length > 0;
    lines.push('', '### Incidentes similares y soluciones');
    if (recurring) lines.push(`> ⚠️ Recurrencia: ${d.similar.length} incidente(s) previo(s) relacionado(s). Considera una solución estructural.`);
    lines.push(...incLines);
  }
  const loneSolutions = of('Solution').filter((s) => inc(s.id, 'RESOLVED_BY').length === 0 && !d.similar.some((x) => x.solutions.some((y) => y.id === s.id)));
  if (loneSolutions.length) {
    if (!incLines.length) lines.push('', '### Incidentes similares y soluciones');
    for (const s of loneSolutions) lines.push(`- Solución \`${s.key}\`${s.properties.strategy ? ` (${str(s.properties.strategy)})` : ''}: ${str(s.properties.summary ?? s.label, 240)}`);
  }

  // Patrones
  const patterns = of('Pattern', 'KnownIssue');
  if (patterns.length) {
    lines.push('', '### Patrones');
    for (const n of patterns) {
      const p = n.properties;
      lines.push(`- **${str(p.name ?? n.label)}** (\`${n.key}\`)${p.description ? ` — ${str(p.description, 240)}` : ''}${p.occurrences !== undefined ? ` · ocurrencias: ${str(p.occurrences)}` : ''}`);
    }
  }

  // Pruebas
  const tests = of('TestCase');
  if (tests.length) {
    lines.push('', '### Pruebas');
    for (const n of tests) lines.push(`- \`${str(n.properties.path ?? '')}\` › ${str(n.properties.name ?? n.label, 160)}${n.properties.kind ? ` _(${str(n.properties.kind)})_` : ''}`);
  }

  // Despliegues / otros
  const deployments = of('Deployment');
  if (deployments.length) {
    lines.push('', '### Despliegues');
    for (const n of deployments) lines.push(`- \`${str(n.properties.sha ?? n.key).slice(0, 12)}\`${n.properties.url ? ` · ${str(n.properties.url)}` : ''}${n.properties.verifiedAt ? ` · verificado ${str(n.properties.verifiedAt)}` : ''}`);
  }
  const others = of('Agent', 'User', 'Process');
  if (others.length) {
    lines.push('', '### Personas, agentes y procesos');
    for (const n of others) {
      const p = n.properties;
      lines.push(`- ${n.type} **${n.label}** (\`${n.key}\`)${p.role ? ` — ${str(p.role)}` : ''}${p.description ? ` — ${str(p.description, 160)}` : ''}`);
    }
  }

  // Historial
  if (d.history.length) {
    lines.push('', '### Historial de versiones');
    for (const h of d.history.slice(0, 15)) {
      lines.push(`- \`${h.node.key}\` v${h.node.version} (actual) ← ${h.previous.map((v) => `v${v.version} ${v.validFrom.slice(0, 19)}`).join(', ')}`);
    }
  }
  const superseded = d.nodes.filter((n) => n.status === 'superseded');
  if (superseded.length) {
    if (!d.history.length) lines.push('', '### Historial de versiones');
    for (const n of superseded) {
      const by = inc(n.id, 'SUPERSEDES');
      lines.push(`- \`${n.key}\` reemplazado${by.length ? ` por ${by.map((b) => `\`${b.key}\``).join(', ')}` : ''}`);
    }
  }

  return lines.join('\n');
}
