#!/usr/bin/env node
/**
 * NEXUS dev launcher — starts core, agents and UI as separate processes.
 *
 * Secret management (MVP):
 *  - NEXUS_MASTER_SECRET / NEXUS_INGEST_TOKEN: from .env, else generated once into .nexus-data/secrets.json (0600).
 *  - Per-agent token = hex(HMAC-SHA256(NEXUS_MASTER_SECRET, agentId)). Core recomputes it to authenticate agents.
 *  - GITHUB_TOKEN: from env, else `gh auth token`. Handed ONLY to processes whose policy lists it in `secrets`.
 *  - Agents never receive the master secret.
 *
 * Usage: node scripts/dev.mjs [--only core,ui,blue,red,yellow,green,violet,architect] [--skip ui,violet]
 */
import { spawn, execSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const listArg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1].split(',').map((s) => s.trim()) : null;
};
const only = listArg('--only');
const skip = listArg('--skip') ?? [];
const wanted = (name) => (only ? only.includes(name) : true) && !skip.includes(name);

// ---- env -------------------------------------------------------------------------------------
function loadDotEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[2] !== '') out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}
const env = { ...loadDotEnv(path.join(ROOT, '.env.example')), ...loadDotEnv(path.join(ROOT, '.env')), ...process.env };
const DATA_DIR = path.resolve(ROOT, env.NEXUS_DATA_DIR || '.nexus-data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const secretsFile = path.join(DATA_DIR, 'secrets.json');
const stored = fs.existsSync(secretsFile) ? JSON.parse(fs.readFileSync(secretsFile, 'utf8')) : {};
for (const k of ['NEXUS_MASTER_SECRET', 'NEXUS_INGEST_TOKEN']) {
  if (!env[k]) env[k] = stored[k] || (stored[k] = randomBytes(24).toString('hex'));
}
fs.writeFileSync(secretsFile, JSON.stringify(stored, null, 2), { mode: 0o600 });

if (!env.GITHUB_TOKEN) {
  try {
    env.GITHUB_TOKEN = execSync('gh auth token', { encoding: 'utf8' }).trim();
  } catch {
    console.warn('[dev] GITHUB_TOKEN not set and `gh auth token` failed — RED/YELLOW will not be able to push.');
  }
}

const agentToken = (id) => createHmac('sha256', env.NEXUS_MASTER_SECRET).update(id).digest('hex');
const policies = parseYaml(fs.readFileSync(path.join(ROOT, 'config/policies.yaml'), 'utf8'));
const PORTS = { core: 4000, ui: 5173, blue: 4101, red: 4102, yellow: 4103, green: 4104, violet: 4105, architect: 4106 };
const NEXUS_URL = env.NEXUS_URL || `http://localhost:${env.NEXUS_PORT || PORTS.core}`;

const shared = {
  PATH: env.PATH,
  HOME: env.HOME,
  USER: env.USER,
  LANG: env.LANG,
  TERM: env.TERM,
  NODE_OPTIONS: '--disable-warning=ExperimentalWarning',
  NEXUS_URL,
  NEXUS_DATA_DIR: DATA_DIR,
  NEXUS_ROOT: ROOT,
  DEMO_REPO: env.DEMO_REPO,
  DEMO_APP_URL: env.DEMO_APP_URL,
};
const llmEnv = Object.fromEntries(
  ['NEXUS_CLAUDE_BIN', 'NEXUS_LLM_MODEL', 'NEXUS_LLM_MAX_CONCURRENCY', 'NEXUS_LLM_TIMEOUT_SEC', 'NEXUS_LLM_MAX_TURNS', 'NEXUS_LLM_EFFORT', 'ANTHROPIC_API_KEY', 'XDG_CONFIG_HOME']
    .filter((k) => env[k])
    .map((k) => [k, env[k]]),
);

function agentEnv(id) {
  const policy = policies.agents?.[id] ?? policies.default;
  const secrets = Object.fromEntries((policy.secrets ?? []).filter((k) => env[k]).map((k) => [k, env[k]]));
  return {
    ...shared,
    ...llmEnv,
    ...secrets,
    AGENT_ID: id,
    AGENT_PORT: String(PORTS[id]),
    AGENT_URL: `http://localhost:${PORTS[id]}`,
    NEXUS_AGENT_TOKEN: agentToken(id),
    NEXUS_GIT_AUTHOR_EMAIL: env.NEXUS_GIT_AUTHOR_EMAIL,
    // claude-tarea labels each reservation with this name in its panel.
    CLAUDE_RESERVAS_AGENTE: `nexus-${id}`,
    // Do not let an agent sit in the quota queue longer than its task timeout allows.
    CLAUDE_RESERVAS_ESPERA_MAX_MIN: env.CLAUDE_RESERVAS_ESPERA_MAX_MIN || '10',
  };
}

// ---- processes -------------------------------------------------------------------------------
const COLORS = { core: 36, ui: 35, blue: 34, red: 31, yellow: 33, green: 32, violet: 95, architect: 96 };
const children = [];
function start(name, cmd, cmdArgs, cwd, childEnv) {
  const p = spawn(cmd, cmdArgs, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  const tag = `\x1b[${COLORS[name] ?? 37}m${name.padEnd(9)}\x1b[0m│ `;
  const pipe = (stream, out) => {
    let buf = '';
    stream.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) out.write(tag + l + '\n');
    });
  };
  pipe(p.stdout, process.stdout);
  pipe(p.stderr, process.stderr);
  p.on('exit', (code) => console.log(`${tag}exited with code ${code}`));
  children.push(p);
  return p;
}

