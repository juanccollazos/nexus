# NEXUS — Integration Spec (frozen contracts for parallel implementation)

Source of truth for types: `packages/contracts/src/*` (TypeScript + zod). This document explains the
*behaviour* behind those types. **Nobody except the lead edits `packages/contracts`, `workflows/`, `config/policies.yaml`,
`scripts/dev.mjs`, root files or this document.** If you need something that is missing, define it locally in
your package and list it under "Contract gaps" in your final report.

Runtime: Node 22 (ESM, TypeScript executed with `tsx`, no build step). Package manager: pnpm 12 workspaces.
Import contracts as `@nexus/contracts` and `@nexus/contracts/skills/maintenance` (agents/UI only).
SQLite: use the built-in `node:sqlite` (`DatabaseSync`, FTS5 available). No native modules.
UI language: **Spanish**. Code, identifiers, logs: English.

---

## 1. Processes, ports, env

| Process | Dir | Port | Started by `scripts/dev.mjs` with |
|---|---|---|---|
| core | `apps/core` | 4000 | `NEXUS_PORT, NEXUS_URL, NEXUS_DATA_DIR, NEXUS_ROOT, NEXUS_MASTER_SECRET, NEXUS_INGEST_TOKEN, GITHUB_TOKEN, DEMO_REPO, DEMO_APP_URL` |
| BLUE | `agents/blue` | 4101 | common agent env (below), no GitHub token |
| RED | `agents/red` | 4102 | common + `GITHUB_TOKEN` |
| YELLOW | `agents/yellow` | 4103 | common + `GITHUB_TOKEN` |
| GREEN | `agents/green` | 4104 | common |
| VIOLET (Go) | `agents/violet` | 4105 | common (`bin/violet` or `go run .`) |
| ARQUITECTO | `agents/architect` | 4106 | common, no GitHub token (workflow builder, §13) |
| UI | `apps/ui` | 5173 | `VITE_NEXUS_URL`; Vite proxies `/api` → `http://localhost:4000` |

Common agent env: `AGENT_ID, AGENT_PORT, AGENT_URL, NEXUS_URL, NEXUS_AGENT_TOKEN, NEXUS_DATA_DIR, NEXUS_ROOT,
NEXUS_CLAUDE_BIN (claude-tarea), NEXUS_LLM_MODEL (sonnet), NEXUS_LLM_MAX_CONCURRENCY (3), NEXUS_LLM_TIMEOUT_SEC (300),
NEXUS_GIT_AUTHOR_EMAIL, DEMO_REPO, DEMO_APP_URL, CLAUDE_RESERVAS_AGENTE (nexus-<id>), CLAUDE_RESERVAS_ESPERA_MAX_MIN (10)`.
`NODE_OPTIONS=--disable-warning=ExperimentalWarning` (node:sqlite).

Data dir `.nexus-data/` (gitignored): `nexus.db` (core), `brain.db` (brain), `workspaces/<agentId>/…` (git clones),
`secrets.json` (launcher).

## 2. Auth

- `agentToken(id) = hex(HMAC-SHA256(NEXUS_MASTER_SECRET, id))`. Agents receive only their own token.
- Agent → core: `Authorization: Bearer <agentToken>`. Core finds the agent whose token matches (compute for every
  registered id, constant-time compare) → principal `{kind:'agent', id, permissions: effective}`.
- Core → agent (dispatch / tasks/get / tasks/cancel): `Authorization: Bearer <agentToken of that agent>`; the agent
  SDK rejects other tokens (401).
- Monitored app → core: header `x-nexus-ingest-token: <NEXUS_INGEST_TOKEN>`.
- UI: no auth (local demo; documented limitation). Responses must **redact** any property named `token`,
  `mergeToken`, `secret` or `authorization` (replace with `"•••"`) in node inputs/outputs, events and run records.
  The engine keeps the raw values internally for template evaluation.
