# 01 — Orquestación de agentes y workflows: análisis para decidir

> Estado verificado a **2026-12-01** (ver Fuentes). Documento de decisión, no catálogo: cada herramienta se evalúa
> contra los requisitos concretos de NEXUS y termina en "qué tomamos / por qué no en el MVP / cuándo migrar".
> Decisión resultante: [ADR-0001](../adr/0001-motor-orquestacion-propio.md). Visión global: [ARCHITECTURE.md](../ARCHITECTURE.md).

## 1. Qué necesita NEXUS de un orquestador

NEXUS no es "otro framework de agentes": es la **capa de control neutral** que coordina agentes que no controla.
Eso fija requisitos que la mayoría de herramientas del mercado no priorizan:

| # | Requisito | Por qué es duro |
|---|---|---|
| R1 | **Agentes opacos y heterogéneos** (TS, Go, cualquier framework) que solo exponen una Agent Card A2A | Casi todos los frameworks de agentes asumen que el agente es una función/clase *dentro* de su runtime |
| R2 | **DAG de dependencias explícito + ciclos de control declarativos** (QA → análisis), distinguibles y visualizables | Los motores de DAG prohíben ciclos; los de "grafo de estado" mezclan dependencia y retroalimentación en la misma arista |
| R3 | Paralelismo de nodos listos (QA ‖ scope_check ‖ seguridad) | Trivial en casi todos; lo difícil es combinarlo con R2 (reset de hermanos paralelos al iterar) |
| R4 | Reintentos con backoff, timeouts, cancelación, historial por intento | Estándar en motores duraderos, débil en frameworks de agentes |
| R5 | **Gates de política** (aprobación de QA ligada a un SHA, token de merge de un solo uso) | Es lógica de gobierno, no de IA; pocos lo modelan como nodo de primera clase |
| R6 | **Cada transición como evento** consumible por una UI propia en vivo (SSE) y reconstruible (replay) | Los motores guardan historial, pero en su propio formato y UI |
| R7 | Coste operativo ≈ 0 para la demo (una máquina, sin cluster, mañana) | Descarta casi todo lo que requiere servidor + workers + DB externa |
| R8 | Definiciones versionadas (id+versión+hash), cada run fija su versión | Temporal y Airflow 3 lo resuelven; los frameworks de agentes no |

## 2. Taxonomía: cuatro familias que resuelven problemas distintos

| Familia | Ejemplos | Qué garantizan | Quién "posee" al agente |
|---|---|---|---|
| **Frameworks de agentes in‑process** | LangGraph, CrewAI, Microsoft Agent Framework (ex‑AutoGen/SK), OpenAI Agents SDK, Google ADK, Mastra | Bucle LLM↔herramientas, memoria, handoffs | El framework (el agente es código suyo) |
| **Motores de ejecución duradera** | Temporal, Restate, Inngest, Dapr Workflow | Que el código termine pese a fallos (replay/journal) | Nadie: ejecutan *código*, no entienden agentes |
| **Orquestadores de pipelines/DAG** | Airflow 3, Prefect 3 | Scheduling de lotes, dependencias, reintentos | Nadie (tareas de datos) |
| **Automatización low‑code** | n8n | Integraciones visuales con cientos de conectores | El editor visual |

**Conclusión estructural:** NEXUS necesita la *neutralidad* de un motor duradero (R1, R4, R8) con la *semántica de
grafo inspeccionable* de un orquestador de DAG (R2, R6) y gobierno propio (R5). Ninguna herramienta individual cubre
las tres cosas sin una capa encima — esa capa **es** NEXUS.

## 3. Evaluación por dimensión

### 3.1 Modelo de ejecución, grafo, ciclos y paralelismo

