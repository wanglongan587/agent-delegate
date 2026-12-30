import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HoldoutSuiteReceipt } from '@agent-delegate/contracts';
import {
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  resolveHoldoutSandboxDir,
  resolveHoldoutSuitesDir,
} from '../../config/index.js';
import type { RunHoldoutSuiteInput } from '../../ports/verification.js';
import type { WorktreeRuntimeContext } from './worktree-types.js';

function copyRegularTreeNoSymlinks(srcDir: string, dstDir: string): void {
  ensurePrivateDirectory(dstDir);
  for (const entry of fs.readdirSync(srcDir)) {
    const srcPath = path.join(srcDir, entry);
    const dstPath = path.join(dstDir, entry);
    assertPathContained(dstDir, dstPath);
    const lst = fs.lstatSync(srcPath);
    if (lst.isSymbolicLink()) {
      throw new Error(`Symlink rejected in holdout suite: ${entry}`);
    }
    if (lst.isDirectory()) {
      copyRegularTreeNoSymlinks(srcPath, dstPath);
    } else if (lst.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function detectHoldoutCommand(sandboxDir: string): string | null {
  const entries = fs.readdirSync(sandboxDir);
  if (entries.includes('run.mjs')) return 'node run.mjs';
  if (entries.some((e) => /\.test\.(?:mjs|js)$/i.test(e))) return 'node --test';
  if (entries.includes('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(sandboxDir, 'package.json'), 'utf8')) as {
        scripts?: { test?: string };
      };
      if (typeof pkg.scripts?.test === 'string' && pkg.scripts.test.trim().length > 0) {
        return 'npm test';
      }
    } catch {
      return null;
    }
  }
  if (process.platform !== 'win32' && entries.includes('run.sh')) return 'sh run.sh';
  if (process.platform === 'win32' && entries.includes('run.cmd')) return 'run.cmd';
  return null;
}

export async function runHoldoutSuiteImpl(
  ctx: WorktreeRuntimeContext,
  input: RunHoldoutSuiteInput,
): Promise<HoldoutSuiteReceipt> {
  const suiteDir = resolveHoldoutSuitesDir(ctx.statePaths, input.workspaceId);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(suiteDir);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return {
        status: 'not_run',
        suiteDir: null,
        exitCode: null,
        reason: 'No holdout suite configured for workspace.',
        outputTail: '',
      };
    }
    throw err;
  }

  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return {
      status: 'failed',
      suiteDir,
      exitCode: null,
      reason: 'Holdout suite path failed security check (symlink or non-directory).',
      outputTail: '',
    };
  }
  if (fs.readdirSync(suiteDir).length === 0) {
    return {
      status: 'not_run',
      suiteDir,
      exitCode: null,
      reason: 'Holdout suite directory is empty.',
      outputTail: '',
    };
  }

  ensurePrivateDirectory(ctx.statePaths.holdoutSandboxesDir);
  const sandboxId = `hs_${crypto.randomUUID().replace(/-/g, '')}`;
  const sandboxDir = resolveHoldoutSandboxDir(ctx.statePaths, sandboxId);

  try {
    try {
      copyRegularTreeNoSymlinks(suiteDir, sandboxDir);
    } catch (err) {
      return {
        status: 'failed',
        suiteDir,
        exitCode: null,
        reason: err instanceof Error ? err.message : String(err),
        outputTail: '',
      };
    }

    const command = detectHoldoutCommand(sandboxDir);
    if (command === null) {
      return {
        status: 'not_run',
        suiteDir,
        exitCode: null,
        reason: 'No runnable holdout entrypoint (run.mjs, *.test.mjs, or package.json test) found.',
        outputTail: '',
      };
    }

    const slotEnv = ctx.getWorktreeSlotEnv(sandboxDir);
    const targetNodeModules = path.join(input.integrationWorktreePath, 'node_modules');
    const res = await ctx.runShellCommandCapture({
      command,
      cwd: sandboxDir,
      timeoutMs: input.commandTimeoutMs ?? ctx.hookTimeoutMs,
      envOverrides: {
        ...slotEnv.env,
        NODE_TEST_CONTEXT: undefined,
        AD_TARGET_DIR: input.integrationWorktreePath,
        AD_INTEGRATION_WORKTREE: input.integrationWorktreePath,
        ...(fs.existsSync(targetNodeModules) ? { NODE_PATH: targetNodeModules } : {}),
      },
    });

    return {
      status: res.exitCode === 0 ? 'passed' : 'failed',
      suiteDir,
      exitCode: res.exitCode,
      reason:
        res.exitCode === 0
          ? 'Holdout suite passed.'
          : `Holdout suite failed with exitCode=${String(res.exitCode)}.`,
      outputTail: res.outputTail,
    };
  } finally {
    fs.rmSync(sandboxDir, { recursive: true, force: true });
  }
}
