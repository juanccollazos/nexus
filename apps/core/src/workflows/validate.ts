/**
 * Semantic validation of a workflow YAML text (workflow builder, ADR-0008). Pure: everything it needs from
 * the running platform (registry, connectors, gates, other workflows) comes through `ValidationContext`.
 *
 * Never throws on bad input: every problem becomes a `ValidationIssue` (Spanish message, with the YAML line
 * when it can be located). The builder loop feeds the report back to the Arquitecto, so messages must say
 * what to change.
 */
import jsonata from 'jsonata';
import { LineCounter, parseDocument, type Document } from 'yaml';
import {
  BUILDER_LIMITS,
  KNOWN_TRIGGER_EVENTS,
  MESSAGE_TYPES,
  RESERVED_WORKFLOW_IDS,
  WorkflowDefinitionSchema,
  type AgentView,
  type MissingCapability,
  type ValidationIssue,
  type ValidationSeverity,
  type WorkflowDefinition,
  type WorkflowNode,
  type WorkflowValidationReport,
} from '@nexus/contracts';
import { buildGraph, compileWorkflow, WorkflowValidationError, type CompiledWorkflow } from './compiler.ts';
import { TEMPLATE_RE } from '../engine/templates.ts';

export interface ValidationContext {
  /** Published workflows (subworkflow references). */
  resolveWorkflow(id: string, version?: number | null): CompiledWorkflow | undefined;
  /** Registered agents, online or not. */
  agents(): AgentView[];
  connectors(): string[];
  gates(): string[];
  /** Latest version of every workflow id with its trigger event (duplicate-trigger warnings). */
  triggers(): Array<{ id: string; event: string }>;
  /** Ids of existing workflows (create mode must not reuse one). */
  workflowIds(): string[];
}

export interface ValidateOptions {
  /** create: the id must be new · modify: the id must equal `targetId`. Null = plain syntax/semantic check. */
  mode?: 'create' | 'modify' | null;
  targetId?: string | null;
  /** Capabilities the Arquitecto declared as missing: using them is a blocker, not an error. */
  declaredMissing?: Array<Pick<MissingCapability, 'kind' | 'id'>>;
  /** Builder loop: hazards (skip cascade) are errors so the Arquitecto fixes them. Manual editing: warnings. */
  strict?: boolean;
}

const ROOTS = new Set(['inputs', 'nodes', 'run', 'loop']);
/** Connectors that send HTTP requests to `input.baseUrl`. */
const URL_CONNECTORS = new Set(['http.replay', 'deploy.verify']);
const SECRET_KEY = /(token|secret|password|passwd|authorization|api[_-]?key|credential)/i;

/** Dotted paths of non-template string values under secret-looking keys. */
function literalSecrets(v: unknown, base: string): string[] {
  const out: string[] = [];
  const walk = (x: unknown, field: string, key: string) => {
    if (typeof x === 'string') {
      if (SECRET_KEY.test(key) && x.trim() && !x.includes('{{')) out.push(field);
    } else if (Array.isArray(x)) x.forEach((y, i) => walk(y, `${field}.${i}`, key));
    else if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) walk(y, `${field}.${k}`, k);
  };
  walk(v, base, '');
  return out;
}
const OUTPUT_REF_RE = /nodes\.([a-z][a-z0-9_]*)\.output/g;
const STATUS_REF = (id: string) => new RegExp(`nodes\\.${id}\\.status`);

