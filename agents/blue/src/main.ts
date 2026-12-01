/** BLUE — Software Analyst (A2A agent). Skill: incident.analyze */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent } from '@nexus/agent-sdk';
import { AnalyzeOutputSchema, SKILLS } from '@nexus/contracts/skills/maintenance';
import { AnalyzeInputSchema, handleAnalyze } from './analyze.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

await createAgent({
  cardPath: path.join(here, '..', 'agent-card.json'),
  handlers: { [SKILLS.analyze]: handleAnalyze },
  ioSchemas: { [SKILLS.analyze]: { input: AnalyzeInputSchema, output: AnalyzeOutputSchema } },
});
