/**
 * Policy gates. `merge.authorize`: allowed iff an `approved` Approval exists for the ROOT run whose approver
 * currently holds the required permission and whose subject matches repo + prNumber + headSha exactly.
 * Then a one-time token (32 random bytes hex) is issued; only its sha256 is stored.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { newId, type Approval, type CreateApprovalRequest, type RedeemMergeTokenResponse } from '@nexus/contracts';
import type { Db } from '../db.ts';
import type { EventStore } from '../events.ts';
import type { Registry } from '../registry/registry.ts';
import { HttpError, parseJson, sha256 } from '../util.ts';

export interface GateContext {
  rootRunId: string;
  runId: string;
  /** Display node id. */
  nodeId: string;
}
export type GateResult = { allowed: true; output: Record<string, unknown>; reason: string } | { allowed: false; reason: string };
export type Gate = (input: Record<string, unknown>, ctx: GateContext) => Promise<GateResult>;

/** What the workflow builder catalog tells the Arquitecto about a gate (Spanish). */
export interface GateMeta {
  description: string;
  input?: string;
}

export class GateRegistry {
  private map = new Map<string, Gate>();
  private metas = new Map<string, GateMeta>();
  register(id: string, gate: Gate, meta?: GateMeta): this {
    this.map.set(id, gate);
    if (meta) this.metas.set(id, meta);
    return this;
  }
  get(id: string) {
    return this.map.get(id);
  }
  describe(id: string): GateMeta | null {
    return this.metas.get(id) ?? null;
  }
  list() {
    return [...this.map.keys()].sort();
  }
}

const SubjectSchema = z.object({
  kind: z.literal('pull_request').default('pull_request'),
  repo: z.string().min(3),
  prNumber: z.coerce.number().int().positive(),
  headSha: z.string().min(7),
});

export const CreateApprovalSchema = z.object({
  runId: z.string().min(1),
  nodeId: z.string().optional(),
  decision: z.enum(['approved', 'rejected']),
  subject: SubjectSchema,
  evidence: z.record(z.string(), z.unknown()).default({}),
});

export const RedeemSchema = z.object({
  token: z.string().min(16),
  repo: z.string(),
  prNumber: z.coerce.number().int(),
  headSha: z.string(),
});

const MergeInputSchema = z.object({
  repo: z.string().nullish(),
  prNumber: z.coerce.number().nullish(),
  headSha: z.string().nullish(),
  requiredPermission: z.string().nullish(),
  grantToSkill: z.string().nullish(),
});

export class ApprovalService {
  constructor(
    private db: Db,
    private events: EventStore,
    private rootOf: (runId: string) => string | null,
  ) {}

  create(approver: string, req: CreateApprovalRequest): Approval {
    const parsed = CreateApprovalSchema.safeParse(req);
    if (!parsed.success) throw new HttpError(400, 'VALIDATION', 'Invalid approval', parsed.error.issues);
    const root = this.rootOf(parsed.data.runId);
    if (!root) throw new HttpError(404, 'NOT_FOUND', `Run ${parsed.data.runId} not found`);
    const approval: Approval = {
      id: newId('apr'),
      runId: root,
      nodeId: parsed.data.nodeId ?? null,
      approver,
      decision: parsed.data.decision,
      subject: { kind: 'pull_request', repo: parsed.data.subject.repo, prNumber: parsed.data.subject.prNumber, headSha: parsed.data.subject.headSha },
      evidence: parsed.data.evidence,
      createdAt: new Date().toISOString(),
    };
    this.db
      .prepare('INSERT INTO approvals(id, root_run_id, approval, created_at) VALUES (?,?,?,?)')
      .run(approval.id, root, JSON.stringify(approval), approval.createdAt);
    this.events.emit('approval.created', root, { approval });
    return approval;
  }

  list(rootRunId?: string | null): Approval[] {
    const rows = (
      rootRunId
        ? this.db.prepare('SELECT approval FROM approvals WHERE root_run_id = ? ORDER BY created_at ASC').all(rootRunId)
        : this.db.prepare('SELECT approval FROM approvals ORDER BY created_at DESC LIMIT 500').all()
    ) as Array<{ approval: string }>;
    return rows.map((r) => parseJson<Approval>(r.approval, null as never));
  }
}

export class MergeGate {
  constructor(
    private db: Db,
    private events: EventStore,
    private registry: Registry,
    private approvals: ApprovalService,
  ) {}

  private gateConfig() {
    const g = this.registry.policies.gates['merge.authorize'] ?? {};
    return {
      requiredPermission: typeof g.requiredPermission === 'string' ? g.requiredPermission : undefined,
      tokenTtlSec: typeof g.tokenTtlSec === 'number' ? g.tokenTtlSec : 900,
    };
  }

