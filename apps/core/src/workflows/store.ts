/** Workflow definitions registry: workflows/*.yaml → validated, versioned (id@version + sha256), compiled. */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  RESERVED_WORKFLOW_IDS,
  WorkflowDefinitionSchema,
  type WorkflowDefinition,
  type WorkflowProvenance,
  type WorkflowSummary,
} from '@nexus/contracts';
import { tx, type Db } from '../db.ts';
import { HttpError } from '../util.ts';
import { compileWorkflow, WorkflowValidationError, type CompiledWorkflow } from './compiler.ts';
import { parseJson, sha256 } from '../util.ts';

export interface LoadResult {
  loaded: string[];
  errors: Array<{ file: string; error: string }>;
}

/** Options for `registerYaml` / `registerDefinition`. */
export interface RegisterOptions {
  /** Loaded from a seed file in workflows/: never overwrites a version published by the builder. */
  fromSeed?: boolean;
  provenance?: WorkflowProvenance | null;
}

export class WorkflowStore {
  private byId = new Map<string, Map<number, CompiledWorkflow>>();
  private provenance = new Map<string, WorkflowProvenance | null>();

  constructor(private db: Db) {
    const rows = db.prepare('SELECT definition, hash, provenance FROM workflow_defs').all() as Array<{
      definition: string;
      hash: string;
      provenance: string | null;
    }>;
    for (const row of rows) {
      try {
        const def = WorkflowDefinitionSchema.parse(parseJson(row.definition, null));
        this.put(compileWorkflow(def, row.hash));
        this.provenance.set(key(def.id, def.version), parseJson<WorkflowProvenance | null>(row.provenance ?? 'null', null));
      } catch {
        /* ignore stale rows that no longer validate */
      }
    }
  }

  /** Parses + validates + compiles a YAML definition and stores it (id@version; replaced if the hash changed). */
  registerYaml(yamlText: string, source = 'api', opts: RegisterOptions = {}): CompiledWorkflow {
    return this.registerDefinition(parseDefinition(yamlText), yamlText, source, opts);
  }

