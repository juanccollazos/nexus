# 02 — Company Brain (Enterprise Knowledge Graph): análisis para decidir

> Estado verificado a **2026-12-01**. Decisión resultante: [ADR-0003](../adr/0003-company-brain-grafo-bitemporal.md).
> Contrato: `packages/contracts/src/brain.ts` (`BrainService`). Visión global: [ARCHITECTURE.md](../ARCHITECTURE.md).

## 1. Requisitos del Brain de NEXUS

| # | Requisito | Implicación técnica |
|---|---|---|
| K1 | Conocimiento **centralizado y estructurado** (empresa, proyectos, componentes, reglas, decisiones, incidentes, soluciones, patrones) | Grafo de propiedades tipado (19 tipos de nodo, 21 de arista), no un vector store plano |
| K2 | **Versionado** con historial: qué cambió, quién, cuándo y por qué | Append‑only por versión + *changesets* con secuencia monótona |
| K3 | **Procedencia** de cada hecho (run, agente, evidencias: PR, commit, informe de tests) | Campo obligatorio, validado por el Gatekeeper |
| K4 | **Escritura controlada**: solo GREEN (`brain:write`); lectura por alcance | Gatekeeper + principal autenticado; sin escritura directa de agentes |
| K5 | **Contexto por agente** (mínimo privilegio + presupuesto de tokens) | ContextEngine con `knowledgeScope` (tipos, saltos, campos, máx. nodos) |
| K6 | **Contradicciones** explícitas, nunca sobrescritura silenciosa | Reglas deterministas + `supersede_node` con motivo |
| K7 | **Recurrencia**: detectar que un incidente ya ocurrió y qué lo resolvió | Firma normalizada del error + componente + FTS |
| K8 | Backend **intercambiable** | Todo pasa por `BrainService`; core/MCP/UI nunca ven SQL |
| K9 | Cero infraestructura para la demo | Embebido en el proceso de core |

## 2. Dos maneras de construir un grafo de conocimiento

| | **Grafo extraído por LLM** (GraphRAG, LightRAG, Graphiti, Mem0) | **Grafo operativo curado** (NEXUS) |
|---|---|---|
| Entrada | Texto libre (documentos, conversaciones, "episodios") | Operaciones estructuradas (`upsert_node`, `add_edge`, `supersede_node`, `retract_*`) |
| Quién decide la estructura | El LLM extractor, en cada escritura | El esquema + el agente escritor (GREEN) + el Gatekeeper |
| Coste por escritura | 1..N llamadas LLM (extracción, deduplicación, invalidación) | 0 llamadas LLM en el Brain (GREEN ya razonó) |
| Determinismo / auditoría | Bajo (la misma entrada puede producir otro grafo) | Alto: validación reproducible, rechazos registrados con código |
| Fortaleza | Ingerir conocimiento no estructurado a escala | Hechos operativos verificables (incidente → causa → solución → test → deploy) |

NEXUS necesita lo segundo como **fuente de verdad**; lo primero es útil como *pipeline de ingesta* de documentos
(wikis, ADRs, Slack) que acabe proponiendo changesets al mismo Gatekeeper.

## 3. Almacenamiento: comparación

| Motor | Modelo / consulta | Vectores + texto | Temporalidad | Control de acceso | Operación | Licencia | Encaje NEXUS |
|---|---|---|---|---|---|---|---|
| **Neo4j** 5.x/2025.x | LPG, Cypher (alineado con GQL ISO) | Índices vectoriales + full‑text (Lucene) | No nativa: se modela (`validFrom/validTo`) | RBAC fino solo en Enterprise | Servidor JVM o AuraDB | Community GPLv3 / Enterprise comercial | Adaptador de producción si dominan recorridos multi‑salto y algoritmos de grafo |
| **PostgreSQL + pgvector** | Relacional; grafo con CTE recursivas | pgvector (HNSW/IVFFlat) + `tsvector` | `tstzrange` + restricciones de exclusión; PG 18 añade claves temporales `WITHOUT OVERLAPS` | **Row‑Level Security** (scoping en la BD) | Conocida, gestionada en cualquier nube | PostgreSQL License | **Adaptador de producción preferido**: el esquema SQLite se porta casi 1:1 |
| **Apache AGE** | openCypher dentro de Postgres (mezcla SQL+Cypher) | Vía pgvector | Igual que Postgres | RLS de Postgres | Extensión; GA en Azure Database for PostgreSQL (may‑2026); upstream soporta PG 11–17 | Apache‑2.0 | Opcional sobre el adaptador Postgres si se quiere Cypher |
| **Memgraph** | LPG en memoria, Cypher | Vector search | Modelada | Enterprise | Servidor C++ | BSL/comercial | Bajo: tiempo real/streaming no es nuestro cuello de botella |
| **Kùzu** (embebido) | Cypher embebido | Sí | — | — | Embebido | MIT | **Descartado**: proyecto upstream sin mantenimiento; Graphiti lo depreca |
| **SQLite + FTS5** (`node:sqlite`) | Relacional embebido; CTE recursivas | FTS5 (BM25); vectores vía extensión `sqlite-vec` (no usada) | Modelada en tablas (append‑only) | En la aplicación (ContextEngine) | **Cero**: archivo `brain.db` | Dominio público | **MVP** |