| Herramienta (estado 12/2026) | Modelo de ejecución | Grafo / DAG | Ciclos y retroalimentación | Paralelismo |
|---|---|---|---|---|
| **LangGraph** 1.x (1.0 oct‑2025; ≥1.2), MIT | Pregel/BSP: *supersteps* sobre un estado compartido tipado | `StateGraph` estático, compilado | Nativos (aristas condicionales); el ciclo es una arista más | Fan‑out en el mismo superstep (`Send`) |
| **Temporal** (server + SDKs Go/TS/Py/Java/.NET), MIT | Workflow‑as‑code con *event sourcing* + replay determinista | No hay grafo: es código imperativo | `while` en código (trivial, pero no inspeccionable) | `Promise.all`, child workflows |
| **Microsoft Agent Framework** 1.0 GA (3‑abr‑2026), MIT; AutoGen y Semantic Kernel en modo mantenimiento | Agentes + *Workflows* de executors y aristas tipadas; heredero del modelo de actores de AutoGen | Grafo tipado con checkpoints | Aristas condicionales; group chat iterativo | Fan‑out/fan‑in de executors |
| **CrewAI** (Crews + Flows), MIT | Crew: proceso secuencial o jerárquico (manager LLM). Flows: eventos `@start/@listen/@router` | Implícito en decoradores | `@router` permite volver atrás; sin límite declarativo | Limitado (kickoff async) |
| **n8n**, Sustainable Use License (fair‑code, no OSI) | Ejecución por ítems nodo a nodo; *queue mode* con Redis + workers | Grafo visual | Bucles ad hoc (Loop Over Items / conexiones hacia atrás) | Ramas; v1 ejecuta en orden por rama |
| **Prefect 3**, Apache‑2.0 | Python decorado (`@flow/@task`), DAG dinámico en runtime | Sin grafo estático | Bucles Python | Task runners (threads, Dask, Ray) |
| **Airflow 3**, Apache‑2.0 | Scheduler + DAG estático Python; versionado de DAG en 3.x | DAG estricto | **Prohibidos** (acíclico por definición) | Executors (Celery/K8s), mapping dinámico |
| **Dapr Workflow** (CNCF graduated), Apache‑2.0 | Durable Task sobre actores, vía sidecar | Código | Código | Fan‑out/fan‑in |
| **Restate**, servidor BSL 1.1, SDKs MIT | Invocaciones con *journal* durable; *virtual objects* con estado por clave (single‑writer) | Código | Código + *awakeables* (HITL) | Llamadas async concurrentes |
| **Inngest** (servidor source‑available, SDKs Apache‑2.0) | Funciones event‑driven; cada `step.run` se memoriza | Código | Código; `step.waitForEvent` | `Promise.all` de steps; AgentKit (redes con router) |
| **Mastra** (TS), Apache‑2.0 core | Agentes + workflows encadenados | `.then/.parallel/.branch` | `.dountil/.dowhile`, suspend/resume | `.parallel` |
| **OpenAI Agents SDK** (Py/TS), MIT | Bucle agente↔herramientas con *handoffs* y *guardrails* | No | Re‑entrada del bucle | Herramientas async |
| **Google ADK** (Py/Java/Go/TS; ADK Go 1.0 31‑mar‑2026), Apache‑2.0 | LLM agents + workflow agents (`Sequential/Parallel/LoopAgent`) | Composición jerárquica | `LoopAgent` | `ParallelAgent` |

### 3.2 Reintentos, comunicación entre agentes, extensibilidad, coste operativo

| Herramienta | Reintentos / recuperación | Comunicación entre agentes | Extensibilidad | Coste operativo |
|---|---|---|---|---|
| LangGraph | Checkpointer (SQLite/Postgres) por `thread_id`; modos de durabilidad; `interrupt` para HITL. **El run vive en un proceso**: si muere, muere el run (sin replay) | Estado compartido (todos los nodos leen/escriben el mismo dict) | Nodos = funciones; agentes remotos solo envolviéndolos | Librería; plataforma gestionada de pago |
| Temporal | Lo mejor del mercado: retry policy por activity, heartbeats, timeouts (schedule/start/close), signals/updates/queries, versionado | Activities y task queues; no hay noción de "mensaje entre agentes" | Workers en cualquier lenguaje con SDK | Cluster (frontend/history/matching) + DB (Postgres/Cassandra) o Temporal Cloud; `temporal server start-dev` para local |
| MS Agent Framework | Checkpoints de workflow, HITL | Mensajes tipados entre executors; soporta A2A y MCP | .NET y Python (no TS) | Librería; hosting en Azure AI Foundry |
| CrewAI | Reintento básico por tarea | Delegación entre agentes del crew (in‑process) | Herramientas Python | Librería; plataforma comercial |
| n8n | Retry por nodo (n intentos, espera); error workflows | Datos ítem a ítem entre nodos | Nodos custom en TS; nodos MCP | 1 contenedor + Postgres (+ Redis en queue mode) |
| Prefect 3 | Retries por task, caché, transacciones, estados | Valores de retorno/futuros | Python | Servidor (API + Postgres) + workers, o Cloud |
| Airflow 3 | Retries por task, operadores *deferrable* | XCom (pequeño) | Operadores/providers | Scheduler + API server + DB + executor |
| Dapr Workflow | Durable, reintentos por actividad | Pub/sub, service invocation, actores | SDKs multi‑lenguaje | Sidecar + state store + placement (típicamente K8s) |
| Restate | Journal + reintento infinito configurable; idempotencia por clave | RPC durable entre servicios | SDKs TS/Java/Py/Go/Rust | **1 binario** + almacenamiento local |
| Inngest | Memoización de steps, reintentos por step | Eventos | SDKs TS/Py/Go | Cloud o servidor self‑hosted (1 binario + DB) |
| Mastra | Suspend/resume con storage | Agentes como herramientas, redes | TS, MCP | Librería (integración Temporal disponible) |
| OpenAI Agents SDK | Ninguna propia (delegada a Temporal: integración GA en Python 23‑mar‑2026, también TS) | Handoffs | Herramientas, MCP | Librería |
| Google ADK | Básica; durabilidad vía Agent Engine/Temporal | **A2A nativo** (Agent Cards) | Multi‑lenguaje, OTel nativo | Librería; Vertex Agent Engine |

