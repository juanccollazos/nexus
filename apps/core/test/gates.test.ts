import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { sha256 } from '../src/util.ts';
import { FakeAgent } from './helpers/fake-agent.ts';
import { MASTER, startNexus, yaml, type TestNexus } from './helpers/nexus.ts';

let t: TestNexus;
let yellow: FakeAgent;
let red: FakeAgent;
let runA: string;
let runB: string;
const REPO = 'juanccollazos/nexus-demo-shop';
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const subject = (headSha = SHA, prNumber = 12) => ({ kind: 'pull_request', repo: REPO, prNumber, headSha });
const gateInput = (headSha = SHA) => ({ repo: REPO, prNumber: 12, headSha, requiredPermission: 'qa:approve', grantToSkill: 'code.merge' });
const authorize = (runId: string, headSha = SHA) =>
  t.nx.mergeGate.authorize(gateInput(headSha), { rootRunId: runId, runId, nodeId: 'release/authorize' });
const redeem = (agent: FakeAgent, body: Record<string, unknown>) => agent.call(t.url, 'POST', '/api/gates/merge/redeem', body);
const approve = (agent: FakeAgent, runId: string, decision: 'approved' | 'rejected', headSha = SHA) =>
  agent.call(t.url, 'POST', '/api/approvals', { runId, decision, subject: subject(headSha), evidence: { tests: 12 } });

beforeAll(async () => {
  t = await startNexus();
  yellow = await new FakeAgent({ id: 'yellow', masterSecret: MASTER, handlers: {} }).start();
  red = await new FakeAgent({ id: 'red', masterSecret: MASTER, handlers: {} }).start();
  await yellow.register(t.url);
  await red.register(t.url);
  const cw = t.nx.workflows.registerYaml(
    yaml(`
id: gate-root
version: 1
name: root
nodes:
  - { id: c, kind: condition, name: c, condition: "true" }
`),
    'test',
  );
  runA = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} }).id;
  runB = t.nx.engine.startRun({ workflowId: cw.def.id, inputs: {} }).id;
  await t.waitRun(runA);
  await t.waitRun(runB);
});
afterAll(async () => {
  await t.close();
  await yellow.stop();
  await red.stop();
});

describe('merge.authorize gate + redeem', () => {
  it('denies without an approval, for another SHA, or for another run', async () => {
    expect(await authorize(runA)).toMatchObject({ allowed: false, reason: expect.stringMatching(/Sin aprobación/) });
    expect((await approve(yellow, runA, 'approved', 'ffffffffffffffff')).status).toBe(201);
    expect((await approve(yellow, runB, 'approved')).status).toBe(201);
    expect((await authorize(runA)).allowed).toBe(false);
  });

  it('only agents with qa:approve can record approvals; approvers must hold the permission', async () => {
    const r = await approve(red, runA, 'approved');
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('FORBIDDEN');
    // an approval recorded for an approver without qa:approve does not authorize
    t.nx.approvals.create('blue', { runId: runA, decision: 'approved', subject: subject() as never });
    expect((await authorize(runA)).allowed).toBe(false);
  });

  it('issues a one-time token bound to repo/PR/SHA and redeems it once', async () => {
    const a = await approve(yellow, runA, 'approved');
    expect(a.status).toBe(201);
    expect(a.body).toMatchObject({ runId: runA, approver: 'yellow', decision: 'approved', subject: { headSha: SHA, prNumber: 12 } });
    const res = await authorize(runA);
    expect(res.allowed).toBe(true);
    if (!res.allowed) return;
    const out = res.output as { token: string; grantedTo: string; approvalId: string; expiresAt: string };
    expect(out.token).toMatch(/^[0-9a-f]{64}$/);
    expect(out.grantedTo).toBe('red');
    expect(out.approvalId).toBe(a.body.id);
    const ttl = Date.parse(out.expiresAt) - Date.now();
    expect(ttl).toBeGreaterThan(890_000);
    expect(ttl).toBeLessThanOrEqual(900_000);

    // only the sha256 is stored
    const rows = t.nx.db.prepare('SELECT * FROM merge_tokens').all() as Array<Record<string, unknown>>;
    expect(JSON.stringify(rows)).not.toContain(out.token);
    expect(rows.some((r) => r.token_hash === sha256(out.token))).toBe(true);

    const body = { token: out.token, repo: REPO, prNumber: 12, headSha: SHA };
    const asYellow = await redeem(yellow, body);
    expect(asYellow.status).toBe(403);
    expect(asYellow.body.message).toMatch(/repo:merge/);
    const wrongSha = await redeem(red, { ...body, headSha: 'deadbeefdeadbeef' });
    expect(wrongSha).toMatchObject({ status: 403, body: { ok: false, reason: 'BINDING_MISMATCH' } });
    const wrongPr = await redeem(red, { ...body, prNumber: 13 });
    expect(wrongPr.body.reason).toBe('BINDING_MISMATCH');
    const ok = await redeem(red, body);
    expect(ok).toMatchObject({ status: 200, body: { ok: true } });
    const again = await redeem(red, body);
    expect(again).toMatchObject({ status: 403, body: { ok: false, reason: 'ALREADY_USED' } });
    const bogus = await redeem(red, { ...body, token: 'f'.repeat(64) });
    expect(bogus.body.reason).toBe('INVALID_TOKEN');
  });

  it('rejects expired tokens and tokens granted to another agent', async () => {
    const res = await authorize(runA);
    expect(res.allowed).toBe(true);
    if (!res.allowed) return;
    const token = (res.output as { token: string }).token;
    const body = { token, repo: REPO, prNumber: 12, headSha: SHA };
    t.nx.db.prepare('UPDATE merge_tokens SET granted_to = ? WHERE token_hash = ?').run('blue', sha256(token));
    expect((await redeem(red, body)).body.reason).toBe('WRONG_AGENT');
    t.nx.db.prepare('UPDATE merge_tokens SET granted_to = ?, expires_at = ? WHERE token_hash = ?').run('red', new Date(Date.now() - 1000).toISOString(), sha256(token));
    expect((await redeem(red, body)).body.reason).toBe('EXPIRED');
  });

  it('a later rejection for the same SHA revokes the authorization', async () => {
    expect((await approve(yellow, runA, 'rejected')).status).toBe(201);
    const res = await authorize(runA);
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.reason).toMatch(/rejected/);
    expect(t.nx.approvals.list(runA).length).toBeGreaterThanOrEqual(3);
  });
});
