# @nexus/brain — Company Brain (Central Knowledge System)

A centralized, **versioned**, **provenance-tracked** knowledge graph for NEXUS. It provides:

- **SqliteBrain**, a bitemporal property graph built on `node:sqlite`, with WAL, foreign keys and FTS5.
- **Gatekeeper**, the only write path. Agents cannot change knowledge freely: every change set is validated, then applied atomically or rejected, and both outcomes are recorded.
- **ContextEngine**, which builds per-agent context packets bounded by the agent card's `knowledgeScope`.
- **Similar-incident search**, for recurrence detection.
- **Seed** data, a **CLI**, and an **MCP server**, so any MCP client (for example Claude Code) can query the Brain through the same `BrainService` interface.

Consumers depend **only** on `BrainService` from `@nexus/contracts` (`packages/contracts/src/brain.ts`). Neo4j and Postgres adapters can implement the same interface later.

```ts
import { createBrainService } from '@nexus/brain';
const brain = await createBrainService({ dbPath: '.nexus-data/brain.db', seed: true }); // seeds only when empty
```

## Run / test

```bash
pnpm --filter @nexus/brain test            # vitest (gatekeeper, context/scoping, similarity, seed, MCP smoke)
pnpm --filter @nexus/brain typecheck
pnpm --filter @nexus/brain seed -- --reset [--db path]   # default: $NEXUS_DATA_DIR/brain.db or <repo>/.nexus-data/brain.db
pnpm --filter @nexus/brain mcp  -- [--db path] [--no-seed] [--allow-write --principal <agentId>]
```

`node:sqlite` is experimental in Node 22. Set `NODE_OPTIONS=--disable-warning=ExperimentalWarning` to hide its warning.

### MCP server (`src/mcp/server.ts`, stdio)

Read tools:
- `brain_search {text, types?, limit?}`
- `brain_get_node {id? | type+key}`
- `brain_similar_incidents {signature?, components?, text?, excludeKeys?, limit?}`
- `brain_stats`
- `brain_context {agentCard (path or agent id) | scope, seeds, skill?, runId?}`. The packet is always bounded by the card's scope.

Write tool:
- `brain_propose_changeset` exists **only** when the server starts with `--allow-write --principal <agentId>`.
- The principal's permissions come from `agents/<id>/agent-card.json`. For example, `--principal blue` is rejected with `FORBIDDEN` by the Gatekeeper.

```bash
claude mcp add nexus-brain -- pnpm --silent --dir /path/to/nexus --filter @nexus/brain mcp -- --db .nexus-data/brain.db
```

## Data model (SQLite)

| Table | Content |
|---|---|
| `kg_nodes` | identity: `id` (`node_<hex>`, stable across versions), `type`, `key`, `current_version`, `status`, with `UNIQUE(type, key)` |
| `kg_node_versions` | append-only versions: `label`, `properties` JSON, `status`, `valid_from`, `valid_to`, `changeset_id`, `provenance` JSON |
| `kg_edges` | `type`, `from_id`, `to_id`, `properties`, `valid_from`, `valid_to`, `changeset_id`, `provenance`. Edges are **closed** (`valid_to`), never deleted |
| `kg_changesets` | every proposed change set, **applied and rejected**, with `seq`, `author`, `run_id`, `summary`, `ops`, `issues`, `stats`, `touched` (node and edge ids), `provenance` |
| `kg_fts` | FTS5 index (`unicode61`, diacritics removed) over key, label and flattened properties of the current version of **active** nodes |

### Versioning
- Updating an existing node creates version `n+1`. Version `n` gets `valid_to` and status `superseded`.
- Reads return the current version. `getNode(id).versions` returns the full history, newest first.
- `supersede_node` closes the target (status `superseded`) and adds a `SUPERSEDES` edge from the new fact to the old one.
- `retract_node` sets status `retracted` and closes all of the node's edges. `retract_edge` closes one edge.
- `brainVersion` is the `seq` of the last **applied** change set. Rejected change sets also get a `seq`, for ordering in the timeline, but they do not change `brainVersion`.

### Upsert semantics (important for writers)
- **New node**: create it. Leave `baseVersion` out, or set it to 0.
- **Existing node**: `baseVersion` **must equal the current `version`**. Take it from the node in your context packet or from `getNodeByKey`.
  - Properties are **shallow-merged**: sent keys overwrite existing ones, `null` deletes a key, and keys you don't send are kept.
