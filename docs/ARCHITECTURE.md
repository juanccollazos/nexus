# NEXUS — Arquitectura

> Plataforma de orquestación multiagente y *Project Intelligence* para FunnelChat. MVP de demostración:
> **Autonomous Software Maintenance** (incidente real en producción → análisis → corrección → QA con
> retroalimentación → release protegido → deploy verificado → aprendizaje en el Company Brain).
> **Giro conceptual (02-12-2026):** NEXUS pasa a ser la plataforma de agentes de Funnelchat, con una librería de agentes,
> workflows armados **por prompt con IA** y a mano, decisiones, ruteo de modelos, discusión acotada y el Cerebro de la
> empresa. Ver [research/05](research/05-plataforma-de-agentes-y-workflows.md). El primer incremento es el constructor de
> workflows ([ADR-0008](adr/0008-constructor-de-workflows-por-prompt.md)).
>
> Documentos relacionados: especificación de comportamiento [`INTEGRATION.md`](INTEGRATION.md) · contratos
> `packages/contracts/src/*` · investigación [`research/`](research/) · decisiones [`adr/`](adr/).

---

## 1. Visión y principios

NEXUS es la **capa de control neutral** entre agentes de IA heterogéneos: no implementa agentes, los registra, les
despacha trabajo, media su comunicación, gobierna lo que pueden hacer y mantiene la memoria organizativa. La
filosofía Unix guía el diseño: **piezas mínimas, cada una con una responsabilidad, compuestas mediante contratos de
texto estándar**.

| Principio Unix | Cómo se manifiesta en NEXUS |
|---|---|
| Haz una cosa y hazla bien | Cada agente tiene **una** responsabilidad (BLUE analiza, RED escribe código, YELLOW valida, GREEN aprende, VIOLET revisa seguridad). El core no contiene lógica de ningún agente. |
| Composición mediante interfaces universales | El "pipe" de NEXUS es el contrato de cable: **A2A** (JSON‑RPC), **MCP**, REST, SSE y **YAML** de workflows. Cualquier proceso que hable A2A y publique una Agent Card es un agente. |
| Texto como formato universal | Workflows en YAML versionado; mensajes y eventos en JSON validado por esquema (zod/JSON Schema); todo es legible y diffeable. |
| Mecanismo, no política | El motor ejecuta grafos genéricos; la política (permisos, scopes, gates) vive en `config/policies.yaml` y en las cards, no en el código. |
| Silencio salvo lo importante / transparencia | Cada transición se persiste como evento y se emite por SSE: nada ocurre "por debajo". |
| Reemplazabilidad | Motor, bus, Brain y proveedor LLM detrás de interfaces (`MessageBus`, `BrainService`, `LLMProvider`): SQLite → Postgres, bus → NATS, motor → Temporal sin tocar agentes ni UI. |

**Criterios de éxito verificables:** (A) añadir un agente nuevo = card + entrada de política + versión de workflow,
**cero cambios en `apps/core`**; (B) el agente puede estar escrito en otro lenguaje (VIOLET en Go).

---

## 2. Vista de componentes

