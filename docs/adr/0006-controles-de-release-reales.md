# ADR-0006 — Controles de release reales (no simulados)

- **Estado:** Aceptada · **Fecha:** 2026-12-01 · **Relacionadas:** ADR-0001, ADR-0002
- **Detalle:** [ARCHITECTURE.md §6](../ARCHITECTURE.md#6-modelo-de-seguridad-y-permisos-defensa-en-capas), `workflows/release.v1.yaml`

## Contexto

El valor de la demo es que agentes autónomos lleguen a producción **sin saltarse controles**. Una aprobación "de
mentira" (un booleano en memoria) no demuestra nada. El riesgo central es la carrera entre la aprobación de QA y el
merge (un commit nuevo tras aprobar), el uso indebido de permisos de merge y declarar éxito sin evidencia en producción.

## Decisión

Release como subworkflow `release@1` con cuatro controles encadenados, todos reales:

1. **Aprobación ligada al SHA**: YELLOW, tras pasar QA, publica el commit status `nexus/qa=success` sobre el
   **headSha final** y registra una Approval en NEXUS (`POST /api/approvals`, requiere `qa:approve`).
2. **Gate `merge.authorize`**: permitido solo si existe una Approval `approved` del run raíz cuyo aprobador tiene
   **actualmente** `qa:approve` y cuyo sujeto coincide exactamente con `repo + prNumber + headSha`. Emite un token de
   32 bytes aleatorios; se guarda solo su sha256 con `grantedTo` (agente resuelto para `code.merge`), binding y
   TTL 900 s.
3. **Canje de un solo uso + merge con SHA**: RED canjea el token (`/api/gates/merge/redeem`, exige `repo:merge` y ser
   `grantedTo`) y hace `PUT /pulls/{n}/merge {merge_method: squash, sha: headSha}`.
4. **Branch protection en `main`**: required status `nexus/qa`, `enforce_admins: true`, `strict: false`, sin reviews
   obligatorias. Después, **`deploy.verify`**: espera a que `/api/version` sirva el SHA del merge (Vercel Git
   integration) y repite la petición del incidente en producción (< 500), si no ⇒ `Fix not effective in production`.

## Alternativas consideradas

| Alternativa | Motivo de descarte |
|---|---|
| Aprobación simulada en memoria | No demuestra control; nada impide el merge fuera de NEXUS |
| GitHub Actions como CI + required check | El token disponible no tiene scope `workflow`; duplicaría la QA de YELLOW; más latencia |
| Required reviews de GitHub | Requiere una segunda identidad humana/app; no encaja con un único token |
| `strict: true` (rama al día con main) | Fuerza rebases y re‑QA en cada cambio de main; innecesario en la demo |

## Consecuencias

- (+) Un commit tras la aprobación invalida el gate y el merge (doble barrera: NEXUS + GitHub).
- (+) Nadie, ni el admin, mergea a `main` sin `nexus/qa` verde; el éxito se mide en producción, no en el PR.
- (−) **Limitación**: RED y YELLOW comparten físicamente el mismo token; un agente comprometido podría publicar él
  mismo `nexus/qa=success` o, con permisos de admin, cambiar la protección. Mitigación hoy: solo esos dos procesos
  tienen el token y el gate de NEXUS exige `qa:approve`. Producción: GitHub App por agente y required check
  restringido al App de YELLOW (`app_id`).
- (−) Dependencia de la latencia de build de Vercel dentro del timeout de `verify_deploy` (900 s).