const tsx = path.join(ROOT, 'node_modules/.bin/tsx');

if (wanted('core')) {
  start('core', tsx, ['watch', '--clear-screen=false', 'src/main.ts'], path.join(ROOT, 'apps/core'), {
    ...shared,
    NEXUS_PORT: String(PORTS.core),
    NEXUS_MASTER_SECRET: env.NEXUS_MASTER_SECRET,
    NEXUS_INGEST_TOKEN: env.NEXUS_INGEST_TOKEN,
    GITHUB_TOKEN: env.GITHUB_TOKEN ?? '',
    // Optional hardening knobs (see .env.example).
    ...Object.fromEntries(
      ['NEXUS_PUBLIC_API', 'NEXUS_ALLOWED_REPOS', 'NEXUS_ALLOW_REMOTE_AGENTS', 'NEXUS_AGENT_WAIT_SEC'].filter((k) => env[k]).map((k) => [k, env[k]]),
    ),
  });
}

for (const id of ['blue', 'red', 'yellow', 'green', 'architect']) {
  if (!wanted(id)) continue;
  const dir = path.join(ROOT, 'agents', id);
  if (!fs.existsSync(path.join(dir, 'src/main.ts'))) {
    console.warn(`[dev] agents/${id}/src/main.ts missing — skipped`);
    continue;
  }
  start(id, tsx, ['watch', '--clear-screen=false', 'src/main.ts'], dir, agentEnv(id));
}

if (wanted('violet')) {
  const dir = path.join(ROOT, 'agents/violet');
  const bin = path.join(dir, 'bin/violet');
  const goBin = [path.join(env.HOME, '.local/go/bin/go'), 'go'].find((g) => {
    try {
      execSync(`${g} version`, { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  });
  const venv = { ...agentEnv('violet'), PATH: `${path.join(env.HOME, '.local/go/bin')}:${env.PATH}` };
  if (fs.existsSync(bin)) start('violet', bin, [], dir, venv);
  else if (goBin && fs.existsSync(path.join(dir, 'go.mod'))) start('violet', goBin, ['run', '.'], dir, venv);
  else console.warn('[dev] VIOLET (Go) not built and no Go toolchain found — skipped');
}

if (wanted('ui')) {
  start('ui', 'pnpm', ['--filter', '@nexus/ui', 'dev'], ROOT, { ...shared, VITE_NEXUS_URL: NEXUS_URL });
}

console.log(
  `\n  NEXUS core  → ${NEXUS_URL}\n  NEXUS UI    → http://localhost:${PORTS.ui}\n  Ingest token stored in ${path.relative(ROOT, secretsFile)} (NEXUS_INGEST_TOKEN)\n`,
);

const shutdown = () => {
  for (const c of children) {
    try {
      process.kill(-c.pid, 'SIGTERM');
    } catch {}
  }
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