```mermaid
flowchart LR
  subgraph EXT["Sistemas externos"]
    APP["App monitorizada<br/>nexus-demo-shop (Vercel)"]
    NGROK["ngrok<br/>túnel público"]
    GH["GitHub<br/>repo, PR, commit status,<br/>branch protection"]
    VC["Vercel<br/>Git integration, auto-deploy"]
    CLI["claude-tarea →<br/>Claude Code CLI"]
  end

  subgraph CORE["apps/core — NEXUS Core (Fastify :4000)"]
    ING["Ingest<br/>/api/incidents"]
    REG["Agent Registry<br/>cards, heartbeat, skills"]
    ENG["NEXUS Flow Engine<br/>DAG + loops + gates"]
    POL["Policy & Gates<br/>permisos efectivos,<br/>merge.authorize"]
    BUS["Message Bus / Router<br/>Envelope, inbox"]
    CON["Connectors<br/>triage, replay, scope,<br/>similar, deploy.verify"]
    EVS["Event Store<br/>events seq + SQLite"]
    API["REST API + SSE<br/>/api/*, /api/stream"]
  end

  subgraph BRAIN["packages/brain — Company Brain"]
    GK["Gatekeeper<br/>changesets"]
    CTX["ContextEngine<br/>scoping por agente"]
    KS["KnowledgeStore<br/>grafo bitemporal SQLite + FTS5"]
    MCP["Servidor MCP<br/>herramientas de lectura"]
  end

  subgraph AGENTS["Agentes (procesos A2A independientes)"]
    BLUE["BLUE :4101<br/>Análisis (TS)"]
    RED["RED :4102<br/>Implementación (TS)"]
    YEL["YELLOW :4103<br/>QA (TS)"]
    GRN["GREEN :4104<br/>Conocimiento (TS)"]
    VIO["VIOLET :4105<br/>Seguridad (Go)"]
  end

  UI["apps/ui — React 19 + React Flow + Cytoscape (:5173)"]

  APP -- "IncidentReport firmado" --> NGROK --> ING
  ING --> ENG
  ENG <--> REG
  ENG <--> POL
  ENG <--> BUS
  ENG --> CON
  ENG --> EVS
  BUS --> EVS
  EVS --> API
  API -- "SSE + REST" --> UI
  CON -- "BrainService" --> BRAIN
  ENG -- "buildContext" --> CTX
  CTX --> KS
  GK --> KS
  MCP --> KS
  CON -- "replay / /api/version" --> APP

  ENG == "A2A JSON-RPC<br/>message/send, tasks/get" ==> BLUE & RED & YEL & GRN & VIO
  BLUE & RED & YEL & GRN & VIO -. "register, heartbeat,<br/>bus/send, approvals, changesets" .-> API

  RED -- "branch, commit, PR, merge(sha)" --> GH
  YEL -- "tests/**, status nexus/qa" --> GH
  VIO -. "diff público" .-> GH
  GH -- "push a main" --> VC --> APP
  BLUE & RED & YEL & GRN & VIO -- "LLM estructurado" --> CLI
```

| Componente | Responsabilidad | Interfaz principal | Ruta |
|---|---|---|---|
| **Ingest** | Recibe `IncidentReport` (token de ingesta), deduplica por firma, crea `incident.created` | `POST /api/incidents` | `apps/core` |
| **Agent Registry** | Descarga y valida la Agent Card A2A + perfil NEXUS, calcula permisos efectivos, heartbeat (offline a 30 s), resuelve `skill → agente online` | `POST /api/agents/register`, `/heartbeat` | `apps/core` |
| **NEXUS Flow Engine** | Carga YAML versionados, infiere dependencias, valida aciclicidad, programa nodos listos en paralelo, reintentos, timeouts, loops, subworkflows | `WorkflowDefinitionSchema`, `POST /api/runs` | `apps/core` |
| **Policy & Gates** | `efectivos = card ∩ policies.yaml`; gate `merge.authorize` (aprobación ligada al SHA → token de un solo uso) | `config/policies.yaml`, `POST /api/gates/merge/redeem` | `apps/core` |
| **Message Bus / Router** | Persiste `Envelope`s, enruta resultados a dependientes, resuelve `role:<skill>`, entrega en `inbox` | `MessageBus`, `POST /api/bus/send` | `apps/core` |
| **Connectors** | Funciones puras de sistema: `incident.triage`, `http.replay`, `brain.similar_incidents`, `scope.check`, `deploy.verify` | nodos `kind: system` | `apps/core` |
| **Event Store + SSE** | Log append‑only con `seq` global; streaming con `Last-Event-ID`; replay | `GET /api/stream`, `/api/runs/:id/events` | `apps/core` |
| **KnowledgeStore** | Grafo de propiedades bitemporal, versionado append‑only, FTS5 | `BrainService` | `packages/brain` |
| **ContextEngine** | Construye el `ContextPacket` acotado por el `knowledgeScope` de cada agente | `buildContext()` | `packages/brain` |
| **Gatekeeper** | Valida y aplica changesets atómicos (esquema, referencias, concurrencia, contradicciones, procedencia) | `proposeChangeSet()` | `packages/brain` |
| **Servidor MCP** | Expone el Brain como herramientas de solo lectura acotadas | MCP (stdio / Streamable HTTP) | `packages/brain` |
| **Agent SDK** | Servidor A2A, cliente de core, `LLMProvider`, `RepoTool` con guardas de permisos | librería | `packages/agent-sdk` |
| **UI** | 6 vistas: Workflow, Constructor, Agentes, Comunicaciones, Company Brain, Ejecuciones (en español) | REST + SSE | `apps/ui` |
| **Constructor de workflows** | Borradores con revisiones (IA o manuales), validación contra la plataforma real, diff, publicación de `id@N+1` con procedencia. El propio constructor es un workflow (`workflow-builder@1`: catálogo → ARQUITECTO → validación, con bucle de corrección) | `/api/workflow-drafts`, `/api/workflow-catalog`, `/api/workflows/validate` | `apps/core/src/workflows`, `agents/architect` |

