#!/usr/bin/env node
/**
 * NEXUS tunnel — exposes the local core (port 4000) through ngrok so the deployed demo app
 * (Vercel) can report incidents to it.
 *
 * 1. Starts `ngrok http 4000` (`--url $NGROK_DOMAIN` when set in env or .env).
 * 2. Reads the public URL (ngrok logs, falling back to http://127.0.0.1:4040/api/tunnels).
 * 3. If it differs from the one saved in .nexus-data/tunnel.json (or the ingest token changed, or --force):
 *    sets the Vercel production env NEXUS_INGEST_URL (+ NEXUS_INGEST_TOKEN) and redeploys the current
 *    production deployment so the new values apply, waiting until it is ready.
 * 4. Keeps ngrok in the foreground. Ctrl+C stops it.
 *
 * Usage: node scripts/tunnel.mjs [--force] [--port 4000]
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  DATA_DIR,
  demoAppUrl,
  env,
  fetchVersion,
  ingestToken,
  log,
  readJsonFile,
  sleep,
  vercel,
  vercelProjectInfo,
  writeJsonFile,
} from './demo-lib.mjs';

const args = process.argv.slice(2);
const force = args.includes('--force');
const portIndex = args.indexOf('--port');
const port = Number(portIndex >= 0 ? args[portIndex + 1] : env.NEXUS_PORT || 4000);
const domain = (env.NGROK_DOMAIN || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
const STATE_FILE = path.join(DATA_DIR, 'tunnel.json');

// ---- ngrok ------------------------------------------------------------------------------------
const ngrokArgs = ['http', String(port), '--log', 'stdout', '--log-format', 'json'];
if (domain) ngrokArgs.push('--url', domain);

log('ngrok', `iniciando: ngrok ${ngrokArgs.join(' ')}`);
const ngrok = spawn('ngrok', ngrokArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

let webAddr = '127.0.0.1:4040';
let resolveUrl;
const urlFromLogs = new Promise((resolve) => (resolveUrl = resolve));

function onNgrokLine(line) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    if (line.trim()) log('ngrok', line.trim());
    return;
  }
  if (entry.msg === 'starting web service' && entry.addr) webAddr = entry.addr;
  if (entry.msg === 'started tunnel' && typeof entry.url === 'string' && entry.url.startsWith('https://')) {
    resolveUrl(entry.url);
  }
  const err = entry.err && entry.err !== '<nil>' ? entry.err : null;
  if (!stopping && (entry.lvl === 'eror' || entry.lvl === 'crit' || err)) {
    log('ngrok', `\x1b[31m${err ?? entry.msg}\x1b[0m`);
  }
}

for (const stream of [ngrok.stdout, ngrok.stderr]) {
  let buf = '';
  stream.on('data', (d) => {
    buf += d.toString();
    const lines = buf.split('\n');
    buf = lines.pop();
    lines.forEach(onNgrokLine);
  });
}

let stopping = false;
ngrok.on('error', (error) => {
  log('ngrok', `\x1b[31mno se pudo iniciar ngrok: ${error.message}\x1b[0m`);
  process.exit(1);
});
ngrok.on('exit', (code, signal) => {
  log('ngrok', `terminó (${signal ?? `código ${code}`})`);
  process.exit(stopping ? 0 : code || 1);
});

const stop = () => {
  if (stopping) return;
  stopping = true;
  log('ngrok', 'deteniendo túnel…');
  ngrok.kill('SIGTERM');
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

async function urlFromApi() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://${webAddr}/api/tunnels`, { signal: AbortSignal.timeout(2000) });
      const data = await res.json();
      const tunnel = (data.tunnels ?? []).find((t) => String(t.public_url).startsWith('https://'));
      if (tunnel) return tunnel.public_url;
    } catch {
      /* not ready yet */
    }
    await sleep(500);
  }
  return null;
}

// ---- Vercel sync ------------------------------------------------------------------------------
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