export function validateWorkflowYaml(yamlText: string, ctx: ValidationContext, opts: ValidateOptions = {}): WorkflowValidationReport {
  const issues: ValidationIssue[] = [];
  const add = (severity: ValidationSeverity, code: string, message: string, extra: Partial<ValidationIssue> = {}) =>
    issues.push({ code, severity, message, nodeId: null, path: null, line: null, col: null, ...extra });
  const empty = (over: Partial<WorkflowValidationReport> = {}): WorkflowValidationReport =>
    finish(issues, { workflowId: null, version: null, name: null, nodeCount: 0, graph: null, ...over });

  // ---- 1. size + YAML parse -----------------------------------------------------------------
  const text = typeof yamlText === 'string' ? yamlText : '';
  if (!text.trim()) {
    add('error', 'EMPTY', 'El YAML está vacío');
    return empty();
  }
  if (Buffer.byteLength(text, 'utf8') > BUILDER_LIMITS.maxYamlBytes) {
    add('error', 'YAML_TOO_LARGE', `El YAML supera ${BUILDER_LIMITS.maxYamlBytes / 1024} KB`);
    return empty();
  }
  const lineCounter = new LineCounter();
  let doc: Document;
  try {
    doc = parseDocument(text, { lineCounter, prettyErrors: false });
  } catch (e) {
    add('error', 'YAML_PARSE', `YAML inválido: ${(e as Error).message.split('\n')[0]}`);
    return empty();
  }
  if (doc.errors.length) {
    for (const err of doc.errors.slice(0, 5)) {
      const pos = err.linePos?.[0] ?? (err.pos ? lineCounter.linePos(err.pos[0]) : undefined);
      add('error', 'YAML_PARSE', `YAML inválido: ${err.message.split('\n')[0]}`, { line: pos?.line ?? null, col: pos?.col ?? null });
    }
    return empty();
  }
  const locate = locator(doc, lineCounter);
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 50 });
  } catch (e) {
    // e.g. "Excessive alias count" (alias bomb): never let a crafted YAML crash the validator
    add('error', 'YAML_PARSE', `YAML inválido: ${(e as Error).message.split('\n')[0]}`, { line: 1, col: 1 });
    return empty();
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    add('error', 'NOT_A_MAPPING', 'El documento debe ser un objeto con id, version, name y nodes', { line: 1, col: 1 });
    return empty();
  }
  const rawObj = raw as Record<string, unknown>;
  const meta = {
    workflowId: typeof rawObj.id === 'string' ? rawObj.id : null,
    version: typeof rawObj.version === 'number' ? rawObj.version : null,
    name: typeof rawObj.name === 'string' ? rawObj.name : null,
    nodeCount: Array.isArray(rawObj.nodes) ? rawObj.nodes.length : 0,
  };

  // ---- 2. schema --------------------------------------------------------------------------------
  const parsed = WorkflowDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    for (const i of parsed.error.issues.slice(0, 20)) {
      const p = i.path.map((x) => (typeof x === 'symbol' ? String(x) : x));
      add('error', 'SCHEMA', `${p.join('.') || '(raíz)'}: ${i.message}`, {
        path: p.join('.') || null,
        nodeId: nodeIdAt(rawObj, p),
        ...locate(p),
      });
    }
    return empty(meta);
  }
  const def = parsed.data;
  const nodeIndex = new Map(def.nodes.map((n, i) => [n.id, i]));
  const at = (nodeId: string, field?: string) => {
    const idx = nodeIndex.get(nodeId);
    const p: Array<string | number> = idx === undefined ? [] : field ? ['nodes', idx, ...field.split('.')] : ['nodes', idx];
    return { nodeId, path: p.join('.') || null, ...locate(p) };
  };

  // ---- 3. limits and ids --------------------------------------------------------------------------
  if (def.nodes.length > BUILDER_LIMITS.maxNodes) add('error', 'TOO_MANY_NODES', `El workflow tiene ${def.nodes.length} nodos (máximo ${BUILDER_LIMITS.maxNodes})`);
  if (opts.mode && RESERVED_WORKFLOW_IDS.includes(def.id)) {
    add('error', 'RESERVED_ID', `"${def.id}" es un workflow interno de NEXUS: no se puede crear ni modificar desde el constructor`, locate(['id']));
  }
  if (opts.mode === 'modify' && opts.targetId && def.id !== opts.targetId) {
    add('error', 'ID_CHANGED', `Al modificar un workflow el id debe seguir siendo "${opts.targetId}" (el YAML dice "${def.id}")`, locate(['id']));
  }
  if (opts.mode === 'create' && ctx.workflowIds().includes(def.id)) {
    add('error', 'ID_EXISTS', `Ya existe un workflow con id "${def.id}": elige otro id o modifica ese workflow`, locate(['id']));
  }

  // ---- 4. DAG compile (unknown refs, cycles, loops) -----------------------------------------------
  let compiled: CompiledWorkflow | null = null;
  try {
    compiled = compileWorkflow(def, '');
  } catch (e) {
    if (e instanceof WorkflowValidationError) {
      for (const msg of e.errors) {
        const node = /(?:Node|node) "([a-z][a-z0-9_]*)"/.exec(msg)?.[1] ?? null;
        const loop = /Loop "([^"]+)"/.exec(msg)?.[1] ?? null;
        const loopIdx = loop ? def.loops.findIndex((l) => l.id === loop) : -1;
        const where = node && nodeIndex.has(node) ? at(node) : loopIdx >= 0 ? { path: `loops.${loopIdx}`, ...locate(['loops', loopIdx]) } : {};
        add('error', 'GRAPH', translateCompilerError(msg), where);
      }
    } else {
      add('error', 'GRAPH', `No se pudo compilar el grafo: ${(e as Error).message}`);
    }
  }
  if (compiled) for (const w of compiled.warnings) add('warning', 'GRAPH_WARNING', w);

  // ---- 5. capabilities: skills, connectors, gates, subworkflows ----------------------------------
  const agents = ctx.agents();
  const connectors = new Set(ctx.connectors());
  const gates = new Set(ctx.gates());
  const missing = new Set((opts.declaredMissing ?? []).map((m) => `${m.kind}:${m.id}`));
  for (const n of def.nodes) {
    if (n.kind === 'agent') {
      const providers = agents.filter((a) => a.profile.capabilities.includes(n.skill));
      if (n.agent) {
        const pinned = agents.find((a) => a.id === n.agent);
        if (!pinned) add('error', 'UNKNOWN_AGENT', `El nodo "${n.id}" fija el agente "${n.agent}", que no está registrado`, at(n.id, 'agent'));
        else if (!pinned.profile.capabilities.includes(n.skill))
          add('error', 'AGENT_LACKS_SKILL', `El agente "${n.agent}" no ofrece la skill "${n.skill}" (nodo "${n.id}")`, at(n.id, 'agent'));
      }
      if (!providers.length) {
        if (missing.has(`skill:${n.skill}`))
          add('blocker', 'MISSING_CAPABILITY', `La skill "${n.skill}" todavía no existe en la librería de agentes (nodo marcador "${n.id}")`, at(n.id, 'skill'));
        else
          add('error', 'UNKNOWN_SKILL', `Ningún agente registrado ofrece la skill "${n.skill}" (nodo "${n.id}"). Usa una skill del catálogo o decláralo como capacidad faltante`, at(n.id, 'skill'));
      } else if (!providers.some((a) => a.status === 'online' || a.status === 'busy')) {
        add('warning', 'SKILL_OFFLINE', `Ningún agente con la skill "${n.skill}" está en línea ahora (nodo "${n.id}")`, at(n.id, 'skill'));
      }
      checkRequiredInputs(n, providers, add, at);
    } else if (n.kind === 'system' && !connectors.has(n.uses)) {
      if (missing.has(`connector:${n.uses}`))
        add('blocker', 'MISSING_CAPABILITY', `El conector "${n.uses}" todavía no existe (nodo marcador "${n.id}")`, at(n.id, 'uses'));
      else add('error', 'UNKNOWN_CONNECTOR', `No hay un conector "${n.uses}" (nodo "${n.id}"). Conectores disponibles: ${[...connectors].join(', ')}`, at(n.id, 'uses'));
    } else if (n.kind === 'gate' && !gates.has(n.gate)) {
      if (missing.has(`gate:${n.gate}`)) add('blocker', 'MISSING_CAPABILITY', `El gate "${n.gate}" todavía no existe (nodo marcador "${n.id}")`, at(n.id, 'gate'));
      else add('error', 'UNKNOWN_GATE', `No hay un gate "${n.gate}" (nodo "${n.id}"). Gates disponibles: ${[...gates].join(', ') || 'ninguno'}`, at(n.id, 'gate'));
    } else if (n.kind === 'subworkflow') {
      if (n.workflow === def.id) add('error', 'SELF_SUBWORKFLOW', `El nodo "${n.id}" llama a su propio workflow`, at(n.id, 'workflow'));
      else if (RESERVED_WORKFLOW_IDS.includes(n.workflow)) add('error', 'RESERVED_SUBWORKFLOW', `"${n.workflow}" es interno de NEXUS (nodo "${n.id}")`, at(n.id, 'workflow'));
      else if (!ctx.resolveWorkflow(n.workflow, n.version ?? null))
        add('error', 'UNKNOWN_WORKFLOW', `No existe el workflow ${n.workflow}${n.version ? `@${n.version}` : ''} (nodo "${n.id}")`, at(n.id, 'workflow'));
    }
  }

  // indirect subworkflow cycles (a → b → a): the engine would nest runs until a timeout
  const cycle = subworkflowCycle(def, ctx);
  if (cycle) add('error', 'SUBWORKFLOW_CYCLE', `Ciclo de subworkflows: ${cycle.path.join(' → ')}. Un workflow no puede terminar llamándose a sí mismo`, at(cycle.nodeId, 'workflow'));

  // ---- 6. expressions: JSONata syntax, roots, conditions without braces ----------------------------
  const loopRegion = new Set<string>();
  if (compiled) for (const l of def.loops) if (compiled.nodes.has(l.to)) [l.to, ...(compiled.descendants.get(l.to) ?? [])].forEach((x) => loopRegion.add(x));
  for (const n of def.nodes) {
    const exprs: Array<{ field: string; expr: string; bare: boolean }> = [];
    if (n.when) exprs.push({ field: 'when', expr: n.when, bare: true });
    if (n.kind === 'condition') exprs.push({ field: 'condition', expr: n.condition, bare: true });
    for (const t of templatesIn(n.input, 'input')) exprs.push({ ...t, bare: false });
    if (n.kind === 'agent' && n.context) for (const t of templatesIn(n.context.seeds, 'context.seeds')) exprs.push({ ...t, bare: false });
    for (const e of exprs) {
      if (e.bare && e.expr.includes('{{')) {
        add('error', 'CONDITION_WITH_BRACES', `"${e.field}" del nodo "${n.id}" es una condición JSONata: va sin llaves {{ }}`, at(n.id, e.field));
        continue;
      }
      const err = checkExpression(e.expr);
      if (err) add('error', 'JSONATA_SYNTAX', `Expresión inválida en "${e.field}" del nodo "${n.id}": ${err}`, at(n.id, e.field));
      else {
        for (const r of unknownRoots(e.expr))
          add('warning', 'UNKNOWN_ROOT', `"${r}" en "${e.field}" del nodo "${n.id}" no es una raíz conocida (usa inputs, nodes, run o loop)`, at(n.id, e.field));
      }
      if (/\bloop\./.test(e.expr) && !loopRegion.has(n.id))
        add('warning', 'LOOP_OUTSIDE_REGION', `El nodo "${n.id}" usa loop.* pero no está dentro de ningún bucle: siempre valdrá null`, at(n.id, e.field));
    }
  }
  def.loops.forEach((l, i) => {
    if (l.when.includes('{{')) add('error', 'CONDITION_WITH_BRACES', `La condición del bucle "${l.id}" va sin llaves {{ }}`, { path: `loops.${i}.when`, ...locate(['loops', i, 'when']) });
    else {
      const err = checkExpression(l.when);
      if (err) add('error', 'JSONATA_SYNTAX', `Condición inválida en el bucle "${l.id}": ${err}`, { path: `loops.${i}.when`, ...locate(['loops', i, 'when']) });
    }
    if (compiled && l.feedback && compiled.nodes.has(l.feedback.node) && compiled.nodes.has(l.from)) {
      const isAncestor = l.feedback.node === l.from || (compiled.descendants.get(l.feedback.node)?.has(l.from) ?? false);
      if (!isAncestor) add('warning', 'FEEDBACK_NOT_ANCESTOR', `El feedback del bucle "${l.id}" viene de "${l.feedback.node}", que no precede a "${l.from}": podría no tener salida`, locate(['loops', i, 'feedback']));
    }
    if (l.feedback && !(MESSAGE_TYPES as readonly string[]).includes(l.feedback.messageType))
      add('error', 'UNKNOWN_MESSAGE_TYPE', `Tipo de mensaje desconocido "${l.feedback.messageType}" en el bucle "${l.id}" (tipos: ${MESSAGE_TYPES.join(', ')})`, locate(['loops', i, 'feedback', 'messageType']));
  });
  if (def.trigger?.filter) {
    const err = checkExpression(def.trigger.filter);
    if (err) add('error', 'JSONATA_SYNTAX', `Filtro del trigger inválido: ${err}`, locate(['trigger', 'filter']));
  }
  for (const t of templatesIn(def.outputs, 'outputs')) {
    const err = checkExpression(t.expr);
    if (err) add('error', 'JSONATA_SYNTAX', `Expresión inválida en ${t.field}: ${err}`, locate(t.field.split('.')));
  }

  // ---- 7. message types, literal URLs and secrets ---------------------------------------------------
  for (const n of def.nodes) {
    if (n.message && !(MESSAGE_TYPES as readonly string[]).includes(n.message.type))
      add('error', 'UNKNOWN_MESSAGE_TYPE', `Tipo de mensaje desconocido "${n.message.type}" en el nodo "${n.id}" (tipos: ${MESSAGE_TYPES.join(', ')})`, at(n.id, 'message.type'));
    if (n.kind === 'system' && URL_CONNECTORS.has(n.uses) && typeof n.input.baseUrl === 'string' && !n.input.baseUrl.includes('{{'))
      add('warning', 'LITERAL_BASEURL', `El nodo "${n.id}" llama a una URL fija (${n.input.baseUrl}): normalmente sale del triage del incidente. Revisa que no apunte a servicios internos`, at(n.id, 'input.baseUrl'));
    for (const f of literalSecrets(n.input, 'input'))
      add('warning', 'LITERAL_SECRET', `El nodo "${n.id}" tiene un valor fijo en "${f}": los secretos no van escritos en el YAML (quedan en el historial y se envían al LLM)`, at(n.id, f));
  }

  // ---- 8. skip cascade + optional outputs ------------------------------------------------------------
  if (compiled) {
    const optional = new Set(def.nodes.filter((n) => n.when).map((n) => n.id));
    for (const n of def.nodes) {
      const deps = compiled.deps.get(n.id) ?? [];
      const optDeps = deps.filter((d) => optional.has(d));
      if (optDeps.length && n.trigger === 'all_success' && !n.when) {
        add(
          opts.strict ? 'error' : 'warning',
          'SKIP_CASCADE',
          `El nodo "${n.id}" depende de ${optDeps.map((d) => `"${d}"`).join(', ')}, que puede omitirse (tiene "when"); con trigger all_success "${n.id}" también se omitiría. Usa trigger none_failed_min_one_success o all_done`,
          at(n.id, 'trigger'),
        );
      }
      const strings: string[] = [];
      collectStrings(n.input, strings);
      if (n.when) strings.push(n.when);
      if (n.kind === 'condition') strings.push(n.condition);
      for (const s of strings) {
        let flagged = false;
        for (const m of s.matchAll(OUTPUT_REF_RE)) {
          const x = m[1]!;
          if (x !== n.id && optional.has(x) && !STATUS_REF(x).test(s)) {
            add('warning', 'OPTIONAL_OUTPUT', `El nodo "${n.id}" lee nodes.${x}.output, pero "${x}" puede omitirse: su salida sería null. Revisa también nodes.${x}.status`, at(n.id));
            flagged = true;
            break;
          }
        }
        if (flagged) break;
      }
    }
  }

  // ---- 9. triggers and outcome -----------------------------------------------------------------------
  if (def.trigger) {
    if (!KNOWN_TRIGGER_EVENTS.includes(def.trigger.event))
      add('warning', 'UNKNOWN_TRIGGER_EVENT', `NEXUS no emite el evento "${def.trigger.event}" (eventos: ${KNOWN_TRIGGER_EVENTS.join(', ')}): el workflow solo se podrá lanzar a mano`, locate(['trigger', 'event']));
    const others = ctx.triggers().filter((t) => t.event === def.trigger!.event && t.id !== def.id);
    if (others.length)
      add('warning', 'DUPLICATE_TRIGGER', `${others.map((o) => `"${o.id}"`).join(', ')} también escucha "${def.trigger.event}": cada evento lanzará ambos workflows`, locate(['trigger']));
    if (def.trigger.event === 'incident.created' && !('outcome' in def.outputs))
      add('warning', 'NO_OUTCOME', 'Un workflow disparado por incidentes debería declarar outputs.outcome (resolved | unresolved)', locate(['outputs']));
  }

  // ---- graph for the preview ----------------------------------------------------------------------
  let graph: WorkflowValidationReport['graph'] = null;
  if (compiled) {
    try {
      graph = buildGraph(compiled, {
        resolveWorkflow: (id, v) => ctx.resolveWorkflow(id, v),
        resolveAgent: (skill, pinned) => {
          const list = agents.filter((a) => a.profile.capabilities.includes(skill) && (!pinned || a.id === pinned));
          return (list.find((a) => a.status === 'online' || a.status === 'busy') ?? list[0])?.id ?? null;
        },
      });
    } catch {
      graph = null;
    }
  }
  return finish(issues, { ...meta, workflowId: def.id, version: def.version, name: def.name, nodeCount: def.nodes.length, graph });
}

