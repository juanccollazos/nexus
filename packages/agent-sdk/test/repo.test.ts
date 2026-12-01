import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { AgentCardSchema, getNexusProfile, type NexusAgentProfile, type Permission } from '@nexus/contracts';
import { AgentError, RepoTool, normalizeRepoPath, redactText } from '../src/index.ts';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
const profileOf = (id: string) => getNexusProfile(AgentCardSchema.parse(JSON.parse(fs.readFileSync(path.join(root, 'agents', id, 'agent-card.json'), 'utf8'))));

let tmp: string;
let remoteBase: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }).trim();

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-test-'));
  const bare = path.join(tmp, 'remote', 'acme', 'shop.git');
  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '--bare', '-b', 'main');
  const seed = path.join(tmp, 'seed');
  git(tmp, 'clone', bare, seed);
  fs.mkdirSync(path.join(seed, 'src'));
  fs.mkdirSync(path.join(seed, 'tests'));
  fs.writeFileSync(path.join(seed, 'src/pricing.ts'), 'export const applyCoupon = (c: string) => c;\n');
  fs.writeFileSync(path.join(seed, 'tests/pricing.test.ts'), "import { applyCoupon } from '../src/pricing';\n");
  git(seed, 'add', '-A');
  git(seed, '-c', 'user.name=seed', '-c', 'user.email=s@x', 'commit', '-m', 'init');
  git(seed, 'push', 'origin', 'main');
  remoteBase = `file://${path.join(tmp, 'remote')}`;
});

function tool(agent: string, opts: { permissions?: Permission[]; profile?: Partial<NexusAgentProfile> } = {}) {
  const base = profileOf(agent);
  const profile = { ...base, ...opts.profile } as NexusAgentProfile;
  return new RepoTool({
    repo: 'acme/shop',
    agentId: agent,
    profile,
    permissions: () => opts.permissions ?? profile.permissions,
    workspaceRoot: path.join(tmp, 'ws', agent),
    remoteBase,
    githubApiBase: 'http://127.0.0.1:9', // unused: guards fire before any request
    githubToken: 'ghp_supersecrettoken1234567890',
    authorEmail: 'nexus@example.com',
  });
}

async function denied(p: Promise<unknown> | (() => unknown)) {
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    expect(e).toBeInstanceOf(AgentError);
    expect((e as AgentError).code).toBe('PERMISSION_DENIED');
    expect((e as AgentError).retryable).toBe(false);
    return (e as AgentError).message;
  }
  throw new Error('expected PERMISSION_DENIED');
}

describe('RepoTool (RED profile: repo:write, writablePaths *)', () => {
  it('clones, branches from main, writes, commits with the NEXUS identity and pushes with --force-with-lease', async () => {
    const r = tool('red');
    await r.clone({ auth: true });
    const { created } = await r.checkoutBranch('nexus/run_1');
    expect(created).toBe(true);
    r.writeFile('src/pricing.ts', 'export const applyCoupon = (c: string) => c.trim();\n');
    const sha = await r.commit('fix(pricing): trim', ['src/pricing.ts'], 'RED');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect(git(r.dir, 'log', '-1', '--format=%an <%ae>')).toBe('NEXUS RED <nexus@example.com>');
    await r.push('nexus/run_1');
    expect(git(r.dir, 'ls-remote', '--heads', 'origin', 'nexus/run_1')).toContain(sha!);
    expect(await r.diffNames('origin/main...HEAD')).toEqual(['src/pricing.ts']);
    // token never persisted in the workspace config
    expect(fs.readFileSync(path.join(r.dir, '.git/config'), 'utf8')).not.toContain('supersecret');
  });

  it('reuses the existing remote branch on later iterations', async () => {
    const r = tool('red');
    await r.clone({ auth: true });
    const { created } = await r.checkoutBranch('nexus/run_1');
    expect(created).toBe(false);
    expect(r.readFile('src/pricing.ts')).toContain('trim');
  });

  it('refuses .git/ and .github/ writes, path traversal and pushes to protected branches', async () => {
    const r = tool('red');
    await r.clone({ auth: true });
    expect(await denied(() => r.writeFile('.github/workflows/ci.yml', 'x'))).toContain('.github');
    await denied(() => r.writeFile('.git/config', 'x'));
    await denied(() => r.writeFile('../outside.txt', 'x'));
    await denied(() => r.writeFile('/etc/passwd', 'x'));
    expect(await denied(r.push('main'))).toContain('protected');
  });

  it('requires repo:merge / repo:status:write for the GitHub operations', async () => {
    const r = tool('red');
    await denied(r.createCommitStatus('abc', { state: 'success', context: 'nexus/qa', description: 'x' }));
    const noMerge = tool('red', { permissions: ['repo:read', 'repo:write'] });
    await denied(noMerge.mergePr(1, 'abc'));
  });
});