- Effective permissions = card `permissions` ∩ `config/policies.yaml` grant (`default` grant if the agent is not listed).
- **Tunnel guard:** a request whose Host is not loopback or that carries `X-Forwarded-*` / `ngrok-*` headers is *public*;
  public requests may only reach `POST /api/incidents` (+ its CORS preflight) and `GET /api/health` (403 otherwise;
  opt-out `NEXUS_PUBLIC_API=1`). Ingest accepts only `source.repo` in `NEXUS_ALLOWED_REPOS` (default `DEMO_REPO`).
  Agent cards are fetched only from loopback URLs unless `NEXUS_ALLOW_REMOTE_AGENTS=1`.
- `bus:send` is enforced both on `POST /api/bus/send` and on `TaskResult.messages` (denied messages are stored as
  `failed` / `PERMISSION_DENIED` and never delivered).

## 3. Agent Registry

1. Agent starts its HTTP server, then `POST /api/agents/register {url: AGENT_URL}` (Bearer token), retrying with
   backoff until core answers.
2. Core fetches `${url}/.well-known/agent-card.json`, validates with `AgentCardSchema` + `getNexusProfile`, checks
   that the bearer token matches `profile.id`, computes effective/denied permissions, upserts the agent, emits `agent.updated`.
3. Heartbeat: `POST /api/agents/:id/heartbeat {status, resources}` every 10 s. No heartbeat for 30 s ⇒ `offline`.
4. Skill resolution: a node with `skill: X` (optionally `agent: id`) is executed by an **online** agent whose
   `profile.capabilities` contains X. None available ⇒ node `waiting` with progress "Sin agente disponible para X"
   for `NEXUS_AGENT_WAIT_SEC` (default 60), then fails with non-retryable `NO_AGENT`. Incident auto-trigger picks the
   highest workflow version whose skills (incl. subworkflows) all have an online provider (a `triggerVersions` pin wins).
   **Core must contain zero agent-specific logic** — adding VIOLET must not
   require touching `apps/core`.

## 4. A2A wire (see `contracts/src/a2a.ts`)

- `POST <card.url>` JSON-RPC 2.0. Methods: `message/send`, `tasks/get`, `tasks/cancel`.
- Dispatch: `message/send` with one DataPart `{ nexus: TaskDispatch }`, `metadata["nexus/skill"]`,
  `configuration.blocking=false`. Agent replies immediately with an `A2ATask` (`submitted`/`working`) and works async.
- Core polls `tasks/get {id}` every 1 s. `status.message` TextPart = progress text (→ `node.progress` event when it
  changes). If `status.message.metadata["nexus/waiting"] === true` the node shows `waiting` (e.g. LLM quota queue).
- `completed` ⇒ artifact named `nexus-result` with one DataPart = `TaskResult`. `failed` ⇒ artifact `nexus-result`
  with DataPart `{ error: TaskError }` (and `status.message` text).
- Timeout (node `timeoutSec`, also sent as `run.deadline`): core calls `tasks/cancel` and fails the attempt with
  `TIMEOUT` (retryable).

## 5. Workflow engine semantics ("NEXUS Flow")

Definitions: `workflows/*.yaml` (seed files) → `WorkflowDefinitionSchema`. Registry key `id@version`; store yaml +
sha256 hash + **provenance** (`seed | ai | manual | mixed`, §13); runs pin `workflowId + version`. Latest version is used
unless specified. Subworkflows resolved by `workflow` + `version`. Versions published by the workflow builder live only
in `nexus.db` (`workflow_defs`): a seed file never overwrites them, and `pnpm demo:reset --data` deletes them — export
them first (`GET /api/workflows/:id/yaml`).

**Templates.** Any string value inside `input`, `context.seeds`, `outputs` (recursively through arrays/objects)
may contain `{{ <JSONata> }}`. Exactly one template ⇒ raw value (object/array/number…); otherwise string
interpolation. `undefined` ⇒ `null`. Conditions (`when`, `condition`, loop `when`) are bare JSONata expressions.
Use the `jsonata` package (never `eval`). Evaluation scope:
```
inputs                      run inputs
nodes.<id>.status|output|iteration|summary
run.id | run.iteration | run.options      (run.iteration = current loop iteration, starts at 1)
loop.iteration | loop.feedback | loop.previous.<id>.output   (feedback = output of loop.feedback.node in the previous iteration; null on iteration 1)
```