/**
 * Finds a chain of subworkflow calls that leads back to `def.id`. References without a version resolve to the
 * latest one, i.e. to THIS definition once published; pinned versions resolve to the stored ones.
 */
function subworkflowCycle(def: WorkflowDefinition, ctx: ValidationContext): { path: string[]; nodeId: string } | null {
  const calls = (id: string, version: number | null) => {
    const d = id === def.id && version === null ? def : ctx.resolveWorkflow(id, version)?.def;
    return (d?.nodes ?? []).flatMap((n) => (n.kind === 'subworkflow' ? [{ id: n.workflow, version: n.version ?? null, nodeId: n.id }] : []));
  };
  for (const start of calls(def.id, null)) {
    if (start.id === def.id) continue; // direct self-call: SELF_SUBWORKFLOW
    const stack = [{ id: start.id, version: start.version, path: [def.id, start.id] }];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      const key = `${cur.id}@${cur.version ?? 'latest'}`;
      if (seen.has(key) || cur.path.length > 12) continue;
      seen.add(key);
      for (const c of calls(cur.id, cur.version)) {
        if (c.id === def.id && c.version === null) return { path: [...cur.path, def.id], nodeId: start.nodeId };
        stack.push({ id: c.id, version: c.version, path: [...cur.path, c.id] });
      }
    }
  }
  return null;
}

