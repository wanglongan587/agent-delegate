import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { assertExistingDirectory, validateSafeEntityId } from './worktree-git-parsers.js';
import { FALLBACK_GIT_IDENTITY_ARGS, type WorktreeRuntimeContext } from './worktree-types.js';

export async function buildDeliveryCommitWithSkippedHunksImpl(
  ctx: WorktreeRuntimeContext,
  input: {
    readonly planId: string;
    readonly repoPath: string;
    readonly integrationHeadSha: string;
    readonly patchText: string;
    readonly commitMessage?: string;
  },
): Promise<{ deliveryHeadSha: string }> {
  const validPlanId = validateSafeEntityId(input.planId, 'planId');
  const validRepoDir = assertExistingDirectory(input.repoPath, 'NOT_GIT_BOUND', 'Repository path');
  const topLevel = path.resolve(
    (await ctx.execGitOrThrow(validRepoDir, ['rev-parse', '--show-toplevel'])).trim(),
  );
  fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
  const tmpDir = path.join(
    ctx.statePaths.worktreesDir,
    `.tmp-delivery-${validPlanId}-${crypto.randomUUID()}`,
  );
  const patchFile = path.join(
    ctx.statePaths.worktreesDir,
    `.tmp-delivery-patch-${crypto.randomUUID()}.patch`,
  );
  await ctx.execGitOrThrow(topLevel, [
    'worktree',
    'add',
    '--detach',
    tmpDir,
    input.integrationHeadSha,
  ]);
  try {
    fs.writeFileSync(patchFile, input.patchText, 'utf8');
    const applyRes = await ctx.execGit(tmpDir, [
      'apply',
      '--reverse',
      '--whitespace=nowarn',
      patchFile,
    ]);
    if (!applyRes.ok) {
      throw new WorktreeManagerError(
        409,
        'HUNK_SKIP_APPLY_FAILED',
        `Failed to reverse-apply rejected hunks: ${applyRes.stderr.trim() || applyRes.stdout.trim()}`,
        { planId: validPlanId, stderr: applyRes.stderr.trim() },
      );
    }
    await ctx.execGitOrThrow(tmpDir, [...FALLBACK_GIT_IDENTITY_ARGS, 'add', '-A']);
    const msg = input.commitMessage ?? `delivery(plan): skip rejected hunks for ${validPlanId}`;
    await ctx.execGitOrThrow(tmpDir, [
      ...FALLBACK_GIT_IDENTITY_ARGS,
      'commit',
      '--no-verify',
      '-m',
      msg,
    ]);
    const sha = (await ctx.execGitOrThrow(tmpDir, ['rev-parse', '--verify', 'HEAD'])).trim();
    return { deliveryHeadSha: sha };
  } finally {
    await ctx.execGit(topLevel, ['worktree', 'remove', '--force', tmpDir]);
    try {
      fs.rmSync(patchFile, { force: true });
    } catch {
      // best-effort
    }
  }
}
