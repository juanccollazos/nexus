# ADR-0008 — Constructor de workflows por prompt (ARQUITECTO) con edición manual

- **Estado:** Aceptada · **Fecha:** 2026-12-02 · **Relacionadas:** ADR-0001, ADR-0002, ADR-0005
- **Investigación:** [research/05-plataforma-de-agentes-y-workflows.md](../research/05-plataforma-de-agentes-y-workflows.md)

## Contexto

NEXUS deja de ser solo la demo de mantenimiento autónomo y pasa a ser la plataforma de agentes de Funnelchat: primero
para el proceso de desarrollo interno y, cuando madure, para clientes. El cuello de botella es quién escribe los
workflows: hoy se escriben a mano en YAML, y eso no escala ni a otros equipos ni a clientes. Se quiere armarlos **por
prompt con IA**, pero sin perder control: también tiene que poder editarse a mano y una persona decide qué se publica.

Precedentes que se tomaron en cuenta:
- **Nova** ya genera flujos de WhatsApp desde el chat: una especificación compacta, que se convierte en un grafo y se abre en el editor.
- El **AI Workflow Builder de n8n**: describir, generar y refinar con más prompts.
- Los **workflows declarativos en YAML de Microsoft Agent Framework 1.0**: el YAML como especificación revisable.

## Decisión

1. **El YAML de NEXUS Flow es la especificación.** La IA no genera un formato intermedio: escribe el mismo YAML que se versiona,
   se revisa (diff) y se ejecuta. Siempre se trabaja sobre el **texto**: la API enmascara claves como `mergeToken`, así que
   la definición parseada no sirve para volver a publicar.
2. **El ARQUITECTO es un agente más** (`agents/architect`, skill `workflow.design`, solo `brain:read`, una llamada al LLM con
   salida estructurada y **sin herramientas**). El núcleo sigue sin lógica de LLM (ARCHITECTURE §1).
3. **El constructor es un workflow de NEXUS** (`workflow-builder@1`): `catalog` → `design` → `validate`, con un bucle
   `fix_validation` que devuelve el informe de validación al ARQUITECTO (máximo 3 vueltas). Reutiliza el despacho A2A, los
   reintentos, los bucles con retroalimentación, los eventos y la UI en vivo sin tocar el motor. Además, sirve para
   probar la plataforma sobre sí misma.
4. **La validación es contra la plataforma real**, no solo contra el esquema. Revisa:
   - que las skills las ofrezca algún agente registrado, y que los conectores y gates existan;
   - el JSONata, el DAG, la cascada de nodos omitidos y los ids.
   Lo que falta en la librería no se disfraza: el ARQUITECTO pone un nodo marcador y lo declara en `missingCapabilities`. Eso
   es un *blocker*: el borrador es válido, pero no se puede publicar hasta que la capacidad exista.
5. **Borradores con revisiones y publicación humana.** Cada prompt y cada edición manual crea una revisión: texto YAML o
   un formulario por nodo, con operaciones al estilo de `edit_flow_steps` de Nova. Publicar crea `id@N+1`, nunca
   sobrescribe una versión, y guarda la **procedencia**: origen, pedidos, autor, versión padre y nota. Los runs siguen
   fijados a su versión.
6. **`maxIterations` de la configuración es un tope**, no un reemplazo. Si no, un workflow que pide 2 vueltas haría 3.

## Alternativas consideradas

| Alternativa | Motivo de descarte |
|---|---|
| Endpoint directo en el núcleo que llama al LLM | Duplica ~240 líneas de despacho A2A, reintentos y timeouts; mete lógica de LLM en el núcleo; no se ve en vivo |
| Formato intermedio propio («spec» como el de Nova) que el núcleo traduce a YAML | Otra capa que mantener; el YAML ya es declarativo, legible y diffeable. Nova lo necesita porque el formato interno de sus flujos no es editable a mano |
| Editor visual de arrastrar y soltar primero | Es lo que van a necesitar los clientes, pero para los desarrolladores internos el prompt más el YAML es más rápido. Queda para la fase 3 |
| Que la IA publique directamente | Rompe el principio de que el gobierno vive fuera del alcance de los agentes que gobierna (lección de Jerry 2) |

## Consecuencias

- (+) Cualquier desarrollador arma o modifica un workflow describiéndolo. El catálogo le muestra al ARQUITECTO exactamente qué existe.
- (+) Las capacidades faltantes salen a la luz y alimentan la librería de agentes: qué agente construir después.
- (+) Toda versión tiene procedencia auditable, con los pedidos que la originaron.
- (−) El YAML generado puede ser plausible pero equivocado en lo semántico. Lo mitigan la revisión humana, el diff, las
  preguntas del ARQUITECTO y, a futuro, evals con un set de pedidos de referencia.
- (−) Las versiones publicadas viven en `nexus.db`: `demo:reset --data` las borra. Se exporta el YAML (`GET /api/workflows/:id/yaml`).
- (−) Sin autenticación todavía: `author` es texto libre. OIDC y RBAC están en la fase 1 de ARCHITECTURE §11.

## Primera medición (02-12-2026, ARQUITECTO real sobre `claude-sonnet-5-5`)

| Pedido | Resultado | Intentos | Costo |
|---|---|---|---|
| «Ejecuta la revisión de seguridad solo si el plan toca más de un archivo y limita la retroalimentación a 2 vueltas» | Válido y publicable. Diff mínimo: `when` en `security`; `decide` con `none_failed_min_one_success` y chequeo de `status`; `maxIterations: 2`. Hizo una pregunta pertinente (¿contar `plan.filesInvolved` o `changedFiles`?) | 1 | US$0,108 |
| «Si el plan toca pagos o migraciones de base de datos, pide aprobación humana antes del merge» | Válido, **no publicable**: nodo marcador `human_approval` con `gate: human.approval`, declarado como capacidad faltante, y dos preguntas sobre rutas y aprobadores | 1 | US$0,114 |

Son dos muestras: sirven para saber que el circuito completo funciona, no para estimar la tasa de acierto.

## Disparadores de revisión

- Cuando el % de YAML válido al primer intento baje del 70 %, o el costo medio por generación pase de US$0,50:
  revisar el prompt, el catálogo o el modelo (ruteo por complejidad, research/05).
- Cuando clientes o equipos no técnicos empiecen a usar el constructor: editor visual, plantillas y roles de publicación.
