import { spawn } from 'node:child_process';
import { AgentError } from './errors.ts';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Strings that must never appear in error messages/logs (tokens…). */
  redact?: string[];
  /** Resolve even when the exit code is non-zero. */
  allowFailure?: boolean;
  maxBuffer?: number;
}

export function redactText(text: string, secrets: string[] = []): string {
  let out = text;
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('•••');
  // Defensive: never leak auth headers or token-bearing URLs.
  out = out.replace(/(AUTHORIZATION:\s*(?:basic|bearer|token)\s+)[A-Za-z0-9+/=._-]+/gi, '$1•••');
  out = out.replace(/(https?:\/\/)[^/@\s]+@/g, '$1•••@');
  return out;
}

/** Runs a command (no shell) in its own process group; kills the group on timeout/abort. */
export function exec(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const max = opts.maxBuffer ?? 20 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) return reject(new AgentError('CANCELLED', 'Task cancelled', { retryable: false }));
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '';
    let stderr = '';
    let killedBy: 'timeout' | 'abort' | null = null;
    const kill = (why: 'timeout' | 'abort') => {
      killedBy = why;
      killGroup(child.pid);
    };
    const timer = opts.timeoutMs ? setTimeout(() => kill('timeout'), opts.timeoutMs) : null;
    const onAbort = () => kill('abort');
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length < max) stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < max) stderr += d.toString();
    });
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      reject(new AgentError('TOOL_FAILED', `${cmd}: ${redactText(e.message, opts.redact)}`, { retryable: false }));
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (killedBy === 'abort') return reject(new AgentError('CANCELLED', 'Task cancelled', { retryable: false }));
      if (killedBy === 'timeout')
        return reject(new AgentError('TIMEOUT', `${cmd} ${redactArgs(args, opts.redact)} timed out`, { retryable: true }));
      const res = { code: code ?? -1, stdout, stderr };
      if (res.code !== 0 && !opts.allowFailure) {
        const msg = redactText(`${cmd} ${redactArgs(args, opts.redact)} failed (exit ${res.code}): ${(stderr || stdout).trim().slice(-2000)}`, opts.redact);
        return reject(new AgentError('TOOL_FAILED', msg, { retryable: true }));
      }
      resolve(res);
    });
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function redactArgs(args: string[], secrets?: string[]) {
  return redactText(
    args
      .map((a) => (/^http\.extraheader=/i.test(a) ? 'http.extraheader=•••' : a))
      .map((a) => (a.length > 120 ? a.slice(0, 117) + '…' : a))
      .join(' '),
    secrets,
  );
}

export function killGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {}
  }, 5000).unref();
}

/** Simple counting semaphore. */
export class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly max: number) {}
  get pending() {
    return this.queue.length;
  }
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return this.releaser();
    }
    await new Promise<void>((resolve, reject) => {
      const entry = () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      };
      const onAbort = () => {
        this.queue = this.queue.filter((q) => q !== entry);
        reject(new AgentError('CANCELLED', 'Task cancelled', { retryable: false }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queue.push(entry);
    });
    this.active++;
    return this.releaser();
  }
  private releaser() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.active--;
      const next = this.queue.shift();
      if (next) next();
    };
  }
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(new AgentError('CANCELLED', 'Task cancelled', { retryable: false }));
      },
      { once: true },
    );
  });

/** Truncates a string to `max` bytes-ish (chars), keeping head and tail. */
export function clip(text: string, max: number, marker = '\n…[recortado]…\n'): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7);
  const tail = max - head - marker.length;
  return text.slice(0, head) + marker + text.slice(text.length - Math.max(0, tail));
}

export const stripAnsi = (s: string) => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');

/** Packs files into a prompt section under a byte budget: small files in full, big ones clipped. */
export function packFiles(files: Array<{ path: string; content: string }>, budget = 60_000): string {
  const out: string[] = [];
  let used = 0;
  const perFileCap = Math.max(4000, Math.floor(budget / Math.max(1, files.length)));
  for (const f of files) {
    const remaining = budget - used;
    if (remaining < 500) {
      out.push(`### ${f.path}\n(omitido por tamaño del prompt)`);
      continue;
    }
    const body = clip(f.content, Math.min(remaining - 100, Math.max(perFileCap, f.content.length <= remaining ? f.content.length : perFileCap)));
    const block = `### ${f.path}\n\`\`\`\n${body}\n\`\`\``;
    used += block.length;
    out.push(block);
  }
  return out.join('\n\n');
}

export const slugify = (s: string, max = 48) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '') || 'item';
