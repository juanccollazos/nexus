/** Workflow definitions registry: workflows/*.yaml → validated, versioned (id@version + sha256), compiled. */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { WorkflowDefinitionSchema, type WorkflowDefinition, type WorkflowSummary } from '@nexus/contracts';
import type { Db } from '../db.ts';
import { compileWorkflow, WorkflowValidationError, type CompiledWorkflow } from './compiler.ts';
import { parseJson, sha256 } from '../util.ts';

export interface LoadResult {
  loaded: string[];
  errors: Array<{ file: string; error: string }>;
}

export class WorkflowStore {
  private byId = new Map<string, Map<number, CompiledWorkflow>>();

  constructor(private db: Db) {
    for (const row of db.prepare('SELECT definition, hash FROM workflow_defs').all() as Array<{ definition: string; hash: string }>) {
      try {
        const def = WorkflowDefinitionSchema.parse(parseJson(row.definition, null));
        this.put(compileWorkflow(def, row.hash));
      } catch {
        /* ignore stale rows that no longer validate */
      }
    }
  }

  /** Parses + validates + compiles a YAML definition and stores it (id@version; replaced if the hash changed). */
  registerYaml(yamlText: string, source = 'api'): CompiledWorkflow {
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
    return this.registerDefinition(parsed.data, yamlText, source);
  }

  registerDefinition(def: WorkflowDefinition, yamlText: string, source = 'api'): CompiledWorkflow {
    const hash = sha256(yamlText);
    const compiled = compileWorkflow(def, hash);
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT hash FROM workflow_defs WHERE id = ? AND version = ?')
      .get(def.id, def.version) as { hash: string } | undefined;
    if (!existing) {
      this.db
        .prepare('INSERT INTO workflow_defs(id, version, hash, yaml, definition, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(def.id, def.version, hash, yamlText, JSON.stringify(def), source, now, now);
    } else if (existing.hash !== hash) {
      this.db
        .prepare('UPDATE workflow_defs SET hash = ?, yaml = ?, definition = ?, source = ?, updated_at = ? WHERE id = ? AND version = ?')
        .run(hash, yamlText, JSON.stringify(def), source, now, def.id, def.version);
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
        const cw = this.registerYaml(fs.readFileSync(file, 'utf8'), path.relative(path.dirname(dir), file));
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
      };
      if (latest.def.trigger) s.trigger = latest.def.trigger;
      return s;
    });
  }

  private put(cw: CompiledWorkflow) {
    if (!this.byId.has(cw.def.id)) this.byId.set(cw.def.id, new Map());
    this.byId.get(cw.def.id)!.set(cw.def.version, cw);
  }
}
