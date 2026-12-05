# 05 — NEXUS como plataforma de agentes y workflows de Funnelchat: investigación y giro conceptual

> Estado verificado a **2026-12-02**. Decisión resultante del primer incremento: [ADR-0008](../adr/0008-constructor-de-workflows-por-prompt.md).
> Visión global: [ARCHITECTURE.md](../ARCHITECTURE.md). Investigación previa: [01 orquestación](01-orquestacion.md),
> [02 Company Brain](02-company-brain.md), [03 comunicación](03-comunicacion.md), [04 observabilidad](04-observabilidad.md).
> **Convención:** **verificado** (en el código o en un documento interno citado), **fuente externa** (con enlace y fecha),
> **inferido** (deducción razonada) y **propuesta**.

## 1. La pregunta

NEXUS nació para resolver un problema puntual con la infraestructura de Funnelchat: el mantenimiento autónomo de
software con agentes especializados (BLUE, RED, YELLOW, VIOLET, GREEN) y una memoria de la empresa (el Company Brain).
El giro que se propone:

1. **Integrarlo al proceso de desarrollo de Funnelchat** y mejorarlo con el uso real. El piloto es el mantenimiento de
   bugs, con NEXUS como plano de control externo de Jerry.
2. **Convertirlo en una plataforma reutilizable** para cualquier proceso:
   - una librería de agentes especializados;
   - agentes conectados entre sí, que se comunican y discuten;
   - decisiones dentro del proceso;
   - combinación de LLMs según la dificultad de cada tarea;
   - una base de conocimiento de la empresa.
3. **Armar los workflows por prompt con IA**, con cambios manuales posibles.
4. **Ofrecerlo a clientes** cuando esté maduro, para que gestionen los procesos de su empresa.

Y una pregunta previa: **¿ya existe en Funnelchat algo que permita conectar agentes y armar flujos de trabajo?**

## 2. Qué existe hoy en Funnelchat

Revisión del monorepo `Funnelchat20/funnelchat` (`origin/main` del 02-12-2026), de `hermes-config`, `vera`,
`ideas/plan-cerebro.html` y de las auditorías de Jerry del 30-11 y el 01-12.

### 2.1 Inventario