**Dependency detection.** Edges = explicit `dependsOn` ∪ inferred from `nodes.<id>` references found in the node's
`input`, `context.seeds`, `when`, `condition` (regex `nodes\.([a-z][a-z0-9_]*)`). Mark inferred-only edges as
`kind:'inferred'`. Validate: unknown refs, self-refs, cycles (error with the cycle path). Compute topological
levels. Loops are validated separately: `to` must be an ancestor of `from`.

**Scheduling.** Event-driven loop: whenever a node reaches a terminal state, re-evaluate all `pending` nodes.
A node becomes `ready` according to its trigger rule over its deps' states:
- `all_success` (default): all deps `completed` ⇒ ready; any dep `failed|upstream_failed|blocked|cancelled` ⇒ `upstream_failed`; else if all deps terminal and some `skipped` ⇒ `skipped`.
- `all_done`: all deps terminal ⇒ ready.
- `none_failed_min_one_success`: all deps terminal, none failed/upstream_failed/blocked, ≥1 completed ⇒ ready; any failed ⇒ `upstream_failed`; else `skipped`.
When ready: evaluate `when` (false ⇒ `skipped`), resolve `input` → execute by kind. All ready nodes run **in parallel**.

**Node kinds.**
- `agent`: build context packet (§7) → persist `task.request` message → A2A dispatch → poll → result.
- `system`: call a connector registered in core (§6) with the resolved input; returns output object.
- `condition`: evaluate `condition` ⇒ output `{ result: boolean, value }`; always `completed` (eval error ⇒ failed).
- `gate`: call a gate (§6). Allowed ⇒ completed with output; denied ⇒ re-evaluate every 3 s while `waiting` up to
  `waitSec`, then `blocked`.
- `subworkflow`: create a child run (`parentRunId`, `parentNodeId`) with the resolved input as `inputs`; node status
  mirrors the child terminal status; node output = child `outputs`.

**Retries & timeouts.** On failure with `retryable !== false` and `attempt <= retry.max`: wait
`backoffSec * 2^(attempt-1)`, new attempt (new taskId). Every attempt is kept in history.

**Loops (control back-edges).** When node `loop.from` reaches `completed`, evaluate its loops **before** scheduling
its dependents. If `when` is true:
- if `run.iteration < maxIterations` (maxIterations = total executions of the region, including the first;
  `run.options.maxIterations` — the global setting — is a **ceiling**: `min(option, loop.maxIterations)`, never an override):
  `run.iteration += 1`; region = `loop.to` + all its DAG descendants (includes parallel siblings like `scope_check`
  and everything downstream such as `release`, `learn`); save their outputs to `loop.previous`; cancel any running
  task in the region; reset them to `pending` with the new iteration and attempt 1; if `feedback` is set, create a
  message of type `feedback.messageType` from the agent of `feedback.node` to the agent of `loop.to` with the
  feedback node output as `content.data`; emit `loop.iteration`. Results that later arrive for stale taskIds are ignored.
- else: emit `loop.iteration` with `exhausted: true`, set run outcome hint `exhausted`, continue normal scheduling.

**Run completion.** All nodes terminal ⇒ evaluate `outputs`; status `failed` if any node is `failed`/`blocked`,
else `completed`; `outcome` = `outputs.outcome` if it is a valid `RunOutcome`, `exhausted` if the hint is set and
outcome isn't `resolved`, else null. Persist and emit `run.updated`.

**Message routing (Communication System).** Every message is an `Envelope`, persisted, emitted as `message.created`,
status transitions emitted as `message.updated`.
1. Dispatch: `task.request` nexus → agent (`delivered` when sent, `acknowledged` when the agent task reports `working`/`completed`).
2. Completion: `task.result` (or `task.error`) agent → nexus.
3. Routing: when node N completes, for every dependent **agent** node D, create a message from
   `N.agentId ?? 'nexus'` to the agent resolved for D, type `N.message?.type ?? 'task.result'`, `content.summary` =
   N summary, `content.data` = N output (redacted), `nodeId = D`, status `queued`. When D is dispatched, all queued
   messages for D are included in `TaskDispatch.inbox` and marked `delivered`.
