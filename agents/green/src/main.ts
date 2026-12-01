/** GREEN — Knowledge Engineer (knowledge.update). Independent A2A agent process. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent } from '@nexus/agent-sdk';
import { LearnOutputSchema, SKILLS } from '@nexus/contracts/skills/maintenance';
import { LearnInputSchema, handleLearn } from './learn.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

await createAgent({
  cardPath: path.join(here, '..', 'agent-card.json'),
  handlers: { [SKILLS.learn]: handleLearn },
  ioSchemas: { [SKILLS.learn]: { input: LearnInputSchema, output: LearnOutputSchema } },
});
