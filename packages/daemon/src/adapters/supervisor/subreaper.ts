import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertFiniteNumber,
  isDeadProcState,
  isPidAlive,
  listProcDescendants,
  type ProcStatInfo,
  readCurrentProcessPgid,
  readProcStat,
} from '../../config/proc-identity.js';

export interface BuildSubreaperArgsInput {
  scriptPath: string;
  graceMs: number;
  naturalExitGraceMs?: number;
  command: string;
  args?: readonly string[];
}

export interface StopSubreaperOptions {
  waitForExit?: Promise<unknown>;
  failsafeMs?: number;
  verifyIdentity?: () => boolean;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
  listDescendantsFn?: (pid: number) => number[];
  readProcStatFn?: (pid: number) => ProcStatInfo | null;
  currentPgid?: number | null;
  isAliveFn?: (pid: number) => boolean;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface StopSubreaperResult {
  readonly signaled: boolean;
  readonly escalatedToSigusr1: boolean;
  readonly escalatedToFailsafeKill: boolean;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function defaultIsAlive(pid: number): boolean {
  if (process.platform === 'linux') {
    const stat = readProcStat(pid);
    if (stat === null || isDeadProcState(stat.state)) {
      return false;
    }
    return true;
  }
  return isPidAlive(pid);
}

/**
 * Resolves `packages/daemon/scripts/subreaper-wrapper.py` relative to this top-level
 * `supervisor/subreaper.{ts,js}` module so it resolves identically from both `src/` and `dist/`.
 */
export function resolveSubreaperWrapperPath(): string {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(thisDir, '../../../scripts/subreaper-wrapper.py');
}

export function buildSubreaperArgs(input: BuildSubreaperArgsInput): string[] {
  const validGraceMs = assertFiniteNumber(input.graceMs, 'graceMs');
  const safeGrace = Math.max(0, Math.floor(validGraceMs));
  const rawNaturalGrace =
    input.naturalExitGraceMs !== undefined
      ? assertFiniteNumber(input.naturalExitGraceMs, 'naturalExitGraceMs')
      : Math.min(safeGrace, 500);
  const safeNaturalGrace = Math.max(0, Math.floor(rawNaturalGrace));
  return [
    input.scriptPath,
    '--grace-ms',
    String(safeGrace),
    '--natural-exit-grace-ms',
    String(safeNaturalGrace),
    '--',
    input.command,
    ...(input.args ?? []),
  ];
}

async function waitUntilExitOrTimeout(
  wrapperPid: number,
  timeoutMs: number,
  options: {
    waitForExit?: Promise<unknown>;
    isAliveFn: (pid: number) => boolean;
    verifyIdentity?: () => boolean;
    sleepFn: (ms: number) => Promise<void>;
  },
): Promise<boolean> {
  const safeTimeout = Math.max(0, Math.floor(timeoutMs));
  if (options.waitForExit !== undefined) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const winner = await Promise.race([
        options.waitForExit.then(() => 'exited' as const),
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), safeTimeout);
        }),
      ]);
      return winner === 'exited';
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  const deadline = Date.now() + safeTimeout;
  for (;;) {
    if (options.verifyIdentity && !options.verifyIdentity()) {
      return true;
    }
    if (!options.isAliveFn(wrapperPid)) {
      return true;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return false;
    }
    await options.sleepFn(Math.min(remaining, 25));
  }
}

function safeSignal(
  killFn: (pid: number, signal: NodeJS.Signals) => void,
  pid: number,
  signal: NodeJS.Signals,
): void {
  try {
    killFn(pid, signal);
  } catch {
    // Ignore ESRCH / EPERM when process already exited.
  }
}