---

## 3. El workflow: DAG de dependencias + ciclo de control

Definición: `workflows/autonomous-maintenance.v1.yaml` (v2 añade VIOLET) y `workflows/release.v1.yaml`.

```mermaid
flowchart LR
  subgraph release["release (subworkflow)"]
    authorize["authorize<br/>(gate qa:approve @ headSha)"] --> merge["merge<br/>RED"] --> verify["verify_deploy<br/>(system)"]
  end
  triage["triage<br/>(system)"] --> reproduce["reproduce<br/>(system: replay prod)"]
  triage --> similar["similar_incidents<br/>(system: Brain)"]
  reproduce --> analyze["analyze<br/>BLUE"]
  similar --> analyze
  analyze --> implement["implement<br/>RED"]
  implement --> qa["qa<br/>YELLOW"]
  implement --> scope["scope_check<br/>(system)"]
  implement -. "solo v2" .-> security["security<br/>VIOLET (Go)"]
  qa --> decide{"decide<br/>¿criterios?"}
  scope --> decide
  security -. "v2" .-> decide
  decide -- "true" --> release
  release --> learn["learn<br/>GREEN · trigger all_done"]
  decide == "LOOP qa_feedback: false · máx 3 · feedback qa.report" ==> analyze
```

**Dos tipos de arista, dos semánticas:**

| | Arista de dependencia (DAG) | Back‑edge de control (`loops[]`) |
|---|---|---|
| Origen | `dependsOn` explícito ∪ **inferido** de `{{ nodes.X.output… }}` en `input`, `context.seeds`, `when`, `condition` | Declaración `loops: [{from, to, when, maxIterations, feedback}]` |
| Validación | Aciclicidad (error con la ruta del ciclo), referencias desconocidas, niveles topológicos | `to` debe ser ancestro de `from` |
| Ejecución | Nodo `ready` según trigger rule (`all_success`, `all_done`, `none_failed_min_one_success`) | Al completarse `from`, si `when` y `iteration < max`: `iteration+1`, se resetea la **región** = `to` + todos sus descendientes (incluye hermanos paralelos como `scope_check` y lo de abajo: `release`, `learn`), se guardan salidas en `loop.previous`, se cancela lo que corra y se crea el mensaje de feedback (`qa.report` YELLOW→BLUE) |
| Visualización | Línea continua (inferida: tono distinto) | Punteada animada "intento 2/3" |

Semántica del motor: estados `pending | ready | running | waiting | completed | failed | skipped | blocked | cancelled`
(+ `upstream_failed`); todos los nodos listos corren **en paralelo**; reintentos con backoff `backoffSec·2^(n-1)` y un
`taskId` nuevo por intento (los resultados de tareas obsoletas se ignoran); timeouts ⇒ `tasks/cancel` + `TIMEOUT`;
nodos `gate` re‑evaluados cada 3 s en `waiting` hasta `waitSec` y luego `blocked`; `subworkflow` = run hijo
(`parentRunId`), aplanado en la vista como `<padre>/<hijo>`. Plantillas `{{ JSONata }}` (nunca `eval`). Definiciones
versionadas (`id@version` + sha256); cada run fija su versión; el trigger `incident.created` usa la última.

