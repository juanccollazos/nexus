/**
 * Shared helpers for the demo-app scripts (tunnel.mjs, demo-trigger.mjs, demo-autodeploy.mjs).
 * Node ESM, no dependencies. Reads `.env.example` + `.env` the same way scripts/dev.mjs does.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEMO_DIR = path.join(ROOT, 'demo-app');
export const DEFAULT_APP_URL = 'https://nexus-demo-shop.vercel.app';
export const VERCEL_PROJECT = 'nexus-demo-shop';

function loadDotEnv(file) {
  const out = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && m[2] !== '') out[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return out;
}

export const env = {
  ...loadDotEnv(path.join(ROOT, '.env.example')),
  ...loadDotEnv(path.join(ROOT, '.env')),
  ...process.env,
};

export const DATA_DIR = path.resolve(ROOT, env.NEXUS_DATA_DIR || '.nexus-data');

export function demoAppUrl() {
  return (env.DEMO_APP_URL || DEFAULT_APP_URL).replace(/\/+$/, '');
}

export function demoRepo() {
  return env.DEMO_REPO || 'juanccollazos/nexus-demo-shop';
}

/** Ingest token with the same precedence as scripts/dev.mjs: env/.env first, then .nexus-data/secrets.json. */
export function ingestToken() {
  if (env.NEXUS_INGEST_TOKEN) return env.NEXUS_INGEST_TOKEN;
  const file = path.join(DATA_DIR, 'secrets.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8')).NEXUS_INGEST_TOKEN ?? null;
}

export function readJsonFile(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
}

/** Vercel project link (org/project ids) created by `vercel link` inside demo-app/. */
export function vercelLink() {
  return readJsonFile(path.join(DEMO_DIR, '.vercel', 'project.json'));
}

/**
 * Runs the Vercel CLI and resolves with `{ code, stdout, stderr }`. `input` is written to stdin (used for secrets,
 * so they never appear in argv). Uses the demo-app link when present.
 */
export function vercel(args, { input, cwd, quiet = true, extraEnv } = {}) {
  const link = vercelLink();
  const childEnv = { ...process.env, ...extraEnv };
  if (link && !childEnv.VERCEL_ORG_ID) {
    childEnv.VERCEL_ORG_ID = link.orgId;
    childEnv.VERCEL_PROJECT_ID = link.projectId;
  }
  return new Promise((resolve, reject) => {
    const child = spawn('vercel', args, {
      cwd: cwd ?? (fs.existsSync(DEMO_DIR) ? DEMO_DIR : ROOT),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
      if (!quiet) process.stdout.write(d);
    });
    child.stderr.on('data', (d) => {
      stderr += d;
      if (!quiet) process.stderr.write(d);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

/** Project info from the Vercel API (`link` = Git connection, `targets.production` = current production deployment). */
export async function vercelProjectInfo() {
  const res = await vercel(['api', `/v9/projects/${VERCEL_PROJECT}`, '--raw']);
  if (res.code !== 0) throw new Error(`vercel api failed: ${res.stderr.trim().split('\n').pop()}`);
  return JSON.parse(res.stdout);
}

export async function fetchVersion(baseUrl = demoAppUrl()) {
  try {
    const res = await fetch(`${baseUrl}/api/version`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function log(tag, message) {
  const time = new Date().toLocaleTimeString('es-CO', { hour12: false });
  console.log(`\x1b[2m${time}\x1b[0m \x1b[36m${tag}\x1b[0m ${message}`);
}
