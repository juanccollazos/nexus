#!/usr/bin/env node
/**
 * Re-arms the NEXUS demo so it can be presented again from scratch.
 *
 *   node scripts/demo-reset.mjs [--app] [--data] [--prune-branches] [--yes]
 *
 *   --app             Restore the demo app's `main` to the initial buggy tree (B1–B3) as a NEW commit
 *                     (history is never rewritten). Branch protection is lifted only for that push and
 *                     re-applied with the exact same settings, then verified.
 *   --data            Wipe NEXUS runtime state: .nexus-data/nexus.db*, brain.db* (re-seeded on next start)
 *                     and agent workspaces. NEXUS must be stopped (port 4000 free).
 *   --prune-branches  Delete merged `nexus/*` branches in the demo repo.
 *   --yes             Execute. Without it the script only prints what it would do.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = process.env.DEMO_REPO || 'juanccollazos/nexus-demo-shop';
const APP_URL = process.env.DEMO_APP_URL || 'https://nexus-demo-shop.vercel.app';
/** Initial commit of the demo app (contains the latent bugs B1–B3). */
const BASE_SHA = process.env.DEMO_BASE_SHA || '010b80232f4ad672d6930403ead4f754bf2918d9';
const PROTECTION = {
  required_status_checks: { strict: false, contexts: ['nexus/qa'] },
  enforce_admins: true,
  required_pull_request_reviews: null,
  restrictions: null,
};

const args = new Set(process.argv.slice(2));
const doApp = args.has('--app');
const doData = args.has('--data');
const doPrune = args.has('--prune-branches');
const execute = args.has('--yes');
if (!doApp && !doData && !doPrune) {
  console.log('Nothing to do. Use --app, --data and/or --prune-branches (add --yes to execute).');
  process.exit(0);
}

const log = (m) => console.log(`[demo-reset] ${m}`);
const run = (cmd, a, opts = {}) => execFileSync(cmd, a, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts }).trim();
const gh = (a, input) => run('gh', a, input ? { input } : {});

const portInUse = (port) =>
  new Promise((resolve) => {
    const s = net.connect({ port, host: '127.0.0.1' }, () => (s.destroy(), resolve(true)));
    s.on('error', () => resolve(false));
  });

async function resetData() {
  if (await portInUse(4000)) throw new Error('NEXUS core is running on :4000 — stop `pnpm dev` before --data.');
  const dir = path.join(ROOT, '.nexus-data');
  const targets = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((f) => /^(nexus|brain)\.db/.test(f) || f === 'workspaces').map((f) => path.join(dir, f))
    : [];
  log(`data: will remove ${targets.length ? targets.map((t) => path.relative(ROOT, t)).join(', ') : '(nothing)'}; secrets.json and tunnel.json are kept`);
  if (!execute) return;
  for (const t of targets) fs.rmSync(t, { recursive: true, force: true });
  log('data: done (the Brain is re-seeded on the next `pnpm dev`)');
}

async function waitForProduction(sha) {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    try {
      const v = await (await fetch(`${APP_URL}/api/version`, { cache: 'no-store' })).json();
      if (v.sha?.startsWith(sha.slice(0, 7))) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 5000));
  }
  return false;
}

async function resetApp() {
  const head = gh(['api', `repos/${REPO}/commits/main`, '--jq', '.sha']);
  const sameTree =
    gh(['api', `repos/${REPO}/commits/${head}`, '--jq', '.commit.tree.sha']) ===
    gh(['api', `repos/${REPO}/commits/${BASE_SHA}`, '--jq', '.commit.tree.sha']);
  log(`app: ${REPO} main @ ${head.slice(0, 8)}; base ${BASE_SHA.slice(0, 8)}${sameTree ? ' (already identical — skipping)' : ''}`);
  if (sameTree) return;
  log('app: plan → lift branch protection, commit the base tree on top of main, push, re-apply protection, wait for production');
  if (!execute) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-demo-reset-'));
  let protectionLifted = false;
  // HTTPS + the gh token (the machine's SSH key may belong to a different GitHub account).
  // Passed through GIT_CONFIG_* env vars: never in argv, never written to .git/config.
  const token = process.env.GITHUB_TOKEN || run('gh', ['auth', 'token']);
  const gitEnv = {
    ...process.env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    GIT_TERMINAL_PROMPT: '0',
  };
  try {
    run('git', ['clone', '--quiet', `https://github.com/${REPO}.git`, tmp], { env: gitEnv });
    run('git', ['-C', tmp, 'rm', '-r', '-q', '.']);
    run('git', ['-C', tmp, 'checkout', BASE_SHA, '--', '.']);
    const author = process.env.NEXUS_GIT_AUTHOR_EMAIL || '356412811+juanccollazos@users.noreply.github.com';
    run('git', ['-C', tmp, 'commit', '-q', '-m', 'chore(demo): restaurar estado inicial (bugs B1–B3) para una nueva demostración'], {
      env: { ...gitEnv, GIT_AUTHOR_NAME: 'Juan Diego Collazos', GIT_AUTHOR_EMAIL: author, GIT_COMMITTER_NAME: 'Juan Diego Collazos', GIT_COMMITTER_EMAIL: author },
    });
    const newSha = run('git', ['-C', tmp, 'rev-parse', 'HEAD']);
    gh(['api', '-X', 'DELETE', `repos/${REPO}/branches/main/protection`]);
    protectionLifted = true;
    run('git', ['-C', tmp, 'push', '-q', 'origin', 'HEAD:main'], { env: gitEnv });
    log(`app: pushed ${newSha.slice(0, 8)}`);
    gh(['api', '-X', 'PUT', `repos/${REPO}/branches/main/protection`, '--input', '-'], JSON.stringify(PROTECTION));
    protectionLifted = false;
    const checks = gh(['api', `repos/${REPO}/branches/main/protection`, '--jq', '.required_status_checks.contexts | join(",")']);
    log(`app: branch protection re-applied (required checks: ${checks})`);
    log('app: waiting for production to serve the restored commit (Vercel Git integration or scripts/demo-autodeploy.mjs)…');
    log((await waitForProduction(newSha)) ? `app: production is at ${newSha.slice(0, 8)} ✔` : 'app: production did not update within 5 min — is auto-deploy running?');
  } finally {
    if (protectionLifted) {
      try {
        gh(['api', '-X', 'PUT', `repos/${REPO}/branches/main/protection`, '--input', '-'], JSON.stringify(PROTECTION));
        log('app: branch protection restored after an error');
      } catch (e) {
        log(`app: ⚠ could NOT restore branch protection — restore it manually! (${e.message})`);
      }
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function pruneBranches() {
  const branches = JSON.parse(gh(['api', `repos/${REPO}/branches?per_page=100`])).map((b) => b.name).filter((n) => n.startsWith('nexus/'));
  log(`branches: ${branches.length ? branches.join(', ') : '(none)'} will be deleted`);
  if (!execute) return;
  for (const b of branches) gh(['api', '-X', 'DELETE', `repos/${REPO}/git/refs/heads/${b}`]);
}

try {
  if (!execute) log('DRY RUN — add --yes to execute');
  if (doData) await resetData();
  if (doApp) await resetApp();
  if (doPrune) pruneBranches();
} catch (e) {
  console.error(`[demo-reset] ERROR: ${e.message}`);
  process.exit(1);
}