---

## 4. Secuencia del flujo de mantenimiento (con fallo de QA y release protegido)

```mermaid
sequenceDiagram
  autonumber
  participant APP as App (Vercel)
  participant NX as NEXUS Core
  participant BR as Company Brain
  participant B as BLUE
  participant R as RED
  participant Y as YELLOW
  participant GH as GitHub
  participant VC as Vercel
  participant G as GREEN

  APP->>NX: POST /api/incidents (vía ngrok, token de ingesta)
  NX->>NX: run autonomous-maintenance v1 · triage (firma, componentes)
  par reproduce
    NX->>APP: http.replay (espera fallo 5xx)
  and similar_incidents
    NX->>BR: findSimilarIncidents(signature, components)
  end
  NX->>BR: buildContext(scope BLUE) → ContextPacket persistido
  NX->>B: A2A message/send {TaskDispatch + contexto}
  loop polling 1 s
    NX->>B: tasks/get → progreso / nexus-result
  end
  B-->>NX: Plan (causa raíz, recurrencia, archivos, estrategia)
  NX->>R: dispatch implement · inbox = [plan]
  R->>GH: rama nexus/runId, commit, push, PR
  R-->>NX: changes (prNumber, headSha, changedFiles)
  par qa
    NX->>Y: dispatch qa · inbox = [changes]
    Y->>GH: checkout PR, vitest + tests de regresión en tests/
    Y->>GH: status nexus/qa = failure (headSha)
    Y-->>NX: verdict fail + informe (tests, ubicación, logs)
  and scope_check
    NX->>NX: scope.check(plan vs archivos cambiados)
  end
  NX->>NX: decide = false → loop qa_feedback (iteración 2/3)
  NX->>B: dispatch analyze · inbox = [qa.report de YELLOW]
  B-->>NX: plan revisado
  NX->>R: implement (misma rama y PR, push --force-with-lease)
  R->>GH: nuevo commit → nuevo headSha
  NX->>Y: qa (iteración 2)
  Y->>GH: status nexus/qa = success (headSha final)
  Y->>NX: POST /api/approvals {repo, PR, headSha}
  Y-->>NX: verdict pass + mensaje qa.approval → RED
  NX->>NX: decide = true → subworkflow release
  NX->>NX: gate merge.authorize: aprobación qa:approve para repo+PR+headSha
  NX->>R: dispatch merge · token de un solo uso (TTL 900 s)
  R->>NX: POST /api/gates/merge/redeem (token, binding, expiración, uso único)
  R->>GH: PUT merge {squash, sha = headSha aprobado}
  GH->>GH: branch protection exige nexus/qa = success
  GH->>VC: push a main → build y deploy de producción
  loop cada 5 s hasta el SHA
    NX->>APP: GET /api/version
  end
  NX->>APP: replay de la petición del incidente (debe ser menor que 500)
  NX->>G: dispatch learn (trigger all_done) · contexto con historia
  G->>NX: POST /api/brain/changesets (incidente, causa, solución, tests, deployment, patrón)
  NX->>BR: proposeChangeSet → Gatekeeper → aplicado (seq+1)
  NX-->>NX: evento brain.changeset → UI
```

Segundo incidente (B2, mismo componente `pricing`): `similar_incidents` devuelve B1 con su solución y patrón → BLUE
recibe la historia en su `ContextPacket`, cita el incidente previo y su política exige una solución **estructural**.

---

## 5. Modelo de datos (resumen)

**Contratos de cable** (`packages/contracts`, zod): `AgentCard` + extensión `agent-profile/v1`; `Envelope` (id,
`traceId/spanId` W3C, `runId/taskId/nodeId/iteration`, `from/to`, `type`, `content{summary,data}`, `artifacts[]`,
`status`, timestamps); `TaskDispatch` (envelope, skill, run info con `deadline`, input, `ContextPacket`, `inbox`);
`TaskResult` (output, summary, artifacts, mensajes salientes, `usage.llmCalls[]`, logs); `TaskError` (código,
`retryable`); `WorkflowDefinition`; `NexusEvent` (catálogo cerrado de 16 tipos); DTOs del Brain y `BrainService`.