async function setEnv(name, { value, secret }) {
  const argv = ['env', 'add', name, '--environment', 'production', '--force', '--yes'];
  argv.push(secret ? '--sensitive' : '--no-sensitive');
  const res = await vercel(argv, { input: value });
  if (res.code !== 0) throw new Error(`vercel env add ${name} failed: ${lastLine(res.stderr)}`);
}

function lastLine(text) {
  return text.trim().split('\n').filter(Boolean).pop() ?? '';
}

async function redeployProduction() {
  let target = null;
  try {
    const project = await vercelProjectInfo();
    target = project.targets?.production?.url ?? null;
  } catch (error) {
    log('vercel', `no se pudo consultar el proyecto (${error.message}); se usa el dominio de producción`);
  }
  target ??= new URL(demoAppUrl()).host;
  log('vercel', `redeploy de producción desde ${target} (puede tardar ~1 min)…`);
  const res = await vercel(['redeploy', target, '--environment', 'production']);
  if (res.code !== 0) throw new Error(`vercel redeploy failed: ${lastLine(res.stderr)}`);
  const url = (res.stdout.match(/https:\/\/[^\s"]+\.vercel\.app/) ?? [])[0] ?? lastLine(res.stdout);
  return url;
}

async function syncVercel(publicUrl, token, state) {
  const tokenHash = token ? sha256(token).slice(0, 16) : null;
  const urlChanged = state.url !== publicUrl;
  const tokenChanged = Boolean(tokenHash) && state.tokenHash !== tokenHash;
  if (!force && !urlChanged && !tokenChanged) {
    log('vercel', 'URL del túnel sin cambios: Vercel ya apunta aquí, no hace falta redeploy.');
    return;
  }

  log('vercel', `NEXUS_INGEST_URL = ${publicUrl} (producción)`);
  await setEnv('NEXUS_INGEST_URL', { value: publicUrl, secret: false });
  if (token && (tokenChanged || force)) {
    log('vercel', 'NEXUS_INGEST_TOKEN actualizado desde .nexus-data/secrets.json');
    await setEnv('NEXUS_INGEST_TOKEN', { value: token, secret: true });
  } else if (!token) {
    log('vercel', '\x1b[33mNEXUS_INGEST_TOKEN no encontrado (ejecuta node scripts/dev.mjs una vez)\x1b[0m');
  }

  const deploymentUrl = await redeployProduction();
  const version = await fetchVersion();
  log('vercel', `listo: ${deploymentUrl} · producción sirve ${version?.sha?.slice(0, 7) ?? '¿?'} (${version?.ref ?? 'sin ref'})`);
  writeJsonFile(STATE_FILE, {
    url: publicUrl,
    tokenHash,
    deployment: deploymentUrl,
    updatedAt: new Date().toISOString(),
  });
}

async function checkCore() {
  try {
    await fetch(`http://localhost:${port}/`, { signal: AbortSignal.timeout(2000) });
  } catch {
    log('core', `\x1b[33mNEXUS no responde en http://localhost:${port} (inícialo con pnpm dev); el túnel queda listo igual.\x1b[0m`);
  }
}

// ---- main -------------------------------------------------------------------------------------
const publicUrl = await Promise.race([urlFromLogs, urlFromApi()]);
if (!publicUrl) {
  log('ngrok', '\x1b[31mno se obtuvo la URL pública del túnel (¿otra sesión de ngrok activa?)\x1b[0m');
  stop();
} else {
  log('ngrok', `\x1b[32mNEXUS público: ${publicUrl} → http://localhost:${port}\x1b[0m`);
  await checkCore();
  try {
    await syncVercel(publicUrl, ingestToken(), readJsonFile(STATE_FILE, {}));
  } catch (error) {
    log('vercel', `\x1b[31m${error.message}\x1b[0m`);
    log('vercel', 'El túnel sigue activo; corrige el problema y ejecuta de nuevo con --force.');
  }
  log('demo', `App: ${demoAppUrl()}  ·  relay desde el navegador: ${demoAppUrl()}/?nexus=${encodeURIComponent(publicUrl)}`);
  log('demo', 'Túnel activo. Ctrl+C para detenerlo.');
}