| Pieza | Qué hace (verificado) | Lo que le falta para ser «la plataforma» |
|---|---|---|
| **Automatizaciones** (Flows), `apps/conversations/back/app/Modules/Flow` + `front/conversations/src/modules/flow` | Constructor visual de flujos de WhatsApp (React Flow 11 + dagre, deshacer/rehacer, simulador, historial de revisiones). 27 tipos de nodo (`Enums/NodeTypeEnum.php`). Triggers por keyword, tag, webhook, pago, CRM e intención con IA. Motor: un job SQS por nodo (`Jobs/ExecuteNodeJob.php`, ~6k líneas) con estado por contacto (`contact_flow`) | Todo gira alrededor del **contacto** de WhatsApp. El nodo `aiAgent` pasa la conversación sin retorno (el flujo termina). Las condiciones son solo reglas: no hay nodo de decisión por LLM. No hay trigger por cron ni varios agentes en un mismo grafo |
| **super-agents**, `apps/super-agents` (FastAPI + LangGraph + LiteLLM + Temporal + pgvector) | Runtime maduro de **un agente conversacional por turno de contacto**. Configurado por el cliente en su panel (instrucciones, conocimiento, reglas de transferencia, acciones HTTP, conectores vía Nova). La capa LLM es multiproveedor (Gemini, OpenAI, Anthropic, Groq, Fireworks): tier pro/basic por agente, claves propias del cliente (BYOK), fallbacks, circuit breaker, precios (`core/llm/_pricing.py`), `llm_usage_logs` y modelo por **tipo de tarea** (`ai_llm_model_configs`, ~25 secciones). Juez de calidad muestreado (`services/quality_review/`, `/api/quality`) | Un único `StateGraph` fijo en código (`app/agents/enterprise/agent.py`; su AGENTS.md pide **no** agregar nodos). Lo multiagente es solo un traspaso secuencial (`transfer` → `ai_agent`). No ruteo por complejidad ni presupuestos por nodo. El conocimiento es **por agente** (`ai_assistant_id`), no por empresa. No hay workflows como datos |
| **Nova**, `apps/nova` (FastAPI + LangGraph + Claude) | Asistente de Funnelchat con ~400 tools y un servidor MCP. **5 agentes declarados en `AGENT.md`** (Axel, Kepler, Lyra, Orion, Vega), con frontmatter de `tools`, `skills`, `memoria`, `vueltas`, `encargos` y **`modelo: economico \| razonamiento`** (`app/agentes/modelos.py`), delegados en hilos cortos (`app/agentes/delegacion.py`). **Ya genera flujos de WhatsApp desde el chat**: `create_flow_from_spec`, `update_flow_from_spec` y `edit_flow_steps` (`app/agent/tools/core/flows.py`) arman la lista de nodos y el canvas, y el resultado se abre en el editor para retocarlo a mano | La delegación es «Nova le pide algo a un especialista», no un proceso con varios pasos, decisiones y retroalimentación |
| **Agentes Hermes** (VPS): Jerry 1, discord-intake, Jerry 2, Vera, agente-errores | Agentes internos de soporte y mantenimiento. Jerry 2 abrió 338 PRs en 13 días (`hermes/auditoria-jerry-2-2026-11-30.md`) | Coordinación solo punto a punto (HTTP con marcadores, DMs, issues, kanban por SSH). Sin bus ni memoria compartida, y prompts copiados entre perfiles. Los frenos los puede editar el propio agente: 249 de 272 PRs auto-mergeados con 0 reviews; el 25 % de los PRs caen en 8 patrones repetidos; solo el 2,1 % ataca la causa raíz |
| **Plan Cerebro**, `ideas/plan-cerebro.html` (borrador, 30-11) | Eventos en tiempo real, **reclamos atómicos de trabajo** y grafo de conocimiento en Postgres (Aurora, junto a Nova), expuestos por MCP a Jerry, Claude Code, Vera y Nova | Es la «base de datos de la empresa» que ya se conversó. NEXUS la consume y escribe en ella; no la duplica |
| **NEXUS** (este repo) | Orquestador neutral: Agent Cards A2A con permisos efectivos, motor NEXUS Flow (DAG + loops + gates + subworkflows en YAML versionado), bus mediado, gates de release reales, Company Brain bitemporal y UI de observabilidad en vivo | Era una demo de un solo dominio: los workflows se escribían a mano y los agentes eran código. Lo que falta es lo que propone la §4 |

### 2.2 Respuesta corta

**Sí y no.** Funnelchat tiene piezas maduras: el viaje del contacto (Automatizaciones), el agente conversacional
(super-agents), conectores y generación de flujos desde el chat (Nova) y agentes internos (Hermes). Pero **ninguna
orquesta varios agentes con decisiones sobre un proceso de negocio**: el grafo de super-agents está fijo en código y
atiende un turno de un contacto; el de Automatizaciones mueve a un contacto por mensajes; los agentes de Hermes se
coordinan por mensajes sueltos. **Ese hueco es el de NEXUS.** No hay que reemplazar nada: hay que orquestarlo.

## 3. Qué hace el mercado (diciembre 2026)

