/**
 * RepoTool — git (child_process) + GitHub REST (fetch) with tool-level guards (INTEGRATION §9):
 *  - writes only under profile.constraints.writablePaths ("*" = any; never .git/ or .github/)
 *  - never pushes to profile.constraints.protectedBranches
 *  - every operation requires the matching effective permission ⇒ else PERMISSION_DENIED (non-retryable)
 * The GitHub token is passed per command via `-c http.extraheader=…` — never persisted, never logged.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NexusAgentProfile, Permission } from '@nexus/contracts';
import { AgentError, permissionDenied } from './errors.ts';
import { exec, redactText, type ExecResult } from './util.ts';

export interface RepoToolOptions {
  repo: string; // owner/name
  agentId: string;
  profile: NexusAgentProfile;
  /** Effective permissions (card ∩ policy); a function so it reflects the latest registration. */
  permissions: () => readonly Permission[];
  workspaceRoot: string; // ${NEXUS_DATA_DIR}/workspaces/<agentId>
  remoteBase: string; // https://github.com (or file:///… in tests)
  githubApiBase: string;
  githubToken: string | null;
  authorEmail: string;
  log?: (msg: string) => void;
  signal?: AbortSignal;
}

export interface PullRequest {
  number: number;
  html_url: string;
  state: string;
  merged: boolean;
  merged_at: string | null;
  merge_commit_sha: string | null;
  title: string;
  body: string | null;
  head: { ref: string; sha: string };
  base: { ref: string };
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export class RepoTool {
  readonly repo: string;
  readonly dir: string;
  private readonly secrets: string[];
  private authenticated = false;

  constructor(private readonly o: RepoToolOptions) {
    if (!REPO_RE.test(o.repo)) throw new AgentError('INVALID_INPUT', `Invalid repo "${o.repo}" (expected owner/name)`, { retryable: false });
    this.repo = o.repo;
    this.dir = path.join(o.workspaceRoot, o.repo.replace('/', '__'));
    this.secrets = o.githubToken ? [o.githubToken, Buffer.from(`x-access-token:${o.githubToken}`).toString('base64')] : [];
  }

  // ------------------------------------------------------------------ permissions & guards
  has(p: Permission) {
    return this.o.permissions().includes(p);
  }
  require(...anyOf: Permission[]) {
    if (!anyOf.some((p) => this.has(p)))
      throw permissionDenied(`Agent "${this.o.agentId}" lacks permission ${anyOf.join(' | ')} for this operation on ${this.repo}`);
  }
  /** Only repo:tests:write (no repo:write) ⇒ writes restricted to tests/**. */
  private get testsOnly() {
    return !this.has('repo:write') && this.has('repo:tests:write');
  }

  /** Validates a repo-relative path for writing; returns the normalized path. */
  checkWritable(relPath: string): string {
    this.require('repo:write', 'repo:tests:write');
    if (!relPath || path.isAbsolute(relPath)) throw permissionDenied(`Refusing to write absolute/empty path "${relPath}"`);
    const norm = path.posix.normalize(relPath.replace(/\\/g, '/')).replace(/^\.\//, '');
    if (norm.startsWith('../') || norm === '..' || norm.includes('/../')) throw permissionDenied(`Refusing path outside the repository: "${relPath}"`);
    const first = norm.split('/')[0];
    if (first === '.git' || first === '.github' || norm.split('/').includes('.git'))
      throw permissionDenied(`Writes to "${norm}" are forbidden (.git/ and .github/ are protected)`);
    const writable = this.o.profile.constraints.writablePaths;
    const allowed = writable.includes('*') || writable.some((p) => norm === p.replace(/\/$/, '') || norm.startsWith(p.endsWith('/') ? p : p + '/'));
    if (!allowed) throw permissionDenied(`Path "${norm}" is outside writablePaths [${writable.join(', ') || '∅'}] of agent "${this.o.agentId}"`);
    if (this.testsOnly && !norm.startsWith('tests/')) throw permissionDenied(`repo:tests:write only allows files under tests/ (got "${norm}")`);
    return norm;
  }

  checkPushBranch(branch: string) {
    this.require('repo:write', 'repo:tests:write');
    const b = branch.replace(/^refs\/heads\//, '');
    if (this.o.profile.constraints.protectedBranches.includes(b)) throw permissionDenied(`Pushing to protected branch "${b}" is forbidden`);
    if (this.testsOnly && !b.startsWith('nexus/')) throw permissionDenied(`repo:tests:write only allows pushing to nexus/* branches (got "${b}")`);
    return b;
  }

  // ------------------------------------------------------------------ git plumbing
  private get remoteUrl() {
    return `${this.o.remoteBase}/${this.repo}.git`;
  }
  private authArgs(): string[] {
    if (!this.authenticated || !this.o.githubToken || !this.remoteUrl.startsWith('https://')) return [];
    const basic = Buffer.from(`x-access-token:${this.o.githubToken}`).toString('base64');
    return ['-c', `http.extraheader=AUTHORIZATION: basic ${basic}`];
  }

  git(args: string[], opts: { cwd?: string; allowFailure?: boolean; auth?: boolean; input?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    const full = [...(opts.auth ? this.authArgs() : []), ...args];
    return exec('git', full, {
      cwd: opts.cwd ?? this.dir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', LC_ALL: 'C' },
      redact: this.secrets,
      allowFailure: opts.allowFailure,
      input: opts.input,
      timeoutMs: opts.timeoutMs ?? 180_000,
      signal: this.o.signal,
    });
  }
  private async gitOut(args: string[]) {
    return (await this.git(args)).stdout.trim();
  }
  private log(msg: string) {
    this.o.log?.(redactText(msg, this.secrets));
  }

  /**
   * Clones (or refreshes) the workspace. `auth: true` uses the GitHub token for fetch/push
   * (requires repo:write or repo:tests:write); otherwise the clone is anonymous (read-only by construction).
   */
  async clone(opts: { auth?: boolean } = {}) {
    this.require('repo:read');
    if (opts.auth) {
      this.require('repo:write', 'repo:tests:write');
      if (!this.o.githubToken && this.remoteUrl.startsWith('https://'))
        throw new AgentError('PERMISSION_DENIED', 'GITHUB_TOKEN not available to this agent', { retryable: false });
      this.authenticated = true;
    } else this.authenticated = false;
    fs.mkdirSync(this.o.workspaceRoot, { recursive: true });
    if (fs.existsSync(path.join(this.dir, '.git'))) {
      await this.git(['remote', 'set-url', 'origin', this.remoteUrl]);
      await this.git(['fetch', '--prune', '--no-tags', 'origin'], { auth: true });
      this.log(`Workspace refreshed: ${this.repo}`);
    } else {
      fs.rmSync(this.dir, { recursive: true, force: true });
      await this.git(['clone', '--no-tags', this.remoteUrl, this.dir], { cwd: this.o.workspaceRoot, auth: true, timeoutMs: 300_000 });
      this.log(`Cloned ${this.repo}${opts.auth ? ' (authenticated)' : ' (anonymous, read-only)'}`);
    }
    return this;
  }

  async remoteBranchExists(branch: string) {
    const r = await this.git(['ls-remote', '--heads', 'origin', branch], { auth: true, allowFailure: true });
    return r.code === 0 && r.stdout.trim().length > 0;
  }

  /** Hard-resets the workspace to origin/<branch> (fresh fetch). Ignored files (node_modules) are kept. */
  async checkoutRemote(branch: string) {
    await this.git(['fetch', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { auth: true });
    await this.git(['checkout', '-f', '-B', branch, `origin/${branch}`]);
    await this.git(['reset', '--hard', `origin/${branch}`]);
    await this.git(['clean', '-fd']);
    return this.headSha();
  }

  /** Checks out `branch`: the existing remote branch if any, else a new branch created from origin/<base>. */
  async checkoutBranch(branch: string, base = 'main'): Promise<{ created: boolean; sha: string }> {
    if (await this.remoteBranchExists(branch)) return { created: false, sha: await this.checkoutRemote(branch) };
    await this.checkoutRemote(base);
    await this.git(['checkout', '-B', branch, `origin/${base}`]);
    return { created: true, sha: await this.headSha() };
  }

  headSha() {
    return this.gitOut(['rev-parse', 'HEAD']);
  }

  // ------------------------------------------------------------------ files
  private abs(rel: string) {
    const p = path.resolve(this.dir, rel);
    if (!p.startsWith(this.dir + path.sep) && p !== this.dir) throw permissionDenied(`Path escapes the workspace: ${rel}`);
    return p;
  }
  exists(rel: string) {
    return fs.existsSync(this.abs(rel));
  }
  readFile(rel: string): string | null {
    const p = this.abs(rel);
    return fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : null;
  }
  async listFiles(prefix?: string): Promise<string[]> {
    const out = await this.gitOut(['ls-files', ...(prefix ? ['--', prefix] : [])]);
    return out ? out.split('\n') : [];
  }
  /** `git grep -n -E` → matches (file, line, text). */
  async grep(pattern: string, opts: { paths?: string[]; word?: boolean; max?: number } = {}) {
    const r = await this.git(['grep', '-n', '-I', '-E', ...(opts.word ? ['-w'] : []), '-e', pattern, '--', ...(opts.paths ?? [])], {
      allowFailure: true,
    });
    if (r.code > 1) throw new AgentError('TOOL_FAILED', `git grep failed: ${r.stderr.slice(0, 300)}`);
    return r.stdout
      .split('\n')
      .filter(Boolean)
      .slice(0, opts.max ?? 200)
      .map((l) => {
        const m = l.match(/^([^:]+):(\d+):(.*)$/);
        return m ? { file: m[1]!, line: Number(m[2]), text: m[3]! } : { file: l, line: 0, text: '' };
      });
  }
  writeFile(rel: string, content: string) {
    const norm = this.checkWritable(rel);
    const p = this.abs(norm);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    this.log(`wrote ${norm} (${content.length} chars)`);
    return norm;
  }

  // ------------------------------------------------------------------ commit / push
  /** Stages the given paths (default: all) and commits; returns the new sha or null if nothing changed. */
  async commit(message: string, paths?: string[], role = this.o.agentId.toUpperCase()): Promise<string | null> {
    this.require('repo:write', 'repo:tests:write');
    const toAdd = paths?.length ? paths.map((p) => this.checkWritable(p)) : ['-A'];
    await this.git(['add', ...(paths?.length ? ['--', ...toAdd] : toAdd)]);
    const staged = (await this.gitOut(['diff', '--cached', '--name-only'])).split('\n').filter(Boolean);
    if (!staged.length) return null;
    for (const f of staged) this.checkWritable(f); // re-check everything that is actually staged
    const name = `NEXUS ${role}`;
    await this.git(['-c', `user.name=${name}`, '-c', `user.email=${this.o.authorEmail}`, 'commit', '--no-verify', '-m', message]);
    const sha = await this.headSha();
    this.log(`commit ${sha.slice(0, 8)} ${message.split('\n')[0]}`);
    return sha;
  }

  /** Pushes HEAD to `branch` with --force-with-lease (lease = last fetched remote ref). */
  async push(branch: string) {
    const b = this.checkPushBranch(branch);
    if (this.testsOnly) {
      const exists = await this.remoteBranchExists(b);
      const range = exists ? `origin/${b}..HEAD` : 'origin/main..HEAD';
      const files = (await this.gitOut(['diff', '--name-only', range])).split('\n').filter(Boolean);
      const bad = files.filter((f) => !f.startsWith('tests/'));
      if (bad.length) throw permissionDenied(`repo:tests:write: push would include files outside tests/: ${bad.join(', ')}`);
    }
    await this.git(['push', '--force-with-lease', 'origin', `HEAD:refs/heads/${b}`], { auth: true });
    this.log(`pushed ${b}`);
    return this.headSha();
  }

  async diffNames(range: string) {
    return (await this.gitOut(['diff', '--name-only', range])).split('\n').filter(Boolean);
  }
  async diffStat(range: string) {
    const out = await this.gitOut(['diff', '--shortstat', range]);
    return out || 'sin cambios';
  }
  async log_(range: string) {
    const out = await this.gitOut(['log', '--format=%H%x09%s', range]);
    return out ? out.split('\n').map((l) => ({ sha: l.split('\t')[0]!, message: l.split('\t').slice(1).join('\t') })) : [];
  }

  // ------------------------------------------------------------------ GitHub REST
  async gh<T>(method: string, apiPath: string, body?: unknown, accept = 'application/vnd.github+json'): Promise<T> {
    const headers: Record<string, string> = { accept, 'x-github-api-version': '2022-11-28', 'user-agent': 'nexus-agent' };
    if (this.o.githubToken) headers.authorization = `Bearer ${this.o.githubToken}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await fetch(`${this.o.githubApiBase}${apiPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: this.o.signal ? AbortSignal.any([this.o.signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
      });
    } catch (e) {
      throw new AgentError('TOOL_FAILED', `GitHub ${method} ${apiPath} failed: ${redactText((e as Error).message, this.secrets)}`);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new AgentError(res.status === 403 || res.status === 401 ? 'PERMISSION_DENIED' : 'TOOL_FAILED', `GitHub ${method} ${apiPath} → ${res.status}: ${redactText(text.slice(0, 500), this.secrets)}`, {
        retryable: res.status >= 500 || res.status === 429,
        details: { status: res.status },
      });
    }
    if (accept.includes('diff')) return text as T;
    return (text ? JSON.parse(text) : null) as T;
  }

  get owner() {
    return this.repo.split('/')[0]!;
  }

  async findOpenPr(branch: string): Promise<PullRequest | null> {
    const list = await this.gh<PullRequest[]>('GET', `/repos/${this.repo}/pulls?head=${encodeURIComponent(`${this.owner}:${branch}`)}&state=open`);
    return list[0] ?? null;
  }
  async createPr(p: { title: string; body: string; head: string; base: string }) {
    this.require('repo:write');
    return this.gh<PullRequest>('POST', `/repos/${this.repo}/pulls`, p);
  }
  async updatePr(n: number, p: { title?: string; body?: string }) {
    this.require('repo:write');
    return this.gh<PullRequest>('PATCH', `/repos/${this.repo}/pulls/${n}`, p);
  }
  getPr(n: number) {
    return this.gh<PullRequest>('GET', `/repos/${this.repo}/pulls/${n}`);
  }
  getPrDiff(n: number) {
    return this.gh<string>('GET', `/repos/${this.repo}/pulls/${n}`, undefined, 'application/vnd.github.diff');
  }
  /** Squash-merges requiring the PR head to equal `sha` (GitHub rejects otherwise). */
  async mergePr(n: number, sha: string, commitTitle?: string) {
    this.require('repo:merge');
    return this.gh<{ sha: string; merged: boolean; message: string }>('PUT', `/repos/${this.repo}/pulls/${n}/merge`, {
      merge_method: 'squash',
      sha,
      ...(commitTitle ? { commit_title: commitTitle } : {}),
    });
  }
  async createCommitStatus(sha: string, s: { state: 'success' | 'failure' | 'pending' | 'error'; context: string; description: string; target_url?: string }) {
    this.require('repo:status:write');
    return this.gh<{ id: number }>('POST', `/repos/${this.repo}/statuses/${sha}`, { ...s, description: s.description.slice(0, 140) });
  }
}
