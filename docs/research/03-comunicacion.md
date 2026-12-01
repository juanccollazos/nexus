# 03 — Comunicación entre agentes: protocolos, mensajería y mediación

> Estado verificado a **2026-12-01**. Decisiones resultantes: [ADR-0002](../adr/0002-a2a-mcp-interoperabilidad.md)
> (A2A + MCP) y [ADR-0004](../adr/0004-bus-en-proceso-sse.md) (bus en proceso + SSE). Contratos:
> `packages/contracts/src/{a2a,message,agent,events}.ts`.

## 1. Cinco planos de comunicación (y un protocolo para cada uno)

| Plano | Participantes | Necesidad | Protocolo en NEXUS | Alternativa evaluada |
|---|---|---|---|---|
| **Control** | core → agente | Despachar tareas, seguir progreso, cancelar, recoger artefactos | **A2A** JSON‑RPC 2.0 sobre HTTP (`message/send`, `tasks/get`, `tasks/cancel`) | REST propio, gRPC, cola de trabajos |
| **Contexto / herramientas** | agente/LLM → Company Brain | Consultar conocimiento con alcance | **MCP** (servidor del Brain) + `POST /api/context` | Function calling propietario |
| **Coordinación** | agente → agente | Plan, cambios, informe QA, aprobación | **Sobre (`Envelope`) mediado por el bus** de NEXUS, entregado en el `inbox` del siguiente dispatch | A2A peer‑to‑peer directo |
| **Observación** | core → UI | Estado en vivo, replay | **REST + SSE** (`/api/stream`, `Last-Event-ID`) | WebSocket, GraphQL subscriptions |
| **Ingesta** | app monitorizada → core | Reportar incidentes | HTTP POST con `x-nexus-ingest-token` (túnel ngrok) | Webhook de Sentry, OTLP logs |

## 2. MCP vs A2A: complementarios, no competidores

| | **MCP** (Model Context Protocol) | **A2A** (Agent2Agent) |
|---|---|---|
| Pregunta que resuelve | ¿Cómo da un host/LLM acceso a **herramientas y datos**? | ¿Cómo delega un sistema **trabajo** a otro agente opaco? |
| Unidad | Tool, resource, prompt | Task (ciclo de vida), Message, Artifact |
| Estado | Desde la spec **2026‑07‑28**: núcleo *stateless* (sin handshake de sesión; versión y capacidades en `_meta` por petición) | Tareas con estado y estados terminales/interrumpidos (`input-required`, `auth-required`) |
| Descubrimiento | Configuración del host; registro de servidores | **Agent Card** en `/.well-known/agent-card.json` |
| Transporte | stdio, **Streamable HTTP** (HTTP+SSE clásico: *deprecated*) | JSON‑RPC, gRPC, HTTP+JSON |
| Gobierno | Agentic AI Foundation (Linux Foundation) | Linux Foundation desde jun‑2025; **integrado en la AAIF** (ago‑2026) |
| Uso en NEXUS | Exponer el Brain como herramientas de solo lectura acotadas (`brain.search`, `brain.context`…) | Contrato **único** entre core y cualquier agente (TS o Go) |

Regla práctica adoptada: **A2A cuando el otro extremo decide cómo hacer el trabajo; MCP cuando el otro extremo es una
herramienta que el LLM invoca.** Un agente puede ser servidor A2A hacia NEXUS y cliente MCP hacia el Brain a la vez.

Impacto de MCP 2026‑07‑28 en NEXUS: (a) el servidor del Brain debe usar **stdio o Streamable HTTP**, nunca el transporte
HTTP+SSE deprecado (nuestro SSE de la UI no tiene relación con MCP); (b) *Sampling*, *Roots* y *Logging* quedan
deprecados — no los usamos; (c) para exponerlo remotamente, OAuth con validación de `iss` (SEP‑2468).

## 3. A2A en detalle: qué versión hablamos y qué cambia en 1.0

Los contratos fijan `A2A_PROTOCOL_VERSION = '0.3.0'`. La versión vigente es **A2A 1.0** (spec congelada el
12‑mar‑2026). Diferencias relevantes:

