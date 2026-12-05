# NEXUS — Runbook de la demo (Autonomous Software Maintenance)

Todo lo que aparece aquí es real. La app está desplegada en Vercel, el repositorio es público en GitHub, el merge exige el status `nexus/qa` y los agentes usan Claude a través de `claude-tarea`.

| | |
|---|---|
| UI de NEXUS | http://localhost:5173 |
| API / SSE de NEXUS | http://localhost:4000 (público vía ngrok: la URL que imprime `pnpm tunnel`; fíjala con `NGROK_DOMAIN` en `.env`) |
| App demo (producción) | https://nexus-demo-shop.vercel.app |
| Repositorio de la app | https://github.com/juanccollazos/nexus-demo-shop (rama `main` protegida: exige `nexus/qa`) |

## 0. Una sola vez

1. `pnpm install` en la raíz, y `pnpm build:violet` para compilar el agente Go (Go está en `~/.local/go`).
2. **Auto-deploy nativo de Vercel:** ✅ conectado el 01‑12‑2026 (proyecto `nexus-demo-shop` ↔ `juanccollazos/nexus-demo-shop`, rama de producción `main`). Cada merge a `main` despliega por Git (`source=git`).
   Si alguna vez se desconecta, `pnpm demo:autodeploy` sirve de respaldo: vigila `main` y despliega cada merge (~35 s). Cuando detecta la integración nativa, deja de actuar.

## 1. Antes de presentar (≈5 min)

```bash
# 1) Con NEXUS detenido: devolver la app a su estado inicial con bugs y limpiar ejecuciones + Brain
pnpm demo:reset --app --data --prune-branches        # simulación (dry run)
pnpm demo:reset --app --data --prune-branches --yes  # ejecutar
#    (crea un commit nuevo con el árbol inicial; levanta la protección solo para ese push y la vuelve a aplicar)

# 2) Levantar todo (core, BLUE, RED, YELLOW, GREEN, VIOLET y UI)
pnpm dev
# 3) En otra terminal: túnel público para que la app reporte incidentes
pnpm tunnel
```

Comprobaciones:
- En la vista **Agentes** los 5 agentes están *online*. VIOLET muestra la insignia *Go* y el permiso `bus:send` tachado («denegado por política»).
- `curl https://nexus-demo-shop.vercel.app/api/version` devuelve el SHA restaurado.
- En el **Company Brain** hay 50 nodos y 102 relaciones (semilla) y ningún incidente.

## 2. Guion (Fase 7 del brief)

| # | Acción | Dónde mirarlo |
|---|---|---|
| 1 | Activa el **simulacro de caos**: interruptor de la barra superior, o el que está dentro del menú **«Disparar incidente»** (el botón muestra una llama 🔥 mientras está armado; la vista Workflow en espera dice «Próximo incidente: con simulacro de caos»). | — |
| 2 | En la app, panel **«Incidentes controlados»** → **B1 · cupón NOEXISTE**. La respuesta muestra el `incidentId` y «NEXUS recibió el incidente». *(Alternativa: «Disparar incidente» en la UI, o `pnpm demo:trigger b1`.)* | App |
| 3 | El workflow arranca solo (aviso «Nuevo incidente → ejecución iniciada · CAOS ACTIVO»): `triage` → `reproduce` y `similar_incidents` **en paralelo** → BLUE. El panel **«En curso»** (arriba a la izquierda) dice en texto grande qué agente trabaja y qué hace; clic en un paso para hacer zoom y abrir su detalle. | **Workflow** (DAG en vivo) |
| 4 | Clic en BLUE → pestaña **Contexto**: ContextPacket con los tipos de nodo permitidos para BLUE, reglas de negocio y digest. Pestaña **Salida**: plan v1 (*parche*). | Drawer del nodo |
| 5 | RED abre el **PR** con el parche mínimo del simulacro y YELLOW genera pruebas de regresión. | GitHub PR + **Comunicaciones** |
| 6 | **YELLOW rechaza** (p. ej. 4/25 pruebas fallan) → arco ámbar *«QA falla → reanalizar · iter 2/3»* y mensaje `qa.report` YELLOW → BLUE. VIOLET suele dar **WARN** y señala que el fix está *hard-codeado* al valor reportado: buen punto para comentar, porque WARN no bloquea y solo `fail` lo haría. | Workflow + Comunicaciones |
| 7 | BLUE **reformula el plan** con el informe de QA (v2, más completo: resolución de cupones en un único punto), RED actualiza el **mismo PR** y YELLOW aprueba (p. ej. 30/30), con status `nexus/qa` en el SHA final. La estrategia la fija una regla: sin recurrencia → *parche*; con recurrencia (B2) → *estructural*. | Workflow |
| 8 | Subworkflow **Release protegido**: el gate `merge.authorize` emite un token de un solo uso ligado al SHA aprobado → RED hace merge → `verify_deploy` espera a que producción sirva ese SHA y repite la petición del incidente (ahora 200). | Workflow, GitHub, app |
| 9 | GREEN registra el incidente, la causa raíz, la solución, las pruebas, la decisión y el patrón (≈ +24 nodos). Los nodos nuevos pulsan. | **Company Brain** → timeline de change sets |
| 10 | Dispara **B2 · cantidad "2,5"** (mismo componente). `similar_incidents` encuentra B1 y BLUE propone desde la iteración 1 una **solución estructural recurrente** que cita el incidente previo. VIOLET (Go) revisa en paralelo con YELLOW. | Workflow (v2), Salida de BLUE (`recurrence`, `knowledgeUsed`) |
| — | **Ejecuciones**: historial, *scrubber* para reproducir el run evento a evento, mensajes, aprobaciones y cambios al Brain. | **Ejecuciones** |

