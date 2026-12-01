# ADR-0007 — Core en TypeScript + agente VIOLET en Go; migración del core a Go/Temporal tras la demo

- **Estado:** Aceptada · **Fecha:** 2026-12-01 · **Relacionadas:** ADR-0001, ADR-0002, ADR-0004
- **Investigación:** [research/01-orquestacion.md](../research/01-orquestacion.md) §8

## Contexto

Se pidió evaluar Go para NEXUS. El stack de FunnelChat es TypeScript/React. El cuello de botella del MVP es la
latencia de LLM (10–40 s), GitHub y Vercel, no la CPU. El motor manipula JSON dinámico (plantillas JSONata,
esquemas zod) y comparte tipos con UI y agentes; el Brain corre en el mismo proceso. A la vez, el criterio B exige
demostrar un agente en **otro lenguaje** que solo hable A2A.

## Decisión

- **Hoy:** core, Brain, agent‑sdk, agentes BLUE/RED/YELLOW/GREEN y UI en **TypeScript** (Node 22, `tsx`, tipos
  compartidos en `@nexus/contracts`).
- **VIOLET en Go** (`net/http` + JSON‑RPC A2A, `os/exec` a `claude-tarea`): se registra solo con su card y una
  entrada de política; corre en paralelo con QA en `autonomous-maintenance` v2 **sin cambios en `apps/core`**.
- **Post‑demo:** el core puede migrar a Go y/o a Temporal sin romper nada, porque todos los contratos en el cable son
  neutrales al lenguaje (A2A JSON‑RPC, REST, SSE, JSON Schema, YAML).

## Alternativas consideradas

| Alternativa | Motivo |
|---|---|
| Todo TypeScript | No demuestra el criterio B (agente en otro lenguaje) |
| Core en Go hoy | Duplicaría contratos (TS para UI/agentes + Go), sin beneficio visible en la demo; alto riesgo de integración en un día |
| Agentes en Python | Válido, pero Go además prepara la migración del core y el binario único es fácil de distribuir |

## Ruta de migración del core

1. Congelar los contratos de cable y generar JSON Schema desde zod (`z.toJSONSchema`) como fuente para tipos Go.
2. Extraer interfaces `WorkflowEngine`, `MessageBus`, `BrainService` como servicios con API HTTP/gRPC.
3. Motor sobre **Temporal** (Go SDK o TS SDK): un *interpreter workflow* que ejecuta el YAML fijado; nodos de agente
   como activities (dispatch A2A + heartbeat = polling `tasks/get`), gates como signals/updates, loops como bucle con
   `maxIterations`, subworkflows como child workflows; un interceptor publica cada transición al bus (NATS) → SSE.
4. Registry, gates y bus en Go; Brain detrás de `BrainService` (Postgres). La UI y los agentes no cambian.
5. Validación: replay de runs grabados (eventos) contra el nuevo motor y comparación de transiciones.

## Consecuencias

- (+) Velocidad hoy y tipos compartidos; interoperabilidad demostrada con un binario Go real.
- (+) La migración es incremental y verificable (mismos eventos, mismos contratos).
- (−) Dos toolchains (Node + Go) en el repo; tests `go test` aparte.
- (−) Los tipos Go de VIOLET se mantienen a mano hasta generar desde JSON Schema.