## 4. Matriz ponderada (criterio de decisión explícito)

Puntuación 1–5 para **el contexto de NEXUS**, no absoluta. Dos ponderaciones: *MVP* (demo mañana, una máquina) y
*Producción* (equipos de FunnelChat, ejecuciones de horas, HA).

| Criterio | Peso MVP | Peso Prod | NEXUS Flow | Temporal | LangGraph | MS Agent Fw | Restate | n8n | Prefect | Airflow |
|---|---|---|---|---|---|---|---|---|---|---|
| C1 Neutralidad (agentes opacos, A2A, multi‑lenguaje) | 25 | 20 | 5 | 4 | 2 | 3 | 4 | 3 | 3 | 3 |
| C2 DAG + ciclos de control declarativos e inspeccionables | 20 | 15 | 5 | 2 | 3 | 4 | 2 | 2 | 2 | 1 |
| C3 Durabilidad / recuperación ante caída | 15 | 25 | 2 | 5 | 3 | 3 | 5 | 2 | 4 | 4 |
| C4 Eventos por transición para UI propia | 15 | 10 | 5 | 3 | 3 | 3 | 2 | 2 | 3 | 3 |
| C5 Coste operativo / tiempo a demo | 20 | 10 | 4 | 2 | 4 | 2 | 3 | 4 | 2 | 1 |
| C6 Madurez / ecosistema | 5 | 20 | 1 | 5 | 4 | 4 | 3 | 4 | 4 | 5 |
| **Total MVP** | | | **4.15** | 3.25 | 3.00 | 3.05 | 3.20 | 2.75 | 2.80 | 2.45 |
| **Total Producción** | | | 3.35 | **3.85** | 3.10 | 3.25 | 3.45 | 2.80 | 3.20 | 3.15 |

Lectura: para la demo gana un motor propio pequeño; para producción gana **Temporal** por durabilidad y madurez, pero
pierde en C2/C4. La combinación óptima no es "uno u otro" sino **semántica NEXUS Flow (YAML: DAG + loops + gates)
interpretada sobre Temporal** — se conserva lo que NEXUS aporta (contrato declarativo, eventos, gobierno) y se
delega lo que Temporal hace mejor (durabilidad). Por eso el motor vive detrás de una interfaz y los contratos de cable
(A2A, REST, SSE, YAML) no dependen de él.

## 5. El punto fino: DAG de dependencias ≠ ciclo de control

| Enfoque | Cómo modela "si QA falla, volver a analizar" | Consecuencia |
|---|---|---|
| Airflow / Prefect | No puede (acíclico) → re‑lanzar el DAG entero o sensores | Se pierde la correlación entre iteraciones |
| LangGraph / CrewAI Flows | Arista condicional `decide → analyze` en el mismo grafo | El ciclo se ve, pero no se distingue de una dependencia; el límite de iteraciones es `recursion_limit` global |
| Temporal / Restate / Inngest | `for (i=0; i<3 && !ok; i++)` en código | Robusto, pero el grafo no existe hasta ejecutarse: la UI no puede dibujarlo antes |
| **NEXUS Flow** | DAG validado (aciclicidad + niveles topológicos) **+** `loops[]` declarativos (`from`, `to`, `when`, `maxIterations`, `feedback`) | El back‑edge se dibuja distinto (punteado, "intento 2/3"); el reset de **región** (`to` + descendientes, incluidos hermanos paralelos como `scope_check`) es una regla del motor, no del autor; el feedback (informe QA) viaja como mensaje tipado `qa.report` |