## 4. Frameworks de conocimiento y memoria de agentes

| Proyecto (12/2026) | Qué es | Temporalidad / contradicciones | Coste | Licencia | Qué tomamos | Por qué no como núcleo |
|---|---|---|---|---|---|---|
| **Microsoft GraphRAG** | Extracción LLM de entidades/relaciones + comunidades (Leiden) + resúmenes; búsqueda global/local | Ninguna; actualizar implica re‑clustering completo | Alto en indexado; incremental caro | MIT | Resúmenes por comunidad para preguntas globales ("¿qué componentes fallan más?") | Diseñado para corpus estáticos de texto |
| **LightRAG** | Grafo + recuperación dual (local/global) con inserción incremental | Ninguna | Indexado barato, más coste en consulta | MIT | Recuperación dual nivel‑entidad/nivel‑tema | Sin versionado ni procedencia |
| **Graphiti** (graphiti‑core 0.29.x, pre‑1.0; Thoughtworks *Trial* abr‑2026) | KG temporal a partir de "episodios"; búsqueda híbrida BM25 + semántica + grafo; servidor MCP | **Bitemporal**: `valid_at/invalid_at` (verdad en el mundo) + `created_at/expired_at` (registro); contradicción ⇒ invalida la arista vieja, no la borra | Extracción LLM por escritura | Apache‑2.0; backends Neo4j, FalkorDB, Neptune | **Modelo temporal** (validez + invalidación en lugar de borrado) y exposición por MCP | Escritura no determinista; requiere Neo4j/FalkorDB + LLM por escritura; pre‑1.0 |
| **Zep** | Servicio gestionado sobre Graphiti ("context engineering") | Igual que Graphiti | SaaS | Comercial | Concepto de *context packet* ensamblado por el servidor | Dependencia externa con datos de la empresa |
| **Mem0** | Capa de memoria: extrae hechos de conversaciones; ADD/UPDATE/DELETE decididos por LLM | Sobrescritura/borrado decidido por LLM; la memoria de grafo pasó a la plataforma de pago (según fuentes secundarias) | LLM por escritura | Apache‑2.0 (SDK) | Separación memoria por usuario/agente/sesión | Memoria personal, no verdad corporativa auditable |
| **Letta** (ex‑MemGPT) | Runtime de agentes con memoria auto‑editable por bloques (core/archival/recall) | El agente edita su memoria | LLM | Apache‑2.0 | Presupuesto de contexto por bloques → `maxNodes` + `approxTokens` | Contradice K4: el agente escribe su memoria sin gatekeeper |

## 5. Diseño elegido para el MVP

### 5.1 Modelo de datos (SQLite)

| Tabla | Contenido | Regla |
|---|---|---|
| `kg_nodes` | Identidad estable `id`, `type`, `key` (único por tipo: `component:pricing`, `incident:<id>`) | Nunca se borra |
| `kg_node_versions` | `version`, `label`, `properties` (JSON), `status` (`active`/`superseded`/`retracted`), `validFrom`, `validTo`, `changesetId`, `provenance` | **Append‑only**; una versión nueva cierra la anterior (`validTo`, `superseded`) |
| `kg_edges` | `type`, `from`, `to`, `properties`, `validFrom/validTo`, `changesetId`, `provenance` | Retractar = cerrar `validTo`, no borrar |
| `kg_changesets` | `seq` monótono (= versión global del Brain), `author`, `runId`, `ops`, `status` (`applied`/`rejected`), `issues`, `touchedNodeIds` | Los rechazados también se guardan |
| FTS5 | `label` + propiedades textuales | Búsqueda BM25 para incidentes similares y semillas `text` |

