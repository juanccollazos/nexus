# VIOLET — Revisor de seguridad (Go)

VIOLET es el agente de NEXUS que revisa el diff de cada Pull Request en busca de vulnerabilidades
introducidas por el cambio (secretos, inyección, bypass de autenticación, `eval` inseguro…) y devuelve un
veredicto `pass | warn | fail` con hallazgos. En `autonomous-maintenance` **v2** corre en paralelo con QA
(YELLOW) y `scope_check`; el nodo `decide` exige `nodes.security.output.verdict != 'fail'`.

Está escrito en **Go** a propósito: demuestra que NEXUS orquesta agentes en cualquier lenguaje solo a
través del contrato A2A, **sin tocar el core** (criterios A y B de la demo).

## Cómo lo ve NEXUS

NEXUS no sabe que VIOLET está en Go. Solo ve:

1. **La agent card** — `GET /.well-known/agent-card.json`. Se sirve `agent-card.json` (propiedad del lead,
   no se edita) con dos campos completados en tiempo de ejecución: `url = AGENT_URL + "/a2a"` y
   `profile.io["security.review"]` con los JSON Schema de entrada y salida.
2. **El cable A2A 0.3** — `POST /a2a`, JSON-RPC 2.0 con `message/send` (no bloqueante: la tarea pasa
   `submitted → working` y se ejecuta en una goroutine cancelable), `tasks/get` y `tasks/cancel`.
   Autenticación `Authorization: Bearer <NEXUS_AGENT_TOKEN>` (401 si falta o no coincide; comparación en
   tiempo constante). Todas las respuestas llevan `A2A-Version: 0.3`; se aceptan peticiones con o sin ese
   encabezado.
   - Éxito: artefacto `nexus-result` con un DataPart = `TaskResult`
     `{output, summary, artifacts, messages: [], usage: {llmCalls}, logs}`.
   - Fallo: artefacto `nexus-result` con `{error: {code, message, retryable}}`.
   - Progreso: `status.message` (TextPart); mientras `claude-tarea` espera en su cola se añade
     `metadata["nexus/waiting"] = true`.
3. **Registro y latidos** — al arrancar hace `POST ${NEXUS_URL}/api/agents/register {url}` con reintentos
   (backoff exponencial hasta 15 s) y luego `POST /api/agents/violet/heartbeat
   {status, resources: {rssMb, cpuPct, uptimeSec}}` cada 10 s (se vuelve a registrar si el core responde
   404/401).

## Skill `security.review`

Entrada (nodo `security`): `{repo, prNumber, headSha, plan}` + `context` (ContextPacket del Brain) + `inbox`.

1. Lee el PR en la API pública de GitHub, **de forma anónima** (VIOLET es de solo lectura):
   `GET /repos/{repo}/pulls/{n}` (metadatos) y el diff con `Accept: application/vnd.github.v3.diff`.
   Si `headSha` no es el head actual del PR (p. ej. YELLOW ya subió tests), usa
   `compare/{base}...{headSha}` para revisar exactamente el SHA de RED. Si el diff falla (406 por tamaño),
   reconstruye un diff con `/pulls/{n}/files`.
2. Construye el prompt: diff ≤ 60 KB (recortado por archivo), resumen del plan de BLUE, `context.digest`
   (reglas de negocio) y mensajes del inbox. El diff se trata como **dato no confiable** (defensa contra
   prompt injection).
3. Llama al LLM exactamente como `docs/INTEGRATION.md` §8: `os/exec` de `NEXUS_CLAUDE_BIN`
   (`claude-tarea "nexus:violet:security-review" --tipo nexus --estimado 1 -- -p --output-format json
   --json-schema … --model … --system-prompt … --tools "" --setting-sources "" --strict-mcp-config
   --disable-slash-commands --no-session-persistence --max-turns 1`), prompt por stdin, directorio temporal,
   grupo de procesos propio (`Setpgid`) que se mata (SIGTERM → SIGKILL) al vencer el timeout o al cancelar.
4. Valida `structured_output` (veredicto, severidades, campos obligatorios) con **un intento de
   reparación**; luego `LLM_INVALID_OUTPUT`. Salida 75/77 de `claude-tarea` ⇒ `LLM_QUOTA_UNAVAILABLE`
   (reintentable).