Además, NEXUS **infiere dependencias** de las referencias `{{ nodes.X.output… }}` (como hace un compilador con las
variables), de modo que el autor del YAML no puede olvidar un `dependsOn` y el validador detecta referencias rotas o
ciclos con su ruta. Las *trigger rules* (`all_success`, `all_done`, `none_failed_min_one_success`) se toman literalmente
de Airflow porque son un vocabulario probado y conocido.

## 6. Durabilidad: cuatro técnicas y cuál usamos

| Técnica | Quién | Garantía | Coste |
|---|---|---|---|
| Event sourcing + replay determinista | Temporal, Dapr (Durable Task) | El workflow continúa exactamente donde estaba tras una caída | Código de workflow determinista; versionado de código cuidadoso |
| Journal de invocaciones | Restate | Igual, a nivel de handler; estado por clave | Servidor dedicado |
| Memoización de steps | Inngest | Cada step se ejecuta una vez | Re‑ejecuta la función desde el principio saltando steps |
| Checkpoint por superstep | LangGraph, MS Agent Fw | Reanudar desde el último checkpoint *si el proceso sigue/arranca con el mismo thread* | Sin coordinación multi‑nodo |
| **Log de eventos append‑only + estado materializado (SQLite)** | **NEXUS MVP** | Reconstrucción completa y *replay visual* del run; **no** reanudación automática tras reinicio (P2) | Ninguno |

Limitación honesta: si el proceso `core` cae a mitad de un run, el historial queda íntegro pero el run no se reanuda
solo. Es aceptable para una demo de un nodo; es exactamente el motivo de la migración a Temporal.

## 7. Qué tomamos, por qué no lo usamos en el MVP y cuándo migrar

| Herramienta | Qué tomamos (idea/patrón) | Por qué no en el MVP | Cuándo migrar / adoptar |
|---|---|---|---|
| **Temporal** | Retry policy con backoff exponencial, timeouts por nodo, historial por intento, versionado de definiciones fijado por run, gates ≈ *signals* | Cluster + workers + DB: inviable en un día y no aporta nada visible en la demo | **Destino de producción del motor** (ADR‑0001/0007): runs > minutos, HA, > 1 réplica de core, SLA de recuperación |
| **LangGraph** | HITL como `interrupt` → nodos `gate` en `waiting`; estado por thread → `run.iteration` + `loop.previous` | Acopla nodos a funciones in‑process (rompe R1) y mezcla ciclos con dependencias | Como implementación *interna* de un agente (p. ej. BLUE con sub‑pasos), expuesto por A2A |
| **MS Agent Framework** | Workflows tipados con checkpoints; soporte A2A/MCP confirma la apuesta por estándares | Solo .NET/Python; stack FunnelChat es TS | Si un equipo construye agentes en .NET/Python: se registran por A2A sin cambios en NEXUS |
| **CrewAI** | Identidad de agente por rol/objetivo → `role` y `responsibility` en el perfil NEXUS | Define *cómo* es el agente (rompe neutralidad); jerarquía con manager LLM no determinista | Nunca como orquestador; posible dentro de un agente |
| **n8n** | Vista de ejecución por nodo con entrada/salida → panel de detalle de la UI | Licencia fair‑code (no embebible libremente), semántica por ítems, ciclos ad hoc | Como **fuente de triggers** o conector de negocio (llama a `POST /api/runs`) |
| **Prefect 3** | Subflows como runs hijos → `subworkflow` con `parentRunId`; máquina de estados explícita | Orientado a datos/Python; sin ciclos declarativos | Pipelines de ingesta del Company Brain (lotes) |
| **Airflow 3** | **Trigger rules** (nombres literales), niveles topológicos, validación de aciclicidad | Batch, latencia de scheduler, sin ciclos | Re‑indexado periódico del Brain si FunnelChat ya opera Airflow |
| **Dapr Workflow** | Separación sidecar/app: el agente no conoce la infraestructura | Requiere sidecar + state store; Kubernetes de facto | Si FunnelChat estandariza Dapr en K8s (alternativa a Temporal) |
| **Restate** | Estado por clave single‑writer → rama/PR idempotente por `runId` | Licencia BSL del servidor; poca madurez relativa | Alternativa ligera a Temporal si se prioriza 1 binario |
| **Inngest** | `waitForEvent` → re‑evaluación de gates cada 3 s hasta `waitSec` | Modelo serverless; la UI de NEXUS ya cubre lo visual | Si los agentes migran a funciones serverless |
| **Mastra** | API fluida `.parallel/.dountil` valida que nuestro YAML es expresivo | Acopla agentes a su runtime TS | Implementación interna de agentes TS |
| **OpenAI Agents SDK** | *Guardrails* → guardas a nivel de herramienta (`RepoTool`) | Sin A2A nativo; proveedor‑céntrico | Agentes que usen modelos OpenAI, registrados vía A2A |
| **Google ADK** | A2A nativo y Agent Cards; OTel nativo | Ecosistema Google; no orquesta agentes externos opacos mejor que A2A directo | Agentes ADK se registran tal cual (A2A) |