4. Agent outbound messages (`TaskResult.messages` or `POST /api/bus/send`): `to` = agent id or `role:<skill>`;
   persisted `queued`; delivered in the inbox of that agent's next dispatch within the same run (root run + children).
   Example: YELLOW → RED `qa.approval`.
5. Loop feedback messages (see Loops).

**Persistence.** Every transition is appended to `events` (global monotonically increasing `seq`). Tables (core):
`agents, workflow_defs, runs, node_states, node_tasks (each attempt with input/output/summary/error/llm usage),
messages, events, approvals, merge_tokens (sha256 of token only), context_packets, incidents, settings`.
`GET /api/runs/:id` flattens child-run nodes into `nodes` with ids `<parentNodeId>/<childNodeId>` and the graph
includes them with `parentId` (UI renders a group).

**Trigger by event.** Workflows with `trigger.event: incident.created` start automatically on new incidents if
`settings.autoTrigger` (default true), with `inputs.incident = IncidentView` and
`options.chaos = settings.chaosNextIncident` (then reset to false). Only the **latest** version of a workflow id is
triggered; the UI can start any version manually via `POST /api/runs`. Incident dedup: same `signature` while a
run for it is still running ⇒ `occurrences++`, no new run.

## 6. Built-in connectors & gates (core)

All connectors are pure functions of their input (+ brain/http access). They must not contain agent logic.

| `uses` | Input | Output | Notes |
|---|---|---|---|
| `incident.triage` | `{incident: IncidentView}` | `{incidentId, incidentKey:"incident:<id>", title, signature, signatureText, components[], files[], repo, baseUrl, request, error{name,message,stack}, severity, occurredAt, commitSha}` | Parse stack frames → repo-relative paths (strip `/var/task/`, ignore `node_modules`/`node:` frames, map `.js`→`.ts` when a `File` node `file:<path>.ts` exists). Components via Brain: `File` ←`CONTAINS`— `Component`. `signatureText = "<ErrorName>|<normalized message>|<top repo frame file>#<function>"` (lowercase, numbers/quoted literals → `#`); `signature = "sig_" + sha1(signatureText)[0..12]`. |
| `http.replay` | `{baseUrl, request{method,path,query?,body?}, expect:'failure'\|'success'}` | `{reproduced, status, bodyExcerpt, durationMs, error?}` | `reproduced` = status ≥ 500 when expect=failure (status < 500 when success). Never throws for HTTP/network errors (returns them). 15 s timeout. The replay is recorded in a 60 s ledger so the app's echo report of the same request does not count as a new occurrence. |
| `brain.similar_incidents` | `{signature, components[], text, excludeKeys[]}` | `{matches:[{key,title,score,reason,solutions:[{key,label}],patterns:[{key,label}]}], count, recurring}` | Delegates to `BrainService.findSimilarIncidents` (text search ignores the trailing ` — METHOD /path`). Matches < 0.3 are dropped; `recurring` = some match ≥ 0.5 (same signature 1.0, same component 0.6). |
| `scope.check` | `{allowed[], expected[], changed[], justified[{file,justification}], alwaysAllowed[] (prefixes)}` | `{ok, checked, outOfScope:[{file, justified, justification}]}` | `ok` = every changed file ∈ allowed ∪ expected, or starts with an alwaysAllowed prefix, or is justified. |
| `deploy.verify` | `{baseUrl, expectedSha, replay}` | `{verified, deployedSha, url, waitedMs, replay:{status, ok, bodyExcerpt}}` | Poll `GET ${baseUrl}/api/version` every 5 s until `sha` equals/starts with `expectedSha` (node timeout bounds it). Then replay the incident request (up to 3 retries on status 0/502/503/504, 3 s apart): must be < 500, else fail with `"Fix not effective in production"` (retryable:false). |

Workflow builder connectors (internal: registered in `app.ts` with live state, hidden from the catalog; §13):

