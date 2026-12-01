# ADR-0002 — A2A + MCP como contratos de interoperabilidad; NEXUS como mediador

- **Estado:** Aceptada · **Fecha:** 2026-12-01 · **Relacionadas:** ADR-0001, ADR-0004, ADR-0007
- **Investigación:** [research/03-comunicacion.md](../research/03-comunicacion.md)

## Contexto

NEXUS debe aceptar agentes de cualquier lenguaje/framework sin conocer su implementación (criterios A y B: añadir
VIOLET en Go sin tocar `apps/core`). Hacen falta: descubrimiento de capacidades, despacho de tareas con ciclo de vida,
progreso, cancelación y artefactos; acceso acotado al Company Brain; y comunicación entre agentes trazable y gobernada.

## Decisión

1. **A2A** (Agent2Agent, JSON‑RPC 2.0 sobre HTTP, protocolo **0.3**) es el único contrato core ↔ agente:
   Agent Card en `/.well-known/agent-card.json`; `message/send` no bloqueante + polling `tasks/get` (1 s) +
   `tasks/cancel`; resultado en el artefacto `nexus-result`.
2. Los metadatos de gobierno viajan en el mecanismo estándar de extensiones de la card
   (`capabilities.extensions[]`, URI `https://nexus.funnelchat.dev/extensions/agent-profile/v1`): permisos
   solicitados, `knowledgeScope`, restricciones, modelo, runtime, esquemas de I/O.
3. **MCP** expone el Brain como herramientas de solo lectura acotadas (stdio / Streamable HTTP; nunca el transporte
   HTTP+SSE deprecado en la spec 2026‑07‑28).
4. **Mediador (hub‑and‑spoke):** los agentes nunca se llaman entre sí. Todo mensaje es un `Envelope` persistido que
   NEXUS enruta (por id o `role:<skill>`) y entrega en el `inbox` del siguiente dispatch.

## Alternativas consideradas

| Alternativa | Motivo de descarte |
|---|---|
| REST/JSON propio | Reinventar ciclo de vida de tareas y descubrimiento; ningún framework externo lo hablaría |
| gRPC | Requiere toolchain de proto en cada agente; peor depuración en la demo (A2A 1.0 ya ofrece binding gRPC para el futuro) |
| A2A peer‑to‑peer (malla) | Credenciales y política distribuidas; sin trazabilidad central |
| Solo MCP (agentes como herramientas) | MCP modela herramientas sin ciclo de vida de tarea ni autonomía del ejecutor |

## Consecuencias

- (+) VIOLET (Go, `net/http`) se integra solo con su card: prueba viva de neutralidad.
- (+) Agentes de ADK, MS Agent Framework, etc. pueden registrarse con un adaptador mínimo (añadir la extensión).
- (+) Gobierno y auditoría en un punto (p. ej. `bus:send` denegado a VIOLET, visible en la UI).
- (−) **A2A 1.0 es la versión vigente** (congelada 12‑mar‑2026; proyecto integrado en la Agentic AI Foundation):
  cambia la card (`supportedInterfaces[]` en lugar de `url`), los métodos (`SendMessage`, `GetTask`, `CancelTask`) y
  las parts (sin `kind`). La spec 1.0 interpreta la ausencia de cabecera `A2A-Version` como 0.3, así que la demo es
  conforme, pero queda deuda: cards con ambas interfaces y despacho dual en `agent-sdk` y en el cliente de core.
- (−) Polling añade hasta 1 s de latencia por transición (irrelevante frente al LLM); push notifications en producción.
- (−) El mediador es un punto único de fallo hasta tener bus replicado (ADR‑0004).