  authorize: Gate = async (rawInput, ctx) => {
    const parsed = MergeInputSchema.safeParse(rawInput);
    if (!parsed.success) return { allowed: false, reason: 'Entrada inválida para merge.authorize' };
    const input = parsed.data;
    if (!input.repo || !input.prNumber || !input.headSha) {
      return { allowed: false, reason: 'Faltan repo, prNumber o headSha para autorizar el merge' };
    }
    const cfg = this.gateConfig();
    // Admin policy wins over the workflow input: a workflow can never weaken the gate.
    const required = cfg.requiredPermission ?? input.requiredPermission ?? 'qa:approve';
    const matching = this.approvals
      .list(ctx.rootRunId)
      .filter(
        (a) =>
          a.subject.repo === input.repo && a.subject.prNumber === Number(input.prNumber) && a.subject.headSha === input.headSha,
      )
      .filter((a) => this.registry.hasPermission(a.approver, required));
    const latest = matching.at(-1);
    if (!latest) {
      return {
        allowed: false,
        reason: `Sin aprobación (${required}) para ${input.repo}#${input.prNumber} @ ${input.headSha.slice(0, 7)}`,
      };
    }
    if (latest.decision !== 'approved') {
      return { allowed: false, reason: `La última decisión de ${latest.approver} para este SHA es "${latest.decision}"` };
    }
    const grantee = input.grantToSkill ? this.registry.anyProviderOf(input.grantToSkill) : null;
    if (input.grantToSkill && !grantee) {
      return { allowed: false, reason: `Sin agente disponible para ${input.grantToSkill}` };
    }
    const token = randomBytes(32).toString('hex');
    const now = Date.now();
    const expiresAt = new Date(now + cfg.tokenTtlSec * 1000).toISOString();
    const grantedTo = grantee?.id ?? latest.approver;
    this.db
      .prepare(
        `INSERT INTO merge_tokens(token_hash, root_run_id, approval_id, granted_to, repo, pr_number, head_sha, expires_at, used, created_at)
         VALUES (?,?,?,?,?,?,?,?,0,?)`,
      )
      .run(sha256(token), ctx.rootRunId, latest.id, grantedTo, input.repo, Number(input.prNumber), input.headSha, expiresAt, new Date(now).toISOString());
    return {
      allowed: true,
      reason: `Aprobado por ${latest.approver} (${latest.id}) para ${input.headSha.slice(0, 7)}; token de un solo uso para ${grantedTo}`,
      output: { allowed: true, approvalId: latest.id, token, expiresAt, grantedTo },
    };
  };

  /** Validates hash, binding, grantee, expiry and single use. Marks the token used atomically. */
  redeem(callerId: string, body: unknown): RedeemMergeTokenResponse {
    const parsed = RedeemSchema.safeParse(body);
    if (!parsed.success) return { ok: false, reason: 'INVALID_REQUEST' };
    const { token, repo, prNumber, headSha } = parsed.data;
    const row = this.db.prepare('SELECT * FROM merge_tokens WHERE token_hash = ?').get(sha256(token)) as
      | { token_hash: string; granted_to: string; repo: string; pr_number: number; head_sha: string; expires_at: string; used: number; root_run_id: string }
      | undefined;
    const fail = (reason: string): RedeemMergeTokenResponse => {
      this.events.emit('log', row?.root_run_id ?? null, { level: 'warn', source: 'gate', message: `Merge token redeem rejected for ${callerId}: ${reason}` });
      return { ok: false, reason };
    };
    if (!row) return fail('INVALID_TOKEN');
    if (row.granted_to !== callerId) return fail('WRONG_AGENT');
    if (row.repo !== repo || Number(row.pr_number) !== prNumber || row.head_sha !== headSha) return fail('BINDING_MISMATCH');
    if (Date.parse(row.expires_at) <= Date.now()) return fail('EXPIRED');
    if (row.used) return fail('ALREADY_USED');
    const r = this.db
      .prepare('UPDATE merge_tokens SET used = 1, used_at = ? WHERE token_hash = ? AND used = 0')
      .run(new Date().toISOString(), row.token_hash);
    if (Number(r.changes) !== 1) return fail('ALREADY_USED');
    this.events.emit('log', row.root_run_id, {
      level: 'info',
      source: 'gate',
      message: `Merge token redeemed by ${callerId} for ${repo}#${prNumber} @ ${headSha.slice(0, 7)}`,
    });
    return { ok: true };
  }
}
