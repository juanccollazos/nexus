# NEXUS — Autonomous Agent Orchestration & Project Intelligence Platform

Infraestructura para coordinar agentes especializados, cualquiera que sea su lenguaje, framework o proveedor. Se apoya en cuatro piezas:

- **Agent Registry:** cada agente se describe con una Agent Card A2A más un perfil NEXUS (identidad, permisos, scope de conocimiento y restricciones).
- **Agent Communication System:** sobres estandarizados, persistidos y enrutados por NEXUS. Los agentes nunca se llaman entre sí directamente.
- **Workflow Orchestrator ("NEXUS Flow"):** un DAG de dependencias, explícitas o inferidas, ejecutado en paralelo, con condiciones, gates, subworkflows, reintentos, timeouts y **ciclos de retroalimentación** modelados aparte del DAG.
- **Company Brain:** knowledge graph bitemporal con procedencia. Cada agente recibe su contexto acotado por su scope, y las escrituras pasan por un Gatekeeper.

Demo: **Autonomous Software Maintenance** con BLUE (analista), RED (ingeniero), YELLOW (QA), GREEN (conocimiento) y VIOLET (seguridad, en **Go**). Mantienen una app real desplegada en Vercel (https://nexus-demo-shop.vercel.app).

## Empezar

```bash
pnpm install && pnpm build:violet
pnpm dev        # core :4000 · agentes :4101-4105 · UI http://localhost:5173
pnpm tunnel     # expone NEXUS para que la app desplegada reporte incidentes
pnpm test       # tests de core, brain, SDK y agentes (VIOLET: make -C agents/violet test)
```

## Documentación

- [docs/DEMO.md](docs/DEMO.md): runbook y guion de la demo, criterios de éxito y evidencia.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): arquitectura, diagramas, seguridad, riesgos y roadmap.
- [docs/research/](docs/research/): investigación tecnológica (orquestación, Company Brain, comunicación y observabilidad).
- [docs/adr/](docs/adr/): decisiones de arquitectura (ADR 0001–0007).
- [docs/INTEGRATION.md](docs/INTEGRATION.md): especificación de contratos y comportamiento entre componentes.

## Estructura

```
packages/contracts   contratos compartidos (zod + TS): cards, mensajes, A2A, workflows, Brain, eventos, API
packages/brain       Company Brain (SQLite bitemporal, ContextEngine, Gatekeeper, seed, servidor MCP)
packages/agent-sdk   servidor A2A, LLMProvider (claude-tarea / Anthropic), RepoTool con guardas de permisos
apps/core            orquestador: registry, bus, motor, gates, conectores, ingest, API REST + SSE
apps/ui              interfaz de observabilidad (React 19, React Flow, Cytoscape)
agents/*             BLUE, RED, YELLOW, GREEN (TypeScript) y VIOLET (Go)
workflows/*.yaml     autonomous-maintenance v1/v2, release v1
config/              políticas de permisos y escenarios de demo
demo-app/            app monitorizada (repo propio: juanccollazos/nexus-demo-shop)
```
