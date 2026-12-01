# ADR-0001 — Motor de orquestación propio ("NEXUS Flow") en lugar de Temporal o LangGraph

- **Estado:** Aceptada · **Fecha:** 2026-12-01 · **Relacionadas:** ADR-0002, ADR-0004, ADR-0007
- **Investigación:** [research/01-orquestacion.md](../research/01-orquestacion.md)

## Contexto

NEXUS debe coordinar agentes **opacos y heterogéneos** (TS y Go, cualquier framework) que solo exponen una Agent Card
A2A. El caso de uso exige: DAG de dependencias con paralelismo, **ciclos de retroalimentación declarativos** (QA →
análisis, máx. 3), gates de política (aprobación ligada a un SHA), reintentos/timeouts, subworkflows, definiciones
versionadas y **cada transición emitida como evento** para una UI propia en vivo. La demo es mañana, en una sola
máquina, sin infraestructura adicional.

## Decisión

Construir un motor ligero en TypeScript dentro de `apps/core`, con semántica tomada de motores probados:

- Workflows en YAML (`WorkflowDefinitionSchema`), versionados `id@version` + sha256; cada run fija su versión.
- DAG = `dependsOn` ∪ dependencias **inferidas** de `{{ nodes.X… }}`; validación de aciclicidad y niveles topológicos.
- Trigger rules de Airflow (`all_success`, `all_done`, `none_failed_min_one_success`); nodos listos en paralelo.
- `loops[]` como back‑edges de control separados del DAG, con reset de región (`to` + descendientes) e iteración.
- Retry policy con backoff exponencial y timeouts por nodo (estilo Temporal); `gate` y `subworkflow` como tipos de nodo.
- Estado en SQLite; cada transición se persiste en `events` (seq global) y se emite por SSE.

## Alternativas consideradas

| Alternativa | Motivo de descarte para el MVP |
|---|---|
| Temporal | Mejor durabilidad del mercado, pero cluster + workers + DB; el grafo no es inspeccionable antes de ejecutar; su UI no tiene semántica de agentes. **Destino de producción.** |
| LangGraph | Nodos = funciones in‑process (rompe la neutralidad A2A); ciclos mezclados con dependencias; el run vive en un proceso |
| MS Agent Framework 1.0 | Solo .NET/Python; stack de FunnelChat en TS |
| CrewAI / AutoGen | Definen cómo es el agente; orquestación por LLM no determinista |
| Prefect / Airflow | Orientados a datos; sin ciclos declarativos |
| n8n | Licencia fair‑code; semántica por ítems; ciclos ad hoc |

## Consecuencias

- (+) Semántica exacta que necesitamos (DAG vs loop, gates) y visualización fiel; cero infraestructura.
- (+) El contrato (YAML + A2A + eventos) es independiente del motor: se puede reimplementar sobre Temporal.
- (−) Sin reanudación automática tras caída del proceso (historial íntegro, run no continúa) → P2.
- (−) Código propio que mantener y probar (tests de topología, inferencia, loops, retries, trigger rules).
- (−) Un solo nodo: sin HA ni escalado horizontal.

## Disparadores de revisión

Más de una réplica de core, runs de horas/días o aprobaciones humanas largas, > ~50 runs concurrentes, o requisito de
auditoría de recuperación ante caídas ⇒ ejecutar la migración a Temporal descrita en ADR‑0007.
