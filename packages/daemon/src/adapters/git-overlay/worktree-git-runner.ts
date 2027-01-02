import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { normalizeAllowPath } from '@agent-delegate/contracts';
import { buildScrubbedEnv, getErrnoCode } from '../../config/index.js';
import {
  type SilentGitInitInput,
  type SilentGitInitResult,
  WorktreeManagerError,
  type WorktreeManagerErrorCode,
} from '../../ports/workspace-vcs.js';
import { stopWin32ProcessTree } from '../../config/process-tree-stopper.js';
import { resolveSpawnTarget } from '../../config/win32-spawn.js';
import {
  appendBoundedOutput,
  assertExistingDirectory,
  formatTailOutput,
  parseNullDelimitedStrings,
  parsePorcelainStatusZ,
  validateGitBranchName,
} from './worktree-git-parsers.js';
import {
  DEFAULT_WORKTREE_MAX_SLOTS,
  type PrCommandInvocation,
  type PrCommandResult,
  type RepoStateInspection,
} from '../../ports/worktree.js';
import type { WorktreeSlotEnv } from '../../ports/worktree-isolation.js';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_HOOK_TIMEOUT_MS,
  DEFAULT_MAX_DIFF_BYTES,
  FALLBACK_GIT_IDENTITY_ARGS,
  GIT_MAX_BUFFER_BYTES,
  type GitExecResult,
  type WorktreeManagerOptions,
  type WorktreeRuntimeContext,
} from './worktree-types.js';

const execFileAsync = promisify(execFile);

