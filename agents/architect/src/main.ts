/** ARQUITECTO — Workflow Architect (A2A agent). Skill: workflow.design (ADR-0008). */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent } from '@nexus/agent-sdk';
import { WORKFLOW_DESIGN_SKILL } from '@nexus/contracts';
import { DesignInputSchema, DesignOutputSchema, handleDesign } from './design.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

await createAgent({
  cardPath: path.join(here, '..', 'agent-card.json'),
  handlers: { [WORKFLOW_DESIGN_SKILL]: handleDesign },
  ioSchemas: { [WORKFLOW_DESIGN_SKILL]: { input: DesignInputSchema, output: DesignOutputSchema } },
});