| Tema | Qué se observa | Qué tomamos |
|---|---|---|
| **Workflows por prompt** | El **AI Workflow Builder de n8n**: se describe el objetivo, arma nodos, conexiones y parámetros (con placeholders para las credenciales) y se refina con más prompts (fuente externa: docs de n8n). **Zapier** (Copilot, Agents) y **Make** (Maia) arman automatizaciones desde lenguaje natural (fuentes externas: comparativas). **Microsoft Agent Framework** llevó a 1.0 (jul-2026) los workflows declarativos en YAML, editables y diffeables fuera del código (fuente externa: devblog de Microsoft). Una comparativa afirma que OpenAI retira su Agent Builder visual en favor del Agents SDK (**sin verificar**, una sola fuente) | El patrón «describir → generar → validar → revisar → refinar». El YAML como especificación revisable, el mismo camino que ya tomó NEXUS. Placeholders explícitos para lo que falta, en lugar de inventarlo |
| **Ruteo de modelos** | Hay dos estrategias: el **router previo** (un clasificador liviano elige el modelo antes de generar) y la **cascada** (primero el modelo barato, y se escala si la confianza es baja). Un estudio de mayo de 2026, citado por un blog técnico, reporta que el router previo le ganó a la mejor cascada en 4 de 5 datasets. En agentes de código, las cascadas bajan el costo pero agregan latencia. Muchos sistemas en producción mandan del 60 al 80 % de las consultas a pocas intenciones simples. Los ahorros reportados (40–86 %) son cifras de blogs, no benchmarks controlados | **Medir primero** la distribución de tareas por nodo. Empezar con tiers declarados (como Nova) y después un router previo por nodo. Cascada solo donde la latencia no importa |
| **Debate entre agentes** | Varios trabajos de 2025-2026 son escépticos. El debate sin guía induce **conformidad**: el acuerdo no implica razonamiento correcto. Con agentes de capacidades distintas puede quedar peor que un solo agente. Y el consenso por persuasión agrega confianza sin agregar evidencia | Discusión **acotada y con evidencia**: rondas fijas, roles, un juez separado, evidencia obligatoria y medición de la calidad, no del acuerdo |

## 4. El giro: NEXUS como plano de control de agentes

**Propuesta.** NEXUS se convierte en la capa que **gobierna, conecta y recuerda** a los agentes de Funnelchat, estén
donde estén (en código, en Hermes, en super-agents, en Nova). No compite con esos runtimes: los registra (A2A), los
pone en procesos (workflows), decide quién hace qué y con qué modelo, y guarda lo que aprendieron.

```mermaid
flowchart LR
  subgraph Entrada["Cómo se arma"]
    P["Pedido en lenguaje natural<br/>(dev hoy · cliente vía Nova mañana)"]
    E["Edición manual<br/>(YAML · formulario · canvas)"]
  end
  subgraph NEXUS["NEXUS — plano de control"]
    AR["ARQUITECTO<br/>workflow.design"]
    LIB["Librería de agentes<br/>cards A2A + AGENT.md"]
    WF["Workflows versionados<br/>DAG + loops + gates + decisiones"]
    RT["Ruteo de modelos<br/>economico · razonamiento · router"]
    DS["Discusión acotada<br/>roles · rondas · juez"]
    GOV["Gobierno<br/>permisos · gates · aprobación humana"]
  end
  BR[("Company Brain<br/>→ Plan Cerebro")]
  subgraph Agentes["Agentes (donde estén)"]
    A1["NEXUS: BLUE · RED · YELLOW · VIOLET · GREEN"]
    A2["Hermes: Jerry · Vera"]
    A3["super-agents / Nova"]
  end
  P --> AR --> WF
  E --> WF
  LIB --> AR
  WF --> GOV --> Agentes
  RT --> Agentes
  DS --> Agentes
  Agentes --> BR
  BR --> AR
```

### 4.1 Librería de agentes

- **Hoy:** cada agente es un proceso A2A escrito en código (`packages/agent-sdk` → `createAgent`) con su Agent Card.
  Agregar uno es «card + política + versión de workflow», sin tocar el núcleo (VIOLET lo demostró en Go).