| Almacén | Tablas | Notas |
|---|---|---|
| `nexus.db` (core) | `agents, workflow_defs, runs, node_states, node_tasks, messages, events, approvals, merge_tokens, context_packets, incidents, settings` | `events.seq` global monótono = fuente de verdad del replay; `merge_tokens` guarda solo sha256 |
| `brain.db` (Brain) | `kg_nodes, kg_node_versions, kg_edges, kg_changesets` + índice FTS5 | Versiones append‑only (`active/superseded/retracted`, `validFrom/validTo`, `changesetId`, procedencia); `changeset.seq` = versión del Brain |
| `workspaces/<agente>/` | Clones git por agente | Nunca se guarda el token en `.git/config` (cabecera `http.extraheader` por comando) |

Ontología del Brain: 19 tipos de nodo (Company, Project, Application, Repository, Service, Component, File, Agent,
User, Process, BusinessRule, Decision, Incident, KnownIssue, Solution, Pattern, TestCase, Deployment, Library) y 21
de arista (`CONTAINS`, `DEPENDS_ON`, `GOVERNS`, `AFFECTS`, `CAUSED_BY`, `RESOLVED_BY`, `RECURRENCE_OF`,
`VALIDATED_BY`, `SUPERSEDES`…). Claves estables `tipo:slug` (p. ej. `component:pricing`). Detalle:
[research/02](research/02-company-brain.md).

---

## 6. Modelo de seguridad y permisos (defensa en capas)

Ninguna capa es suficiente sola; un agente comprometido o un LLM que "alucina" debe chocar con varias.

| # | Capa | Mecanismo | Qué impide |
|---|---|---|---|
| 1 | **Identidad** | `agentToken = HMAC-SHA256(master, agentId)`; core verifica en tiempo constante y que el token corresponda al `profile.id` de la card; core→agente usa el token del agente (401 si no coincide) | Suplantar a otro agente |
| 2 | **Solicitud en la card** | El agente declara `permissions` solicitados (no se concede nada no pedido) | Escalada implícita |
| 3 | **Concesión por política** | `efectivos = solicitados ∩ policies.yaml` (admin); los denegados se muestran (VIOLET pide `bus:send` y se le niega) | Que un agente se auto‑otorgue permisos |
| 4 | **Distribución de secretos** | El launcher entrega a cada proceso solo los secretos de su política: BLUE/GREEN/VIOLET **sin token de GitHub** (clon anónimo de repo público); RED/YELLOW con `GITHUB_TOKEN` | Que un agente de lectura pueda escribir aunque quiera |
| 5 | **Guardas en herramientas** (`RepoTool`) | `writablePaths` (YELLOW solo `tests/`), `protectedBranches` (`main`), operación cubierta por permisos efectivos → `PERMISSION_DENIED` no reintentable | Acciones fuera del rol aunque el prompt lo pida |
| 6 | **Alcance de conocimiento** | ContextEngine + `knowledgeScope` (estrechable por política); `POST /api/context` también acotado | Fuga de contexto entre roles |
| 7 | **Escritura del Brain** | Solo `brain:write` (GREEN) vía Gatekeeper con procedencia obligatoria; rechazos auditados | Envenenar la memoria organizativa |
| 8 | **Gate de release** | `merge.authorize`: exige una Approval de un principal que **hoy** tenga `qa:approve`, para `repo + PR + headSha` exactos | Merge sin QA o de un commit distinto al aprobado |
| 9 | **Token de merge** | 32 bytes aleatorios, solo se guarda su sha256, ligado a `grantedTo` (agente con `code.merge`), repo, PR, SHA, TTL 900 s, **un solo uso** (`redeem`) | Reutilizar o transferir la autorización |
| 10 | **Merge con SHA esperado** | `PUT /pulls/{n}/merge {sha: headSha}` | Carrera: commit nuevo entre aprobación y merge |
| 11 | **Branch protection en GitHub** | `main` exige status `nexus/qa=success`, `enforce_admins: true`, `strict: false` | Merge fuera de NEXUS (incluido el admin) sin check verde |
| 12 | **Verificación del deploy** | `/api/version` debe servir el SHA del merge y el replay del incidente debe dar < 500 | Declarar éxito sin evidencia en producción |
| 13 | **Redacción** | `token`, `mergeToken`, `secret`, `authorization` → `•••` en API, eventos y runs | Fugas por la UI/logs |
| 14 | **LLM sin herramientas** | La CLI corre con `--tools ""`, sin MCP, sin settings, cwd temporal, `--max-turns 1`, salida con JSON Schema | Que el texto del incidente (input no confiable) dispare acciones |

