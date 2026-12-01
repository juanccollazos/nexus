import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { jsonSchemaFor } from '@nexus/agent-sdk';
import { EnrichmentSchema, LearnInputSchema } from '../src/learn.ts';

describe('schemas', () => {
  it('are representable as JSON Schema (card io + --json-schema)', () => {
    expect(z.toJSONSchema(LearnInputSchema, { io: 'input' })).toHaveProperty('properties.runId');
    expect(jsonSchemaFor(EnrichmentSchema)).toHaveProperty('properties.pattern');
  });
  it('accepts a null outcome and loose incident', () => {
    const p = LearnInputSchema.parse({ runId: 'run_1', incident: { incidentId: 'inc_1', extra: 1 }, outcome: null });
    expect(p.outcome).toBeNull();
    expect((p.incident as Record<string, unknown>).extra).toBe(1);
  });
});