  /**
   * Publishes a NEW version (workflow builder): the YAML must carry the next free version number. Never
   * replaces an existing id@version (409), unlike `registerYaml` (seed files / tests).
   */
  registerNew(yamlText: string, source: string, provenance: WorkflowProvenance): CompiledWorkflow {
    const def = parseDefinition(yamlText);
    if (RESERVED_WORKFLOW_IDS.includes(def.id)) throw new HttpError(403, 'RESERVED_WORKFLOW', `El workflow "${def.id}" es interno de NEXUS`);
    const hash = sha256(yamlText);
    const compiled = compileWorkflow(def, hash);
    tx(this.db, () => {
      const exists = this.db.prepare('SELECT 1 FROM workflow_defs WHERE id = ? AND version = ?').get(def.id, def.version);
      if (exists) throw new HttpError(409, 'VERSION_EXISTS', `${def.id}@${def.version} ya existe`);
      const now = new Date().toISOString();
      this.db
        .prepare(
          'INSERT INTO workflow_defs(id, version, hash, yaml, definition, source, provenance, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(def.id, def.version, hash, yamlText, JSON.stringify(def), source, JSON.stringify(provenance), now, now);
    });
    this.put(compiled);
    this.provenance.set(key(def.id, def.version), provenance);
    return compiled;
  }

  /** Next free version number of a workflow id (1 for a new id). Reads the DB, not only the cache. */
  nextVersion(id: string): number {
    const r = this.db.prepare('SELECT MAX(version) AS v FROM workflow_defs WHERE id = ?').get(id) as { v: number | null } | undefined;
    return Math.max(r?.v ?? 0, ...this.versions(id)) + 1;
  }

  provenanceOf(id: string, version: number): WorkflowProvenance | null {
    return this.provenance.get(key(id, version)) ?? null;
  }

  registerDefinition(def: WorkflowDefinition, yamlText: string, source = 'api', opts: RegisterOptions = {}): CompiledWorkflow {
    const hash = sha256(yamlText);
    const compiled = compileWorkflow(def, hash);
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT hash, provenance FROM workflow_defs WHERE id = ? AND version = ?')
      .get(def.id, def.version) as { hash: string; provenance: string | null } | undefined;
    const existingProv = parseJson<WorkflowProvenance | null>(existing?.provenance ?? 'null', null);
    const existingOrigin = existingProv?.origin ?? 'seed';
    if (existing && opts.fromSeed && existingOrigin !== 'seed') {
      // A seed file never replaces a version published by the workflow builder. The same content (an exported
      // and committed YAML) is a no-op; different content is an error.
      if (existing.hash === hash) {
        this.put(compiled);
        return compiled;
      }
      throw new WorkflowValidationError(def.id, [
        `${def.id}@${def.version} fue publicada desde el constructor (${existingOrigin}); el archivo semilla no la reemplaza`,
      ]);
    }
    const provenance = opts.provenance ?? (opts.fromSeed ? seedProvenance(source, now) : null);
    const k = key(def.id, def.version);
    if (!existing) {
      this.db
        .prepare(
          'INSERT INTO workflow_defs(id, version, hash, yaml, definition, source, provenance, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(def.id, def.version, hash, yamlText, JSON.stringify(def), source, provenance ? JSON.stringify(provenance) : null, now, now);
      this.provenance.set(k, provenance);
    } else if (existing.hash !== hash) {
      const next = provenance ?? existingProv;
      this.db
        .prepare('UPDATE workflow_defs SET hash = ?, yaml = ?, definition = ?, source = ?, provenance = ?, updated_at = ? WHERE id = ? AND version = ?')
        .run(hash, yamlText, JSON.stringify(def), source, next ? JSON.stringify(next) : null, now, def.id, def.version);
      this.provenance.set(k, next);
    } else if (!existingProv && provenance) {
      // legacy row (schema v1, no provenance): backfill once; afterwards the stored value is kept as is
      this.db.prepare('UPDATE workflow_defs SET provenance = ? WHERE id = ? AND version = ?').run(JSON.stringify(provenance), def.id, def.version);
      this.provenance.set(k, provenance);
    }
    this.put(compiled);
    return compiled;
  }

  loadDir(dir: string): LoadResult {
    const res: LoadResult = { loaded: [], errors: [] };
    if (!fs.existsSync(dir)) return res;
    for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x)).sort()) {
      const file = path.join(dir, f);
      try {
        const cw = this.registerYaml(fs.readFileSync(file, 'utf8'), path.relative(path.dirname(dir), file), { fromSeed: true });
        res.loaded.push(`${cw.def.id}@${cw.def.version}`);
      } catch (e) {
        res.errors.push({ file: f, error: (e as Error).message });
      }
    }
    return res;
  }

  get(id: string, version?: number | null): CompiledWorkflow | undefined {
    const versions = this.byId.get(id);
    if (!versions) return undefined;
    if (version !== undefined && version !== null) return versions.get(version);
    return versions.get(Math.max(...versions.keys()));
  }

  yamlOf(id: string, version: number): string | null {
    const r = this.db.prepare('SELECT yaml FROM workflow_defs WHERE id = ? AND version = ?').get(id, version) as { yaml: string } | undefined;
    return r?.yaml ?? null;
  }

  ids(): string[] {
    return [...this.byId.keys()].sort();
  }

  /** Versions of a workflow id, highest first. */
  versions(id: string): number[] {
    return [...(this.byId.get(id)?.keys() ?? [])].sort((a, b) => b - a);
  }

  /** Latest version of each workflow id. */
  latest(): CompiledWorkflow[] {
    return this.ids().map((id) => this.get(id)!);
  }

  list(): WorkflowSummary[] {
    return this.ids().map((id) => {
      const latest = this.get(id)!;
      const versions = [...this.byId.get(id)!.keys()].sort((a, b) => a - b);
      const s: WorkflowSummary = {
        id,
        name: latest.def.name,
        description: latest.def.description,
        latestVersion: latest.def.version,
        versions,
        provenance: this.provenanceOf(id, latest.def.version),
        internal: RESERVED_WORKFLOW_IDS.includes(id),
      };
      if (latest.def.trigger) s.trigger = latest.def.trigger;
      return s;
    });
  }

  summary(id: string): WorkflowSummary | undefined {
    return this.list().find((w) => w.id === id);
  }

  private put(cw: CompiledWorkflow) {
    if (!this.byId.has(cw.def.id)) this.byId.set(cw.def.id, new Map());
    this.byId.get(cw.def.id)!.set(cw.def.version, cw);
  }
}

const key = (id: string, version: number) => `${id}@${version}`;

function seedProvenance(source: string, publishedAt: string): WorkflowProvenance {
  return { origin: 'seed', draftId: null, revision: null, prompts: [], author: null, parentVersion: null, note: source, publishedAt };
}

/** YAML text → validated WorkflowDefinition (WorkflowValidationError with readable messages otherwise). */
export function parseDefinition(yamlText: string): WorkflowDefinition {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (e) {
    throw new WorkflowValidationError('?', [`YAML parse error: ${(e as Error).message}`]);
  }
  const parsed = WorkflowDefinitionSchema.safeParse(raw);
  if (!parsed.success) {
    const id = (raw as { id?: string })?.id ?? '?';
    throw new WorkflowValidationError(
      id,
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    );
  }
  return parsed.data;
}