Tiempos y costes observados (simulacro del 01-12-2026, workflow v2 con VIOLET y deploy nativo de Vercel por Git):
- **B1 con caos:** 2 iteraciones, ≈ 4 min (237 s), US$0,62 de LLM, 41 mensajes.
- **B2:** 1 iteración, ≈ 2 min 15 s (135 s), US$0,32, 27 mensajes.
- Cada análisis de BLUE tarda ~30–40 s, YELLOW ~40–70 s, VIOLET ~10 s y el deploy de Vercel ~22 s.
- **Duración total del guion:** unos 7 minutos de ejecución autónoma, más la narración.

> ⚠️ **Durante la demo**, cualquier petición que falle contra la app (incluidos `curl` o recargas del panel) **dispara un incidente real** y un workflow. Si se dispara uno no deseado, cancélalo con **Cancelar** en la vista Workflow (o `POST /api/runs/<id>/cancel`).

## 3. Criterios de éxito → evidencia

| Criterio | Evidencia en la demo |
|---|---|
| A. Generalidad | VIOLET (Go) se añadió con su card, una entrada en `config/policies.yaml` y el workflow v2. No se tocó `apps/core`. |
| B. Interoperabilidad | El mismo contrato A2A 0.3 (JSON‑RPC + Agent Card) sirve para agentes TS y Go. El Brain también se expone por MCP (`pnpm --filter @nexus/brain mcp`). |
| C. Conocimiento centralizado | Cada tarea recibe un ContextPacket acotado por el scope del agente (pestaña **Contexto**). |
| D. Actualización del conocimiento | El change set de GREEN pasa por el Gatekeeper (versionado y procedencia). BLUE lo usa en B2. |
| E. Orquestación | DAG con dependencias inferidas, paralelismo, condición, subworkflow, gate y bucle de retroalimentación. |
| F. Observabilidad | Workflow, Agentes, Comunicaciones, Brain y Ejecuciones, en vivo por SSE. |
| G. Mantenimiento autónomo | Incidente real → PR → QA → merge protegido → deploy verificado → Brain. |

## 4. Si algo falla

- **Un nodo de agente en «Esperando respuesta»:** `claude-tarea` está en cola por cupo (máximo 10 min). Mira la línea del agente en la terminal de `pnpm dev`.
- **Falta un agente (p. ej. VIOLET caído):** el nodo falla con `NO_AGENT` a los 60 s, y los incidentes siguientes se disparan automáticamente con la versión v1 del workflow (sin VIOLET).
- **El túnel público** solo expone la ingesta de incidentes y `/api/health`; la UI y el resto de la API solo responden en local.
- **BLUE/RED fallan con `LLM_INVALID_OUTPUT`:** reintentan solos (retry 1). El mensaje incluye el `subtype` de la CLI. Si se repite, sube `NEXUS_LLM_MAX_TURNS` (por defecto 4).
- **La app responde `reported:false`:** el túnel no está activo (`pnpm tunnel`) o NEXUS está caído. La app ofrece el relay desde el navegador (`?nexus=<url>`).
- **`verify_deploy` no termina:** no hay auto-deploy activo (paso 0.2 o `pnpm demo:autodeploy`).
- **Repetir la demo:** detén `pnpm dev` y ejecuta `pnpm demo:reset --app --data --prune-branches --yes`.
  `--data` borra `nexus.db`, **incluidas las versiones publicadas desde el Constructor**: descárgalas antes (botón «YAML» en la vista Workflow o `GET /api/workflows/:id/yaml?version=N`).

## 5. Limitaciones conocidas (honestas)

- **Token de GitHub compartido:** RED y YELLOW usan físicamente el mismo token. La separación de permisos la imponen NEXUS (policy, gate, guardas de herramientas) y la branch protection, pero GitHub no distingue entre agentes. En producción, una GitHub App por agente.
- **Sin autenticación en la UI:** demo local.
- **Un solo nodo:** el core y el Brain corren en un proceso con SQLite. Las ejecuciones en curso no se reanudan si el core se reinicia; se marcan como fallidas.
- **LLM vía CLI:** latencia y cupo dependen de `claude-tarea`. La interfaz `LLMProvider` permite cambiar a la API de Anthropic.
- **Tests generados por LLM:** se derivan de los criterios de aceptación y de las reglas de negocio. El bucle tiene un límite de 3 iteraciones.
