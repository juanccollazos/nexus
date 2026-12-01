# ADR-0004 — Bus de mensajes en proceso (persistido en SQLite) + SSE hacia la UI

- **Estado:** Aceptada · **Fecha:** 2026-12-01 · **Relacionadas:** ADR-0001, ADR-0002
- **Investigación:** [research/03-comunicacion.md](../research/03-comunicacion.md), [research/04-observabilidad.md](../research/04-observabilidad.md)

## Contexto

NEXUS media toda comunicación entre agentes y debe: persistir cada mensaje, correlacionarlo con run/tarea/iteración,
entregarlo de forma fiable al siguiente dispatch del destinatario, emitir cambios de estado en vivo a la UI y permitir
replay. Hay un único proceso core y la demo no admite infraestructura adicional.

## Decisión

- Interfaz `MessageBus` implementada en proceso: `Envelope` persistido en `messages`, transiciones
  `queued → delivered → acknowledged | failed | expired` registradas como eventos (`message.created/updated`).
- Log de eventos append‑only `events` con `seq` global monótono como fuente de verdad de la observabilidad.
- **SSE** (`GET /api/stream`) con `id: <seq>`, reanudación por `Last-Event-ID`/`?after=`, heartbeat 15 s;
  `GET /api/runs/:id/events?after=` para el replay histórico. Comandos de la UI por REST.
- El `Envelope` ya contiene lo que tendría un mensaje de broker (id para deduplicación, `traceId/spanId` W3C, tipo,
  destino) para que la migración no cambie el contrato.

## Alternativas consideradas

| Alternativa | Motivo de descarte para el MVP | Rol futuro |
|---|---|---|
| NATS JetStream | Un servicio más que operar mañana | **Destino de producción** (subjects ↔ direccionamiento NEXUS, KV para heartbeats) |
| Kafka 4.x | Operación pesada para decenas de mensajes por run | Analítica/event sourcing a gran escala |
| Redis Streams | Requiere Redis; licencia de Redis 8 (AGPL/RSAL) o Valkey | Si FunnelChat ya opera Redis |
| RabbitMQ | Servidor adicional; sin ventaja para el patrón de inbox | Colas de trabajo con routing complejo |
| WebSocket hacia la UI | Bidireccional innecesario; sin reanudación estándar | — |

## Consecuencias

- (+) Cero infraestructura; orden total por `seq`; replay exacto de cualquier ejecución.
- (+) La UI nunca pierde transiciones (reconexión con `Last-Event-ID`).
- (−) Un solo proceso: sin HA; el bus cae con core.
- (−) Escalado limitado al escritor único de SQLite.
- Migración: implementar `MessageBus` sobre NATS JetStream (`Nats-Msg-Id = envelope.id`, `traceparent` en cabeceras,
  subjects `nexus.run.<runId>.…` y `nexus.agent.<id>.inbox`); el SSE pasa a consumir del stream.