- **Propuesta:**
  - Agregar **agentes declarativos** con el mismo formato `AGENT.md` de Nova: frontmatter con `id`, `skills` (con esquemas de entrada y salida), `tools`, `modelo` y `permisos`, más un cuerpo con el playbook.
  - Un **runner genérico** del SDK los publica como A2A, con salida estructurada, sin herramientas por defecto y con herramientas MCP solo si la política las concede.
  - Así, un agente nuevo para una tarea específica es un archivo, no un servicio.
  - Los agentes de código quedan para lo que necesita herramientas reales (git, tests, deploy).
- **Por qué el formato de Nova:** el equipo ya lo usa y lo entiende, y mezcla bien lo que lee una persona (el playbook) con lo
  que lee la máquina (el frontmatter). Además deja preparado el día en que los agentes de Nova se registren en NEXUS.
- **El catálogo como inventario vivo:** el constructor ya publica el catálogo (`GET /api/workflow-catalog`), y las
  **capacidades faltantes** que declara el ARQUITECTO (§4.2) son, de hecho, la lista priorizada de agentes por construir.

### 4.2 Workflows por prompt y a mano (**construido**, ADR-0008)

- **Cómo funciona:**
  1. Un pedido en lenguaje natural lanza el workflow interno `workflow-builder`: catálogo → ARQUITECTO → validación contra la plataforma real.
  2. Si hay errores, el informe vuelve al ARQUITECTO (máximo 3 vueltas).
  3. El resultado es una **revisión de un borrador**, con resumen, cambios, supuestos, preguntas y capacidades faltantes.
  4. La persona ve el grafo con marcas (nuevo, modificado, faltante, error), el diff y la validación, y edita a mano (YAML o formulario por nodo).
  5. Una persona **publica** una versión nueva con procedencia.
- **Lo que no se negocia:**
  - La IA nunca publica.
  - Lo que falta no se disfraza.
  - Todo se valida contra lo que existe.
  - Los runs quedan fijados a su versión.

### 4.3 Decisiones en el proceso

| Tipo | Hoy | Propuesta |
|---|---|---|
| Por reglas | Nodo `condition` (JSONata) y `when` por nodo | — |
| De gobierno | Gate `merge.authorize` (aprobación ligada al SHA) | Gate **`human.approval`** genérico, aprobado desde la UI, Slack o WhatsApp, con timeout y escalamiento. Es la primera capacidad faltante que pidió el piloto (§7) |
| Por criterio | — | Nodo **`router`**: un LLM barato clasifica la entrada en una de N ramas declaradas, con salida estructurada y justificación. El motor sigue siendo determinista: el LLM solo elige entre ramas que ya existen |

### 4.4 Combinar LLMs según la dificultad

- **Hoy en Funnelchat:**
  - Nova declara `modelo: economico | razonamiento` por agente.
  - super-agents elige el modelo por tipo de tarea (`ai_llm_model_configs`) y registra el costo de cada llamada.
  - NEXUS fija un modelo por agente en la card, pero `LLMProvider.generate` ya acepta `model` por llamada (`packages/agent-sdk/src/llm/types.ts`).
- **Propuesta, en tres escalones:**
  1. **Tiers declarados por nodo**, `model: economico | razonamiento | <id>`, con la misma semántica que Nova. El nodo pisa a la card.
  2. **Router previo**: un clasificador de complejidad liviano elige el tier antes de llamar al modelo. Se entrena o calibra con las trazas que NEXUS ya guarda: costo, tokens, iteraciones de QA y veredicto.
  3. **Presupuesto por nodo y por run**: un tope de US$ y de llamadas. Al pasarse, el nodo queda en `waiting` y pide aprobación.
- **Reutilizar, no reconstruir:**
  - La capa LLM de super-agents ya tiene multiproveedor, BYOK, fallbacks, circuit breaker y precios.
  - Para producción conviene un **gateway LLM compartido**: LiteLLM proxy o el mismo `core/llm` empaquetado. NEXUS y los agentes lo consumirían.
  - No hace falta un tercer cliente LLM por equipo.
