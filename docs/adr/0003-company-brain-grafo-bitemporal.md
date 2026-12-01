# ADR-0003 — Company Brain como grafo de propiedades bitemporal detrás de `BrainService`

- **Estado:** Aceptada · **Fecha:** 2026-12-01 · **Relacionadas:** ADR-0002
- **Investigación:** [research/02-company-brain.md](../research/02-company-brain.md)

## Contexto

El Brain es la memoria organizativa: componentes, reglas de negocio, decisiones, incidentes, causas, soluciones,
tests, despliegues y patrones. Requisitos: estructura tipada, versionado con historial, procedencia obligatoria,
escritura controlada (solo GREEN), contexto acotado por agente, manejo explícito de contradicciones, detección de
recurrencia y **backend intercambiable**. Cero infraestructura para la demo.

## Decisión

- Interfaz única `BrainService` (contrato congelado). Core, servidor MCP y UI no conocen el motor.
- Implementación MVP `SqliteBrain` con `node:sqlite`: `kg_nodes` (identidad), `kg_node_versions` (append‑only,
  `active/superseded/retracted`, `validFrom/validTo`, `changesetId`, procedencia), `kg_edges` (con vigencia),
  `kg_changesets` (`seq` monótono = versión del Brain; rechazados también) y FTS5.
- **Gatekeeper**: changesets atómicos con validación de permiso, esquema, referencias, concurrencia optimista
  (`baseVersion`), contradicciones (`supersede_node` explícito con motivo) y procedencia (run + evidencias).
- **ContextEngine**: `ContextPacket` por tarea según el `knowledgeScope` (tipos, saltos, campos, máx. nodos),
  persistido con `brainVersion` y visible en la UI.
- Modelo temporal inspirado en Graphiti: invalidar en lugar de borrar.

## Alternativas consideradas

| Alternativa | Motivo de descarte para el MVP |
|---|---|
| Neo4j | Servidor JVM y credenciales; no aporta versionado/procedencia/gatekeeper hechos; volumen de la demo trivial |
| Postgres + pgvector | Mejor ruta de producción, pero requiere servidor; el esquema SQLite se porta casi 1:1 |
| Graphiti / Zep | Escritura vía extracción LLM (no determinista, coste por escritura), requiere Neo4j/FalkorDB, pre‑1.0 |
| GraphRAG / LightRAG | Para corpus de texto; sin versionado ni procedencia |
| Mem0 / Letta | Memoria de agente, no verdad corporativa auditable; el agente escribe su propia memoria |

## Consecuencias

- (+) Escrituras deterministas y auditables; ningún hecho se pierde; rechazos con código (`CONTRADICTION`, `VERSION_CONFLICT`…).
- (+) "Qué información usó cada agente" y "qué sabía el Brain en ese momento" (`brainVersion`) son consultables.
- (−) Bitemporalidad parcial: sin `validFrom` explícito por operación, tiempo de validez y de transacción coinciden.
- (−) Sin embeddings: la recurrencia depende de firma + componente + FTS (falsos negativos semánticos).
- (−) Un solo escritor SQLite; scoping aplicado solo en la aplicación (sin RLS).

## Ruta de evolución

`PostgresBrain` (+ RLS por agente) → `pgvector` para similitud → `validFrom` explícito → ingesta documental que
propone changesets → `Neo4jBrain`/AGE solo si aparecen recorridos de 3+ saltos o algoritmos de grafo.