Escenarios "¿qué pasa si…?":

| Situación | Resultado |
|---|---|
| RED empuja otro commit después de la aprobación de QA | El `headSha` cambia → el gate no encuentra Approval para ese SHA → `blocked`; y GitHub rechaza el merge con `sha` distinto |
| YELLOW (o su LLM) intenta modificar `src/` | `RepoTool` → `PERMISSION_DENIED` (no reintentable) |
| BLUE intenta hacer push | No tiene credenciales: clon anónimo |
| Un mensaje de error malicioso intenta *prompt injection* | El LLM no tiene herramientas; su salida es un JSON validado; `scope.check`, QA, gate y branch protection siguen aplicando |
| GREEN propone una regla de negocio contradictoria | Gatekeeper → `CONTRADICTION` (rechazo registrado); debe usar `supersede_node` con motivo |
| Se reutiliza un token de merge | `redeem` falla (usado/expirado/binding distinto) |

---

## 7. Observabilidad

Event store propio + SSE + UI; IDs W3C por mensaje; coste/tokens por llamada LLM; `ContextPacket` persistido
("qué información usa cada agente"); replay por eventos. Mapeo a OpenTelemetry GenAI preparado (exportación OTLP en
P2). Análisis completo y ruta de adopción (Jaeger, Langfuse): [research/04](research/04-observabilidad.md).

---

## 8. Decisiones de arquitectura

| ADR | Decisión | Alternativas principales | Investigación |
|---|---|---|---|
| [0001](adr/0001-motor-orquestacion-propio.md) | Motor de orquestación propio y ligero ("NEXUS Flow") | Temporal, LangGraph, MS Agent Framework, Prefect, n8n | [01](research/01-orquestacion.md) |
| [0002](adr/0002-a2a-mcp-interoperabilidad.md) | A2A (control) + MCP (herramientas/contexto) como contratos de interoperabilidad; mediador | REST propio, P2P, gRPC | [03](research/03-comunicacion.md) |
| [0003](adr/0003-company-brain-grafo-bitemporal.md) | Brain = grafo de propiedades bitemporal en SQLite + FTS5 detrás de `BrainService` | Neo4j, Postgres+pgvector, Graphiti, Mem0 | [02](research/02-company-brain.md) |
| [0004](adr/0004-bus-en-proceso-sse.md) | Bus en proceso persistido + SSE detrás de `MessageBus` | NATS JetStream, Kafka, Redis Streams, RabbitMQ | [03](research/03-comunicacion.md) |
| [0005](adr/0005-llm-claude-cli-claude-tarea.md) | LLM vía Claude Code CLI (`claude-tarea`) detrás de `LLMProvider` | SDK Anthropic, AI SDK | — |
| [0006](adr/0006-controles-de-release-reales.md) | Controles de release reales (aprobación ligada al SHA, token de un solo uso, branch protection, verificación de deploy) | Simulación, GitHub Actions | — |
| [0007](adr/0007-core-typescript-agente-go.md) | Core en TypeScript + agente VIOLET en Go; migración del core a Go/Temporal post‑demo | Todo TS, core en Go | [01](research/01-orquestacion.md) |
| [0008](adr/0008-constructor-de-workflows-por-prompt.md) | Workflows por prompt con el agente ARQUITECTO (el constructor es un workflow), validados contra la plataforma, editables a mano y publicados por una persona con procedencia | Endpoint directo con LLM en el core, formato intermedio propio, IA que publica | [05](research/05-plataforma-de-agentes-y-workflows.md) |