export async function runSilentGitInit(input: SilentGitInitInput): Promise<SilentGitInitResult> {
  const validDir = assertExistingDirectory(input.dirPath, 'INVALID_PATH', 'Directory path');
  const defaultBranch = validateGitBranchName(
    input.defaultBranch ?? 'main',
    'defaultBranch',
    'INVALID_TARGET_BRANCH',
  );
  const initialCommitMessage = input.initialCommitMessage?.trim().length
    ? input.initialCommitMessage.trim()
    : 'chore: initialize git repository for isolated worktrees';

  try {
    await execFileAsync('git', ['--version'], {
      cwd: validDir,
      env: buildScrubbedEnv(),
      encoding: 'utf8',
      timeout: DEFAULT_COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
  } catch (err) {
    const errno = getErrnoCode(err);
    if (errno === 'ENOENT') {
      throw new WorktreeManagerError(
        503,
        'GIT_NOT_INSTALLED',
        'Git binary is not installed or not found on PATH.',
        { dirPath: validDir },
        { cause: err },
      );
    }
    throw new WorktreeManagerError(
      503,
      'GIT_NOT_INSTALLED',
      `Failed to invoke git binary: ${err instanceof Error ? err.message : String(err)}`,
      { dirPath: validDir },
      { cause: err },
    );
  }

  let alreadyInsideGit: boolean;
  try {
    const inside = await execFileAsync(
      'git',
      ['--no-optional-locks', 'rev-parse', '--is-inside-work-tree'],
      {
        cwd: validDir,
        env: buildScrubbedEnv(),
        encoding: 'utf8',
        timeout: DEFAULT_COMMAND_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
    );
    alreadyInsideGit = inside.stdout.trim() === 'true';
  } catch {
    alreadyInsideGit = false;
  }
  if (alreadyInsideGit) {
    throw new WorktreeManagerError(
      409,
      'ALREADY_GIT_REPO',
      `Directory is already inside a Git repository: ${validDir}`,
      { dirPath: validDir },
    );
  }

  const runGitInit = async (args: readonly string[]): Promise<string> => {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
        {
          cwd: validDir,
          env: buildScrubbedEnv(),
          encoding: 'utf8',
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          timeout: DEFAULT_COMMAND_TIMEOUT_MS,
          killSignal: 'SIGKILL',
        },
      );
      return stdout;
    } catch (err) {
      const execErr = err as { stderr?: unknown };
      throw new WorktreeManagerError(
        500,
        'GIT_COMMAND_FAILED',
        `git ${args.join(' ')} failed: ${typeof execErr.stderr === 'string' ? execErr.stderr.trim() : String(err)}`,
        { cwd: validDir, args },
        { cause: err },
      );
    }
  };

  try {
    await runGitInit(['init', '-b', defaultBranch]);
  } catch {
    await runGitInit(['init']);
    await runGitInit(['symbolic-ref', 'HEAD', `refs/heads/${defaultBranch}`]);
  }

  await runGitInit(['add', '-A']);
  await runGitInit([
    ...FALLBACK_GIT_IDENTITY_ARGS,
    'commit',
    '--no-verify',
    '--allow-empty',
    '-m',
    initialCommitMessage,
  ]);
  const initialCommit = (await runGitInit(['rev-parse', '--verify', 'HEAD'])).trim();
  const gitTopLevel = path.resolve((await runGitInit(['rev-parse', '--show-toplevel'])).trim());

  return {
    gitTopLevel,
    defaultBranch,
    initialCommit,
  };
}

export function createWorktreeRuntimeContext(
  options: WorktreeManagerOptions,
): WorktreeRuntimeContext {
  const statePaths = options.statePaths;
  const now = options.now ?? (() => new Date().toISOString());
  const hookTimeoutMs = options.hookTimeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  const commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const maxDiffBytes = options.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const defaultPrRunner = options.prCommandRunner;
  const stopWin32ProcessTreeFn = options.stopWin32ProcessTreeFn ?? stopWin32ProcessTree;
  const maxCompileConcurrency =
    typeof options.maxCompileConcurrencyPerWorkspace === 'number' &&
    Number.isSafeInteger(options.maxCompileConcurrencyPerWorkspace) &&
    options.maxCompileConcurrencyPerWorkspace >= 1
      ? options.maxCompileConcurrencyPerWorkspace
      : 1;
  const planLocks = new Map<string, Promise<void>>();
  const slotByPath = new Map<string, { readonly slot: number; readonly rawPath: string }>();
  const compileSemaphores = new Map<
    string,
    { active: number; readonly waiters: Array<() => void> }
  >();

  const normalizeSlotKey = (worktreePath: string): string => {
    const resolved = path.resolve(worktreePath);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };

  const hashSlotIndex = (key: string): number => {
    let h = 0x811c9dc5;
    for (let i = 0; i < key.length; i += 1) {
      h ^= key.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h % DEFAULT_WORKTREE_MAX_SLOTS;
  };

  const getWorktreeSlotEnv = (worktreePath: string): WorktreeSlotEnv => {
    const resolved = path.resolve(worktreePath);
    const key = normalizeSlotKey(resolved);
    let slot = slotByPath.get(key)?.slot;
    if (slot === undefined) {
      if (slotByPath.size >= DEFAULT_WORKTREE_MAX_SLOTS) {
        for (const [entryKey, entry] of slotByPath.entries()) {
          if (!fs.existsSync(entry.rawPath)) {
            slotByPath.delete(entryKey);
          }
        }
      }
      const usedSlots = new Set<number>();
      for (const entry of slotByPath.values()) {
        usedSlots.add(entry.slot);
      }
      const preferred = hashSlotIndex(key);
      slot = preferred;
      for (let offset = 0; offset < DEFAULT_WORKTREE_MAX_SLOTS; offset += 1) {
        const candidate = (preferred + offset) % DEFAULT_WORKTREE_MAX_SLOTS;
        if (!usedSlots.has(candidate)) {
          slot = candidate;
          break;
        }
      }
      slotByPath.set(key, { slot, rawPath: resolved });
    }
    const portOffset = slot * 100;
    const tmpDir = path.join(statePaths.worktreesDir, '.tmp-slots', `slot-${slot}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    return {
      slot,
      portOffset,
      tmpDir,
      env: {
        AD_WORKTREE_SLOT: String(slot),
        AD_PORT_OFFSET: String(portOffset),
        TMPDIR: tmpDir,
        TMP: tmpDir,
        TEMP: tmpDir,
      },
    };
  };

  const acquireWorkspaceCompileLock = async (workspaceId: string): Promise<() => void> => {
    const key = workspaceId.trim() || '_default';
    let state = compileSemaphores.get(key);
    if (state === undefined) {
      state = { active: 0, waiters: [] };
      compileSemaphores.set(key, state);
    }
    if (state.active < maxCompileConcurrency) {
      state.active += 1;
    } else {
      await new Promise<void>((resolve) => {
        state!.waiters.push(resolve);
      });
    }
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const next = state.waiters.shift();
      if (next !== undefined) {
        next();
        return;
      }
      state.active = Math.max(0, state.active - 1);
      if (state.active === 0 && state.waiters.length === 0) {
        compileSemaphores.delete(key);
      }
    };
  };

  const withPlanLock = async <T>(planId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = planLocks.get(planId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    planLocks.set(planId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (planLocks.get(planId) === chained) {
        planLocks.delete(planId);
      }
    }
  };

  const execGitBuffer = async (
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<Buffer> => {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
        {
          cwd,
          env: buildScrubbedEnv(envOverrides),
          encoding: 'buffer',
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          timeout: commandTimeoutMs,
          killSignal: 'SIGKILL',
        },
      );
      return stdout;
    } catch (err) {
      const execErr = err as { code?: unknown; stderr?: unknown };
      const stderrText = Buffer.isBuffer(execErr.stderr)
        ? execErr.stderr.toString('utf8').trim()
        : typeof execErr.stderr === 'string'
          ? execErr.stderr.trim()
          : '';
      throw new WorktreeManagerError(
        500,
        'GIT_COMMAND_FAILED',
        `git ${args.join(' ')} failed (exit ${String(execErr.code)}): ${stderrText}`,
        { cwd, args, exitCode: execErr.code, stderr: stderrText },
        { cause: err },
      );
    }
  };

  const execGit = async (
    cwd: string,
    args: readonly string[],
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<GitExecResult> => {
    try {
      const { stdout, stderr } = await execFileAsync(
        'git',
        ['--no-optional-locks', '-c', 'core.quotepath=false', ...args],
        {
          cwd,
          env: buildScrubbedEnv(envOverrides),
          encoding: 'utf8',
          maxBuffer: GIT_MAX_BUFFER_BYTES,
          timeout: commandTimeoutMs,
          killSignal: 'SIGKILL',
        },
      );
      return { ok: true, exitCode: 0, stdout, stderr };
    } catch (err) {
      const execErr = err as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
      };
      const exitCode = typeof execErr.code === 'number' ? execErr.code : null;
      const errnoCode = typeof execErr.code === 'string' ? execErr.code : undefined;
      const stdout = typeof execErr.stdout === 'string' ? execErr.stdout : '';
      const stderr = typeof execErr.stderr === 'string' ? execErr.stderr : '';
      return {
        ok: false,
        exitCode,
        stdout,
        stderr,
        ...(errnoCode !== undefined ? { errnoCode } : {}),
      };
    }
  };

  const execGitOrThrow = async (
    cwd: string,
    args: readonly string[],
    code: WorktreeManagerErrorCode = 'GIT_COMMAND_FAILED',
    statusCode = 500,
    envOverrides?: Readonly<Record<string, string | undefined>>,
  ): Promise<string> => {
    const res = await execGit(cwd, args, envOverrides);
    if (!res.ok) {
      throw new WorktreeManagerError(
        statusCode,
        code,
        `git ${args.join(' ')} failed (exit ${String(res.exitCode)}): ${res.stderr.trim()}`,
        { cwd, args, exitCode: res.exitCode, stderr: res.stderr.trim() },
      );
    }
    return res.stdout;
  };

  const executeShellCommand = async (input: {
    readonly command: string;
    readonly cwd: string;
    readonly timeoutMs: number;
    readonly envOverrides?: Readonly<Record<string, string | undefined>>;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly timedOut: boolean;
    readonly outputTail: string;
    readonly spawnError?: Error;
  }> => {
    const outputChunks: Buffer[] = [];
    const outputBytes = { bytes: 0 };

    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(input.command, {
          cwd: input.cwd,
          env: buildScrubbedEnv(input.envOverrides),
          shell: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: process.platform !== 'win32',
          windowsHide: true,
        });
      } catch (err) {
        resolve({
          exitCode: null,
          signal: null,
          timedOut: false,
          outputTail: err instanceof Error ? err.message : String(err),
          spawnError: err instanceof Error ? err : new Error(String(err)),
        });
        return;
      }

      let resolveChildClosed!: () => void;
      const childClosedPromise = new Promise<void>((res) => {
        resolveChildClosed = res;
      });

      let timedOut = false;
      let settled = false;
      const killChild = (): void => {
        if (child.pid === undefined) {
          return;
        }
        if (process.platform === 'win32') {
          void stopWin32ProcessTreeFn(child.pid, 0, childClosedPromise);
          return;
        }
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // Fall back to direct child kill when process group already exited.
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, input.timeoutMs);
      const onAbort = () => {
        timedOut = true;
        killChild();
      };
      if (input.signal?.aborted) onAbort();
      else input.signal?.addEventListener('abort', onAbort, { once: true });

      child.stdout?.on('data', (chunk: Buffer) =>
        appendBoundedOutput(outputChunks, outputBytes, chunk),
      );
      child.stderr?.on('data', (chunk: Buffer) =>
        appendBoundedOutput(outputChunks, outputBytes, chunk),
      );

      child.on('error', (err) => {
        resolveChildClosed();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: null,
          signal: null,
          timedOut: false,
          outputTail: formatTailOutput(outputChunks),
          spawnError: err,
        });
      });

      child.on('close', (exitCode, signal) => {
        resolveChildClosed();
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode,
          signal,
          timedOut,
          outputTail: formatTailOutput(outputChunks),
        });
      });
    });
  };

  const runShellCommandCapture: WorktreeRuntimeContext['runShellCommandCapture'] = async (
    input,
  ) => {
    const res = await executeShellCommand(input);
    if (res.spawnError !== undefined) {
      return {
        exitCode: 1,
        outputTail: res.outputTail || res.spawnError.message,
      };
    }
    if (res.timedOut) {
      return {
        exitCode: res.exitCode !== null && res.exitCode !== 0 ? res.exitCode : -1,
        outputTail: res.outputTail,
      };
    }
    return {
      exitCode: res.exitCode ?? 1,
      outputTail: res.outputTail,
    };
  };

  const runShellHookOrCommand: WorktreeRuntimeContext['runShellHookOrCommand'] = async (input) => {
    const res = await executeShellCommand({
      command: input.command,
      cwd: input.cwd,
      timeoutMs: hookTimeoutMs,
      ...(input.envOverrides !== undefined ? { envOverrides: input.envOverrides } : {}),
    });
    if (res.spawnError !== undefined) {
      throw new WorktreeManagerError(
        input.statusCode,
        input.errorCode,
        `${input.label} failed to spawn: ${res.spawnError.message}`,
        { command: input.command, cwd: input.cwd },
        { cause: res.spawnError },
      );
    }
    if (!res.timedOut && res.exitCode === 0 && res.signal === null) {
      return;
    }
    const detailMsg = res.timedOut
      ? `timed out after ${hookTimeoutMs}ms`
      : `exited with code ${String(res.exitCode)}${res.signal !== null ? ` (signal ${res.signal})` : ''}`;
    throw new WorktreeManagerError(
      input.statusCode,
      input.errorCode,
      `${input.label} ${detailMsg}${res.outputTail.length > 0 ? `: ${res.outputTail}` : ''}`,
      {
        command: input.command,
        cwd: input.cwd,
        exitCode: res.exitCode,
        signal: res.signal,
        timedOut: res.timedOut,
        outputTail: res.outputTail,
      },
    );
  };

  const runPrCommandDefault = async (invocation: PrCommandInvocation): Promise<PrCommandResult> => {
    const target = resolveSpawnTarget(invocation.command, invocation.args, invocation.env);
    const isUnwrappedCmdShim =
      process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(target.command);
    const execCmd = isUnwrappedCmdShim ? 'cmd.exe' : target.command;
    const execArgs = isUnwrappedCmdShim
      ? ['/d', '/c', target.command, ...target.args]
      : [...target.args];
    try {
      const { stdout, stderr } = await execFileAsync(execCmd, execArgs, {
        cwd: invocation.cwd,
        env: invocation.env,
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        timeout: commandTimeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
      });
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      const execErr = err as {
        code?: unknown;
        stdout?: unknown;
        stderr?: unknown;
      };
      if (execErr.code === 'ENOENT') {
        throw err;
      }
      const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
      return {
        exitCode,
        stdout: typeof execErr.stdout === 'string' ? execErr.stdout : '',
        stderr: typeof execErr.stderr === 'string' ? execErr.stderr : '',
      };
    }
  };

  const resolvePlanRefOrHead = async (
    repoDir: string,
    preferredWorktreeDir: string | null | undefined,
    refNames: readonly string[],
  ): Promise<string | null> => {
    if (
      preferredWorktreeDir !== undefined &&
      preferredWorktreeDir !== null &&
      fs.existsSync(preferredWorktreeDir)
    ) {
      const headRes = await execGit(preferredWorktreeDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD^{commit}',
      ]);
      if (headRes.ok && headRes.stdout.trim().length > 0) {
        return headRes.stdout.trim();
      }
    }

    for (const rawRef of refNames) {
      const trimmed = rawRef.trim();
      if (trimmed.length === 0) {
        continue;
      }
      const res = await execGit(repoDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        '--end-of-options',
        `${trimmed}^{commit}`,
      ]);
      if (res.ok && res.stdout.trim().length > 0) {
        return res.stdout.trim();
      }
    }

    return null;
  };

  const deleteRefBestEffort = async (repoDir: string, fullRefName: string): Promise<void> => {
    const check = await execGit(repoDir, ['show-ref', '--verify', '--quiet', fullRefName]);
    if (check.ok) {
      await execGit(repoDir, ['update-ref', '-d', fullRefName]);
    }
  };

  const inspectRepoState = async (
    repoPath: string,
    targetBranch?: string,
  ): Promise<RepoStateInspection> => {
    const validRepoDir = assertExistingDirectory(repoPath, 'NOT_GIT_BOUND', 'Repository path');

    const insideRes = await execGit(validRepoDir, ['rev-parse', '--is-inside-work-tree']);
    if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
      throw new WorktreeManagerError(
        400,
        'NOT_GIT_BOUND',
        `Directory is not inside a Git working tree: ${validRepoDir}`,
        { repoPath: validRepoDir },
      );
    }

    const [topLevelRes, gitDirRes] = await Promise.all([
      execGit(validRepoDir, ['rev-parse', '--show-toplevel']),
      execGit(validRepoDir, ['rev-parse', '--absolute-git-dir']),
    ]);

    if (!topLevelRes.ok || !gitDirRes.ok) {
      throw new WorktreeManagerError(
        400,
        'NOT_GIT_BOUND',
        `Unable to resolve Git repository metadata for: ${validRepoDir}`,
        { repoPath: validRepoDir },
      );
    }

    const gitTopLevel = path.resolve(topLevelRes.stdout.trim());
    const gitDir = path.resolve(gitDirRes.stdout.trim());

    let resolvedBranch: string;
    if (targetBranch !== undefined) {
      resolvedBranch = validateGitBranchName(targetBranch, 'targetBranch', 'INVALID_TARGET_BRANCH');
    } else {
      const symRes = await execGit(gitTopLevel, ['symbolic-ref', '--short', 'HEAD']);
      if (!symRes.ok || symRes.stdout.trim().length === 0) {
        throw new WorktreeManagerError(
          400,
          'INVALID_TARGET_BRANCH',
          'Repository HEAD is detached or unborn; explicit targetBranch is required.',
          { repoPath: gitTopLevel },
        );
      }
      resolvedBranch = symRes.stdout.trim();
    }

    const baseCommitRes = await execGit(gitTopLevel, [
      'rev-parse',
      '--verify',
      '--end-of-options',
      `refs/heads/${resolvedBranch}^{commit}`,
    ]);
    if (!baseCommitRes.ok || baseCommitRes.stdout.trim().length === 0) {
      throw new WorktreeManagerError(
        400,
        'INVALID_TARGET_BRANCH',
        `Target branch "${resolvedBranch}" does not exist or has no commits.`,
        { repoPath: gitTopLevel, targetBranch: resolvedBranch },
      );
    }
    const baseCommit = baseCommitRes.stdout.trim();

    const statusStdout = await execGitOrThrow(gitTopLevel, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    const records = parsePorcelainStatusZ(statusStdout);
    const changedSet = new Set<string>();
    for (const rec of records) {
      if (rec.path.length > 0) {
        changedSet.add(rec.path);
      }
      if (rec.origPath !== undefined && rec.origPath.length > 0) {
        changedSet.add(rec.origPath);
      }
    }

    return {
      gitTopLevel,
      gitDir,
      targetBranch: resolvedBranch,
      baseCommit,
      changedFiles: [...changedSet].sort(),
    };
  };

  const collectConflictFiles = async (worktreeDir: string): Promise<string[]> => {
    const conflictSet = new Set<string>();
    const diffRes = await execGit(worktreeDir, ['diff', '--name-only', '--diff-filter=U', '-z']);
    if (diffRes.ok) {
      for (const p of parseNullDelimitedStrings(diffRes.stdout)) {
        conflictSet.add(normalizeAllowPath(p));
      }
    }
    const statusRes = await execGit(worktreeDir, ['status', '--porcelain=v1', '-z']);
    if (statusRes.ok) {
      for (const rec of parsePorcelainStatusZ(statusRes.stdout)) {
        if (rec.xy.includes('U') || rec.xy === 'AA' || rec.xy === 'DD') {
          conflictSet.add(rec.path);
        }
      }
    }
    return [...conflictSet].sort();
  };

  return {
    statePaths,
    now,
    hookTimeoutMs,
    commandTimeoutMs,
    maxDiffBytes,
    defaultPrRunner,
    withPlanLock,
    execGit,
    execGitOrThrow,
    execGitBuffer,
    runShellHookOrCommand,
    runShellCommandCapture,
    getWorktreeSlotEnv,
    acquireWorkspaceCompileLock,
    runPrCommandDefault,
    resolvePlanRefOrHead,
    deleteRefBestEffort,
    inspectRepoState,
    collectConflictFiles,
  };
}
