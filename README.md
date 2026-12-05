# NEXUS — Autonomous Agent Orchestration & Project Intelligence Platform

Infraestructura para coordinar agentes especializados, cualquiera que sea su lenguaje, framework o proveedor. El objetivo
es que sea **la plataforma de agentes de Funnelchat**: primero para el proceso de desarrollo interno (piloto:
mantenimiento de bugs, con NEXUS como plano de control de Jerry) y, cuando madure, para que los clientes gestionen sus
propios procesos. La visión, lo que ya existe en Funnelchat y las fases están en
[docs/research/05](docs/research/05-plataforma-de-agentes-y-workflows.md).

Se apoya en estas piezas:

- **Agent Registry:** cada agente se describe con una Agent Card A2A más un perfil NEXUS (identidad, permisos, scope de conocimiento y restricciones).
- **Agent Communication System:** sobres estandarizados, persistidos y enrutados por NEXUS. Los agentes nunca se llaman entre sí directamente.
- **Workflow Orchestrator ("NEXUS Flow"):** un DAG de dependencias, explícitas o inferidas, ejecutado en paralelo, con condiciones, gates, subworkflows, reintentos, timeouts y **ciclos de retroalimentación** modelados aparte del DAG.
- **Company Brain:** knowledge graph bitemporal con procedencia. Cada agente recibe su contexto acotado por su scope, y las escrituras pasan por un Gatekeeper.
- **Constructor de workflows ([ADR-0008](docs/adr/0008-constructor-de-workflows-por-prompt.md)):** describes un proceso y el agente **ARQUITECTO** escribe el workflow con las capacidades que existen. NEXUS lo valida contra la plataforma real y, si hay errores, se los devuelve para que los corrija. Lo ajustas a mano (YAML o formulario por nodo) y una persona lo publica como versión nueva con procedencia. Vista **Constructor** en la UI (`/constructor`).

Demo: **Autonomous Software Maintenance** con BLUE (analista), RED (ingeniero), YELLOW (QA), GREEN (conocimiento) y VIOLET (seguridad, en **Go**). Mantienen una app real desplegada en Vercel (https://nexus-demo-shop.vercel.app).

## Empezar

```bash
pnpm install && pnpm build:violet
pnpm dev        # core :4000 · agentes :4101-4106 (4106 = ARQUITECTO) · UI http://localhost:5173
pnpm tunnel     # expone NEXUS para que la app desplegada reporte incidentes
pnpm test       # tests de core, brain, SDK y agentes (VIOLET: make -C agents/violet test)
```

## Documentación

- [docs/DEMO.md](docs/DEMO.md): runbook y guion de la demo, criterios de éxito y evidencia.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): arquitectura, diagramas, seguridad, riesgos y roadmap.
- [docs/research/](docs/research/): investigación tecnológica (orquestación, Company Brain, comunicación, observabilidad y **plataforma de agentes y workflows**).
- [docs/adr/](docs/adr/): decisiones de arquitectura (ADR 0001–0008).
- [docs/INTEGRATION.md](docs/INTEGRATION.md): especificación de contratos y comportamiento entre componentes.

## Estructura

```
packages/contracts   contratos compartidos (zod + TS): cards, mensajes, A2A, workflows, Brain, eventos, API
packages/brain       Company Brain (SQLite bitemporal, ContextEngine, Gatekeeper, seed, servidor MCP)
packages/agent-sdk   servidor A2A, LLMProvider (claude-tarea / Anthropic), RepoTool con guardas de permisos
apps/core            orquestador: registry, bus, motor, gates, conectores, ingest, API REST + SSE
apps/ui              interfaz de observabilidad (React 19, React Flow, Cytoscape)
agents/*             BLUE, RED, YELLOW, GREEN (TypeScript), VIOLET (Go) y ARQUITECTO (constructor de workflows)
workflows/*.yaml     autonomous-maintenance v1/v2, release v1, workflow-builder v1 (interno)
config/              políticas de permisos y escenarios de demo
demo-app/            app monitorizada (repo propio: juanccollazos/nexus-demo-shop)
```
