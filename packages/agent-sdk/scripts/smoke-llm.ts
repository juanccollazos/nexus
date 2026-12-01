import { z } from 'zod';
import { ClaudeCliProvider } from '../src/llm/claude-cli.ts';
const p = new ClaudeCliProvider({ agentId: 'blue', bin: process.env.NEXUS_CLAUDE_BIN || 'claude-tarea', model: 'sonnet', timeoutSec: 240 });
const schema = z.object({ answer: z.number().int(), word: z.string() });
const t0 = Date.now();
const records: unknown[] = [];
try {
  const out = await p.generate({ system: 'Eres un asistente conciso. Responde solo con el objeto estructurado.', prompt: '¿Cuánto es 17+25? En "word" escribe la palabra "nexus".', schema, purpose: 'smoke', onRecord: (r) => records.push(r), onProgress: (t, o) => console.error('[progress]', t, o) });
  console.log('OUTPUT', JSON.stringify(out));
} catch (e) { console.log('ERROR', (e as Error).message); }
console.log('LATENCY_MS', Date.now() - t0);
console.log('RECORDS', JSON.stringify(records));
