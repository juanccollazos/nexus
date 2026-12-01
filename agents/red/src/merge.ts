/** RED — code.merge: redeem the one-time gate token, verify the approved SHA, squash-merge with `sha`. */
import { z } from 'zod';
import { AgentError, permissionDenied, sleep, type HandlerContext, type HandlerResult } from '@nexus/agent-sdk';
import type { MergeOutput } from '@nexus/contracts/skills/maintenance';

export const MergeInputSchema = z.looseObject({
  repo: z.string().min(3),
  prNumber: z.coerce.number().int().positive(),
  headSha: z.string().min(7),
  mergeToken: z.string().nullish(),
});
export type MergeInput = z.infer<typeof MergeInputSchema>;

export async function handleMerge(ctx: HandlerContext): Promise<HandlerResult> {
  const input = ctx.input as MergeInput;
  if (!input.mergeToken) throw permissionDenied('code.merge requires a merge token issued by the merge.authorize gate');

  for (const m of ctx.inbox) {
    if (m.type === 'qa.approval' || m.type === 'merge.authorization')
      ctx.log(`inbox ${m.type} from ${m.from}: ${m.content.summary}`); // never log content.data (may hold the token)
  }

  const repo = ctx.repo(input.repo);
  ctx.progress(`Verificando el PR #${input.prNumber}…`);
  const pr = await repo.getPr(input.prNumber);
  if (pr.merged) {
    // Idempotent retry after a successful merge: do not redeem again.
    ctx.log(`PR #${pr.number} already merged (${pr.merge_commit_sha})`);
    const output: MergeOutput = {
      repo: input.repo,
      prNumber: pr.number,
      merged: true,
      mergeSha: pr.merge_commit_sha ?? '',
      mergedAt: pr.merged_at ?? new Date().toISOString(),
    };
    return { output, summary: `PR #${pr.number} ya estaba integrado en main (${(pr.merge_commit_sha ?? '').slice(0, 8)})` };
  }
  if (pr.head.sha !== input.headSha)
    throw new AgentError('HEAD_MISMATCH', `PR head ${pr.head.sha.slice(0, 8)} ≠ approved SHA ${input.headSha.slice(0, 8)}: refusing to merge`, {
      retryable: false,
    });

  ctx.progress('Canjeando el token de un solo uso del gate…');
  const redeem = await ctx.nexus.redeemMergeToken({ token: input.mergeToken, repo: input.repo, prNumber: input.prNumber, headSha: input.headSha }, ctx.signal);
  if (!redeem?.ok) throw permissionDenied(`Merge token rejected by NEXUS: ${redeem?.reason ?? 'unknown reason'}`);

  ctx.progress(`Integrando PR #${pr.number} en main (squash, sha ${input.headSha.slice(0, 8)})…`);
  let merged: { sha: string; merged: boolean; message: string } | null = null;
  for (let attempt = 1; ; attempt++) {
    try {
      merged = await repo.mergePr(pr.number, input.headSha, `${pr.title} (#${pr.number})`);
      break;
    } catch (e) {
      const status = (e as AgentError).details as { status?: number } | undefined;
      // 405 (status check not yet visible / not mergeable yet) and 409 can be transient right after QA.
      if (attempt < 4 && (status?.status === 405 || status?.status === 409)) {
        ctx.log(`merge attempt ${attempt} failed (${(e as Error).message.slice(0, 200)}); retrying`);
        await sleep(3000 * attempt, ctx.signal);
        continue;
      }
      throw e;
    }
  }
  if (!merged?.merged) throw new AgentError('TOOL_FAILED', `GitHub did not merge PR #${pr.number}: ${merged?.message}`, { retryable: false });
  const output: MergeOutput = { repo: input.repo, prNumber: pr.number, merged: true, mergeSha: merged.sha, mergedAt: new Date().toISOString() };
  return {
    output,
    summary: `PR #${pr.number} integrado en main (${merged.sha.slice(0, 8)})`,
    artifacts: [{ id: `merge-${merged.sha.slice(0, 12)}`, kind: 'commit', name: `Merge PR #${pr.number}`, uri: pr.html_url, sha: merged.sha }],
  };
}
