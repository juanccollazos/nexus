/**
 * NEXUS Flow compiler: dependency DAG (explicit `dependsOn` ∪ inferred `nodes.<id>` references),
 * validation (unknown/self refs, cycles with path, loops), topological levels, graph for the UI.
 */
import type {
  CompiledGraph,
  GraphEdge,
  GraphNode,
  LoopDef,
  WorkflowDefinition,
  WorkflowNode,
} from '@nexus/contracts';

export class WorkflowValidationError extends Error {
  constructor(
    public readonly workflowId: string,
    public readonly errors: string[],
  ) {
    super(`Workflow "${workflowId}" is invalid: ${errors.join('; ')}`);
    this.name = 'WorkflowValidationError';
  }
}

export interface CompiledWorkflow {
  def: WorkflowDefinition;
  hash: string;
  nodes: Map<string, WorkflowNode>;
  /** Topological order. */
  order: string[];
  /** node → dependencies (explicit ∪ inferred). */
  deps: Map<string, string[]>;
  /** node → direct dependents. */
  dependents: Map<string, string[]>;
  /** dep edges with kind: explicit ⇒ dependency; only inferred ⇒ inferred. */
  depEdges: Array<{ source: string; target: string; kind: 'dependency' | 'inferred' }>;
  levels: string[][];
  levelOf: Map<string, number>;
  /** All DAG descendants (exclusive). */
  descendants: Map<string, Set<string>>;
  warnings: string[];
}

const REF_RE = /nodes\.([a-z][a-z0-9_]*)/g;

function collectStrings(v: unknown, out: string[]) {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) collectStrings(x, out);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) collectStrings(x, out);
}

/** Node ids referenced as `nodes.<id>` in input, context.seeds, when and condition. */
export function referencedNodes(node: WorkflowNode): string[] {
  const strings: string[] = [];
  collectStrings(node.input, strings);
  if (node.kind === 'agent' && node.context) collectStrings(node.context.seeds, strings);
  if (node.when) strings.push(node.when);
  if (node.kind === 'condition') strings.push(node.condition);
  const refs = new Set<string>();
  for (const s of strings) for (const m of s.matchAll(REF_RE)) refs.add(m[1]!);
  return [...refs];
}

export function compileWorkflow(def: WorkflowDefinition, hash = ''): CompiledWorkflow {
  const errors: string[] = [];
  const warnings: string[] = [];
  const nodes = new Map<string, WorkflowNode>();
  for (const n of def.nodes) {
    if (nodes.has(n.id)) errors.push(`Duplicate node id "${n.id}"`);
    nodes.set(n.id, n);
  }

  const deps = new Map<string, string[]>();
  const depEdges: CompiledWorkflow['depEdges'] = [];
  for (const n of def.nodes) {
    const explicit = new Set(n.dependsOn);
    const inferred = new Set(referencedNodes(n));
    for (const d of explicit) {
      if (d === n.id) errors.push(`Node "${n.id}" depends on itself`);
      else if (!nodes.has(d)) errors.push(`Node "${n.id}" depends on unknown node "${d}"`);
    }
    for (const r of inferred) {
      if (r === n.id) errors.push(`Node "${n.id}" references itself (nodes.${r})`);
      else if (!nodes.has(r)) errors.push(`Node "${n.id}" references unknown node "nodes.${r}"`);
    }
    const all = [...new Set([...explicit, ...inferred])].filter((d) => d !== n.id && nodes.has(d));
    deps.set(n.id, all);
    for (const d of all) depEdges.push({ source: d, target: n.id, kind: explicit.has(d) ? 'dependency' : 'inferred' });
  }

  if (errors.length === 0) {
    const cycle = findCycle([...nodes.keys()], deps);
    if (cycle) errors.push(`Dependency cycle: ${cycle.join(' → ')}`);
  }
  if (errors.length) throw new WorkflowValidationError(def.id, errors);

  const dependents = new Map<string, string[]>([...nodes.keys()].map((k) => [k, []]));
  for (const [n, ds] of deps) for (const d of ds) dependents.get(d)!.push(n);

  // topological order + levels (longest path from roots)
  const levelOf = new Map<string, number>();
  const order: string[] = [];
  const visit = (id: string): number => {
    if (levelOf.has(id)) return levelOf.get(id)!;
    const ds = deps.get(id)!;
    const lvl = ds.length ? Math.max(...ds.map(visit)) + 1 : 0;
    levelOf.set(id, lvl);
    return lvl;
  };
  for (const id of nodes.keys()) visit(id);
  const maxLevel = Math.max(0, ...levelOf.values());
  const levels: string[][] = Array.from({ length: maxLevel + 1 }, () => []);
  for (const n of def.nodes) levels[levelOf.get(n.id)!]!.push(n.id);
  for (const l of levels) order.push(...l);

  const descendants = new Map<string, Set<string>>();
  const desc = (id: string): Set<string> => {
    if (descendants.has(id)) return descendants.get(id)!;
    const s = new Set<string>();
    for (const c of dependents.get(id)!) {
      s.add(c);
      for (const x of desc(c)) s.add(x);
    }
    descendants.set(id, s);
    return s;
  };
  for (const id of nodes.keys()) desc(id);

  // loops
  const loopErrors: string[] = [];
  const loopIds = new Set<string>();
  for (const loop of def.loops) {
    if (loopIds.has(loop.id)) loopErrors.push(`Duplicate loop id "${loop.id}"`);
    loopIds.add(loop.id);
    if (!nodes.has(loop.from)) loopErrors.push(`Loop "${loop.id}": unknown from node "${loop.from}"`);
    if (!nodes.has(loop.to)) loopErrors.push(`Loop "${loop.id}": unknown to node "${loop.to}"`);
    if (nodes.has(loop.from) && nodes.has(loop.to)) {
      if (loop.from !== loop.to && !descendants.get(loop.to)!.has(loop.from)) {
        loopErrors.push(`Loop "${loop.id}": "${loop.to}" must be an ancestor of "${loop.from}"`);
      }
    }
    if (loop.feedback && !nodes.has(loop.feedback.node)) {
      loopErrors.push(`Loop "${loop.id}": unknown feedback node "${loop.feedback.node}"`);
    }
    for (const m of loop.when.matchAll(REF_RE)) {
      if (!nodes.has(m[1]!)) loopErrors.push(`Loop "${loop.id}": condition references unknown node "nodes.${m[1]}"`);
    }
  }
  if (loopErrors.length) throw new WorkflowValidationError(def.id, loopErrors);

  for (const n of def.nodes) {
    if (n.kind === 'subworkflow' && n.workflow === def.id) warnings.push(`Node "${n.id}" calls its own workflow (recursion)`);
  }

  return { def, hash, nodes, order, deps, dependents, depEdges, levels, levelOf, descendants, warnings };
}