function finish(issues: ValidationIssue[], rest: Omit<WorkflowValidationReport, 'ok' | 'publishable' | 'issues'>): WorkflowValidationReport {
  const order: Record<ValidationSeverity, number> = { error: 0, blocker: 1, warning: 2 };
  // stable sort: severity first, then line
  const sorted = issues
    .map((i, k) => ({ i, k }))
    .sort((a, b) => order[a.i.severity] - order[b.i.severity] || (a.i.line ?? 1e9) - (b.i.line ?? 1e9) || a.k - b.k)
    .map((x) => x.i);
  const ok = !sorted.some((i) => i.severity === 'error');
  return { ok, publishable: ok && !sorted.some((i) => i.severity === 'blocker'), issues: sorted, ...rest };
}

// ---------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------

/** Maps a definition path to its 1-based line/col in the YAML text (walks up to the closest existing node). */
function locator(doc: Document, lc: LineCounter) {
  return (path: Array<string | number>): { line: number | null; col: number | null } => {
    for (let len = path.length; len >= 0; len--) {
      const node = len === 0 ? doc.contents : doc.getIn(path.slice(0, len), true);
      const range = (node as { range?: [number, number, number] } | null | undefined)?.range;
      if (range) {
        const { line, col } = lc.linePos(range[0]);
        return { line, col };
      }
    }
    return { line: null, col: null };
  };
}

