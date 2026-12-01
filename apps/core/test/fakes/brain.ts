/**
 * In-memory fake BrainService for core unit/e2e tests (never used at runtime).
 * Supports: File/Component lookup with CONTAINS edges, canned similar incidents, buildContext, change sets.
 */
import type {
  BrainService,
  BrainStats,
  ChangeSet,
  ChangeSetInput,
  ChangeSetResult,
  ContextPacket,
  ContextRequest,
  GraphSnapshot,
  KGEdge,
  KGEdgeType,
  KGNode,
  KGNodeType,
  NodeDetail,
  Principal,
  SimilarIncident,
} from '@nexus/contracts';

let counter = 0;
const id = (p: string) => `${p}_${(++counter).toString(16).padStart(8, '0')}`;
const now = () => new Date().toISOString();

export interface FakeBrain extends BrainService {
  addNode(type: KGNodeType, key: string, label?: string, properties?: Record<string, unknown>): KGNode;
  addEdge(type: KGEdgeType, from: KGNode, to: KGNode): KGEdge;
  similar: SimilarIncident[];
  contextRequests: ContextRequest[];
  failContext: boolean;
  proposals: Array<{ principal: Principal; input: ChangeSetInput }>;
}

export function createFakeBrain(opts: { seedDemo?: boolean } = {}): FakeBrain {
  const nodes: KGNode[] = [];
  const edges: KGEdge[] = [];
  const changesets: ChangeSet[] = [];
  const listeners = new Set<(cs: ChangeSet) => void>();
  let version = 0;

  const brain: FakeBrain = {
    similar: [],
    contextRequests: [],
    failContext: false,
    proposals: [],
    addNode(type, key, label, properties = {}) {
      const n: KGNode = {
        id: id('node'),
        type,
        key,
        label: label ?? key,
        properties,
        version: 1,
        status: 'active',
        validFrom: now(),
        validTo: null,
        changesetId: null,
        provenance: { source: 'seed', evidence: [] },
      };
      nodes.push(n);
      return n;
    },
    addEdge(type, from, to) {
      const e: KGEdge = {
        id: id('edge'),
        type,
        from: from.id,
        to: to.id,
        properties: {},
        validFrom: now(),
        validTo: null,
        changesetId: null,
        provenance: { source: 'seed', evidence: [] },
      };
      edges.push(e);
      return e;
    },
    async stats(): Promise<BrainStats> {
      const byType: Record<string, number> = {};
      for (const n of nodes) byType[n.type] = (byType[n.type] ?? 0) + 1;
      return {
        brainVersion: version,
        nodes: nodes.length,
        edges: edges.length,
        byType,
        changesets: { applied: changesets.filter((c) => c.status === 'applied').length, rejected: 0 },
        lastChangeAt: null,
      };
    },
    async getGraph(): Promise<GraphSnapshot> {
      return { brainVersion: version, nodes: [...nodes], edges: [...edges] };
    },
    async getNode(nid: string): Promise<NodeDetail | null> {
      const node = nodes.find((n) => n.id === nid);
      if (!node) return null;
      const byId = (x: string) => nodes.find((n) => n.id === x)!;
      return {
        node,
        versions: [node],
        outgoing: edges.filter((e) => e.from === nid).map((edge) => ({ edge, node: byId(edge.to) })),
        incoming: edges.filter((e) => e.to === nid).map((edge) => ({ edge, node: byId(edge.from) })),
        changesets: [],
      };
    },
    async getNodeByKey(type, key) {
      return nodes.find((n) => n.type === type && n.key === key) ?? null;
    },
    async search(text) {
      return nodes
        .filter((n) => n.label.toLowerCase().includes(text.toLowerCase()))
        .map((node) => ({ node, score: 1, snippet: node.label }));
    },
    async findSimilarIncidents(input) {
      const exclude = new Set(input.excludeKeys ?? []);
      return brain.similar.filter((s) => !exclude.has(s.node.key));
    },
    async buildContext(req: ContextRequest): Promise<ContextPacket> {
      brain.contextRequests.push(req);
      if (brain.failContext) throw new Error('fake brain context failure');
      const picked = nodes.filter((n) => req.scope.nodeTypes.includes(n.type)).slice(0, req.scope.maxNodes);
      return {
        id: id('ctx'),
        agentId: req.agentId,
        runId: req.runId,
        nodeId: req.nodeId,
        iteration: req.iteration,
        skill: req.skill,
        scope: req.scope,
        seeds: req.seeds,
        brainVersion: version,
        nodes: picked,
        edges: [],
        similarIncidents: [],
        digest: `# Context for ${req.agentId}\n${picked.map((n) => `- ${n.key}`).join('\n')}`,
        trace: ['fake'],
        stats: { nodes: picked.length, edges: 0, similarIncidents: 0, approxTokens: 10, excludedByScope: 0 },
        createdAt: now(),
      };
    },
    async proposeChangeSet(principal, input): Promise<ChangeSetResult> {
      brain.proposals.push({ principal, input });
      const ok = principal.permissions.includes('brain:write');
      const cs: ChangeSet = {
        id: id('cs'),
        seq: ok ? ++version : version,
        author: principal.id,
        runId: input.runId ?? null,
        summary: input.summary,
        ops: input.ops,
        status: ok ? 'applied' : 'rejected',
        issues: ok ? [] : [{ opIndex: null, code: 'FORBIDDEN', message: 'brain:write required' }],
        stats: { nodesCreated: 0, nodesUpdated: 0, edgesCreated: 0, retracted: 0, superseded: 0 },
        touchedNodeIds: [],
        touchedEdgeIds: [],
        provenance: input.provenance,
        createdAt: now(),
      };
      changesets.push(cs);
      for (const l of listeners) l(cs);
      return ok ? { ok: true, changeset: cs } : { ok: false, changeset: cs, issues: cs.issues };
    },
    async listChangeSets(o) {
      return changesets.filter((c) => !o?.runId || c.runId === o.runId);
    },
    async getChangeSet(cid) {
      return changesets.find((c) => c.id === cid) ?? null;
    },
    onChangeSet(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async close() {},
  };

  if (opts.seedDemo) {
    const pricing = brain.addNode('Component', 'component:pricing', 'pricing');
    const currency = brain.addNode('Component', 'component:currency', 'currency');
    const checkout = brain.addNode('Component', 'component:checkout-endpoint', 'checkout-endpoint');
    const fPricing = brain.addNode('File', 'file:src/pricing.ts', 'src/pricing.ts');
    const fCurrency = brain.addNode('File', 'file:src/currency.ts', 'src/currency.ts');
    const fCheckout = brain.addNode('File', 'file:api/checkout.ts', 'api/checkout.ts');
    brain.addEdge('CONTAINS', pricing, fPricing);
    brain.addEdge('CONTAINS', currency, fCurrency);
    brain.addEdge('CONTAINS', checkout, fCheckout);
  }
  return brain;
}
