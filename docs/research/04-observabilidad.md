# 04 — Observabilidad de sistemas multiagente: qué construimos y qué adoptar

> Estado verificado a **2026-12-01**. Contrato de eventos: `packages/contracts/src/events.ts`.
> Visión global: [ARCHITECTURE.md](../ARCHITECTURE.md) §8.

## 1. Qué hay que poder ver (y por qué las herramientas genéricas no bastan)

| # | Pregunta del operador | Dato necesario | ¿Lo da una herramienta genérica de trazas/LLM? |
|---|---|---|---|
| O1 | ¿En qué paso va el workflow y por qué está esperando? | Estado por nodo, iteración, trigger rule, gate | Parcial (spans), sin semántica de DAG/loop/gate |
| O2 | ¿Qué se dijeron los agentes? | Envelopes tipados (`plan`, `qa.report`…) con estados de entrega | No (no existe el concepto de mensaje mediado) |
| O3 | ¿Cuánto costó, cuántos tokens, cuánto tardó el LLM? | `llm.call` por agente/nodo/propósito | **Sí** (Langfuse, LangSmith, Phoenix) |
| O4 | ¿Qué información usó cada agente? | `ContextPacket` persistido (semillas, alcance, nodos, excluidos, tokens) | No |
| O5 | ¿Qué aprendió el sistema y de dónde? | Changesets del Brain con procedencia y diff | No |
| O6 | ¿Está vivo cada agente? | Heartbeat, recursos, tarea actual | Parcial (métricas de infraestructura) |
| O7 | ¿Puedo reconstruir/rebobinar una ejecución? | Log de eventos ordenado (`seq`) | Parcial (trazas sin estado materializado) |
| O8 | Correlación distribuida entre procesos/lenguajes | W3C `traceId/spanId` | **Sí** (OpenTelemetry) |

Solo O3 y O8 están bien cubiertos por el mercado; O1, O2, O4, O5 y O7 son **semántica propia de NEXUS**.

## 2. Panorama de herramientas (12/2026)

| Herramienta | Tipo | Modelo de datos | OpenTelemetry | Self‑host | Licencia / estado | Cubre |
|---|---|---|---|---|---|---|
| **Langfuse** | Observabilidad + evals de LLM | Traces/observations/generations, sesiones, datasets, prompts | Nativo (endpoint OTLP) | Sí: Postgres + **ClickHouse** + Redis + S3 | Core **MIT**; algunas funciones EE con licencia. **Adquirida por ClickHouse (16‑ene‑2026)**, sin cambio de licencia | O3, O8 parcial |
| **LangSmith** | Observabilidad + evals (ecosistema LangChain) | *Runs* anidados | Ingesta OTel soportada | Solo plan Enterprise | Propietario / SaaS | O3; Studio para LangGraph |
| **Arize Phoenix** | Observabilidad + evals | Spans OpenInference (compatible OTel) | Sí (OpenInference) | **1 contenedor**, SQLite o Postgres | **Elastic License 2.0** (source‑available, no OSI) | O3, O8 |
| **OTel GenAI semconv** | Convención, no producto | Spans `chat`, `invoke_agent`, `create_agent`, `execute_tool`; atributos `gen_ai.*` | — | — | **Todo en estado *Development*** (sin nada estable a mediados de 2026); movido al repo `semantic-conventions-genai` (v1.42.0, 12‑jun‑2026) | Vocabulario de O3/O8 |
| **Jaeger v2** | Backend de trazas | Spans | Nativo (construido sobre OTel Collector) | Sí, ligero | Apache‑2.0, CNCF graduated | O8 |
| **Grafana Tempo** | Backend de trazas a escala | Spans en object storage, TraceQL | Nativo | Sí | AGPLv3 | O8 a escala |
| **Temporal UI** | UI del motor | Historial de eventos del workflow | Interceptores OTel | Con el cluster | MIT | O1/O7 para workflows Temporal (sin semántica de agentes) |
| **Prefect UI** | UI del orquestador | Flow runs, task runs, estados, grafo de ejecución | Parcial | Con Prefect server | Apache‑2.0 | O1 para flujos Python |
| **Datadog LLM Obs.** | APM comercial | Spans OTel GenAI ≥1.37 | Ingesta | No | Comercial | O3, O6, O8 |

## 3. Lo que construimos para el MVP

**Event store propio + SSE + UI propia**, con IDs de traza W3C en cada mensaje.

- **Log append‑only `events`** con `seq` global monótono: `run.*`, `node.updated`, `node.progress`, `loop.iteration`,
  `message.created/updated`, `agent.updated`, `context.injected`, `approval.created`, `gate.evaluated`,
  `incident.*`, `brain.changeset`, `llm.call`, `log`. Cada transición del motor es un evento → el run se reconstruye.