/**
 * Tier 2 safe shutdown sequence:
 * 1. Sends `SIGTERM` to `wrapperPid` ONLY (NEVER early `SIGKILL` to the wrapper so it retains
 *    subreaper ownership over `setsid` grandchildren and reaps them cleanly).
 * 2. Races exit against `graceMs`.
 * 3. If still alive, sends `SIGUSR1` to `wrapperPid` (signals wrapper to abort remaining grace
 *    and immediately `SIGKILL` + `waitpid` all descendants).
 * 4. Failsafe window (`failsafeMs`, default `1500ms`): only if the wrapper itself is wedged,
 *    enumerates `/proc` descendants and sends `SIGKILL` to descendants, `-wrapperPid` (guarded),
 *    and `wrapperPid`.
 */
export async function stopSubreaperTree(
  wrapperPid: number,
  graceMs: number,
  options: StopSubreaperOptions = {},
): Promise<StopSubreaperResult> {
  const validGraceMs = assertFiniteNumber(graceMs, 'graceMs');
  const rawFailsafeMs =
    options.failsafeMs !== undefined
      ? assertFiniteNumber(options.failsafeMs, 'failsafeMs')
      : 1500;

  if (!Number.isSafeInteger(wrapperPid) || wrapperPid <= 1) {
    return { signaled: false, escalatedToSigusr1: false, escalatedToFailsafeKill: false };
  }

  const killFn = options.killFn ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const listDescendantsFn = options.listDescendantsFn ?? listProcDescendants;
  const readProcStatFn = options.readProcStatFn ?? readProcStat;
  const isAliveFn = options.isAliveFn ?? defaultIsAlive;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const failsafeMs = Math.max(100, Math.floor(rawFailsafeMs));

  if (options.verifyIdentity && !options.verifyIdentity()) {
    return { signaled: false, escalatedToSigusr1: false, escalatedToFailsafeKill: false };
  }

  // Step 1: SIGTERM to wrapperPid only
  safeSignal(killFn, wrapperPid, 'SIGTERM');

  // Step 2: Wait up to graceMs
  const exitedGracefully = await waitUntilExitOrTimeout(wrapperPid, validGraceMs, {
    waitForExit: options.waitForExit,
    isAliveFn,
    verifyIdentity: options.verifyIdentity,
    sleepFn,
  });
  if (exitedGracefully) {
    return { signaled: true, escalatedToSigusr1: false, escalatedToFailsafeKill: false };
  }

  // Step 3: Escalate via SIGUSR1 so wrapper immediately SIGKILLs all descendants
  if (options.verifyIdentity && !options.verifyIdentity()) {
    return { signaled: true, escalatedToSigusr1: false, escalatedToFailsafeKill: false };
  }
  safeSignal(killFn, wrapperPid, 'SIGUSR1');

  const exitedAfterSigusr1 = await waitUntilExitOrTimeout(wrapperPid, failsafeMs, {
    waitForExit: options.waitForExit,
    isAliveFn,
    verifyIdentity: options.verifyIdentity,
    sleepFn,
  });
  if (exitedAfterSigusr1) {
    return { signaled: true, escalatedToSigusr1: true, escalatedToFailsafeKill: false };
  }

  // Step 4: Failsafe — wrapper itself appears wedged; SIGKILL descendants and wrapper
  if (options.verifyIdentity && !options.verifyIdentity()) {
    return { signaled: true, escalatedToSigusr1: true, escalatedToFailsafeKill: false };
  }

  const descendants = listDescendantsFn(wrapperPid);
  for (const descPid of descendants) {
    if (descPid > 1 && descPid !== process.pid) {
      safeSignal(killFn, descPid, 'SIGKILL');
    }
  }

  const currentPgid =
    options.currentPgid !== undefined ? options.currentPgid : readCurrentProcessPgid();
  const wrapperStat =
    options.readProcStatFn !== undefined || process.platform === 'linux'
      ? readProcStatFn(wrapperPid)
      : null;
  if (
    wrapperStat !== null &&
    wrapperStat.pgrp === wrapperPid &&
    wrapperPid > 1 &&
    wrapperPid !== currentPgid
  ) {
    safeSignal(killFn, -wrapperPid, 'SIGKILL');
  }
  safeSignal(killFn, wrapperPid, 'SIGKILL');

  return { signaled: true, escalatedToSigusr1: true, escalatedToFailsafeKill: true };
}
