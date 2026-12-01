# ADR-0005 — LLM vía Claude Code CLI (`claude-tarea`) detrás de `LLMProvider`

- **Estado:** Aceptada · **Fecha:** 2026-12-01 · **Relacionadas:** ADR-0007

## Contexto

No hay API keys de LLM en el entorno. El usuario dispone de Claude Code CLI y de un wrapper propio, `claude-tarea`,
que reserva cupo por cuenta, encola peticiones y identifica a cada consumidor. Los agentes necesitan **salida
estructurada validable** (planes, informes QA, veredictos de seguridad, changesets), contabilidad de tokens/coste por
llamada y que el proveedor sea elegible por agente (`model.provider` en la card). VIOLET (Go) debe usar lo mismo.

## Decisión

- Interfaz `LLMProvider.generate({system, prompt, schema, purpose})` en `packages/agent-sdk`.
- `ClaudeCliProvider` por defecto con `NEXUS_CLAUDE_BIN=claude-tarea`:
  `claude-tarea "nexus:<agente>:<propósito>" --tipo nexus --estimado 1 -- -p --output-format json --json-schema <schema>
  --model <m> --system-prompt <s> --tools "" --setting-sources "" --strict-mcp-config --disable-slash-commands
  --no-session-persistence --max-turns 1`; prompt por stdin; cwd temporal; grupo de procesos propio (se mata entero en
  timeout); `CLAUDE_RESERVAS_AGENTE=nexus-<agente>`.
- Se usa `structured_output` del JSON de salida + validación zod; fallo si `exit≠0`, `is_error`, salida nula o zod
  inválido ⇒ un intento de reparación ⇒ `LLM_INVALID_OUTPUT`.
- Exit 75/77 ⇒ `LLM_QUOTA_UNAVAILABLE` (reintentable); mientras el wrapper espera en cola, progreso con
  `nexus/waiting: true` ("Esperando cupo" en la UI). Máx. 3 procesos concurrentes por agente; timeout configurable.
- Cada llamada produce un `LLMCallRecord` (modelo de `modelUsage`, coste de `total_cost_usd`, tokens) → evento `llm.call`.
- `AnthropicProvider` (API) como alternativa; `NEXUS_CLAUDE_BIN=claude` como fallback sin el wrapper.

## Alternativas consideradas

| Alternativa | Motivo |
|---|---|
| SDK de Anthropic (API) | Sin API key hoy; queda como `AnthropicProvider` para producción |
| AI SDK (Vercel) multi‑proveedor | Añade abstracción sin necesidad; mismo problema de claves |
| CLI con herramientas habilitadas (modo agente) | Superficie de ataque (prompt injection desde el incidente) y no determinismo; los agentes usan sus propias herramientas con guardas |

## Consecuencias

- (+) Funciona sin claves; reparto de cupo entre agentes visible en el panel del wrapper.
- (+) El LLM no puede ejecutar acciones: sin herramientas, sin MCP, un turno, salida con esquema.
- (+) Coste y tokens reales por agente/nodo en la UI.
- (−) Latencia de arranque de proceso + cola (10–40 s por llamada); sin streaming de tokens.
- (−) Dependencia de la instalación y sesión local de la CLI; su uso para automatización está sujeto a los términos de
  la cuenta: en producción se usa la API (`AnthropicProvider`) con rate limiting y caché de prompts.
- (−) Concurrencia acotada: varios runs simultáneos compiten por el mismo cupo.