## 8. Ruta de migración del motor (resumen; detalle en ADR‑0001/0007)

1. **Hoy:** `NEXUS Flow` en proceso (TS), estado en SQLite, eventos por SSE. Contratos de cable congelados.
2. **Post‑demo (semana 1–2):** extraer la interfaz `WorkflowEngine` (`start/cancel/signalGate/onEvent`). Recuperación
   tras reinicio leyendo `node_states` + re‑dispatch idempotente (`taskId` nuevo, resultados de taskIds viejos ignorados).
3. **Producción:** *interpreter workflow* en Temporal (TS o Go SDK): un workflow genérico que carga el YAML fijado,
   ejecuta niveles listos como activities (`dispatchA2A` con heartbeat = polling `tasks/get`), gates como
   *signals/updates*, loops como bucle con `maxIterations`, subworkflows como child workflows; un interceptor publica
   cada transición en el bus (NATS) → SSE. Agentes, YAML y UI no cambian.

**Disparadores para migrar:** (a) más de una réplica de core o necesidad de HA; (b) runs que duran horas/días o esperan
aprobaciones humanas largas; (c) > ~50 runs concurrentes; (d) requisito de auditoría de recuperación ante caídas.

## Fuentes

- LangGraph v1 release notes: https://docs.langchain.com/oss/javascript/releases/langgraph-v1 · Durable execution: https://docs.langchain.com/oss/python/langgraph/durable-execution · Checkpointers: https://docs.langchain.com/oss/python/langgraph/checkpointers
- Temporal + LangGraph plugin (límites del checkpointing, jul‑2026): https://temporal.io/blog/temporal-langgraph-plugin-durable-execution
- Temporal integraciones IA GA (OpenAI Agents SDK TS, ADK, Strands, LangGraph, AI SDK): https://temporal.io/blog/ai-framework-integrations · https://docs.temporal.io/develop/typescript/integrations/openai-agents.md · https://temporal.io/blog/announcing-openai-agents-sdk-integration · https://docs.temporal.io/ai
- Microsoft Agent Framework 1.0 GA: https://devblogs.microsoft.com/agent-framework/microsoft-agent-framework-version-1-0/ · https://visualstudiomagazine.com/articles/2026/04/06/microsoft-ships-production-ready-agent-framework-1-0-for-net-and-python.aspx · Migración desde SK/AutoGen: https://devblogs.microsoft.com/agent-framework/migrate-your-semantic-kernel-and-autogen-projects-to-microsoft-agent-framework-release-candidate/ · https://venturebeat.com/ai/microsoft-retires-autogen-and-debuts-agent-framework-to-unify-and-govern
- CrewAI vs n8n / licencias: https://www.zenml.io/blog/crewai-vs-n8n · https://n8n.io/vs/crewai/ · https://n8n.io/vs/prefect/
- Restate / Inngest / Dapr (fuentes con sesgo de proveedor): https://www.diagrid.io/infrastructure/10-best-temporal-alternatives-2026 · https://upstash.com/blog/durable-workflow-engines-compared-every-major-option-in-2026 · https://arize.com/resources/best-agent-orchestration-tools/
- Google ADK Go 1.0: https://developers.googleblog.com/en/adk-go-10-arrives/ · ADK + A2A: https://developers.googleblog.com/en/agents-adk-agent-engine-a2a-enhancements-google-io/ · Comparativa ADK/OpenAI/Mastra: https://baeseokjae.github.io/posts/google-adk-vs-openai-agents-sdk-vs-mastra-2026/
- Nota: licencias de Restate (BSL 1.1 servidor) e Inngest (servidor source‑available) tomadas de sus repositorios a la fecha de redacción; verificar antes de una adopción formal.