function nodeIdAt(raw: Record<string, unknown>, path: Array<string | number>): string | null {
  if (path[0] !== 'nodes' || typeof path[1] !== 'number' || !Array.isArray(raw.nodes)) return null;
  const n = raw.nodes[path[1]] as { id?: unknown } | undefined;
  return typeof n?.id === 'string' ? n.id : null;
}

function collectStrings(v: unknown, out: string[]) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) collectStrings(x, out);
}

/** Every `{{ expr }}` inside a value, with the dotted field it came from. */
function templatesIn(value: unknown, base: string): Array<{ field: string; expr: string }> {
  const out: Array<{ field: string; expr: string }> = [];
  const walk = (v: unknown, field: string) => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(TEMPLATE_RE)) out.push({ field, expr: m[1]!.trim() });
    } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${field}.${i}`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${field}.${k}`);
  };
  walk(value, base);
  return out;
}

function checkExpression(expr: string): string | null {
  try {
    jsonata(expr);
    return null;
  } catch (e) {
    return (e as { message?: string }).message ?? String(e);
  }
}

type Ast = { type?: string; value?: unknown; steps?: Ast[]; stages?: Ast[]; predicate?: Ast[] } & Record<string, unknown>;

/** Root names (first step of root-context paths) that are not inputs/nodes/run/loop. */
function unknownRoots(expr: string): string[] {
  let ast: Ast;
  try {
    ast = jsonata(expr).ast() as unknown as Ast;
  } catch {
    return [];
  }
  const found = new Set<string>();
  const walk = (node: unknown, relative: boolean) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const x of node) walk(x, relative);
      return;
    }
    const n = node as Ast;
    if (n.type === 'path' && Array.isArray(n.steps)) {
      n.steps.forEach((step, i) => {
        if (i === 0 && step.type === 'name' && !relative && typeof step.value === 'string' && !ROOTS.has(step.value)) found.add(step.value);
        if (i === 0 && step.type !== 'name') walk(stripNested(step), relative);
        // predicates / filters inside steps are evaluated against the step's items → relative
        walk(step.stages, true);
        walk(step.predicate, true);
      });
      return;
    }
    if (n.type === 'name' && !relative && typeof n.value === 'string' && !ROOTS.has(n.value)) found.add(n.value);
    for (const [k, v] of Object.entries(n)) {
      if (k === 'position' || k === 'value' || k === 'type') continue;
      walk(v, relative);
    }
  };
  walk(ast, false);
  return [...found];
}