- **Medir antes de optimizar:** hoy ya se sabe el costo por agente del flujo de mantenimiento: YELLOW 35 %, BLUE 27 %, RED 20 %, GREEN 12 % y VIOLET 6 % (comparativa del 01-12). Las candidatas obvias a `economico` son GREEN y el triage. El primer ARQUITECTO costó US$0,11 por generación (§7).

### 4.5 Agentes que conversan y discuten

- **Hoy:** los agentes se comunican por mensajes mediados (bus, inbox y retroalimentación de los loops: el informe de QA vuelve a BLUE).
- **Propuesta:** un nodo **`discussion`** con un protocolo explícito, no una charla libre:
  - **Roles:** proponente, crítico, verificador y juez. Lo ideal es que no compartan modelo, para que sean diversos.
  - **Límites y evidencia:** rondas fijas (2–3) y cada afirmación debe citar evidencia (un archivo, un test, un nodo del Brain o un log).
  - **Juez:** uno distinto decide con una rúbrica. El acuerdo **no** es el criterio de salida.
  - **Salida:** estructurada (decisión, evidencia y disenso registrado), que se guarda en el Brain como `Decision`.
- **Cuándo usarlo:** decisiones de diseño o de causa raíz con alternativas reales.
- **Cuándo no:** tareas verificables por ejecución (tests o replay en producción ya son mejores jueces).

### 4.6 Base de conocimiento de la empresa

- **Hoy:** el Brain de NEXUS es un grafo bitemporal en SQLite con un Gatekeeper, procedencia y una ontología de software de 19 tipos.
- **Propuesta:** **converger con el Plan Cerebro.**
  - Mismo Postgres (Aurora), mismo modelo de eventos y **reclamos**. Los reclamos evitan que NEXUS y Jerry tomen el mismo trabajo.
  - El Brain de NEXUS queda como la capa de conocimiento (nodos y aristas con vigencia) detrás de la misma interfaz `BrainService`.
- **Para clientes:** la ontología debe ser **extensible por dominio**. Un cliente de ventas necesita `Cliente`, `Oportunidad` y `Campaña`, no `Repository`. La propuesta es tipos base comunes más tipos por tenant, validados por el Gatekeeper.

## 5. Encaje con lo que ya existe

| Sistema | Rol después del giro | Cómo se conecta |
|---|---|---|
| Automatizaciones | Siguen siendo el **viaje del contacto** de WhatsApp | Un nodo `httpRequest`/webhook lanza un workflow de NEXUS (`POST /api/runs`), y un conector de NEXUS dispara un flujo (`flow.trigger.command`) |
| super-agents | Sigue siendo el **runtime conversacional** del cliente | Sus agentes se registran como A2A (adaptador) y NEXUS los usa como nodos `agent`. Su capa LLM inspira o provee el gateway (§4.4) |
| Nova | **Puerta de entrada para clientes**: «Nova, arma un proceso para…» | Una tool MCP de Nova llama a la API del constructor (borradores, prompt y publicación con confirmación), como hoy hace con `create_flow_from_spec` |
| Hermes (Jerry, Vera) | Implementadores y reporteros, **gobernados desde afuera** | Adaptador A2A más gates de NEXUS (merge, aprobación humana), corriendo en otro host e identidad (comparativa del 01-12, §7) |
| Plan Cerebro | **Memoria y coordinación** compartidas | El `BrainService` de NEXUS se apoya en esa base; los reclamos se toman antes de cada nodo que actúa |

## 6. Del uso interno a los clientes

Lo que cambia cuando el usuario es un cliente y no un desarrollador de Funnelchat:

