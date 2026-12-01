/** YELLOW — QA Engineer (A2A agent process). Skill: qa.validate */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent } from '@nexus/agent-sdk';
import { QAOutputSchema, SKILLS } from '@nexus/contracts/skills/maintenance';
import { handleQa } from './qa.ts';
import { QaInputSchema } from './schemas.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

await createAgent({
  cardPath: path.join(here, '../agent-card.json'),
  handlers: { [SKILLS.qa]: handleQa },
  ioSchemas: { [SKILLS.qa]: { input: QaInputSchema, output: QAOutputSchema } },
});