| `uses` | Input | Output |
|---|---|---|
| `workflow.catalog` | `{}` | `{catalog: WorkflowCatalog, summary}` — skills of registered agents (trimmed io JSON Schemas), connectors and gates with descriptions, trigger events, workflows, message types, DSL JSON Schema, examples |
| `workflow.validate` | `{yaml, mode, targetId, declaredMissing[]}` | `WorkflowValidationReport` without `graph` (`{ok, publishable, issues[], workflowId, version, name, nodeCount, summary}`); strict mode; **never throws** on an invalid YAML (the builder loop needs `ok:false`) |

| `gate` | Input | Output |
|---|---|---|
| `merge.authorize` | `{repo, prNumber, headSha, requiredPermission, grantToSkill}` | allowed: `{allowed:true, approvalId, token, expiresAt, grantedTo}`; denied: reason |

`merge.authorize`: allowed iff an `approved` Approval exists for the **root run** whose approver currently holds
`requiredPermission` and whose subject matches `repo + prNumber + headSha` exactly. Then issue a one-time token
(32 random bytes hex), store only its sha256 with `{grantedTo: agent resolved for grantToSkill, repo, prNumber,
headSha, expiresAt = now + policies.gates["merge.authorize"].tokenTtlSec, used:false}`, emit `gate.evaluated`.
`POST /api/gates/merge/redeem` (caller needs `repo:merge` and must be `grantedTo`) validates hash, binding, expiry,
single use → `{ok:true}`. RED merges only after a successful redeem, passing `sha=headSha` to GitHub.

## 7. Company Brain integration

- Core creates the brain with `createBrainService({ dbPath: <data>/brain.db, seed: true })` from `@nexus/brain`
  (seeds only when empty) and talks to it only through `BrainService`.
- Context injection for agent nodes: `seeds` = resolved `context.seeds` (any of `ContextSeeds` keys; missing ⇒ `{}`);
  `scope` = agent profile `knowledgeScope` narrowed by policy; call `buildContext` → persist the packet
  (`context_packets` table, JSON) → emit `context.injected` → put it in `TaskDispatch.context`. Brain errors ⇒
  `context: null` + `log` warning (never fail the node).
- Agents may request more context with `POST /api/context` (brain:read) — always bounded by their scope; the packet
  is persisted and shown in the UI like injected ones.
- Writes: `POST /api/brain/changesets` (brain:write) → `proposeChangeSet(principal, input)`; result relayed as
  `brain.changeset` events (core subscribes with `onChangeSet`).

**Key conventions** (`type` → `key`): Company `company:<slug>`, Project `project:<slug>`, Application `app:<name>`,
Repository `repo:<owner/name>`, Service `service:<name>`, Component `component:<name>`, File `file:<repo-relative path>`,
Agent `agent:<id>`, User `user:<login>`, Process `process:<slug>`, BusinessRule `rule:<slug>`, Decision
`decision:<slug>`, Incident `incident:<incidentId>`, KnownIssue `knownissue:<slug>`, Solution `solution:<runId>`,
Pattern `pattern:<slug>`, TestCase `testcase:<path>#<slug>`, Deployment `deployment:<sha>`, Library `library:<name>`.

## 8. LLM provider (agents)

`ClaudeCliProvider.generate({system, prompt, schema (zod), purpose})`:
```
<NEXUS_CLAUDE_BIN> [if claude-tarea: "nexus:<agent>:<purpose>" --tipo nexus --estimado 1 --]
  -p --output-format json --json-schema '<z.toJSONSchema(schema)>' --model <NEXUS_LLM_MODEL>
  --system-prompt '<system>' --tools "" --setting-sources "" --strict-mcp-config
  --disable-slash-commands --no-session-persistence --max-turns <NEXUS_LLM_MAX_TURNS, default 4> [--effort <NEXUS_LLM_EFFORT>]
stdin = prompt (then close) · cwd = fresh temp dir · detached process group (kill group on timeout)
env += CLAUDE_RESERVAS_AGENTE, CLAUDE_RESERVAS_ESPERA_MAX_MIN
```
- stdout is one JSON object: `{type:"result", is_error, result, structured_output, total_cost_usd, usage:{input_tokens,
  output_tokens, cache_read_input_tokens,…}, modelUsage:{"<model>":{…}}, duration_ms}`. Use `structured_output`
  and validate with the zod schema. Failure if `exit≠0 || is_error || structured_output == null || zod fails`
  ⇒ one repair attempt (append the validation error to the prompt), then `LLM_INVALID_OUTPUT`.