| Aspecto | 0.3 (lo que implementa NEXUS) | 1.0 (vigente) | Impacto |
|---|---|---|---|
| Endpoint en la card | `url` + `preferredTransport` | **`supportedInterfaces[]`**: `{url, protocolBinding: JSONRPC\|GRPC\|HTTP+JSON, protocolVersion, tenant?}` (ordenada por preferencia) | Añadir el array a las cards (nuestro `AgentCardSchema` es `looseObject`, lo preserva) |
| Campos obligatorios de la card | `protocolVersion`, `name`, `url`, `skills`… | `name, description, supportedInterfaces, version, capabilities, defaultInputModes, defaultOutputModes, skills` | `extendedAgentCard` pasa a `capabilities` |
| Métodos JSON‑RPC | `message/send`, `tasks/get`, `tasks/cancel` | `SendMessage`, `GetTask`, `CancelTask` (+ `ListTasks`, `SubscribeToTask`, `GetExtendedAgentCard`, push config) | El SDK de agentes puede aceptar ambos nombres (despacho dual barato) |
| No bloqueante | `configuration.blocking=false` | `returnImmediately: true` (bloqueante por defecto) | Mapear en el cliente |
| Parts | Discriminador `kind` (`text`/`data`/`file`) | Sin `kind`: exactamente uno de `text`, `raw`, `url`, `data` (+ `mediaType`, `filename`) | Parser tolerante a ambas formas |
| Versionado | Implícito | Cabecera **`A2A-Version`**; **ausente ⇒ 0.3**; `VersionNotSupportedError` | Un agente 1.0 con modo de compatibilidad 0.3 sigue hablando con NEXUS |
| Firma de la card | — | `AgentCardSignature` | Útil en producción (cards firmadas) |

**Conclusión:** hablar 0.3 en la demo es correcto y está explícitamente soportado por 1.0 (cabecera ausente = 0.3), pero
es **deuda declarada**: la migración a 1.0 es mecánica (cards con `supportedInterfaces` para 0.3 y 1.0, cabecera
`A2A-Version`, nombres de método y parts duales) y no toca el motor.

**Cómo usa NEXUS A2A:** dispatch no bloqueante con un único DataPart `{ nexus: TaskDispatch }` (envelope, input
resuelto, `ContextPacket`, `inbox`, `deadline`) → el agente responde `submitted/working` → core hace *polling*
`tasks/get` cada 1 s; el texto de `status.message` es el progreso (`nexus/waiting: true` = esperando cupo de LLM);
`completed` ⇒ artefacto `nexus-result` con `TaskResult`. Polling en lugar de streaming/push porque: un único llamador
(core), tolerante a reinicios, cero estado de conexión; *push notifications* son el paso natural en producción.

**Extensión NEXUS en la card** (mecanismo estándar `capabilities.extensions[]`, URI
`https://nexus.funnelchat.dev/extensions/agent-profile/v1`): identidad (color, icono, rol), capacidades, herramientas,
permisos **solicitados**, `knowledgeScope`, restricciones (`writablePaths`, `protectedBranches`, timeouts), modelo LLM,
runtime (lenguaje) y esquemas de I/O por skill. Un agente A2A sin la extensión se rechaza al registrar (NEXUS necesita
saber qué permisos pide para poder negarlos).

## 4. Por qué los agentes nunca hablan directamente (mediator / hub‑and‑spoke)

| Topología | Ejemplo | Ventaja | Por qué no para NEXUS |
|---|---|---|---|
| Malla P2P (A2A directo) | Agentes ADK descubriéndose por cards | Sin punto central | Cada agente tendría credenciales y direcciones de los demás; política y auditoría distribuidas |
| Pizarra / estado compartido | LangGraph, CrewAI | Simple in‑process | Acopla todos al mismo runtime y esquema de estado |
| Pub/sub puro | Kafka topics por tipo | Desacople temporal | Sin semántica de tarea/run; el orden y la autorización quedan en los consumidores |
| **Mediador (hub‑and‑spoke)** | **NEXUS** | Ver abajo | SPOF y latencia extra (mitigables) |

