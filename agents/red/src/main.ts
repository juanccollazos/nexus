/** RED — Software Engineer (A2A agent). Skills: code.implement, code.merge */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgent } from '@nexus/agent-sdk';
import { ImplementOutputSchema, MergeOutputSchema, SKILLS } from '@nexus/contracts/skills/maintenance';
import { ImplementInputSchema, handleImplement } from './implement.ts';
import { MergeInputSchema, handleMerge } from './merge.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

await createAgent({
  cardPath: path.join(here, '..', 'agent-card.json'),
  handlers: { [SKILLS.implement]: handleImplement, [SKILLS.merge]: handleMerge },
  ioSchemas: {
    [SKILLS.implement]: { input: ImplementInputSchema, output: ImplementOutputSchema },
    [SKILLS.merge]: { input: MergeInputSchema, output: MergeOutputSchema },
  },
});