| Tema | Interno (hoy) | Clientes (requisito) |
|---|---|---|
| Identidad | Sin autenticación; el autor es texto libre | OIDC con el SSO de Funnelchat y RBAC: quién crea, quién publica y quién aprueba |
| Aislamiento | Un solo espacio | Multi-tenant por cuenta o workspace, como `user_id`/`workspace_id` en super-agents, en datos, Brain, borradores y runs |
| Herramientas | Repos y GitHub del equipo | Conectores del cliente vía Nova (Composio, MCP, OAuth), con allowlist por agente y aprobación para escrituras (el patrón de `ai_agent_actions`) |
| Costos | Asientos de Claude | Créditos por plan (la «Matriz» de accounts), BYOK y presupuesto por workflow (§4.4) |
| Constructor | Prompt + YAML + formulario | Nova como interfaz conversacional, plantillas por industria, canvas de arrastrar y soltar, y nada de YAML visible por defecto |
| Seguridad | Agentes sin herramientas por defecto; gates reales | Lo mismo, más revisión de prompt injection en los datos del cliente, límites por tenant y auditoría exportable |

## 7. Fases, piloto y métricas

| Fase | Horizonte | Entregables | Cómo se mide |
|---|---|---|---|
| **0 — Constructor** (hecho) | 02-12-2026 | Constructor por prompt + edición manual, ARQUITECTO, validación contra la plataforma, borradores, procedencia; este documento | % de YAML válido al primer intento, iteraciones por generación, costo por generación, tiempo hasta publicar. **Primeras 2 mediciones:** 2/2 válidos al primer intento, US$0,11 por generación, 25–36 s (ADR-0008) |
| **1 — Piloto en observación** | 2–3 semanas | NEXUS en otro host; Brain cargado con los issues y PRs de noviembre; conectores Sentry/CloudWatch → `incident.created`; gate `human.approval`; tiers `economico \| razonamiento` por nodo | Patrones detectados de los 8 conocidos; costo real por incidente frente a Jerry |
| **2 — NEXUS como freno** | 4–6 semanas | Adaptador A2A de Jerry; merges solo por `merge.authorize`; aprobación humana para auth, pagos, `.github`, `.env` y migraciones; agentes declarativos (`AGENT.md`); nodo `router`; Postgres + Temporal (ADR-0007) | Metas a 2 meses de la comparativa: PRs de causa raíz del 2,1 % al 10–15 %; 0 PRs mergeados con veredicto negativo; segundas vueltas a la mitad |
| **3 — Plataforma para otros equipos y clientes** | 3–6 meses | Multi-tenant, OIDC/RBAC, nodo `discussion`, gateway LLM compartido con presupuestos, Nova como interfaz, plantillas, canvas editable, ontología por dominio | Procesos activos por equipo o cliente; costo por run frente a presupuesto; tasa de aprobación de borradores sin edición manual |

**El piloto ya mostró lo que falta.** El segundo pedido de prueba («aprobación humana si toca pagos o migraciones»)
llevó al ARQUITECTO a declarar `human.approval` como capacidad faltante, con un nodo marcador. Es exactamente la
fase 2 de la comparativa y el primer elemento de la cola de la librería de agentes.

## 8. Lo que se construyó en el primer incremento

- **Contratos:** `packages/contracts/src/builder.ts` (catálogo, diseño, validación, borradores, diff, procedencia y operaciones de edición) y nuevos eventos y tipos de mensaje.
- **Núcleo:**
  - `apps/core/src/workflows/{validate,diff,yaml-edit,catalog,drafts}.ts`, `connectors/builder.ts` y `api/builder-routes.ts`.
  - Esquema 2 de la base (procedencia + borradores).
  - `registerNew`, que nunca sobrescribe versiones.
  - `maxIterations` de la configuración pasa a ser un tope.
- **Agente:** `agents/architect` (card, prompt del sistema con la referencia del DSL y sus trampas, presupuesto de prompt con recorte por prioridad).
- **Workflow:** `workflows/workflow-builder.v1.yaml`.
- **UI:**
  - Vista **Constructor** (`/constructor`): conversación con el ARQUITECTO, vista previa con marcas, editor YAML con validación en vivo, diff, formulario por nodo, ejecución del ARQUITECTO en vivo y publicación en dos pasos.
  - «Modificar con IA», exportación del YAML y procedencia en la vista Workflow.