- **Identical label and merged properties**: no-op, which is not an error even without `baseVersion`. Re-sending the same facts is safe.
- **Node already written earlier in the same change set**: the op amends that version, and no `baseVersion` is needed.
- **Superseded or retracted node**: the update creates a new version, but the node keeps its status and is not resurrected.
- **Ordering**: ops run in order, and a NodeRef may only point to a node created **earlier** in the same change set.

## Gatekeeper (`proposeChangeSet(principal, input)`)

| Code | When |
|---|---|
| `FORBIDDEN` | principal lacks `brain:write` |
| `SCHEMA` | `ChangeSetInputSchema` (zod) fails. `opIndex` points to the op |
| `MISSING_PROVENANCE` | `provenance.source === 'agent'` and `evidence` is empty |
| `INVALID` | an agent claims another `agentId`, or claims `source` `seed`/`human`; also self-loops, linking a retracted node, or superseding a node that is not active |
| `UNKNOWN_REF` | a NodeRef is not found and was not created earlier in the change set; also `retract_edge` with no active edge |
| `VERSION_CONFLICT` | an existing node is updated without `baseVersion` or with a stale one |
| `CONTRADICTION` | (a) the `statement` of an active BusinessRule is changed in place: create a new rule and `supersede_node` the old one. (b) two active Decisions share the same `topic`, unless one supersedes the other in the same change set; a Decision with property `status: 'superseded'` does not count as active. (c) an Incident with `status: 'resolved'` has no `RESOLVED_BY` edge to a Solution, either existing or created in the same change set |

Other behaviour:
- **Duplicate active edges** (same type, from and to) are skipped silently.
- **Atomicity**: all ops are validated and applied inside a single `BEGIN IMMEDIATE` transaction. Any issue causes a `ROLLBACK`, so nothing is applied.
- **Rejected change sets** are recorded with their issues.
- **Listeners**: `onChangeSet` fires for every change set, applied or rejected.
- **Provenance**: `provenance.agentId` and `runId` are filled in from the principal and the input when they are missing.

## ContextEngine (`buildContext(req)`)

The engine builds a packet in these steps:

1. **Seeds**:
   - `nodeIds`, `keys`
   - `files` → `file:<path>`
   - `components` → `component:<name>`
   - `signature` → Incidents with that `properties.signature`
   - `text` → top 5 FTS hits
2. **Expand**: breadth-first search up to `maxHops` over active edges, in both directions, limited to `edgeTypes` when that list is not empty. Out-of-scope nodes may be traversed but are never returned. Superseded nodes are only included with `includeHistory`.
3. **Scope**: keep only `scope.nodeTypes`. Dropped nodes are counted in `excludedByScope`.
4. **Rank**: seeds come first, then nodes by distance. BusinessRule and Decision get a +25 boost, recent Incidents a +5 to +20 boost. The list is then cut to `maxNodes`.
5. **Redact**: `scope.fields[type]` allow-lists apply, and any `token`, `mergeToken`, `secret` or `authorization` value becomes `•••`.
6. **Similar incidents**: added when `includeSimilarIncidents` is set and `Incident` is in `nodeTypes`. Components come from the seeds and from the components that contain seed files. Seed keys `incident:*` are excluded. Solutions and patterns are filtered by scope.
7. **History**: when `includeHistory` is set, previous versions are added to the trace and digest.
8. **Digest**: compact Spanish markdown with these sections:
   - Componentes y archivos
   - Reglas de negocio
   - Decisiones
   - Incidentes similares y soluciones
   - Patrones
   - Pruebas
   - Despliegues
   - Personas, agentes y procesos
   - Historial de versiones

   The digest also includes a recurrence warning when similar incidents exist.

The packet also carries a `trace` (one line per step), and `approxTokens = ceil(digest.length / 4)`.

**Invariant**: a packet never contains a node whose type is outside `scope.nodeTypes`. This covers `nodes`, `similarIncidents` (including their solutions and patterns), the digest, and the keys named in the trace. Tests assert this for every real agent card.

## Similar incidents (`findSimilarIncidents`)

