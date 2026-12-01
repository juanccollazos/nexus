/** NexusSettings persisted in the `settings` table (key "settings"). */
import { z } from 'zod';
import type { NexusSettings } from '@nexus/contracts';
import type { Db } from './db.ts';
import { HttpError, parseJson } from './util.ts';

/**
 * Local extension (contract gap): `triggerVersions` optionally pins which version of a workflow id is
 * auto-triggered by incidents (default: latest, per INTEGRATION §5).
 */
export interface CoreSettings extends NexusSettings {
  triggerVersions?: Record<string, number>;
}

export const DEFAULT_SETTINGS: CoreSettings = { chaosNextIncident: false, autoTrigger: true, maxIterations: 3 };

const PatchSchema = z
  .object({
    chaosNextIncident: z.boolean(),
    autoTrigger: z.boolean(),
    maxIterations: z.number().int().min(1).max(10),
    triggerVersions: z.record(z.string(), z.number().int().min(1)),
  })
  .partial()
  .strict();

export class SettingsStore {
  constructor(private db: Db) {}

  get(): CoreSettings {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get('settings') as { value: string } | undefined;
    return { ...DEFAULT_SETTINGS, ...parseJson<Partial<CoreSettings>>(row?.value, {}) };
  }

  update(patch: unknown): CoreSettings {
    const parsed = PatchSchema.safeParse(patch ?? {});
    if (!parsed.success) throw new HttpError(400, 'VALIDATION', 'Invalid settings', parsed.error.issues);
    const next = { ...this.get(), ...parsed.data };
    this.db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run('settings', JSON.stringify(next));
    return next;
  }
}