function stripNested(step: Ast): Ast {
  const { stages: _s, predicate: _p, ...rest } = step;
  return rest as Ast;
}

/** Warns when an agent node omits top-level `required` input fields of the skill's published JSON Schema. */
function checkRequiredInputs(
  n: Extract<WorkflowNode, { kind: 'agent' }>,
  providers: AgentView[],
  add: (s: ValidationSeverity, code: string, msg: string, extra?: Partial<ValidationIssue>) => void,
  at: (nodeId: string, field?: string) => Partial<ValidationIssue>,
) {
  const schema = providers.map((a) => a.profile.io?.[n.skill]?.input).find((s) => s && typeof s === 'object') as
    | { required?: unknown; properties?: Record<string, unknown> }
    | undefined;
  if (!schema || !Array.isArray(schema.required)) return;
  const missing = schema.required.filter((k): k is string => typeof k === 'string' && !(k in n.input));
  if (missing.length)
    add('warning', 'MISSING_INPUT', `El nodo "${n.id}" no pasa ${missing.map((m) => `"${m}"`).join(', ')}, que la skill "${n.skill}" declara como obligatorio`, at(n.id, 'input'));
}

const COMPILER_MESSAGES: Array<[RegExp, (m: RegExpExecArray) => string]> = [
  [/^Duplicate node id "(.+)"$/, (m) => `Id de nodo duplicado "${m[1]}"`],
  [/^Node "(.+)" depends on itself$/, (m) => `El nodo "${m[1]}" depende de sí mismo`],
  [/^Node "(.+)" depends on unknown node "(.+)"$/, (m) => `El nodo "${m[1]}" depende de un nodo inexistente "${m[2]}"`],
  [/^Node "(.+)" references itself \(nodes\.(.+)\)$/, (m) => `El nodo "${m[1]}" se referencia a sí mismo (nodes.${m[2]})`],
  [/^Node "(.+)" references unknown node "(.+)"$/, (m) => `El nodo "${m[1]}" referencia un nodo inexistente "${m[2]}"`],
  [/^Dependency cycle: (.+)$/, (m) => `Ciclo de dependencias: ${m[1]}. Los ciclos van en "loops", no en dependsOn/referencias`],
  [/^Duplicate loop id "(.+)"$/, (m) => `Id de bucle duplicado "${m[1]}"`],
  [/^Loop "(.+)": unknown from node "(.+)"$/, (m) => `Bucle "${m[1]}": el nodo "from" "${m[2]}" no existe`],
  [/^Loop "(.+)": unknown to node "(.+)"$/, (m) => `Bucle "${m[1]}": el nodo "to" "${m[2]}" no existe`],
  [/^Loop "(.+)": "(.+)" must be an ancestor of "(.+)"$/, (m) => `Bucle "${m[1]}": "${m[2]}" (to) debe ser ancestro de "${m[3]}" (from) en el DAG`],
  [/^Loop "(.+)": unknown feedback node "(.+)"$/, (m) => `Bucle "${m[1]}": el nodo de feedback "${m[2]}" no existe`],
  [/^Loop "(.+)": condition references unknown node "(.+)"$/, (m) => `Bucle "${m[1]}": la condición referencia un nodo inexistente "${m[2]}"`],
];

function translateCompilerError(msg: string): string {
  for (const [re, fmt] of COMPILER_MESSAGES) {
    const m = re.exec(msg);
    if (m) return fmt(m);
  }
  return msg;
}

/** The definition parsed from a YAML text, or null when it does not parse/validate (no issues reported). */
export function peekDefinition(yamlText: string): WorkflowDefinition | null {
  try {
    const r = WorkflowDefinitionSchema.safeParse(parseDocument(yamlText).toJS({ maxAliasCount: 50 }));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}