### 5.2 Bitemporalidad: lo que hay y lo que falta (honesto)

- **Tiempo de transacción** ("cuándo lo supo NEXUS"): `changeset.seq` + `createdAt`. Cada `ContextPacket` guarda
  `brainVersion`, así que se puede responder *"¿qué sabía BLUE cuando planificó?"* reconstruyendo el grafo a esa `seq`.
- **Tiempo de validez** ("desde cuándo es verdad"): `validFrom/validTo` de cada versión/arista.
- **Limitación MVP:** `ChangeOp` no acepta un `validFrom` explícito, así que ambos ejes coinciden (se fijan al aplicar el
  changeset). Graphiti sí los separa (p. ej. "el bug existía desde el commit X, lo supimos hoy"). Mejora directa: campo
  opcional `validFrom` por operación, validado por el Gatekeeper (no futuro, no anterior a la creación del nodo padre).

### 5.3 Gatekeeper (escritura controlada)

```
principal (agente autenticado + permisos efectivos)
  → FORBIDDEN si no tiene brain:write
  → SCHEMA       (zod: ChangeSetInputSchema, ≤200 ops)
  → UNKNOWN_REF  (NodeRef por id o por type+key, puede apuntar a nodos creados en el mismo changeset)
  → VERSION_CONFLICT (baseVersion ≠ versión actual ⇒ concurrencia optimista)
  → CONTRADICTION (p. ej. BusinessRule activa con la misma clave y contenido distinto sin supersede explícito)
  → DUPLICATE / INVALID
  → MISSING_PROVENANCE (source + runId + evidence[] obligatorios para agentes)
  → aplicar TODO en una transacción ⇒ seq+1 ⇒ evento brain.changeset (SSE) | rechazo registrado con issues
```

### 5.4 Contradicciones: tres estrategias

| Estrategia | Quién | Pro | Contra |
|---|---|---|---|
| Last‑write‑wins / LLM decide UPDATE‑DELETE | Mem0 | Sin fricción | Pérdida silenciosa de hechos; no auditable |
| Invalidación temporal automática (LLM detecta conflicto) | Graphiti | Conserva historia; automático | No determinista; coste LLM |
| **Regla determinista + `supersede_node` explícito con motivo** | **NEXUS** | Ningún hecho se pierde; el conflicto es visible y el rechazo tiene código | El escritor (GREEN) debe declarar el reemplazo; reglas por tipo a mantener |

### 5.5 ContextEngine: scoping por agente ("qué información usa cada agente")

Algoritmo: semillas (del YAML del workflow, p. ej. `components`, `files`, `signature`, `text` — el core no conoce el
dominio) → nodos semilla por clave/FTS → expansión BFS hasta `maxHops` por `edgeTypes` permitidos → filtro por
`nodeTypes` → redacción de propiedades por `fields` → corte a `maxNodes` → incidentes similares si
`includeSimilarIncidents` → `digest` markdown + `trace` + `stats` (`approxTokens`, `excludedByScope`). El paquete se
**persiste** y se muestra en la UI. Los agentes pueden pedir más contexto (`POST /api/context`), siempre acotado por su
alcance.

| Agente | Tipos visibles (resumen de su card) | Saltos / nodos | Similares | Historia |
|---|---|---|---|---|
| BLUE (análisis) | Project…Component, File, BusinessRule, Decision, Incident, KnownIssue, Solution, Pattern, Library | 2 / 40 | Sí | No |
| RED (implementación) | Repository, Component, File, BusinessRule, Decision, Library | 1 / 25 | No | No |
| YELLOW (QA) | Repository, Component, File, BusinessRule, TestCase | 1 / 25 | No | No |
| GREEN (conocimiento) | Todos | 2 / 80 | Sí | **Sí** |
| VIOLET (seguridad, Go) | Component, File, BusinessRule, Decision | 1 / 20 | No | No |

Alcance efectivo = alcance de la card **estrechado** por `config/policies.yaml` (la política puede reducir, nunca ampliar).

### 5.6 Recurrencia

