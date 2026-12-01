/**
 * GREEN — deterministic Brain change-set builder (pure functions, no I/O).
 *
 * The core facts of a maintenance run (incident, solution, files, tests, deployment, recurrence) are taken
 * verbatim from the RunRecord; the LLM only *enriches* them (root cause wording, pattern, lessons, decision).
 *
 * Gatekeeper rules this builder respects (packages/brain):
 *  - updating an existing node requires baseVersion (identical upserts are no-ops);
 *  - a resolved Incident must have RESOLVED_BY → Solution;
 *  - at most one active Decision per topic (otherwise supersede_node the old one);
 *  - edges to unknown nodes ⇒ UNKNOWN_REF; duplicate edges are skipped silently.
 */
import {
  ChangeSetInputSchema,
  type ChangeOp,
  type ChangeSetInput,
  type ChangeSetValidationIssue,
  type KGNodeType,
  type RunRecord,
} from '@nexus/contracts';

// ------------------------------------------------------------------------------------------ types
export interface KnownNode {
  id: string;
  type: KGNodeType;
  key: string;
  version: number;
  label: string;
  status: string;
  properties: Record<string, unknown>;
}
/** Brain nodes known to GREEN, keyed by node key. */
export type KnownNodes = Map<string, KnownNode>;

type RecordTask = RunRecord['tasks'][number];

export interface TaskSnapshot {
  nodeId: string;
  agentId: string | null;
  iteration: number;
  attempt: number;
  endedAt: string | null;
  output: Record<string, unknown>;
}

export interface Enrichment {
  rootCause?: string | null;
  solutionSummary?: string | null;
  pattern?: { reuseKey: string | null; slug: string; name: string; description: string } | null;
  lessons?: string[];
  decision?: { slug: string; topic: string; rationale: string } | null;
}

export interface IncidentInput {
  incidentId?: string;
  incidentKey?: string;
  title?: string;
  signature?: string;
  signatureText?: string;
  components?: string[];
  files?: string[];
  error?: { name?: string; message?: string };
  severity?: string;
  occurredAt?: string;
  [k: string]: unknown;
}

/** A similar past incident and the patterns it is an instance of (similar_incidents output / context packet). */
export interface SimilarLink {
  key: string;
  score: number;
  patternKeys: string[];
}
/** incident key → similar-incident link. */
export type IncidentPatternLinks = Map<string, SimilarLink>;
/** Minimum similarity for a non-related similar incident to donate its pattern. */
export const REUSE_MIN_SCORE = 0.6;

export interface RunFacts {
  runId: string;
  outcome: 'resolved' | 'unresolved';
  incidentId: string;
  incidentKey: string;
  title: string;
  signature: string | null;
  signatureText: string | null;
  errorName: string | null;
  errorMessage: string | null;
  severity: string | null;
  occurredAt: string | null;
  components: string[];
  files: string[];
  iterations: number;
  plan: {
    title: string | null;
    rootCause: string | null;
    strategy: 'patch' | 'structural' | null;
    relatedIncidentKeys: string[];
    pattern: string | null;
    steps: string[];
  } | null;
  implement: { prUrl: string | null; prNumber: number | null; headSha: string | null; changedFiles: string[]; repo: string | null } | null;
  qa: { verdict: string | null; testsAdded: Array<{ path: string; cases: string[] }>; summary: unknown } | null;
  merge: { mergeSha: string | null; merged: boolean } | null;
  deploy: { verified: boolean; sha: string | null; url: string | null; verifiedAt: string | null } | null;
  messageIds: string[];
  /** Similar incidents found by the workflow (similar_incidents node) with their patterns. */
  similar: SimilarLink[];
}

export interface BuildResult {
  input: ChangeSetInput;
  incidentKey: string;
  solutionKey: string | null;
  patternKey: string | null;
  decisionKey: string | null;
  /** Keys of upserts whose only purpose is to make sure a referenced node exists (safe to drop if it does). */
  ensureKeys: string[];
  /** Existing Pattern keys whose `occurrences` this change set increments (recomputed on VERSION_CONFLICT). */
  occurrenceKeys: string[];
  lessons: string[];
}

