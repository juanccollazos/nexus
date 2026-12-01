/** Filesystem helpers shared by the seed CLI and the MCP server. */
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repo root: NEXUS_ROOT, else the directory containing pnpm-workspace.yaml above this package. */
export function repoRoot(): string {
  if (process.env.NEXUS_ROOT) return resolve(process.env.NEXUS_ROOT);
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i++) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
}

/** Data dir: NEXUS_DATA_DIR, else `<repoRoot>/.nexus-data`. */
export function dataDir(): string {
  return process.env.NEXUS_DATA_DIR ? resolve(process.env.NEXUS_DATA_DIR) : join(repoRoot(), '.nexus-data');
}

/** Default brain database path (`<dataDir>/brain.db`), overridable with an explicit path. */
export function resolveDbPath(explicit?: string): string {
  return explicit ? resolve(explicit) : join(dataDir(), 'brain.db');
}

/** Minimal argv parser: `--flag`, `--key value`, `--key=value`. */
export function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = true;
  }
  return out;
}