- **SSE** (`/api/stream`, `Last-Event-ID`/`?after=`) para vivo; `GET /api/runs/:id/events?after=` para el scrubber de replay.
- **Tablas materializadas** para consulta rápida: `node_tasks` (cada intento con input/output/error/uso LLM),
  `messages`, `context_packets`, `approvals`, `merge_tokens` (solo hash).
- **Coste LLM**: el `ClaudeCliProvider` extrae `total_cost_usd`, `usage.*` y el modelo de `modelUsage` del JSON de la
  CLI → `LLMCallRecord` → evento `llm.call` → agregados por agente (tokens, coste, nº de llamadas).
- **Redacción** en todas las respuestas/eventos de propiedades `token`, `mergeToken`, `secret`, `authorization`.

### 3.1 Vistas de la UI y qué pregunta responde cada una

| Vista | Responde | Tecnología |
|---|---|---|
| Workflow (protagonista) | O1, O3, O4 por nodo (entrada, salida, ContextPacket, mensajes, logs, reintentos, coste) | `@xyflow/react` + **elkjs** (layout por capas; back‑edges punteadas animadas "intento 2/3"; subworkflow como grupo) |
| Agentes | O6 + permisos efectivos/denegados + alcance | React |
| Comunicaciones | O2 (swimlanes tipo diagrama de secuencia + vista de red + inspector) | React / SVG |
| Company Brain | O5 (grafo por tipos, versiones, procedencia, timeline de changesets con diff) | **Cytoscape.js** + fcose |
| Ejecuciones | O7 (historial + replay por eventos) | React |

**Por qué dos librerías de grafos:** React Flow está hecho para *UIs de nodos* con componentes React ricos (anillo de
estado, badges, paneles) y pocos cientos de nodos; Cytoscape para *análisis de grafos* (layouts de fuerza, miles de
nodos, filtros por tipo). Alternativas descartadas: D3 (demasiado bajo nivel para un día), Sigma.js (WebGL, útil a
>10k nodos), Mermaid (estático; lo usamos solo en documentación).

### 3.2 Por qué construir en lugar de adoptar Langfuse/Phoenix hoy

1. **La semántica no existe fuera**: iteración de loop, gate, ContextPacket, changeset, mensaje mediado (O1/O2/O4/O5).
2. **Cero infraestructura**: Langfuse self‑hosted requiere ClickHouse + Redis + S3 + Postgres; Phoenix es ligero pero
   duplicaría solo O3.
3. **Las llamadas LLM van por la CLI (`claude-tarea`)**: los auto‑instrumentadores de SDK no las ven; igualmente hay
   que extraer uso/coste del JSON de salida.
4. **Una sola UI coherente en español** para la demo.

## 4. Mapeo a OpenTelemetry (preparado, exportación en P2)