- Exit 75 / 77 from claude-tarea ⇒ `LLM_QUOTA_UNAVAILABLE` (retryable). While the wrapper waits in its queue
  (stderr mentions waiting/cola), report progress with `nexus/waiting: true`.
- Max `NEXUS_LLM_MAX_CONCURRENCY` concurrent CLI processes per agent process; timeout `NEXUS_LLM_TIMEOUT_SEC`.
- Every call yields an `LLMCallRecord` (model from `modelUsage` keys, cost from `total_cost_usd`).
- Prompts > 100 KB must be trimmed (files are sent in full only when small; otherwise relevant excerpts).

## 9. Git / GitHub conventions (demo repo `juanccollazos/nexus-demo-shop`, public, default branch `main`)

- Clone via `https://github.com/<repo>.git`. BLUE/VIOLET: anonymous (read-only by construction). RED/YELLOW push
  with `git -c http.extraheader="AUTHORIZATION: basic <base64(x-access-token:$GITHUB_TOKEN)>" push …` — never store
  the token in `.git/config` or logs.
- Branch per run: `nexus/<runId>`; reused across iterations; push with `--force-with-lease`; find existing PR with
  `GET /repos/{repo}/pulls?head=juanccollazos:nexus/<runId>&state=open` before creating one.
- Commit identity: `NEXUS RED <NEXUS_GIT_AUTHOR_EMAIL>` / `NEXUS YELLOW <NEXUS_GIT_AUTHOR_EMAIL>`.
- PR title `[NEXUS] <plan.title>`; body: incident, root cause, plan steps, acceptance criteria, run link
  `http://localhost:5173/runs/<runId>`.
- YELLOW: may only commit files under `tests/` to `nexus/*` branches; posts commit status `nexus/qa`
  (`success`/`failure`) on the **final** head SHA; records the Approval via `POST /api/approvals` for that SHA.
- RED merge: `PUT /repos/{repo}/pulls/{n}/merge {merge_method:"squash", sha:<approved headSha>}` after redeeming the token.
- Branch protection on `main`: required status check `nexus/qa`, `strict:false`, `enforce_admins:true`, no required reviews.
- Tool-level guards (agent-sdk `RepoTool`): refuse writes outside `profile.constraints.writablePaths`
  (`"*"` = any), refuse pushes to `protectedBranches`, refuse operations not covered by effective permissions →
  `PERMISSION_DENIED` (non-retryable).

## 10. Demo app contract (`demo-app/` → `juanccollazos/nexus-demo-shop`, Vercel)

- Static UI `public/index.html` (Spanish) + Vercel Functions `api/*.ts` + domain logic `src/*.ts` + Vitest `tests/*.test.ts`.
  `npm test` = `vitest run` (must pass on `main` before the bugs are triggered). No `.github/workflows`.
- `POST /api/checkout` `{items:[{sku, quantity}], couponCode?, currency?}` → `{subtotal, discount, total, currency, formatted, warnings[]}`.
- `GET /api/version` → `{sha: VERCEL_GIT_COMMIT_SHA, ref, deployedAt, env}`. `GET /api/health` → `{ok:true}`.
- Real bugs (same component `pricing` for B1/B2 → recurrence):
  - **B1** unknown coupon (`"NOEXISTE"`): `src/pricing.ts#applyCoupon` reads `COUPONS[code].percent` → `TypeError`.
  - **B2** quantity `"2,5"` or `-1`: `src/pricing.ts#parseQuantity` returns NaN/negative → `computeTotals` throws `RangeError("Invalid total…")`.
  - **B3** currency `"EUR"`: `src/currency.ts#formatMoney` reads `CURRENCIES[c].symbol` → `TypeError`.
- Business rules (also seeded in the Brain): unknown coupons are ignored with a warning and never break checkout;
  max discount 50 %; quantities are integers 1–99; supported currencies COP and USD (others ⇒ HTTP 400 with a clear message).
