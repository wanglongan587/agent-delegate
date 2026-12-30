import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeAllowPath,
  type RedCheckReceipt,
  type VerificationTaskKind,
} from '@agent-delegate/contracts';
import {
  assertPathContained,
  getErrnoCode,
  resolveCharacterizationDir,
  resolveHoldoutSuitesDir,
  resolveIntegrationWorktreeDir,
} from '../../config/index.js';
import { evaluateRedCheckOutcome } from '../../domain/verification/red-check-policy.js';
import {
  classifyVerificationTask,
  partitionChangedTestFiles,
} from '../../domain/verification/task-verification-policy.js';
import type { RunRedCheckInput } from '../../ports/verification.js';
import { parseNullDelimitedStrings } from './worktree-git-parsers.js';
import { syncWorktreeIncludesSync } from './worktree-snapshot-gc.js';
import type { WorktreeRuntimeContext } from './worktree-types.js';

function hasNonEmptyDirectory(dirPath: string): boolean {
  try {
    const lst = fs.lstatSync(dirPath);
    return !lst.isSymbolicLink() && lst.isDirectory() && fs.readdirSync(dirPath).length > 0;
  } catch {
    return false;
  }
}

export async function runRedCheckImpl(
  ctx: WorktreeRuntimeContext,
  input: RunRedCheckInput,
): Promise<{ readonly taskKind: VerificationTaskKind; readonly receipt: RedCheckReceipt }> {
  const { testFiles, inlineSkippedFiles, productionFiles } = partitionChangedTestFiles(
    input.changedPaths,
  );
  const hasCharacterizationBaseline =
    input.hasCharacterizationBaseline ??
    (input.workspaceId !== undefined
      ? hasNonEmptyDirectory(resolveCharacterizationDir(ctx.statePaths, input.workspaceId))
      : false);
  const hasHoldoutSuite =
    input.hasHoldoutSuite ??
    (input.workspaceId !== undefined
      ? hasNonEmptyDirectory(resolveHoldoutSuitesDir(ctx.statePaths, input.workspaceId))
      : false);

  const taskKind = classifyVerificationTask({
    title: input.title,
    summary: input.summary,
    changedPaths: input.changedPaths,
    hasCharacterizationBaseline,
    hasHoldoutSuite,
  });

  if (testFiles.length === 0) {
    const outcome = evaluateRedCheckOutcome({
      taskKind,
      exitCode: null,
      outputTail: '',
      testFiles,
      inlineSkippedFiles,
    });
    return {
      taskKind,
      receipt: {
        status: outcome.status,
        taskKind,
        baseRef: input.baseRef,
        testFiles: [...testFiles],
        inlineSkippedFiles: [...inlineSkippedFiles],
        exitCode: null,
        reason: outcome.reason,
        outputTail: '',
      },
    };
  }

  const verifyCmd = input.verifyCommand?.trim() ?? '';
  if (verifyCmd.length === 0) {
    return {
      taskKind,
      receipt: {
        status: 'not_run',
        taskKind,
        baseRef: input.baseRef,
        testFiles: [...testFiles],
        inlineSkippedFiles: [...inlineSkippedFiles],
        exitCode: null,
        reason: 'No verifyCommand configured for Red Check.',
        outputTail: '',
      },
    };
  }

  const preferredHeadWorktree =
    input.integrationWorktreePath ?? resolveIntegrationWorktreeDir(ctx.statePaths, input.planId);
  const resolvedHeadRef =
    (await ctx.resolvePlanRefOrHead(input.repoPath, preferredHeadWorktree, [
      `refs/delegate/plans/${input.planId}/integration`,
      `refs/heads/${input.headRef}`,
      input.headRef,
    ])) ?? input.headRef;

  fs.mkdirSync(ctx.statePaths.worktreesDir, { recursive: true });
  const tempDir = path.join(ctx.statePaths.worktreesDir, `.tmp-red-${crypto.randomUUID()}`);
  const dstNodeModules = path.join(tempDir, 'node_modules');
  let linkedNodeModules = false;

  try {
    await ctx.execGitOrThrow(
      input.repoPath,
      ['worktree', 'add', '--detach', tempDir, input.baseRef],
      'GIT_COMMAND_FAILED',
      500,
    );

    const baseTreeOut = await ctx.execGitOrThrow(input.repoPath, [
      'ls-tree',
      '-r',
      '--name-only',
      '-z',
      input.baseRef,
    ]);
    const baseFileSet = new Set(parseNullDelimitedStrings(baseTreeOut).map(normalizeAllowPath));
    const newModulePaths = productionFiles.filter((p) => !baseFileSet.has(p));

    for (const relTest of testFiles) {
      const dest = path.join(tempDir, relTest);
      assertPathContained(tempDir, dest);
      const existsInHead = await ctx.execGit(input.repoPath, [
        'cat-file',
        '-e',
        `${resolvedHeadRef}:${relTest}`,
      ]);
      if (existsInHead.ok) {
        const content = await ctx.execGitBuffer(input.repoPath, [
          'show',
          `${resolvedHeadRef}:${relTest}`,
        ]);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, content);
      } else {
        fs.rmSync(dest, { force: true });
      }
    }

    syncWorktreeIncludesSync(input.repoPath, tempDir, input.worktreeInclude);

    const srcNodeModules = path.join(input.repoPath, 'node_modules');
    if (fs.existsSync(srcNodeModules) && !fs.existsSync(dstNodeModules)) {
      fs.symlinkSync(
        srcNodeModules,
        dstNodeModules,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      linkedNodeModules = true;
    }

    const slotEnv = ctx.getWorktreeSlotEnv(tempDir);
    const cmdRes = await ctx.runShellCommandCapture({
      command: verifyCmd,
      cwd: tempDir,
      timeoutMs: input.commandTimeoutMs ?? ctx.hookTimeoutMs,
      envOverrides: { ...slotEnv.env, NODE_TEST_CONTEXT: undefined },
    });
    const outcome = evaluateRedCheckOutcome({
      taskKind,
      exitCode: cmdRes.exitCode,
      outputTail: cmdRes.outputTail,
      testFiles,
      inlineSkippedFiles,
      newModulePaths,
    });

    return {
      taskKind,
      receipt: {
        status: outcome.status,
        taskKind,
        baseRef: input.baseRef,
        testFiles: [...testFiles],
        inlineSkippedFiles: [...inlineSkippedFiles],
        exitCode: cmdRes.exitCode,
        reason: outcome.reason,
        outputTail: cmdRes.outputTail,
      },
    };
  } finally {
    if (linkedNodeModules) {
      try {
        fs.rmSync(dstNodeModules, { force: true });
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') {
          try {
            fs.rmdirSync(dstNodeModules);
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    }
    await ctx.execGit(input.repoPath, ['worktree', 'remove', '--force', tempDir]).catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
    await ctx.execGit(input.repoPath, ['worktree', 'prune']).catch(() => {});
  }
}