- **Tests:** 33 nuevos en el núcleo (validador, diff, edición de YAML, migración, versiones, constructor de punta a punta con el bucle de corrección, y regresiones de la revisión de código: YAML hostil, ciclos de subworkflows, borradores huérfanos, procedencia estable) y 11 en el agente.

## 9. Riesgos y decisiones abiertas

| # | Tema | Opciones | Recomendación |
|---|---|---|---|
| D1 | **Stack**: NEXUS en TypeScript; super-agents, Nova y el Plan Cerebro en Python | Mantener TS (contratos A2A, YAML y SSE son neutrales); o migrar el núcleo a Python | Mantener TS en el núcleo: la frontera es A2A/MCP y los agentes pueden ser Python. Revisar si el equipo que lo opere es solo Python |
| D2 | **Dónde corre** | Una máquina (hoy); ECS en AWS junto a Nova; VPS | ECS Fargate en us-east-1, el mismo patrón que Nova y que el Plan Cerebro; nunca en el host de Jerry |
| D3 | **Gateway LLM** | Cliente por agente (hoy); LiteLLM proxy; `core/llm` de super-agents empaquetado | LiteLLM proxy compartido con presupuestos por equipo o tenant; decidir con el equipo de super-agents |
| D4 | **Calidad del ARQUITECTO** | Revisión humana sola; evals | Un set de ~30 pedidos de referencia (piloto y otros procesos) con verificación automática (válido, diff esperado), corriendo en CI con cada cambio del prompt |
| D5 | **A2A 0.3 → 1.0** | — | Despacho dual (research/03) antes de registrar agentes de terceros |
| D6 | **Debate** | Nodo `discussion` ya o más adelante | Más adelante (fase 3), con medición; primero `router` y `human.approval` |
| D7 | **Quién es dueño** | — | Un equipo de plataforma pequeño. Los equipos de producto aportan agentes a la librería |

## Fuentes

Internas (verificadas en el repo o en documentos del 30-11 al 02-12-2026):
- `Funnelchat20/funnelchat@origin/main`: `apps/conversations/back/app/Modules/Flow`, `apps/super-agents/{README.md,AGENTS.md,back/python/app/core/llm,app/agents/enterprise/agent.py}`,
  `apps/nova/nova/backend/app/{agentes/modelos.py,agentes/delegacion.py,agent/tools/core/flows.py}`.
- `hermes/auditoria-jerry-2-2026-11-30.md`, `hermes/comparativa-jerry-2-vs-nexus-2026-12-01.md`, `hermes-config/`, `vera/`, `ideas/plan-cerebro.html`.

Externas:
- n8n — AI Workflow Builder (docs): https://docs.n8n.io/build/ways-of-building-workflows/ai-workflow-builder
- Microsoft Agent Framework — Declarative Workflows 1.0 (jul-2026): https://devblogs.microsoft.com/agent-framework/move-agent-orchestration-workflows-out-of-code-with-agent-framework-declarative-workflows-1-0/ · 1.0 GA (abr-2026): https://devblogs.microsoft.com/agent-framework/microsoft-agent-framework-version-1-0/
- Constructores no-code con IA (comparativas, sesgo de proveedor): https://aimultiple.com/no-code-ai-agent-builders · https://www.bannerbear.com/blog/top-9-ai-agent-builders-in-2026/
- Ruteo y cascadas: https://ulric.studio/insights/llm-model-routing-ladder-cascade · https://neuraltrust.ai/blog/llm-model-routing · https://www.channel.tel/blog/llm-model-routing-cascade-production-agents · https://www.resumelens.org/blog/ai/llm-routing-cascades · https://arxiv.org/pdf/2611.24324
- Debate multiagente: https://arxiv.org/abs/2509.05396v2 · https://arxiv.org/pdf/2608.05179