- Monitoring: `withMonitoring(handler)` catches errors, builds an `IncidentReport` (`source.baseUrl =
  https://${VERCEL_PROJECT_PRODUCTION_URL}`, `source.repo`, `commitSha = VERCEL_GIT_COMMIT_SHA`, `request`,
  `error`), POSTs it to `${NEXUS_INGEST_URL}/api/incidents` with the ingest token (3 s timeout), responds 500
  `{error, incidentId, reported}`. Fallback: if `reported:false`, the page relays the report from the browser to a
  NEXUS URL saved in `localStorage` (`?nexus=<url>` sets it).
- Tunnel: `scripts/tunnel.mjs` starts ngrok on 4000 (static `NGROK_DOMAIN` if set), sets Vercel env
  `NEXUS_INGEST_URL` (+ `NEXUS_INGEST_TOKEN` from `.nexus-data/secrets.json`) and redeploys production when the URL changed.
- Core `GET /api/demo/scenarios` serves B1–B3 from `config/demo-scenarios.yaml` (core owns that file) and
  `POST /api/demo/trigger {scenarioId}` performs the real request against `DEMO_APP_URL`.

## 11. Brain seed (packages/brain)

Seed (only when empty) a realistic graph for the demo: Company `funnelchat`; Project `nexus-demo`; Application
`nexus-demo-shop`; Repository `juanccollazos/nexus-demo-shop`; Service `checkout-api`; Components `pricing`
(`src/pricing.ts`), `currency` (`src/currency.ts`), `catalog` (`src/catalog.ts`), `monitoring` (`src/monitor.ts`),
`checkout-endpoint` (`api/checkout.ts`) with `File` nodes and `CONTAINS`/`DEPENDS_ON` edges; BusinessRules from §10
`GOVERNS` their components; Decisions (`decision:vercel-functions`, `decision:vitest`, `decision:monitoring-to-nexus`);
Libraries (`vitest`, `typescript`); Agents (blue, red, yellow, green, violet) with `MAINTAINED_BY`/ownership edges;
User `juanccollazos`; Process `autonomous-maintenance`; TestCases for the existing test files. **No incidents** —
history is built by GREEN. All seed facts have `provenance.source = "seed"`.

## 12. Ownership (Wave 1)

| Owner | Writes only in |
|---|---|
| Lead | root files, `packages/contracts`, `workflows/`, `config/policies.yaml`, `scripts/dev.mjs`, `docs/INTEGRATION.md`, all `agent-card.json` |
| Research | `docs/research/`, `docs/ARCHITECTURE.md`, `docs/adr/` |
| Core | `apps/core/`, `config/demo-scenarios.yaml` |
| Brain | `packages/brain/` |
| Agents TS | `packages/agent-sdk/`, `agents/{blue,red,yellow,green}/` (except `agent-card.json`) |
| VIOLET | `agents/violet/` (except `agent-card.json`) |
| Demo app | `demo-app/` (separate git repo), `scripts/tunnel.mjs`, `scripts/demo-*.mjs` |
| UI | `apps/ui/` |

Adding a dependency: `pnpm --filter <your-package> add <dep>` (never at the root). Do not commit (the lead
commits). Each final report must include: what was built, how to run/test it, test results, contract gaps, known
limitations, and anything another owner must do.

## 13. Workflow builder (prompt with AI + manual edits) — ADR-0008

**Drafts.** A draft (`wfd_<hex>`) is a sequence of revisions of ONE workflow YAML: revision 0 `base` (the published
version a `modify` draft starts from), then `ai` revisions (one builder run each) and `manual` revisions (YAML text or
node operations). Revision status: `generating | ready | invalid | failed`. One `generating` revision per draft (409
`GENERATING`). Manual saves and node edits carry `baseRevision` = current head (409 `STALE_REVISION` otherwise).
Tables `workflow_drafts`, `workflow_draft_revisions` (schema v2; `workflow_defs.provenance` added by migration).