---

## 9. Reutilizado vs construido

| Reutilizado (estándar o librería) | Para qué |
|---|---|
| **A2A** (protocolo 0.3, JSON‑RPC) | Contrato core ↔ agentes, Agent Cards, extensiones |
| **MCP** (`@modelcontextprotocol/sdk`) | Brain como herramientas |
| Fastify 5, zod 4, `jsonata`, `yaml` | API, validación, expresiones seguras sin `eval`, YAML |
| `node:sqlite` (FTS5 incluido) | Persistencia de core y Brain sin módulos nativos |
| React 19, Vite, Tailwind 4, `@xyflow/react` + elkjs, Cytoscape.js + fcose, zustand, lucide | UI |
| Vitest, tsx, pnpm workspaces; Go `net/http` | Tests, ejecución TS sin build, monorepo; agente Go |
| GitHub (PR, commit status, branch protection), Vercel Git integration, ngrok | Controles y entrega reales |
| Claude Code CLI + `claude-tarea` (`--json-schema`, `structured_output`) | LLM con salida estructurada y cupo por cuenta |
| Vocabulario de Airflow (trigger rules) y Temporal (retry policy, versionado por run) | Semántica del motor |

| Construido (lógica propia de NEXUS) | Por qué no existe hecho |
|---|---|
| Motor NEXUS Flow (inferencia de dependencias, loops con reset de región, gates, subworkflows, eventos por transición) | Ningún producto separa DAG y ciclos de control declarativos sobre agentes opacos A2A |
| Registry con permisos efectivos (card ∩ política) | Gobierno específico de la plataforma |
| Bus/router con `Envelope`, `role:<skill>` e inbox por dispatch | Mediación con trazabilidad por run |
| ContextEngine (scoping) y Gatekeeper (changesets) | Requisitos de mínimo privilegio y escritura controlada |
| Gate `merge.authorize` + token de un solo uso | Unión entre QA de agentes y control de producción |
| Conectores (triage con firma, replay, scope, deploy.verify) | Específicos del dominio de mantenimiento |
| Agent SDK (servidor A2A, `ClaudeCliProvider`, `RepoTool`) y los 5 agentes | Contenido del caso de uso |
| UI de observabilidad multiagente (5 vistas, en español) | Semántica propia (ver research/04) |

---

## 10. Riesgos y limitaciones técnicas (honestas)