Razones de la mediación:
1. **Gobierno en un punto**: el permiso `bus:send` se evalúa en core (VIOLET lo solicita y la política lo **deniega**:
   visible en la UI). Ningún agente expone endpoints a otros agentes ni conoce sus tokens.
2. **Trazabilidad completa**: todo mensaje es un `Envelope` persistido con `runId/taskId/nodeId/iteration` y
   `traceId/spanId` W3C → el run se reconstruye entero (vista de secuencia por swimlanes).
3. **Desacoplamiento por rol**: `to: "role:<skill>"` lo resuelve el registry; reemplazar RED por otra implementación
   no cambia a BLUE ni a YELLOW.
4. **Agentes sin estado entre tareas**: los mensajes se acumulan `queued` y se entregan en el `inbox` del siguiente
   dispatch de ese agente dentro del mismo run (raíz + hijos).
5. **Coste despreciable**: la latencia del salto por core (ms) es irrelevante frente a la del LLM (10–40 s).

Rutas de la demo (la del bucle está en negrita):

| Tipo | De → a | Cuándo |
|---|---|---|
| `task.request` / `task.result` | nexus ↔ agente | Cada dispatch / finalización |
| `plan` | BLUE → RED | `analyze` completa |
| `changes` | RED → YELLOW (y VIOLET en v2) | `implement` completa |
| **`qa.report`** | **YELLOW → BLUE** | **Loop `qa_feedback` (fallo de QA o de alcance)** |
| `qa.approval` | YELLOW → RED | QA pasa (mensaje saliente del agente) |
| `merge.authorization` | nexus → RED | Gate emite el token de un solo uso |
| `merge.result` / `deploy.result` | RED → nexus / nexus → GREEN | Release |
| `knowledge.update` | GREEN → nexus | Changeset enviado al Gatekeeper |

Estados de entrega: `queued → delivered → acknowledged | failed | expired`. Semántica *at‑least‑once* con idempotencia
por `taskId`: resultados de tareas de iteraciones viejas se ignoran.

## 5. Mensajería: bus en proceso hoy, broker en producción

| Opción (12/2026) | Modelo | Entrega / orden | Replay | Operación | Licencia | Cuándo |
|---|---|---|---|---|---|---|
| **Bus en proceso + SQLite** (MVP) | Router + tabla `messages` + `events` con `seq` | At‑least‑once dentro del proceso; orden global por `seq` | Sí (por `seq`, SSE `Last-Event-ID`) | Cero | — | Un nodo, demo |
| **NATS JetStream** (2.12 sep‑2025 → 2.14 abr‑2026) | Subjects jerárquicos, streams, consumers, KV, request‑reply | At‑least‑once + dedup por `Nats-Msg-Id`; orden por subject | Sí | 1 binario Go; clúster RAFT | Apache‑2.0 (CNCF; acuerdo CNCF‑Synadia may‑2025) | **Producción preferida** |
| **Kafka 4.x** (KRaft, sin ZooKeeper; *share groups* listos para producción en 4.2) | Log particionado; colas vía share groups | Orden por partición (share groups: sin orden) | Sí, largo plazo | Pesada | Apache‑2.0 | Volumen analítico/event sourcing masivo |
| **Redis Streams** | Stream + consumer groups (`XACK`, PEL) | At‑least‑once | Limitado por memoria | Ligera si ya hay Redis | Redis 8: AGPLv3/RSAL; Valkey BSD | Si FunnelChat ya opera Redis |
| **RabbitMQ 4.x** | Exchanges/colas (quorum), streams | At‑least‑once; orden por cola | Con streams | Media | MPL‑2.0 | Colas de trabajo con routing complejo |

Por qué NATS JetStream como destino: el direccionamiento de NEXUS encaja con *subjects*
(`nexus.run.<runId>.node.<nodeId>`, `nexus.agent.<id>.inbox`), request‑reply sirve para dispatch, KV para heartbeats
del registry, y opera como un binario. Advertencia: el análisis Jepsen de JetStream 2.12.1 encontró pérdida de
escrituras ante truncado/corrupción de ficheros en una minoría de nodos — usar réplicas ≥3 y versiones corregidas.
El `Envelope` se mapea 1:1 a cabeceras: `id → Nats-Msg-Id`, `traceId/spanId → traceparent`, `type → sufijo de subject`;
por eso la interfaz `MessageBus` no cambia al migrar.

