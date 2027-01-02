import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeAllowPath,
  type RedCheckReceipt,
  type VerificationTaskKind,
} from '@agent-delegate/contracts';
import * as cfg from '../../config/index.js';
import { evaluateRedCheckOutcome } from '../../domain/verification/red-check-policy.js';
import {
  classifyVerificationTask,
  partitionChangedTestFiles,
} from '../../domain/verification/task-verification-policy.js';
import type { RunRedCheckInput } from '../../ports/verification.js';
import { parseNullDelimitedStrings } from './worktree-git-parsers.js';
import { syncWorktreeIncludesSync } from './worktree-snapshot-gc.js';
import type { WorktreeRuntimeContext } from './worktree-types.js';

const hasDir = (p: string) =>
  fs.existsSync(p) && !fs.lstatSync(p).isSymbolicLink() && fs.readdirSync(p).length > 0;

export async function runRedCheckImpl(
  ctx: WorktreeRuntimeContext,
  input: RunRedCheckInput,
): Promise<{ readonly taskKind: VerificationTaskKind; readonly receipt: RedCheckReceipt }> {
  const { testFiles, inlineSkippedFiles, productionFiles } = partitionChangedTestFiles(
    input.changedPaths,
  );
  const { repoPath: rp, baseRef: br, workspaceId: ws } = input;
  const sp = ctx.statePaths;
  const taskKind = classifyVerificationTask({
    title: input.title,
    summary: input.summary,
    changedPaths: input.changedPaths,
    hasCharacterizationBaseline:
      input.hasCharacterizationBaseline ??
      (ws !== undefined && hasDir(cfg.resolveCharacterizationDir(sp, ws))),
    hasHoldoutSuite:
      input.hasHoldoutSuite ?? (ws !== undefined && hasDir(cfg.resolveHoldoutSuitesDir(sp, ws))),
  });
  const base = { taskKind, baseRef: br, testFiles, inlineSkippedFiles };
  const done = (
    status: RedCheckReceipt['status'],
    reason: string,
    exitCode: number | null = null,
    outputTail = '',
  ) => ({ taskKind, receipt: { ...base, status, exitCode, reason, outputTail } });

  if (!testFiles.length) {
    const o = evaluateRedCheckOutcome({
      taskKind,
      exitCode: null,
      outputTail: '',
      testFiles,
      inlineSkippedFiles,
    });
    return done(o.status, o.reason);
  }
  const cmd = input.verifyCommand?.trim() ?? '';
  if (!cmd) return done('not_run', 'No verifyCommand configured for Red Check.');

  const wtDir =
    input.integrationWorktreePath ?? cfg.resolveIntegrationWorktreeDir(sp, input.planId);
  const headRef =
    (await ctx.resolvePlanRefOrHead(rp, wtDir, [
      `refs/delegate/plans/${input.planId}/integration`,
      `refs/heads/${input.headRef}`,
      input.headRef,
    ])) ?? input.headRef;
  fs.mkdirSync(sp.worktreesDir, { recursive: true });
  const tempDir = path.join(sp.worktreesDir, `.tmp-red-${crypto.randomUUID()}`);
  const dstNm = path.join(tempDir, 'node_modules');
  let linkedNm = false;

  try {
    await ctx.execGitOrThrow(
      rp,
      ['worktree', 'add', '--detach', tempDir, br],
      'GIT_COMMAND_FAILED',
      500,
    );
    const baseTree = await ctx.execGitOrThrow(rp, ['ls-tree', '-r', '--name-only', '-z', br]);
    const baseSet = new Set(parseNullDelimitedStrings(baseTree).map(normalizeAllowPath));
    const newModulePaths = productionFiles.filter((p) => !baseSet.has(p));

    const hasLiveWt = fs.existsSync(wtDir) && fs.lstatSync(wtDir).isDirectory();
    for (const rel of testFiles) {
      const dest = path.join(tempDir, rel);
      cfg.assertPathContained(tempDir, dest);
      let copiedFromLive = false;
      if (hasLiveWt) {
        const src = path.join(wtDir, rel);
        cfg.assertPathContained(wtDir, src);
        try {
          const st = fs.lstatSync(src);
          if (st.isFile() && !st.isSymbolicLink()) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
            copiedFromLive = true;
          }
        } catch {
          // Not present in live worktree; fall back to committed headRef below.
        }
      }
      if (!copiedFromLive) {
        if ((await ctx.execGit(rp, ['cat-file', '-e', `${headRef}:${rel}`])).ok) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.writeFileSync(dest, await ctx.execGitBuffer(rp, ['show', `${headRef}:${rel}`]));
        } else {
          fs.rmSync(dest, { force: true });
        }
      }
    }
    syncWorktreeIncludesSync(rp, tempDir, input.worktreeInclude);
    const srcNm = path.join(rp, 'node_modules');
    if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
      fs.symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir');
      linkedNm = true;
    }
    const res = await ctx.runShellCommandCapture({
      command: cmd,
      cwd: tempDir,
      timeoutMs: input.commandTimeoutMs ?? ctx.hookTimeoutMs,
      envOverrides: { ...ctx.getWorktreeSlotEnv(tempDir).env, NODE_TEST_CONTEXT: undefined },
    });
    const out = evaluateRedCheckOutcome({
      taskKind,
      exitCode: res.exitCode,
      outputTail: res.outputTail,
      testFiles,
      inlineSkippedFiles,
      newModulePaths,
    });
    return done(out.status, out.reason, res.exitCode, res.outputTail);
  } finally {
    if (linkedNm)
      try {
        fs.unlinkSync(dstNm);
      } catch {
        try {
          fs.rmdirSync(dstNm);
        } catch {}
      }
    await ctx.execGit(rp, ['worktree', 'remove', '--force', tempDir]).catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
    await ctx.execGit(rp, ['worktree', 'prune']).catch(() => {});
  }
}