// ------------------------------------------------------------------------------------------ helpers
export const slugify = (s: string, max = 48) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '') || 'item';

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
const strArr = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const uniq = <T>(a: T[]) => [...new Set(a)];
const normPath = (p: string) => p.trim().replace(/^\.\//, '').replace(/^\/+/, '');
export const typeOfKey = (key: string): KGNodeType | null => {
  const prefix = key.split(':')[0];
  const map: Record<string, KGNodeType> = {
    company: 'Company',
    project: 'Project',
    app: 'Application',
    repo: 'Repository',
    service: 'Service',
    component: 'Component',
    file: 'File',
    agent: 'Agent',
    user: 'User',
    process: 'Process',
    rule: 'BusinessRule',
    decision: 'Decision',
    incident: 'Incident',
    knownissue: 'KnownIssue',
    solution: 'Solution',
    pattern: 'Pattern',
    testcase: 'TestCase',
    deployment: 'Deployment',
    library: 'Library',
  };
  return prefix ? (map[prefix] ?? null) : null;
};

/** record.tasks + all children, recursively. */
export function flattenTasks(record: RunRecord): RecordTask[] {
  const out: RecordTask[] = [...(record.tasks ?? [])];
  for (const c of record.children ?? []) out.push(...flattenTasks(c));
  return out;
}

const baseNodeId = (nodeId: string) => nodeId.split('/').pop() ?? nodeId;

/** Latest completed attempt per (base) node id: highest iteration, then attempt, then endedAt. */
export function latestCompleted(record: RunRecord): Map<string, TaskSnapshot> {
  const best = new Map<string, TaskSnapshot>();
  for (const t of flattenTasks(record)) {
    if (t.status !== 'completed') continue;
    const id = baseNodeId(t.nodeId);
    const snap: TaskSnapshot = {
      nodeId: t.nodeId,
      agentId: t.agentId,
      iteration: t.iteration ?? 1,
      attempt: t.attempt ?? 1,
      endedAt: t.endedAt ?? null,
      output: obj(t.output),
    };
    const cur = best.get(id);
    if (
      !cur ||
      snap.iteration > cur.iteration ||
      (snap.iteration === cur.iteration && snap.attempt > cur.attempt) ||
      (snap.iteration === cur.iteration && snap.attempt === cur.attempt && (snap.endedAt ?? '') > (cur.endedAt ?? ''))
    )
      best.set(id, snap);
  }
  return best;
}

/** Normalised facts of a run (RunRecord first, workflow input as fallback). */
export function extractFacts(
  record: RunRecord | null,
  input: { runId: string; incident?: IncidentInput | null; outcome?: string | null },
): RunFacts {
  const latest = record ? latestCompleted(record) : new Map<string, TaskSnapshot>();
  const triage = latest.get('triage')?.output ?? {};
  const inc = { ...obj(input.incident), ...triage } as IncidentInput & Record<string, unknown>;
  const incidentId = str(inc.incidentId) ?? str(input.incident?.incidentId) ?? str(String(inc.incidentKey ?? '').replace(/^incident:/, '')) ?? '';
  const err = obj(inc.error);

  const planOut = obj(latest.get('analyze')?.output.plan);
  const recurrence = obj(planOut.recurrence);
  const plan = Object.keys(planOut).length
    ? {
        title: str(planOut.title),
        rootCause: str(planOut.rootCause),
        strategy: planOut.strategy === 'structural' ? ('structural' as const) : planOut.strategy === 'patch' ? ('patch' as const) : null,
        relatedIncidentKeys: strArr(recurrence.relatedIncidentKeys),
        pattern: str(recurrence.pattern),
        steps: strArr(planOut.steps),
      }
    : null;

  const impl = latest.get('implement')?.output;
  const implement = impl
    ? {
        prUrl: str(impl.prUrl),
        prNumber: typeof impl.prNumber === 'number' ? impl.prNumber : null,
        headSha: str(impl.headSha),
        changedFiles: strArr(impl.changedFiles).map(normPath),
        repo: str(impl.repo),
      }
    : null;

  const qaOut = latest.get('qa')?.output;
  const qa = qaOut
    ? {
        verdict: str(qaOut.verdict),
        testsAdded: (Array.isArray(qaOut.testsAdded) ? qaOut.testsAdded : [])
          .map((t) => obj(t))
          .filter((t) => str(t.path))
          .map((t) => ({ path: normPath(String(t.path)), cases: strArr(t.cases) })),
        summary: qaOut.summary ?? null,
      }
    : null;

  const mergeOut = latest.get('merge')?.output;
  const merge = mergeOut ? { mergeSha: str(mergeOut.mergeSha), merged: mergeOut.merged === true } : null;

  const verifyTask = latest.get('verify_deploy');
  const deploy = verifyTask
    ? {
        verified: verifyTask.output.verified === true,
        sha: str(verifyTask.output.deployedSha) ?? merge?.mergeSha ?? null,
        url: str(verifyTask.output.url),
        verifiedAt: verifyTask.endedAt ?? null,
      }
    : null;

  const analyzeIterations = record ? flattenTasks(record).filter((t) => baseNodeId(t.nodeId) === 'analyze').map((t) => t.iteration ?? 1) : [];
  const iterations = Math.max(1, record?.run?.iteration ?? 1, ...analyzeIterations);

  const wantedTypes = new Set(['plan', 'changes', 'qa.report', 'qa.approval', 'merge.authorization', 'merge.result', 'deploy.result']);
  const messageIds = uniq((record?.messages ?? []).filter((m) => wantedTypes.has(m.type)).map((m) => m.id)).slice(0, 12);

  const outcome: 'resolved' | 'unresolved' = input.outcome === 'resolved' ? 'resolved' : 'unresolved';

  const similarOut = latest.get('similar_incidents')?.output;
  const similar: SimilarLink[] = (Array.isArray(similarOut?.matches) ? (similarOut.matches as unknown[]) : [])
    .map((m) => obj(m))
    .filter((m) => str(m.key))
    .map((m) => ({
      key: String(m.key),
      score: typeof m.score === 'number' && Number.isFinite(m.score) ? m.score : 0,
      patternKeys: uniq((Array.isArray(m.patterns) ? m.patterns : []).map((x) => str(obj(x).key)).filter((k): k is string => !!k && k.startsWith('pattern:'))),
    }));

  return {
    runId: input.runId,
    outcome,
    incidentId,
    incidentKey: str(inc.incidentKey) ?? `incident:${incidentId}`,
    title: str(inc.title) ?? (str(err.message) ? `${str(err.name) ?? 'Error'}: ${str(err.message)}` : `Incidente ${incidentId}`),
    signature: str(inc.signature),
    signatureText: str(inc.signatureText),
    errorName: str(err.name),
    errorMessage: str(err.message),
    severity: str(inc.severity),
    occurredAt: str(inc.occurredAt),
    components: uniq(strArr(inc.components).map((c) => c.replace(/^component:/, ''))),
    files: uniq(strArr(inc.files).map(normPath)),
    iterations,
    plan,
    implement,
    qa,
    merge,
    deploy,
    messageIds,
    similar,
  };
}

// ------------------------------------------------------------------------------------------ builder
const ref = (type: KGNodeType, key: string) => ({ type, key });

/** Pattern candidates GREEN may reuse (from known nodes). */
export function patternCandidates(known: KnownNodes): KnownNode[] {
  return [...known.values()].filter((n) => n.type === 'Pattern' && n.status === 'active');
}

/** Links from the run facts (similar_incidents node output). */
export function similarLinks(facts: Pick<RunFacts, 'similar'>): IncidentPatternLinks {
  const links: IncidentPatternLinks = new Map();
  for (const s of facts.similar ?? []) mergeLink(links, s);
  return links;
}

export function mergeLink(links: IncidentPatternLinks, s: SimilarLink) {
  const cur = links.get(s.key);
  links.set(s.key, cur ? { key: s.key, score: Math.max(cur.score, s.score), patternKeys: uniq([...cur.patternKeys, ...s.patternKeys]) } : { ...s, patternKeys: uniq(s.patternKeys) });
}

/** Incidents whose patterns may be reused: BLUE's related incidents first, then similar ones with score ≥ 0.6 (best first). */
export function reuseSourceIncidents(facts: Pick<RunFacts, 'plan' | 'incidentKey'>, links: IncidentPatternLinks): string[] {
  const related = (facts.plan?.relatedIncidentKeys ?? []).filter((k) => k !== facts.incidentKey);
  const similar = [...links.values()]
    .filter((l) => l.score >= REUSE_MIN_SCORE && l.key !== facts.incidentKey)
    .sort((a, b) => b.score - a.score)
    .map((l) => l.key);
  return uniq([...related, ...similar]);
}

/**
 * Deterministic pattern reuse: the first active Pattern (known to the Brain) that a related incident — or a similar
 * incident with score ≥ 0.6 — is an instance of. The new incident is linked to it whatever the LLM proposes.
 */
export function existingPatternFor(facts: Pick<RunFacts, 'plan' | 'incidentKey'>, known: KnownNodes, links: IncidentPatternLinks): KnownNode | undefined {
  for (const inc of reuseSourceIncidents(facts, links)) {
    for (const pk of links.get(inc)?.patternKeys ?? []) {
      const n = known.get(pk);
      if (n && n.type === 'Pattern' && n.status === 'active') return n;
    }
  }
  return undefined;
}

/**
 * Builds the change set. `known` = Brain nodes found by key; `lookupComplete` = the key lookup succeeded, so a
 * missing key really means "does not exist" (otherwise edges to unverified nodes are included optimistically and
 * the repair step drops them if the Gatekeeper reports UNKNOWN_REF).
 */
export function buildChangeSet(
  facts: RunFacts,
  known: KnownNodes,
  enrichment: Enrichment | null = null,
  lookupComplete = true,
  links: IncidentPatternLinks = similarLinks(facts),
): BuildResult {
  const ops: ChangeOp[] = [];
  const ensureKeys: string[] = [];
  const occurrenceKeys: string[] = [];
  const createdKeys = new Set<string>();
  const exists = (key: string) => known.has(key) || createdKeys.has(key);

  const upsert = (type: KGNodeType, key: string, label: string, properties: Record<string, unknown>, opts: { ensure?: boolean } = {}) => {
    const k = known.get(key);
    if (opts.ensure) {
      if (k || createdKeys.has(key)) return; // reference only
      ensureKeys.push(key);
    }
    const clean = Object.fromEntries(Object.entries(properties).filter(([, v]) => v !== undefined));
    ops.push({ op: 'upsert_node', type, key, label: label.slice(0, 200) || key, properties: clean, ...(k ? { baseVersion: k.version } : {}) });
    createdKeys.add(key);
  };
  const edge = (type: Extract<ChangeOp, { op: 'add_edge' }>['type'], from: { type: KGNodeType; key: string }, to: { type: KGNodeType; key: string }, properties: Record<string, unknown> = {}) => {
    if (from.key === to.key) return;
    ops.push({ op: 'add_edge', type, from, to, properties });
  };

  const incidentKey = facts.incidentKey;
  const incRef = ref('Incident', incidentKey);
  const pr = facts.implement?.prUrl ?? null;
  const mergeSha = facts.merge?.mergeSha ?? null;
  const solutionKey = pr ? `solution:${facts.runId}` : null;
  const resolved = facts.outcome === 'resolved' && !!solutionKey;
  const strategy = facts.plan?.strategy ?? null;
  const rootCause = str(enrichment?.rootCause) ?? facts.plan?.rootCause ?? null;
  const lessons = (enrichment?.lessons ?? []).filter((l) => typeof l === 'string' && l.trim()).slice(0, 8);
  if (!lessons.length) lessons.push(...defaultLessons(facts));

  // --- Incident
  const existingIncident = known.get(incidentKey);
  upsert('Incident', incidentKey, facts.title, {
    title: facts.title,
    signature: facts.signature,
    signatureText: facts.signatureText,
    errorName: facts.errorName,
    errorMessage: facts.errorMessage,
    severity: facts.severity,
    occurredAt: facts.occurredAt,
    status: resolved ? 'resolved' : 'unresolved',
    runId: facts.runId,
    rootCause,
    prUrl: pr,
    mergeSha,
    iterations: facts.iterations,
    components: facts.components,
    lessons,
  });

  // --- Components / Files affected
  for (const c of facts.components) {
    const key = `component:${c}`;
    upsert('Component', key, c, { name: c }, { ensure: true });
    edge('AFFECTS', incRef, ref('Component', key));
  }
  for (const f of facts.files) {
    const key = `file:${f}`;
    upsert('File', key, f, { path: f }, { ensure: true });
    edge('AFFECTS', incRef, ref('File', key));
  }

  // --- Solution
  if (solutionKey) {
    const solRef = ref('Solution', solutionKey);
    const files = facts.implement?.changedFiles ?? [];
    const summary =
      str(enrichment?.solutionSummary) ??
      [facts.plan?.title, ...(facts.plan?.steps ?? []).slice(0, 4)].filter(Boolean).join(' · ') ??
      `Solución del run ${facts.runId}`;
    upsert('Solution', solutionKey, facts.plan?.title ?? `Solución ${facts.runId}`, {
      summary: summary || `Solución del run ${facts.runId}`,
      strategy,
      prUrl: pr,
      mergeSha,
      files,
      runId: facts.runId,
    });
    if (resolved) edge('RESOLVED_BY', incRef, solRef);
    for (const f of files) {
      const key = `file:${f}`;
      upsert('File', key, f, { path: f }, { ensure: true });
      edge('MODIFIES', solRef, ref('File', key));
    }
    upsert('Agent', 'agent:red', 'RED', {}, { ensure: true });
    edge('PRODUCED_BY', solRef, ref('Agent', 'agent:red'));

    // --- TestCases
    for (const t of facts.qa?.testsAdded ?? []) {
      for (const c of t.cases.slice(0, 20)) {
        const key = `testcase:${t.path}#${slugify(c)}`;
        if (!known.has(key)) upsert('TestCase', key, c, { path: t.path, name: c, kind: 'regression' });
        edge('VALIDATED_BY', solRef, ref('TestCase', key));
        for (const comp of facts.components) edge('TESTS', ref('TestCase', key), ref('Component', `component:${comp}`));
      }
    }

    // --- Deployment
    if (facts.deploy?.verified && (facts.deploy.sha ?? mergeSha)) {
      const sha = (facts.deploy.sha ?? mergeSha)!;
      const key = `deployment:${sha}`;
      if (!known.has(key))
        upsert('Deployment', key, `Deploy ${sha.slice(0, 7)}`, { sha, url: facts.deploy.url, verifiedAt: facts.deploy.verifiedAt ?? new Date().toISOString() });
      edge('DEPLOYED_AS', solRef, ref('Deployment', key));
    }
  }

  // --- Recurrence (only to incidents that exist, or optimistically when the lookup failed)
  for (const k of uniq(facts.plan?.relatedIncidentKeys ?? [])) {
    if (!k.startsWith('incident:') || k === incidentKey) continue;
    if (!exists(k) && lookupComplete) continue;
    edge('RECURRENCE_OF', incRef, ref('Incident', k));
  }

  // --- Pattern
  let patternKey: string | null = null;
  const candidates = patternCandidates(known);
  const p = enrichment?.pattern ?? null;
  // Count a new occurrence only the first time this incident is recorded (idempotent re-runs).
  const countOccurrence = (n: KnownNode) => {
    if (existingIncident || occurrenceKeys.includes(n.key)) return;
    upsert('Pattern', n.key, n.label, { ...pick(n.properties, ['name', 'description']), occurrences: nextOccurrences(n.properties) });
    occurrenceKeys.push(n.key);
  };
  let reuse: KnownNode | undefined = p?.reuseKey ? candidates.find((c) => c.key === p.reuseKey) : undefined;
  if (!reuse && p) reuse = known.get(`pattern:${slugify(p.slug || p.name)}`);
  if (!reuse && !p && facts.plan?.pattern) reuse = known.get(`pattern:${slugify(facts.plan.pattern)}`);
  if (reuse && (reuse.type !== 'Pattern' || reuse.status !== 'active')) reuse = undefined;
  const existingPattern = existingPatternFor(facts, known, links);
  if (existingPattern) {
    // Deterministic: the related/similar incidents' pattern is THE pattern of this incident.
    patternKey = existingPattern.key;
    countOccurrence(existingPattern);
    edge('INSTANCE_OF', incRef, ref('Pattern', existingPattern.key));
    if (reuse && reuse.key !== existingPattern.key) {
      countOccurrence(reuse); // the LLM also recognised another existing pattern
      edge('INSTANCE_OF', incRef, ref('Pattern', reuse.key));
    } else if (!reuse && p) {
      // The LLM may still propose a more specific pattern: created and linked to the existing one.
      const specificKey = `pattern:${slugify(p.slug || p.name)}`;
      if (specificKey !== existingPattern.key) {
        upsert('Pattern', specificKey, p.name, { name: p.name, description: p.description || p.name, occurrences: 1, specializes: existingPattern.key });
        edge('INSTANCE_OF', incRef, ref('Pattern', specificKey));
        edge('RELATES_TO', ref('Pattern', specificKey), ref('Pattern', existingPattern.key), { relation: 'specializes' });
      }
    }
  } else if (reuse) {
    patternKey = reuse.key;
    countOccurrence(reuse);
    edge('INSTANCE_OF', incRef, ref('Pattern', patternKey));
  } else if (p || facts.plan?.pattern) {
    const name = p?.name ?? facts.plan!.pattern!;
    patternKey = `pattern:${slugify(p?.slug || name)}`;
    upsert('Pattern', patternKey, name, { name, description: p?.description ?? facts.plan?.pattern ?? name, occurrences: 1 });
    edge('INSTANCE_OF', incRef, ref('Pattern', patternKey));
  }

  // --- Decision (structural fixes only)
  let decisionKey: string | null = null;
  const d = enrichment?.decision ?? null;
  if (d && strategy === 'structural' && facts.components.length) {
    decisionKey = `decision:${slugify(d.slug || d.topic)}`;
    const clash = [...known.values()].find(
      (n) => n.type === 'Decision' && n.status === 'active' && n.properties.status !== 'superseded' && n.properties.topic === d.topic && n.key !== decisionKey,
    );
    upsert('Decision', decisionKey, d.topic, { topic: d.topic, status: 'active', rationale: d.rationale, runId: facts.runId, prUrl: pr });
    if (clash) ops.push({ op: 'supersede_node', target: ref('Decision', clash.key), by: ref('Decision', decisionKey), reason: `Reemplazada por la decisión del run ${facts.runId}` });
    for (const c of facts.components) edge('DECIDED_FOR', ref('Decision', decisionKey), ref('Component', `component:${c}`));
  }

  const evidence = uniq([pr, mergeSha ? `commit:${mergeSha}` : null, ...facts.messageIds, `nexus://runs/${facts.runId}`].filter((x): x is string => !!x));
  const input = ChangeSetInputSchema.parse({
    summary: `${resolved ? 'Incidente resuelto' : 'Incidente no resuelto'}: ${facts.title}`.slice(0, 300),
    runId: facts.runId,
    ops: ops.slice(0, 200),
    provenance: { source: 'agent', agentId: 'green', runId: facts.runId, evidence, note: 'GREEN knowledge.update' },
  });
  return { input, incidentKey, solutionKey, patternKey, decisionKey, ensureKeys, occurrenceKeys, lessons };
}

/** occurrences + 1 (missing/invalid counts as 1). */
export function nextOccurrences(properties: Record<string, unknown>): number {
  const occ = Number(properties.occurrences ?? 1);
  return (Number.isFinite(occ) && occ >= 1 ? Math.floor(occ) : 1) + 1;
}

function pick(o: Record<string, unknown>, keys: string[]) {
  return Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}

export function defaultLessons(f: RunFacts): string[] {
  const out: string[] = [];
  if (f.plan?.rootCause) out.push(`Causa raíz: ${f.plan.rootCause}`);
  if (f.iterations > 1) out.push(`Se necesitaron ${f.iterations} iteraciones: la validación de QA rechazó la primera propuesta.`);
  if (f.plan?.strategy === 'structural') out.push('Incidente recurrente: se aplicó una solución estructural en lugar de un parche.');
  if (f.outcome !== 'resolved') out.push('El incidente quedó sin resolver; requiere revisión humana.');
  return out.length ? out : ['Incidente registrado sin lecciones adicionales.'];
}

// ------------------------------------------------------------------------------------------ repair
export interface RepairResult {
  input: ChangeSetInput | null;
  notes: string[];
  /** Keys that need a fresh baseVersion (caller resolves them and re-applies with `applyVersions`). */
  needsVersion: string[];
}

const refKey = (r: unknown): string | null => (r && typeof r === 'object' && 'key' in r ? String((r as { key: string }).key) : null);

/**
 * Deterministic repair from Gatekeeper issues:
 *  - UNKNOWN_REF / DUPLICATE / FORBIDDEN / INVALID / SCHEMA at an op ⇒ drop that op;
 *  - CONTRADICTION at a Decision ⇒ drop it (and its edges/supersedes); at an Incident ⇒ mark it unresolved;
 *  - VERSION_CONFLICT at an "ensure" upsert ⇒ drop it (the node exists); at other upserts ⇒ needsVersion
 *    (dropped when `versions` has no entry for the key); a Pattern occurrence counter (`occurrenceKeys`) is
 *    recomputed from the freshly read node (`fresh`) so a concurrent increment is not lost;
 *  - MISSING_PROVENANCE ⇒ add the run URI as evidence; other op-less issues are not repairable.
 * Edges referencing nodes that were dropped for a reason other than "already exists" are dropped too.
 */
export function repairChangeSet(
  input: ChangeSetInput,
  issues: ChangeSetValidationIssue[],
  opts: { ensureKeys?: string[]; versions?: Map<string, number>; fresh?: Map<string, KnownNode>; occurrenceKeys?: string[] } = {},
): RepairResult {
  const occurrenceKeys = new Set(opts.occurrenceKeys ?? []);
  const ensure = new Set(opts.ensureKeys ?? []);
  const ops: Array<ChangeOp | null> = structuredClone(input.ops);
  const provenance = structuredClone(input.provenance);
  const notes: string[] = [];
  const needsVersion: string[] = [];
  const goneKeys = new Set<string>();
  let fatal = false;

  for (const issue of issues) {
    if (issue.opIndex == null || issue.opIndex < 0 || issue.opIndex >= ops.length) {
      if (issue.code === 'MISSING_PROVENANCE') {
        provenance.evidence = uniq([...provenance.evidence, `nexus://runs/${input.runId ?? 'unknown'}`]);
        notes.push('evidencia añadida a la procedencia');
      } else {
        fatal = true;
        notes.push(`no reparable: ${issue.code} ${issue.message}`);
      }
      continue;
    }
    const op = ops[issue.opIndex];
    if (!op) continue;
    const label = op.op === 'upsert_node' ? op.key : op.op === 'add_edge' ? `${op.type} ${refKey(op.from)}→${refKey(op.to)}` : op.op;
    switch (issue.code) {
      case 'VERSION_CONFLICT': {
        if (op.op !== 'upsert_node') {
          ops[issue.opIndex] = null;
          notes.push(`descartada ${label} (VERSION_CONFLICT)`);
          break;
        }
        if (ensure.has(op.key)) {
          ops[issue.opIndex] = null; // node already exists: references keep working
          notes.push(`${op.key} ya existe: solo se referencia`);
          break;
        }
        const fresh = opts.fresh?.get(op.key);
        const v = opts.versions?.get(op.key) ?? fresh?.version;
        if (v !== undefined && v !== op.baseVersion) {
          const properties =
            fresh && occurrenceKeys.has(op.key) ? { ...op.properties, occurrences: nextOccurrences(fresh.properties) } : op.properties;
          ops[issue.opIndex] = { ...op, baseVersion: v, properties };
          notes.push(`${op.key}: baseVersion actualizado a ${v}${properties !== op.properties ? ` (occurrences ${String(properties.occurrences)})` : ''}`);
        } else if (opts.versions || opts.fresh) {
          ops[issue.opIndex] = null;
          notes.push(`descartada actualización de ${op.key} (versión desconocida)`);
        } else needsVersion.push(op.key);
        break;
      }
      case 'CONTRADICTION': {
        if (op.op === 'upsert_node' && op.type === 'Incident') {
          ops[issue.opIndex] = { ...op, properties: { ...op.properties, status: 'unresolved' } };
          notes.push(`${op.key} marcado como unresolved (sin RESOLVED_BY válido)`);
        } else {
          ops[issue.opIndex] = null;
          if (op.op === 'upsert_node') goneKeys.add(op.key);
          notes.push(`descartada ${label} (CONTRADICTION)`);
        }
        break;
      }
      default: {
        ops[issue.opIndex] = null;
        if (op.op === 'upsert_node' && !(issue.code === 'DUPLICATE')) goneKeys.add(op.key);
        notes.push(`descartada ${label} (${issue.code})`);
      }
    }
  }

  // Cascade: drop ops that reference nodes removed from this change set and that do not exist elsewhere.
  const out = ops.filter((op): op is ChangeOp => {
    if (!op) return false;
    if (op.op === 'add_edge' || op.op === 'retract_edge') return !goneKeys.has(refKey(op.from) ?? '') && !goneKeys.has(refKey(op.to) ?? '');
    if (op.op === 'supersede_node') return !goneKeys.has(refKey(op.target) ?? '') && !goneKeys.has(refKey(op.by) ?? '');
    return true;
  });
  if (out.length !== ops.filter(Boolean).length) notes.push('descartadas relaciones hacia nodos eliminados');

  // A resolved Incident whose RESOLVED_BY edge disappeared would be a contradiction.
  const hasResolvedBy = out.some((o) => o.op === 'add_edge' && o.type === 'RESOLVED_BY');
  for (let i = 0; i < out.length; i++) {
    const o = out[i]!;
    if (o.op === 'upsert_node' && o.type === 'Incident' && o.properties.status === 'resolved' && !hasResolvedBy) {
      out[i] = { ...o, properties: { ...o.properties, status: 'unresolved' } };
    }
  }

  if (fatal || !out.length) return { input: null, notes, needsVersion };
  return { input: { ...input, ops: out, provenance }, notes, needsVersion };
}

/** Keys referenced by a change set (for existence lookups). */
export function referencedKeys(facts: RunFacts): { keys: string[]; files: string[]; components: string[] } {
  const keys = [
    facts.incidentKey,
    `solution:${facts.runId}`,
    'agent:red',
    ...(facts.plan?.relatedIncidentKeys ?? []),
    ...(facts.plan?.pattern ? [`pattern:${slugify(facts.plan.pattern)}`] : []),
    // patterns of related / sufficiently similar incidents (deterministic reuse needs their version)
    ...reuseSourceIncidents(facts, similarLinks(facts)).flatMap((k) => (facts.similar ?? []).find((x) => x.key === k)?.patternKeys ?? []),
    ...(facts.deploy?.sha ? [`deployment:${facts.deploy.sha}`] : []),
    ...(facts.qa?.testsAdded ?? []).flatMap((t) => t.cases.map((c) => `testcase:${t.path}#${slugify(c)}`)),
  ];
  return {
    keys: uniq(keys).filter((k) => typeOfKey(k)),
    files: uniq([...facts.files, ...(facts.implement?.changedFiles ?? [])]),
    components: facts.components,
  };
}