## 6. Autenticación y errores por plano

| Plano | MVP | Producción |
|---|---|---|
| core ↔ agente (A2A) | `Authorization: Bearer HMAC-SHA256(master, agentId)` en ambos sentidos; core comprueba que el token corresponde al `profile.id` de la card | `securitySchemes` de la card A2A (OAuth2 client credentials / mTLS); cards firmadas (`AgentCardSignature` en 1.0) |
| agente → Brain (MCP / `POST /api/context`) | Mismo bearer; alcance por `knowledgeScope` | OAuth de MCP (2026‑07‑28, validación `iss`) + RLS en Postgres |
| app → ingest | Cabecera `x-nexus-ingest-token` | Firma HMAC del cuerpo + timestamp (anti‑replay) |
| UI → core | **Sin autenticación** (localhost; limitación declarada); redacción de secretos | OIDC + RBAC |

Errores de tarea (`TaskError`), con reintento decidido por el motor según `retryable`:

| Código | Origen | Reintentable | Efecto visible |
|---|---|---|---|
| `LLM_QUOTA_UNAVAILABLE` | `claude-tarea` exit 75/77 | Sí | Nodo en `waiting` "Esperando cupo" y nuevo intento con backoff |
| `LLM_INVALID_OUTPUT` | Salida sin `structured_output` o zod inválido tras 1 reparación | Sí (1) | Intento fallido con el error de validación |
| `PERMISSION_DENIED` | Guardas de `RepoTool` / política | **No** | Nodo `failed` inmediato (no se insiste en una acción prohibida) |
| `TOOL_FAILED` | git, GitHub API, vitest | Sí | Historial por intento |
| `TIMEOUT` | Deadline del nodo; core envía `tasks/cancel` | Sí | Intento cancelado; resultados tardíos ignorados |

## 7. UI: por qué REST + SSE y no WebSocket

- El flujo es **unidireccional** (core → UI); los comandos de la UI (lanzar run, disparar escenario) son REST.
- SSE reconecta solo y reanuda con `Last-Event-ID` = `seq` → la UI nunca pierde transiciones.
- Pasa por el proxy de Vite y por HTTP/1.1 sin configuración; heartbeat cada 15 s.
- El replay histórico (`GET /api/runs/:id/events?after=`) usa el mismo formato de evento.

## Fuentes

- A2A 1.0 — especificación: https://a2a-protocol.org/latest/specification/ · Guía AAIF (discovery, tasks, clientes; congelación 12‑mar‑2026, paso a la AAIF): https://aaif.io/blog/a2a-v1-0-a-builder-s-guide-part-1-discovery-tasks-and-clients · Tipos `lf.a2a.v1`: https://docs.cloud.google.com/gemini-enterprise-cx/cx-agent-studio/reference/rpc/lf.a2a.v1 · https://docs.rs/crate/ra2a/latest/source/src/types/agent.rs
- MCP 2026‑07‑28: https://blog.modelcontextprotocol.io/posts/2026-07-28/ · https://modelcontextprotocol.io/specification/2026-07-28/changelog.md · https://aaif.io/blog/mcp-2026-07-28-whats-changing-and-how-to-migrate · https://claude.com/blog/bringing-mcp-2026-07-28-to-claude
- NATS: https://nats.io/blog/nats-server-2.12-release/ · https://docs.nats.io/release-notes/whats_new/whats_new_214 · https://www.cncf.io/announcements/2025/05/01/cncf-and-synadia-align-on-securing-the-future-of-the-nats-io-project/ · Jepsen: https://jepsen.io/analyses/nats-2.12.1.pdf
- Kafka 4.2 / share groups: https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/ · https://www.thoughtworks.com/radar/platforms/kafka-share-groups · https://cwiki.apache.org/confluence/spaces/KAFKA/pages/255070434/KIP-932+Queues+for+Kafka
- Google ADK + A2A: https://developers.googleblog.com/en/agents-adk-agent-engine-a2a-enhancements-google-io/