`score` is the maximum of:
- `1.0` **"misma firma"**: same `signature`.
- `0.6` **"mismo componente"**: the Incident `AFFECTS` `component:<name>`, or its `components` property contains the name.
- `≤ 0.4` **"texto similar"**: an FTS candidate, scored as `0.4 × (fraction of query tokens found in the incident)`. Candidates below 25 % coverage are ignored.

Other rules:
- `excludeKeys` are skipped.
- `solutions` come from `RESOLVED_BY` edges; `patterns` come from `INSTANCE_OF` and `CAUSED_BY` edges.
- Results are sorted by score descending, then by `occurredAt` descending. The default `limit` is 5.

## Key conventions (INTEGRATION §7)

`company:<slug>` · `project:<slug>` · `app:<name>` · `repo:<owner/name>` · `service:<name>` · `component:<name>` ·
`file:<repo-relative path>` · `agent:<id>` · `user:<login>` · `process:<slug>` · `rule:<slug>` · `decision:<slug>` ·
`incident:<incidentId>` · `knownissue:<slug>` · `solution:<runId>` · `pattern:<slug>` · `testcase:<path>#<slug>` ·
`deployment:<sha>` · `library:<name>`. `typeForKey()` and `refFromKey()` are exported helpers.

## Property conventions (what GREEN writes; similarity and digest rely on them)

| Type | Properties |
|---|---|
| Incident | `title, signature, signatureText, errorName, errorMessage, severity, occurredAt, status ('resolved'\|'unresolved'), runId, rootCause, prUrl, mergeSha, iterations, components (string[])` |
| Solution | `summary, strategy ('patch'\|'structural'), prUrl, mergeSha, files (string[]), runId` |
| Pattern | `name, description, occurrences (number)` |
| TestCase | `path, name, kind ('regression'\|'unit')` |
| Deployment | `sha, url, verifiedAt` |
| Decision | `topic, status ('accepted'\|'superseded'), rationale` |
| BusinessRule | `statement, scope` |

| Edge | From → To |
|---|---|
| `AFFECTS` | Incident → Component \| File |
| `RESOLVED_BY` | Incident → Solution |
| `MODIFIES` | Solution → File |
| `VALIDATED_BY` | Solution → TestCase |
| `INSTANCE_OF` | Incident → Pattern |
| `RECURRENCE_OF` | Incident → Incident |
| `PRODUCED_BY` | Solution → Agent |
| `DEPLOYED_AS` | Solution → Deployment |
| `DECIDED_FOR` | Decision → Component |

A typical GREEN change set after a resolved run:
1. upsert the Solution.
2. upsert the Incident with `status: 'resolved'`.
3. add `AFFECTS`, `RESOLVED_BY`, `MODIFIES`, `PRODUCED_BY`, `VALIDATED_BY` and `DEPLOYED_AS`.
4. upsert or link a Pattern via `INSTANCE_OF`.
5. on recurrence, add `RECURRENCE_OF`.

When bumping `Pattern.occurrences` on an existing pattern, send `baseVersion`.

## Seed (§10–§11)

The seed contains 50 nodes and 102 edges, applied as 6 change sets authored by `seed` with `provenance.source: 'seed'`:
- FunnelChat, the `nexus-demo` project, the `juanccollazos` user and the `autonomous-maintenance` process.
- The app, repository and `checkout-api` service.
- 5 components with their files and `CONTAINS`/`DEPENDS_ON` edges.
- The 4 §10 business rules plus 4 engineering rules, linked by `GOVERNS`.
- 4 decisions with `topic`, `status` and `rationale`.
- The `vitest` and `typescript` libraries.
- 5 agents with `role` and `color`, linked by `MAINTAINED_BY`/`OWNS` edges.
- 7 test cases for `tests/{pricing,currency,checkout}.test.ts`.

There are **no incidents**: GREEN builds that history.

## Files

```
src/index.ts          createBrainService + exports
src/sqlite-brain.ts   BrainService implementation (reads, graph queries, listeners)
src/gatekeeper.ts     validation + atomic application of change sets
src/context.ts        ContextEngine + digest
src/similar.ts        similar-incident scoring
src/graph.ts          synchronous read model (rows → KGNode/KGEdge/ChangeSet, FTS)
src/db.ts             schema / pragmas
src/seed.ts           seed change sets
src/keys.ts, text.ts, paths.ts   helpers
src/cli/seed.ts       seed CLI
src/mcp/server.ts     MCP stdio server
test/*.test.ts        vitest suites
```
