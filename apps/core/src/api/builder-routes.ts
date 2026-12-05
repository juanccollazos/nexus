/** Workflow builder endpoints (ADR-0008): catalog, validation, YAML export and drafts. UI-facing (no agent auth). */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BUILDER_LIMITS, MissingCapabilitySchema, NodeEditOpSchema } from '@nexus/contracts';
import { buildCatalog } from '../workflows/catalog.ts';
import { HttpError } from '../util.ts';
import { parse } from './routes.ts';
import type { Nexus } from '../app.ts';

const author = z.string().trim().max(80).optional();

const ValidateSchema = z.object({
  yaml: z.string().max(BUILDER_LIMITS.maxYamlBytes * 2),
  mode: z.enum(['create', 'modify']).nullable().optional(),
  targetId: z.string().nullable().optional(),
  declaredMissing: z.array(MissingCapabilitySchema.pick({ kind: true, id: true })).optional(),
});
const CreateDraftSchema = z.object({
  mode: z.enum(['create', 'modify']),
  workflowId: z.string().optional(),
  baseVersion: z.coerce.number().int().positive().optional(),
  prompt: z.string().max(BUILDER_LIMITS.maxPromptChars).optional(),
  yaml: z.string().max(BUILDER_LIMITS.maxYamlBytes * 2).optional(),
  author,
});
const PromptSchema = z.object({ prompt: z.string().min(1).max(BUILDER_LIMITS.maxPromptChars), author });
const SaveSchema = z.object({ yaml: z.string().max(BUILDER_LIMITS.maxYamlBytes * 2), baseRevision: z.coerce.number().int().min(0), author });
const EditsSchema = z.object({ baseRevision: z.coerce.number().int().min(0), ops: z.array(NodeEditOpSchema).min(1).max(50), author });
const PublishSchema = z.object({
  revision: z.coerce.number().int().min(0),
  author,
  note: z.string().max(500).optional(),
  force: z.boolean().optional(),
});
const StatusQ = z.enum(['open', 'published', 'discarded']).optional();

export function registerBuilderRoutes(app: FastifyInstance, nx: Nexus) {
  const { drafts, workflows } = nx;

  app.get('/api/workflow-catalog', async () => buildCatalog(nx));

  app.post('/api/workflows/validate', async (req) => {
    const b = parse(ValidateSchema, req.body, 'validation request');
    return drafts.validate(b.yaml, { mode: b.mode ?? null, targetId: b.targetId ?? null, declaredMissing: b.declaredMissing ?? [] });
  });

  // Exact published text (never the parsed definition: API JSON masks keys such as mergeToken).
  app.get('/api/workflows/:id/yaml', async (req, reply) => {
    const { id } = req.params as { id: string };
    const v = (req.query as { version?: string }).version;
    const cw = workflows.get(id, v ? Number(v) : undefined);
    if (!cw) throw new HttpError(404, 'NOT_FOUND', `Workflow ${id}${v ? `@${v}` : ''} not found`);
    const text = workflows.yamlOf(cw.def.id, cw.def.version);
    if (text === null) throw new HttpError(404, 'NOT_FOUND', `Sin YAML para ${id}@${cw.def.version}`);
    reply
      .header('content-type', 'text/yaml; charset=utf-8')
      .header('content-disposition', `attachment; filename="${cw.def.id}.v${cw.def.version}.yaml"`);
    return text;
  });

  app.get('/api/workflow-drafts', async (req) => {
    const status = StatusQ.safeParse((req.query as { status?: string }).status);
    return drafts.list(status.success ? status.data : undefined);
  });
  app.post('/api/workflow-drafts', async (req, reply) => {
    const b = parse(CreateDraftSchema, req.body, 'draft');
    const res = drafts.create(b);
    reply.code(201);
    return res;
  });
  app.get('/api/workflow-drafts/:id', async (req) => drafts.view((req.params as { id: string }).id));
  app.get('/api/workflow-drafts/:id/revisions/:rev', async (req) => {
    const { id, rev } = req.params as { id: string; rev: string };
    return drafts.revision(id, Number(rev));
  });
  app.post('/api/workflow-drafts/:id/prompt', async (req, reply) => {
    const b = parse(PromptSchema, req.body, 'prompt');
    const res = drafts.prompt((req.params as { id: string }).id, b.prompt, b.author ?? null);
    reply.code(202);
    return res;
  });
  app.put('/api/workflow-drafts/:id', async (req) => {
    const b = parse(SaveSchema, req.body, 'draft revision');
    return drafts.saveManual((req.params as { id: string }).id, b.yaml, b.baseRevision, b.author ?? null);
  });
  app.post('/api/workflow-drafts/:id/edits', async (req) => {
    const b = parse(EditsSchema, req.body, 'node edits');
    return drafts.applyEdits((req.params as { id: string }).id, b.ops, b.baseRevision, b.author ?? null);
  });
  app.get('/api/workflow-drafts/:id/diff', async (req) => {
    const { from, to } = req.query as { from?: string; to?: string };
    const f = !from || from === 'base' ? 'base' : Number(from);
    if (f !== 'base' && !Number.isInteger(f)) throw new HttpError(400, 'VALIDATION', 'from debe ser "base" o un número de revisión');
    return drafts.diff((req.params as { id: string }).id, f, to !== undefined ? Number(to) : undefined);
  });
  app.post('/api/workflow-drafts/:id/publish', async (req, reply) => {
    const b = parse(PublishSchema, req.body, 'publish request');
    const res = drafts.publish((req.params as { id: string }).id, { revision: b.revision, author: b.author ?? null, note: b.note ?? null, force: b.force });
    reply.code(201);
    return res;
  });
  app.post('/api/workflow-drafts/:id/discard', async (req) => drafts.discard((req.params as { id: string }).id));
}