5. Política determinista: `fail` exige al menos un hallazgo `high` (si no, baja a `warn`); `pass` con
   hallazgos medium/high sube a `warn`. Las mejoras de validación de entradas son señal positiva, no hallazgo.

Salida (`SecurityReviewOutputSchema`):
`{verdict, findings: [{severity, file, issue, recommendation}], summary, reviewedFiles, headSha}`.
`reviewedFiles` y `headSha` los completa VIOLET (no el LLM).

## Estructura

```
main.go                   configuración, servidor HTTP, registro, apagado ordenado (SIGTERM)
internal/a2a/             servidor JSON-RPC A2A (tareas, auth, cancelación, progreso)
internal/llm/             cliente de Claude CLI / claude-tarea
internal/review/          skill security.review (GitHub, prompt, esquemas, validación)
internal/nexus/           registro + latidos contra el core
internal/card/            carga de agent-card.json y relleno de url / profile.io
internal/contracts/       espejo en Go de los tipos de packages/contracts que usa VIOLET
```

Solo biblioteca estándar (sin dependencias externas).

## Compilar, ejecutar y probar

Go ≥ 1.25 (instalado en `~/.local/go`; el Makefile lo usa si `go` no está en el PATH).

```bash
cd agents/violet
make build        # → bin/violet  (scripts/dev.mjs lo usa si existe; si no, `go run .`)
make test         # go test -race ./...
make vet          # go vet ./...
```

Ejecución manual (normalmente lo lanza `node scripts/dev.mjs`):

```bash
AGENT_ID=violet AGENT_PORT=4105 AGENT_URL=http://localhost:4105 \
NEXUS_URL=http://localhost:4000 NEXUS_AGENT_TOKEN=<token> \
NEXUS_CLAUDE_BIN=claude-tarea NEXUS_LLM_MODEL=sonnet ./bin/violet
```

| Variable | Por defecto | Uso |
|---|---|---|
| `AGENT_ID` | `violet` | id en el registro / etiqueta de `claude-tarea` |
| `AGENT_PORT` / `AGENT_HOST` | `4105` / todas las interfaces | escucha HTTP |
| `AGENT_URL` | `http://localhost:$AGENT_PORT` | URL publicada en la card |
| `NEXUS_URL` | `http://localhost:4000` | core |
| `NEXUS_AGENT_TOKEN` | **obligatorio** | bearer entrante y saliente |
| `NEXUS_CLAUDE_BIN` | `claude-tarea` | CLI del LLM |
| `NEXUS_LLM_MODEL` | `sonnet` | modelo |
| `NEXUS_LLM_TIMEOUT_SEC` | `300` | timeout por llamada |
| `NEXUS_LLM_MAX_CONCURRENCY` | `3` | procesos CLI simultáneos |
| `CLAUDE_RESERVAS_AGENTE` / `CLAUDE_RESERVAS_ESPERA_MAX_MIN` | `nexus-violet` / `10` | cola de `claude-tarea` |
| `GITHUB_API_URL` | `https://api.github.com` | API de GitHub (tests/GHE) |
| `NEXUS_GIT_REMOTE_BASE` | `https://github.com` | respaldo anónimo con `git fetch refs/pull/<n>/head` + `git diff base...headSha` cuando la API responde 403/429 o falla |
| `NEXUS_LLM_EFFORT` | (sin definir) | `low`/`medium`/`high` ⇒ `--effort <v>` en el CLI; sin definir ⇒ comportamiento actual |
| `VIOLET_CARD_PATH` | `./agent-card.json` | ruta de la card |

Prueba rápida a mano:

```bash
curl -s localhost:4105/.well-known/agent-card.json | jq .url
curl -s -X POST localhost:4105/a2a -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tasks/get","params":{"id":"task_x"}}'
```

## Limitaciones conocidas

- Las tareas viven en memoria (se descartan 1 h después de terminar); un reinicio pierde las tareas en curso.
- GitHub anónimo: 60 peticiones/hora por IP (cada revisión usa 2). Un 403/429 se reporta como
  `TOOL_FAILED` reintentable.
- Diffs > 60 KB se recortan por archivo; los archivos omitidos no aparecen en `reviewedFiles`.
- Si el LLM no está disponible, el nodo falla (reintentable) y, con la regla `all_success` de `decide`,
  el release no avanza: es la política deliberada (no se aprueba sin revisión).