function findCycle(ids: string[], deps: Map<string, string[]>): string[] | null {
  const color = new Map<string, 0 | 1 | 2>(ids.map((i) => [i, 0]));
  const stack: string[] = [];
  let found: string[] | null = null;
  const dfs = (id: string) => {
    if (found) return;
    color.set(id, 1);
    stack.push(id);
    for (const d of deps.get(id) ?? []) {
      if (found) return;
      const c = color.get(d);
      if (c === 1) {
        const start = stack.indexOf(d);
        // stack follows "depends on" edges; reverse to show execution direction
        found = [...stack.slice(start), d].reverse();
        return;
      }
      if (c === 0) dfs(d);
    }
    stack.pop();
    color.set(id, 2);
  };
  for (const id of ids) if (color.get(id) === 0 && !found) dfs(id);
  return found;
}

export interface GraphBuildOptions {
  /** Resolves a subworkflow reference to its compiled workflow. */
  resolveWorkflow?: (id: string, version?: number) => CompiledWorkflow | undefined;
  /** Resolves the agent id that would execute a skill now (registry). */
  resolveAgent?: (skill: string, pinned?: string) => string | null;
}

/** Graph for the UI, expanding subworkflow children ("<parent>/<child>", parentId). */
export function buildGraph(cw: CompiledWorkflow, opts: GraphBuildOptions = {}): CompiledGraph {
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const warnings = [...cw.warnings];
  expand(cw, '', undefined, 0);
  return {
    workflowId: cw.def.id,
    version: cw.def.version,
    nodes,
    edges,
    loops: cw.def.loops as LoopDef[],
    levels: cw.levels.map((l) => [...l]),
    warnings,
  };

  function expand(w: CompiledWorkflow, prefix: string, parentId: string | undefined, depth: number) {
    const pid = (id: string) => `${prefix}${id}`;
    for (const id of w.order) {
      const n = w.nodes.get(id)!;
      const g: GraphNode = {
        id: pid(id),
        kind: n.kind,
        name: n.name,
        trigger: n.trigger,
        level: w.levelOf.get(id)!,
      };
      if (n.description) g.description = n.description;
      if (n.when) g.when = n.when;
      if (parentId) g.parentId = parentId;
      if (n.kind === 'agent') {
        g.skill = n.skill;
        g.agentId = opts.resolveAgent ? opts.resolveAgent(n.skill, n.agent) : (n.agent ?? null);
        if (opts.resolveAgent && !g.agentId) warnings.push(`Sin agente disponible para ${n.skill} (${pid(id)})`);
      }
      if (n.kind === 'system') g.uses = n.uses;
      if (n.kind === 'gate') g.gate = n.gate;
      if (n.kind === 'condition') g.condition = n.condition;
      if (n.kind === 'subworkflow') {
        const child = opts.resolveWorkflow?.(n.workflow, n.version);
        g.workflowRef = `${n.workflow}@${n.version ?? child?.def.version ?? 'latest'}`;
        nodes.push(g);
        if (!child) warnings.push(`Subworkflow ${g.workflowRef} not found (${pid(id)})`);
        else if (depth > 4 || child.def.id === w.def.id) warnings.push(`Subworkflow nesting too deep at ${pid(id)}`);
        else expand(child, `${pid(id)}/`, pid(id), depth + 1);
        continue;
      }
      nodes.push(g);
    }
    for (const e of w.depEdges) {
      const target = w.nodes.get(e.target)!;
      const edge: GraphEdge = { id: `${pid(e.source)}->${pid(e.target)}`, source: pid(e.source), target: pid(e.target), kind: e.kind };
      if (target.when) {
        edge.conditional = true;
        edge.label = target.when;
      }
      edges.push(edge);
    }
    for (const loop of w.def.loops) {
      edges.push({
        id: `loop:${pid(loop.id)}`,
        source: pid(loop.from),
        target: pid(loop.to),
        kind: 'loop',
        label: `máx ${loop.maxIterations}`,
        loopId: pid(loop.id),
        conditional: true,
      });
    }
  }
}