**Builder workflow** `workflows/workflow-builder.v1.yaml` (internal, no trigger, reserved id): `catalog` (system) →
`design` (agent, skill `workflow.design`, message `workflow.draft`) → `validate` (system), loop `fix_validation`
(`validate → design` while `ok = false`, max 3, feedback message `workflow.validation`). `DraftService.prompt` starts
it with inputs `{draftId, mode, prompt, history, baseYaml, currentYaml, targetId}`; `onRunFinished` stores the
ARQUITECTO output (`WorkflowDesignOutput`: `yaml, summary, changes[], assumptions[], missingCapabilities[], questions[]`)
re-validated in non-strict mode. 503 `ARCHITECT_OFFLINE` when no online agent provides `workflow.design`.

**Validation** (`apps/core/src/workflows/validate.ts`, issues with YAML line/col, Spanish messages):
YAML parse · schema · DAG (unknown refs, cycles, loops) · skills provided by a registered agent (error; **blocker**
when declared in `missingCapabilities`; warning when no provider is online) · pinned agent · connectors · gates ·
subworkflows (exist, not self, not reserved, **no indirect cycle** a → b → a through published versions; the engine
also caps subworkflow nesting at 5) · JSONata syntax of `when`/`condition`/loop `when`/`trigger.filter`/every
`{{ }}` · conditions written with braces · unknown expression roots (warning) · `loop.*` outside a loop region (warning)
· message types · loop feedback ancestry (warning) · **skip cascade** (`all_success` node depending on a node with
`when`: error in strict/builder mode, warning by hand) · `nodes.X.output` of an optional X without `nodes.X.status`
(warning) · unknown / duplicate trigger events, missing `outputs.outcome` (warnings) · `required` skill inputs not
passed (warning) · literal `baseUrl` on `http.replay`/`deploy.verify` and literal values under secret-looking keys
(warnings) · ids (`modify` keeps `targetId`, `create` needs a new id, reserved ids) · ≤ 60 nodes, ≤ 64 KB. Internal
capabilities (builder connectors, the `workflow.design` skill) are not usable by authored workflows. The validator
never throws (alias bombs and parse failures become `YAML_PARSE` issues).
`ok` = no errors; `publishable` = no errors and no blockers. At most 50 revisions per draft (409 `TOO_MANY_REVISIONS`).
A failed `POST /api/workflow-drafts` leaves no draft behind. Manual edits and `setVersion` keep the author's text
except the changed lines, and fall back to the re-stringified document whenever that would change the data.

**Publish.** `POST /api/workflow-drafts/:id/publish {revision}` re-validates (422 `NOT_PUBLISHABLE` with the issues),
refuses a modify draft whose base is no longer the latest version unless `force` (409 `BASE_OUTDATED`), stamps
`version = max+1` in the YAML text (comments preserved), registers it with `registerNew` (never overwrites, 409
`VERSION_EXISTS`) and its provenance `{origin, draftId, revision, prompts[], author, parentVersion, note, publishedAt}`,
closes the draft and emits `workflow.published`. Runs already started keep their pinned version. A
`settings.triggerVersions` pin still wins for incident triggers (the draft view exposes it as `pinnedTriggerVersion`).

**Text, never the parsed definition.** API JSON masks keys named token/secret/authorization (`release` has
`mergeToken: "{{ … }}"`), so drafts, diffs, edits and publishing always work on the YAML text.

**Endpoints** (UI-facing, no agent auth; the tunnel guard keeps them off public hosts): `GET /api/workflow-catalog`,
`POST /api/workflows/validate`, `GET /api/workflows/:id/yaml`, `GET|POST /api/workflow-drafts`,
`GET /api/workflow-drafts/:id`, `GET /api/workflow-drafts/:id/revisions/:rev`, `POST /api/workflow-drafts/:id/prompt`,
`PUT /api/workflow-drafts/:id`, `POST /api/workflow-drafts/:id/edits`, `GET /api/workflow-drafts/:id/diff?from=base|<rev>&to=<rev>`,
`POST /api/workflow-drafts/:id/publish`, `POST /api/workflow-drafts/:id/discard`. Events: `workflow.draft.updated`,
`workflow.published` (global, `runId: null`).

