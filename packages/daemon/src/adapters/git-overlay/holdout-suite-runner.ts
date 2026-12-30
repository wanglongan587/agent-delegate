import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HoldoutSuiteReceipt } from '@agent-delegate/contracts';
import * as cfg from '../../config/index.js';
import type { RunHoldoutSuiteInput } from '../../ports/verification.js';
import type { WorktreeRuntimeContext } from './worktree-types.js';

function copyRegularTree(srcDir: string, dstDir: string): void {
  cfg.ensurePrivateDirectory(dstDir);
  for (const entry of fs.readdirSync(srcDir)) {
    const src = path.join(srcDir, entry);
    const dst = path.join(dstDir, entry);
    cfg.assertPathContained(dstDir, dst);
    const lst = fs.lstatSync(src);
    if (lst.isSymbolicLink()) throw new Error(`Symlink rejected in holdout suite: ${entry}`);
    if (lst.isDirectory()) copyRegularTree(src, dst);
    else if (lst.isFile()) fs.copyFileSync(src, dst);
  }
}

function detectCommand(dir: string): string | null {
  const es = fs.readdirSync(dir);
  if (es.includes('run.mjs')) return 'node run.mjs';
  if (es.some((e) => /\.test\.(?:mjs|js)$/i.test(e))) return 'node --test';
  if (es.includes('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        scripts?: { test?: string };
      };
      if (pkg.scripts?.test?.trim()) return 'npm test';
    } catch {
      return null;
    }
  }
  if (process.platform !== 'win32' && es.includes('run.sh')) return 'sh run.sh';
  return process.platform === 'win32' && es.includes('run.cmd') ? 'run.cmd' : null;
}

export async function runHoldoutSuiteImpl(
  ctx: WorktreeRuntimeContext,
  input: RunHoldoutSuiteInput,
): Promise<HoldoutSuiteReceipt> {
  const suiteDir = cfg.resolveHoldoutSuitesDir(ctx.statePaths, input.workspaceId);
  const mk = (
    status: HoldoutSuiteReceipt['status'],
    reason: string,
    extra: Partial<HoldoutSuiteReceipt> = {},
  ): HoldoutSuiteReceipt => ({
    status,
    suiteDir,
    exitCode: null,
    reason,
    outputTail: '',
    ...extra,
  });

  try {
    const lst = fs.lstatSync(suiteDir);
    if (lst.isSymbolicLink() || !lst.isDirectory())
      return mk('failed', 'Holdout security check failed.');
  } catch (e) {
    if (cfg.getErrnoCode(e) === 'ENOENT')
      return mk('not_run', 'No holdout suite configured.', { suiteDir: null });
    throw e;
  }
  if (fs.readdirSync(suiteDir).length === 0) return mk('not_run', 'Holdout suite is empty.');

  cfg.ensurePrivateDirectory(ctx.statePaths.holdoutSandboxesDir);
  const sb = cfg.resolveHoldoutSandboxDir(
    ctx.statePaths,
    `hs_${crypto.randomUUID().replace(/-/g, '')}`,
  );
  try {
    try {
      copyRegularTree(suiteDir, sb);
    } catch (e) {
      return mk('failed', e instanceof Error ? e.message : String(e));
    }
    const command = detectCommand(sb);
    if (!command) return mk('not_run', 'No runnable holdout entrypoint found.');
    const wt = input.integrationWorktreePath;
    const nm = path.join(wt, 'node_modules');
    const res = await ctx.runShellCommandCapture({
      command,
      cwd: sb,
      timeoutMs: input.commandTimeoutMs ?? ctx.hookTimeoutMs,
      envOverrides: {
        ...ctx.getWorktreeSlotEnv(sb).env,
        NODE_TEST_CONTEXT: undefined,
        AD_TARGET_DIR: wt,
        AD_INTEGRATION_WORKTREE: wt,
        ...(fs.existsSync(nm) ? { NODE_PATH: nm } : {}),
      },
    });
    const ok = res.exitCode === 0;
    const msg = ok ? 'Holdout suite passed.' : `Holdout exit=${res.exitCode}`;
    return mk(ok ? 'passed' : 'failed', msg, {
      exitCode: res.exitCode,
      outputTail: res.outputTail,
    });
  } finally {
    fs.rmSync(sb, { recursive: true, force: true });
  }
}