| Concepto NEXUS | Span / evento OTel | Atributos clave |
|---|---|---|
| Run (`traceId` del run) | Span raíz `workflow.run` | `nexus.workflow.id`, `nexus.workflow.version`, `nexus.run.outcome` |
| Intento de nodo de agente | Span `invoke_agent {agentId}` (hijo del run) | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.id/name`, `nexus.node.id`, `nexus.iteration`, `nexus.attempt` |
| Nodo `system` (conector) | Span `execute_tool {uses}` | `gen_ai.tool.name` |
| `llm.call` | Span `chat {model}` (hijo del intento) | `gen_ai.request.model`, `gen_ai.usage.input_tokens/output_tokens`, coste como atributo propio |
| Mensaje (`Envelope`) | Span link / evento con `spanId` del sobre | `nexus.message.type`, `from`, `to`, `status` |
| `context.injected`, `gate.evaluated`, `loop.iteration` | Eventos de span | stats del paquete, decisión, motivo |

Como las convenciones GenAI siguen en *Development*, el mapeo vive en **un único módulo exportador** con la versión de
semconv fijada (`OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental`), para absorber cambios sin tocar el motor.

## 5. Métricas derivables del event store (base de SLOs)

Todas salen de `events`/`node_tasks` sin instrumentación adicional; son las que habría que exportar a Prometheus.

| Métrica | Cálculo | Para qué decide |
|---|---|---|
| **MTTR autónomo** | `incident.created` → `verify_deploy` completado | Valor de negocio de la plataforma |
| Tasa de resolución | runs `outcome=resolved` / total | ¿Confiar más autonomía a los agentes? |
| Iteraciones por run | máx. `loop.iteration` | Calidad de BLUE/RED; ajustar `maxIterations` |
| Tasa de bloqueo del gate | `gate.evaluated allowed=false` / evaluaciones | Fricción del control vs riesgo |
| Duración p50/p95 por nodo y agente | `node_tasks` | Timeouts realistas; cuello de botella |
| Espera de cupo LLM | tiempo en `waiting` con `nexus/waiting` | Dimensionar cupo / pasar a API |
| Coste y tokens por incidente | suma de `llm.call` del run (incl. hijos) | Presupuesto por equipo |
| Tamaño de contexto | `context.injected.stats.approxTokens`, `excludedByScope` | Afinar `knowledgeScope` |
| Rechazos del Gatekeeper | changesets `rejected` por código | Calidad de GREEN / reglas de contradicción |
| Recurrencia | incidentes con `RECURRENCE_OF` | ¿Las soluciones estructurales funcionan? |

## 6. Ruta de adopción

| Prioridad | Paso | Valor |
|---|---|---|
| P2 | Exportador OTLP desde el event store → OTel Collector → **Jaeger** (dev) | Trazas distribuidas core ↔ agentes TS ↔ VIOLET (Go) con el mismo `traceId` |
| P2 | Propagar `traceparent` en el dispatch A2A y en las llamadas de agentes a core | Spans de agentes anidados bajo el nodo |
| Prod | **Langfuse** (MIT, OTLP) como backend de O3: prompts versionados, datasets, evals de calidad de planes/tests | Evaluación continua de agentes (¿BLUE acierta la causa raíz?) |
| Prod | Tempo/Datadog según la plataforma de FunnelChat; métricas (Prometheus) de cola de LLM, duración por nodo, tasa de loops | SLOs |
| Prod | Retención y control de acceso: prompts contienen código y datos de incidentes | Cumplimiento |

La UI de NEXUS **se mantiene** como vista de dominio y enlaza a Jaeger/Langfuse por `traceId`: genérico para
infraestructura y LLM, propio para la semántica multiagente.

## 7. Resumen de la decisión: construir vs adoptar, por necesidad

| Necesidad | MVP (construido) | Producción (adoptar) | Motivo |
|---|---|---|---|
| O1 flujo del workflow | Vista Workflow (React Flow + elkjs) | Se mantiene propia | Semántica DAG/loop/gate exclusiva |
| O2 comunicación | Vista Comunicaciones (swimlanes) | Se mantiene propia | Mensaje mediado no existe fuera |
| O3 LLM (coste, tokens, prompts) | `llm.call` + agregados por agente | **Langfuse** (MIT, OTLP) o Phoenix si se quiere 1 contenedor | Evals, datasets, versionado de prompts |
| O4 contexto | `ContextPacket` persistido | Se mantiene propia | Ligada al scoping del Brain |
| O5 conocimiento | Timeline de changesets + diff | Se mantiene propia | Ligada al Gatekeeper |
| O6 salud de agentes | Heartbeat + recursos | Prometheus/Grafana o Datadog | Alertas y SLOs |
| O7 replay | Scrubber por `seq` | Se mantiene (y Temporal UI si se migra el motor) | El event log es la fuente de verdad |
| O8 trazas distribuidas | IDs W3C en cada `Envelope` | **OTLP → Jaeger v2 / Tempo** | Estándar; une TS y Go |

Riesgos de la opción propia: (a) no hay alertas ni retención configurables (aceptable en demo); (b) el log de eventos
crece sin compactación (SQLite de un nodo); (c) duplicar O3 si más adelante se adopta Langfuse — por eso el registro
`LLMCallRecord` ya registra campos equivalentes a `gen_ai.usage.*` (tokens de entrada/salida, modelo).

## Fuentes

- Langfuse — adquisición por ClickHouse y licencia: https://langfuse.com/blog/joining-clickhouse · https://clickhouse.com/blog/clickhouse-acquires-langfuse-open-source-llm-observability · https://www.infoworld.com/article/4118621/clickhouse-buys-langfuse-as-data-platforms-race-to-own-the-ai-feedback-loop.html
- Comparativas Langfuse / Phoenix / LangSmith (con sesgo de proveedor): https://langfuse.com/faq/all/best-phoenix-arize-alternatives · https://arize.com/docs/phoenix/resources/frequently-asked-questions/langfuse-alternative-arize-phoenix-vs-langfuse-key-differences · https://dev.to/gabrielanhaia/langfuse-vs-langsmith-vs-phoenix-vs-arize-one-app-four-stacks-1be7
- OTel GenAI semconv: https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-agent-spans/ · https://opentelemetry.io/docs/specs/semconv/gen-ai/ · Estado 2026: https://dev.to/azena-ai/opentelemetrys-genai-semantic-conventions-are-not-stable-yet-heres-what-actually-shipped-in-2026-3mke · https://www.greptime.com/blogs/2026-05-09-opentelemetry-genai-semantic-conventions · https://www.dash0.com/knowledge/opentelemetry-genai-semantic-conventions-explained
- Datadog + OTel GenAI: https://www.datadoghq.com/blog/llm-otel-semantic-convention.md
- Temporal + LangGraph (UI/historial de Temporal para agentes): https://temporal.io/blog/temporal-langgraph-plugin-durable-execution
- Nota: Jaeger v2, Tempo, React Flow/xyflow, Cytoscape.js y elkjs se describen según su documentación oficial conocida; no se re‑verificaron versiones en esta ronda.
