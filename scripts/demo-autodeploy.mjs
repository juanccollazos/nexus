#!/usr/bin/env node
/**
 * Fallback auto-deploy for the demo app: watches `main` of the demo repo and deploys every new commit to
 * Vercel production with the CLI (same effect as the Vercel ↔ GitHub integration: merge to main ⇒ production).
 * Only acts while the Git integration is NOT connected; when it is, Vercel deploys by itself and this script skips.
 *
 * Usage: node scripts/demo-autodeploy.mjs [--once] [--interval 10]
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { DATA_DIR, demoAppUrl, demoRepo, fetchVersion, log, sleep, vercel, vercelLink, vercelProjectInfo } from './demo-lib.mjs';

const run = promisify(execFile);
const args = process.argv.slice(2);
const once = args.includes('--once');
const intervalIndex = args.indexOf('--interval');
const intervalSec = Number(intervalIndex >= 0 ? args[intervalIndex + 1] : 10);
const REPO_URL = `https://github.com/${demoRepo()}.git`;
const WORK_DIR = path.join(DATA_DIR, 'demo-autodeploy', 'repo');

if (!vercelLink()) {
  log('autodeploy', 'demo-app/.vercel/project.json no existe: ejecuta `vercel link --yes --project nexus-demo-shop` en demo-app/.');
  process.exit(1);
}

const git = (...argv) => run('git', argv, { cwd: WORK_DIR, maxBuffer: 10 * 1024 * 1024 });

async function remoteMainSha() {
  const { stdout } = await run('git', ['ls-remote', REPO_URL, 'refs/heads/main']);
  return stdout.split(/\s+/)[0] || null;
}

async function gitIntegrationConnected() {
  try {
    return Boolean((await vercelProjectInfo()).link);
  } catch {
    return false;
  }
}

async function deploy(sha) {
  if (!fs.existsSync(path.join(WORK_DIR, '.git'))) {
    fs.mkdirSync(path.dirname(WORK_DIR), { recursive: true });
    await run('git', ['clone', '--quiet', REPO_URL, WORK_DIR]);
  }
  await git('fetch', '--quiet', 'origin', 'main');
  await git('checkout', '--quiet', '--force', '-B', 'main', sha);
  await git('clean', '-fdxq');

  log('autodeploy', `vercel deploy --prod de ${sha.slice(0, 7)}…`);
  const res = await vercel(['deploy', '--prod', '--yes'], { cwd: WORK_DIR });
  if (res.code !== 0) {
    throw new Error(`vercel deploy failed: ${res.stderr.trim().split('\n').filter(Boolean).pop()}`);
  }

  for (let i = 0; i < 36; i++) {
    const version = await fetchVersion();
    if (version?.sha === sha) {
      log('autodeploy', `\x1b[32mproducción sirve ${sha.slice(0, 7)}\x1b[0m (${demoAppUrl()})`);
      return;
    }
    await sleep(5000);
  }
  log('autodeploy', `\x1b[33mdeploy terminado pero /api/version aún no muestra ${sha.slice(0, 7)}\x1b[0m`);
}

let lastHandled = null;
async function tick() {
  const sha = await remoteMainSha();
  const live = (await fetchVersion())?.sha ?? null;
  if (!sha || sha === live || sha === lastHandled) return;

  lastHandled = sha;
  log('autodeploy', `nuevo commit en main: ${sha.slice(0, 7)} (producción: ${live?.slice(0, 7) ?? 'desconocida'})`);
  if (await gitIntegrationConnected()) {
    log('autodeploy', 'la integración Git de Vercel está conectada: Vercel despliega solo, no hago nada.');
    return;
  }
  try {
    await deploy(sha);
  } catch (error) {
    lastHandled = null; // retry on the next tick
    log('autodeploy', `\x1b[31m${error.message}\x1b[0m`);
  }
}

log('autodeploy', `vigilando ${demoRepo()}@main cada ${intervalSec}s → ${demoAppUrl()}`);
process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
do {
  try {
    await tick();
  } catch (error) {
    log('autodeploy', `\x1b[33m${error.message}\x1b[0m`);
  }
  if (!once) await sleep(intervalSec * 1000);
} while (!once);