`signatureText = "<ErrorName>|<mensaje normalizado>|<archivo>#<función>"` → `sig_<sha1[0..12]>`. Coincidencia por firma
(score alto) → mismo componente (`AFFECTS`) → similitud FTS. Si hay match, BLUE recibe incidentes + soluciones
(`RESOLVED_BY`) + patrones (`INSTANCE_OF`) y su política exige una solución **estructural** (B2 tras B1 en `pricing`).
Limitación: sin embeddings, dos errores semánticamente iguales con texto distinto pueden no emparejarse (→ pgvector).

## 6. Por qué SQLite + FTS5 detrás de `BrainService` (y no Neo4j/Graphiti) para mañana

1. **Cero infraestructura** (`node:sqlite` viene en Node 22): ni contenedor ni JVM ni credenciales.
2. **El valor está en la lógica, no en el motor**: versionado, procedencia, Gatekeeper, scoping y contradicciones son
   código nuestro *con cualquier backend*; Neo4j no los da hechos.
3. **Transacciones atómicas** triviales (un changeset = una transacción) y lecturas consistentes por `seq`.
4. **El volumen de la demo** (cientos de nodos) hace irrelevante el rendimiento de recorridos.
5. **Interfaz congelada** (`BrainService`): core, servidor MCP y UI no dependen del motor → cambiarlo es un adaptador.

## 7. Ruta a producción

| Paso | Cambio | Disparador |
|---|---|---|
| 1 | `PostgresBrain`: mismas tablas, `jsonb`, `tsvector`, RLS por `agentId` como segunda barrera del scoping | Más de un proceso escribiendo / multi‑réplica |
| 2 | `pgvector` para similitud semántica de incidentes y búsqueda híbrida (BM25 + vector + vecindad) | Falsos negativos de recurrencia |
| 3 | `validFrom` explícito por operación (bitemporalidad completa) | Auditorías "¿desde cuándo era verdad?" |
| 4 | Ingesta de documentos (LightRAG/GraphRAG‑style) que **propone** changesets al Gatekeeper, con revisión humana | Cargar wikis/ADRs/Slack de FunnelChat |
| 5 | `Neo4jBrain` (o AGE) solo si aparecen consultas de 3+ saltos o algoritmos de grafo (centralidad, comunidades) | Métricas de latencia de `buildContext` |
| 6 | Servidor MCP del Brain por Streamable HTTP con OAuth (spec MCP 2026‑07‑28) para agentes externos | Agentes fuera de la máquina |

## Fuentes

- Graphiti (repo, modelo bitemporal, MCP, backends; Kuzu deprecado): https://github.com/getzep/graphiti · https://pypi.org/project/graphiti-core/ · Thoughtworks Radar: https://www.thoughtworks.com/en-us/radar/platforms/graphiti · https://zby.github.io/commonplace/sources/graphiti-temporal-knowledge-graph
- Memoria de agentes (Mem0/Letta/Zep): https://atlan.com/know/best-ai-agent-memory-frameworks-2026/ · https://dev.to/agdex_ai/letta-vs-zepgraphiti-vs-mem0-choosing-an-ai-agent-memory-architecture-155a · https://forum.letta.com/t/agent-memory-letta-vs-mem0-vs-zep-vs-cognee/88
- GraphRAG vs LightRAG (coste incremental): https://arxiv.org/html/2410.05779v3 · https://arxiv.org/pdf/2506.20963 · https://arxiv.org/pdf/2601.05254 · https://aws.amazon.com/blogs/opensource/unified-knowledge-graph-rag-on-aws-graphrag-and-lightrag-on-one-stack/
- Apache AGE: https://age.apache.org/overview/ · GA en Azure: https://techcommunity.microsoft.com/blog/adforpostgresql/postgresql-as-your-graph-database-in-the-ai-era/4516323 · https://intl.cloud.tencent.com/document/product/409/80361
- MCP 2026‑07‑28 (Streamable HTTP, OAuth `iss`): https://blog.modelcontextprotocol.io/posts/2026-07-28/ · https://modelcontextprotocol.io/specification/2026-07-28/changelog.md
- Nota: versiones de Neo4j/pgvector/Memgraph y la capacidad `WITHOUT OVERLAPS` de PostgreSQL 18 se citan de documentación oficial conocida a la fecha; no se re‑verificaron en esta ronda de búsqueda.