describe('RepoTool (YELLOW profile: repo:tests:write, writablePaths tests/)', () => {
  it('only writes under tests/ and only pushes to nexus/* branches', async () => {
    const y = tool('yellow');
    await y.clone({ auth: true });
    await y.checkoutRemote('nexus/run_1');
    expect(await denied(() => y.writeFile('src/pricing.ts', 'hack'))).toContain('writablePaths');
    y.writeFile('tests/nexus/inc_1.test.ts', "it('x', () => {});\n");
    const sha = await y.commit('test(nexus): regresión', ['tests/nexus/inc_1.test.ts'], 'YELLOW');
    expect(sha).toBeTruthy();
    await denied(y.push('feature/x'));
    await denied(y.push('main'));
    await y.push('nexus/run_1');
    expect(git(y.dir, 'ls-remote', '--heads', 'origin', 'nexus/run_1')).toContain(sha!);
  });

  it('refuses to push commits that touch files outside tests/', async () => {
    const y = tool('yellow');
    await y.clone({ auth: true });
    await y.checkoutRemote('nexus/run_1');
    fs.writeFileSync(path.join(y.dir, 'src/pricing.ts'), 'sneaky\n');
    git(y.dir, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-am', 'sneaky'); // bypassing the tool
    expect(await denied(y.push('nexus/run_1'))).toContain('outside tests/');
  });
});

describe('RepoTool (BLUE profile: read-only)', () => {
  it('clones anonymously and reads/greps, but cannot write, push, merge or authenticate', async () => {
    const b = tool('blue');
    await b.clone();
    await b.checkoutRemote('main');
    expect(b.readFile('src/pricing.ts')).toContain('applyCoupon');
    expect((await b.grep('applyCoupon')).map((h) => h.file)).toContain('src/pricing.ts');
    expect(await b.listFiles()).toEqual(['src/pricing.ts', 'tests/pricing.test.ts']);
    expect(await denied(() => b.writeFile('src/x.ts', 'x'))).toContain('lacks permission');
    await denied(b.clone({ auth: true }));
    await denied(b.push('nexus/run_1'));
    await denied(b.mergePr(1, 'abc'));
    await denied(b.commit('x'));
  });

  it('an agent without repo:read cannot clone', async () => {
    await denied(tool('green').clone());
  });
});

describe('RepoTool hardening (raw git/gh are internal; every write path is guarded)', () => {
  it('does not expose raw git/gh/token access at runtime', () => {
    const r = tool('red') as unknown as Record<string, unknown>;
    for (const k of ['git', 'gh', 'gitOut', 'authArgs', 'secrets', 'o']) expect(r[k]).toBeUndefined();
    const methods = Object.getOwnPropertyNames(RepoTool.prototype);
    expect(methods).not.toContain('git');
    expect(methods).not.toContain('gh');
    expect(JSON.stringify(r)).not.toContain('supersecret');
  });

  it('refuses to push to main through any public method or ref spelling', async () => {
    const r = tool('red');
    await r.clone({ auth: true });
    await r.checkoutBranch('nexus/run_2');
    for (const b of ['main', 'refs/heads/main', 'MAIN', ' main ']) expect(await denied(r.push(b))).toMatch(/protected/);
    for (const b of ['nexus/x:refs/heads/main', 'HEAD:main', '-f', 'a..b', 'nexus/../main', '']) await denied(r.push(b));
    expect(await denied(r.createPr({ title: 't', body: 'b', head: 'main', base: 'nexus/run_2' }))).toMatch(/protected/);
    await denied(r.createPr({ title: 't', body: 'b', head: 'nexus/run_2', base: 'nexus/run_2' }));
    await denied(r.checkoutRemote('main --upload-pack=evil'));
    expect(git(r.dir, 'ls-remote', '--heads', 'origin', 'main')).toBeTruthy(); // main untouched
  });

  it('YELLOW (tests-only) cannot open/update PRs, merge or push outside nexus/*', async () => {
    const y = tool('yellow');
    await denied(y.createPr({ title: 't', body: 'b', head: 'nexus/run_1', base: 'main' }));
    await denied(y.updatePr(1, { title: 'x' }));
    await denied(y.mergePr(1, 'abcdef1'));
    await denied(y.push('feature/x'));
  });

  it('validates PR numbers, SHAs and revision ranges before calling GitHub/git', async () => {
    const r = tool('red');
    await expect(r.mergePr(0, 'abcdef1')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(r.mergePr(1, 'not a sha')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(r.diffNames('--output=/tmp/x')).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('normalizes paths before checking them', () => {
    expect(normalizeRepoPath('./src//pricing.ts')).toEqual({ ok: true, path: 'src/pricing.ts' });
    expect(normalizeRepoPath('src\\pricing.ts')).toEqual({ ok: true, path: 'src/pricing.ts' });
    for (const bad of ['', '  ', '/etc/passwd', 'C:/x.ts', '~/x', '../x', 'src/../../x', 'src/../x.ts', '.git/config', '.GIT/hooks/pre-commit', 'a/.git/x', '.github/workflows/ci.yml', './.github/x'])
      expect(normalizeRepoPath(bad).ok).toBe(false);
    const r = tool('red');
    expect(r.checkWritable('./src/./pricing.ts')).toBe('src/pricing.ts');
    expect(() => r.checkWritable('\\etc\\passwd')).toThrow(/absoluta|outside|Refusing/);
  });
});

describe('redaction', () => {
  it('never leaks tokens or auth headers in messages', () => {
    const msg = redactText('git -c http.extraheader=AUTHORIZATION: basic eC1hY2Nlc3M6Z2hwXzEyMw== push https://user:ghp_123@github.com/x', ['ghp_123']);
    expect(msg).not.toContain('eC1hY2Nlc3M6');
    expect(msg).not.toContain('ghp_123');
  });
});