| Riesgo / limitación | Impacto | Mitigación en el MVP | Solución de producción |
|---|---|---|---|
| **Un único token de GitHub físicamente compartido** por RED y YELLOW (PAT del dueño con scope `repo`) | Las guardas de `RepoTool` son de aplicación, no de credencial: un agente comprometido podría escribir fuera de su rol, **publicar él mismo `nexus/qa=success`** o incluso modificar la branch protection | Solo 2 procesos reciben el token; BLUE/GREEN/VIOLET no; el gate de NEXUS exige Approval de un principal con `qa:approve` (RED no lo tiene); merge con SHA esperado | **GitHub App por agente** con tokens de instalación de corta vida y permisos mínimos (RED: `contents:write`; YELLOW: `statuses/checks:write`); required check **restringido al App de YELLOW** (`app_id`); nadie con admin |
| **UI y API de lectura sin autenticación** | Cualquier proceso local puede leer runs o lanzar ejecuciones | Solo `localhost`; redacción de secretos; ingest con token | OIDC (SSO de FunnelChat) + RBAC por equipo; mTLS entre servicios |
| **SQLite de un solo nodo** | Sin HA; un escritor; si core cae, los runs en curso **no se reanudan** (historial íntegro) | Runs cortos; reconstrucción por eventos | Postgres; motor sobre Temporal (ADR‑0001/0007) |
| **Latencia y cupo del LLM vía `claude-tarea`** | 10–40 s por llamada; cola o sin cupo (exit 75/77) | Estado `waiting` "Esperando cupo", ≤3 procesos concurrentes por agente, timeouts por nodo, `LLM_QUOTA_UNAVAILABLE` reintentable, matar el grupo de procesos en timeout | `AnthropicProvider` (API) con rate limiting, caché de prompts, presupuestos por equipo |
| **Salida del LLM no determinista** | Planes o parches distintos entre ejecuciones | JSON Schema + zod + 1 reparación; `maxLlmCallsPerTask` | Evals continuas (Langfuse), golden datasets de incidentes |
| **Tests generados por LLM** | Falso fallo ⇒ bucle innecesario; falso éxito ⇒ merge de una corrección incompleta | Solo desde criterios de aceptación y reglas de negocio; la suite existente también debe pasar; máx. 3 iteraciones; **replay del incidente real en producción** como prueba final | Mutation testing, revisión humana opcional por riesgo, cobertura mínima |
| **ngrok** | URL cambiante sin dominio estático; página intersticial del plan gratuito para tráfico de navegador | Script que actualiza `NEXUS_INGEST_URL` en Vercel y redeploya; relay desde el navegador como respaldo; dominio estático si está disponible | Ingesta pública detrás de API gateway, o NEXUS desplegado |
| **Dependencias de terceros en la demo** (GitHub API, Vercel build, App de Vercel instalada) | Un fallo externo bloquea el release | `deploy.verify` con timeout amplio; runbook con pasos manuales | Reintentos y alertas; entornos de staging |
| **A2A 0.3 frente a A2A 1.0 vigente** | Agentes de terceros 1.0‑only no interoperan sin modo compatibilidad | La cabecera `A2A-Version` ausente se interpreta como 0.3 por la spec 1.0 | Cards con `supportedInterfaces` (0.3 + 1.0) y despacho dual (research/03) |
| **Modo caos** (iteración 1 aplica un parche mínimo) | Podría percibirse como guion | Es una opción **visible** en la UI; los tests que fallan son reales | Se elimina fuera de la demo |
| **Repositorio demo público** | Código visible | Ningún secreto en el repo ni en `.git/config`; commits con email noreply | Repos privados con GitHub App |

---

## 11. Roadmap a producción

| Fase | Horizonte | Entregables |
|---|---|---|
| **0 — Demo** | Hoy | Ciclo completo real (B1 con caos → loop → merge protegido → deploy verificado → Brain), recurrencia B2, VIOLET (Go) en v2 sin tocar core |
| **1 — Endurecimiento** | 2–4 semanas | GitHub App por agente; OIDC en UI/API; recuperación de runs tras reinicio; exportación OTLP → Jaeger; A2A 1.0 dual; `validFrom` explícito en el Brain; tests E2E en CI |
| **2 — Plataforma** | 1–3 meses | Motor sobre **Temporal** (workflow intérprete del YAML; core en Go o TS según ADR‑0007); bus **NATS JetStream**; Brain en **Postgres + pgvector** con RLS; despliegue en Kubernetes; Langfuse para evals; secretos con Vault / identidad de workload |
| **3 — Escala organizativa** | 3–6 meses | Multi‑tenant por equipo/proyecto; catálogo de agentes y workflows (registro con cards firmadas); editor visual de workflows; aprobaciones humanas en la UI/Slack como gates; presupuestos de coste por equipo; ingesta documental al Brain (propuestas de changeset con revisión) |

Invariante de todas las fases: **los contratos de cable (A2A, MCP, REST, SSE, YAML) no cambian de forma
incompatible**; por eso los agentes y la UI sobreviven a la sustitución del motor, el bus y el almacenamiento.

**Actualización 02-12-2026 (giro a plataforma).** El constructor de workflows por prompt, un ítem de la fase 3, se
adelantó y ya está hecho (ADR-0008). El roadmap revisado (piloto sobre Jerry, `human.approval`, agentes declarativos en
`AGENT.md`, ruteo de modelos por nodo, nodo `router`, discusión acotada, convergencia con el Plan Cerebro y camino a
clientes) está en [research/05 §7](research/05-plataforma-de-agentes-y-workflows.md#7-fases-piloto-y-métricas).
