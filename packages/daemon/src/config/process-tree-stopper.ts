import { execFile } from 'node:child_process';
import {
  assertFiniteNumber,
  hasLiveProcessGroupMembers,
  listProcDescendants,
  readCurrentProcessPgid,
  readProcStat,
} from './proc-identity.js';

export function buildSanitizedDefaultEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...baseEnv };
  delete copy['AGENT_DELEGATE_DAEMON_TOKEN'];
  return copy;
}

function safeKill(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Ignore ESRCH / EPERM.
  }
}

function hasProcessGroupEntry(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'EPERM';
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export type Win32ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { windowsHide?: boolean; timeout?: number },
  callback: (err: Error | null) => void,
) => void;

export async function stopWin32ProcessTree(
  pid: number,
  graceMs: number,
  childClosed: Promise<unknown>,
  deps?: {
    readonly execFileFn?: Win32ExecFileFn;
    readonly killFn?: (pid: number, sig: NodeJS.Signals) => void;
  },
): Promise<void> {
  const safeGraceMs = Math.max(0, Math.floor(assertFiniteNumber(graceMs, 'graceMs')));
  if (pid <= 1) {
    return;
  }
  const runExec =
    deps?.execFileFn ??
    ((file, args, opts, cb) => {
      execFile(file, [...args], opts, (err) => cb(err));
    });
  const killFn = deps?.killFn ?? safeKill;
  let childExited = false;
  const trackedChildClosed = childClosed.then(() => {
    childExited = true;
  });

  const runTaskkill = (args: readonly string[], timeoutMs: number): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      runExec('taskkill', args, { windowsHide: true, timeout: timeoutMs }, (err) => {
        resolve(err === null);
      });
    });

  if (safeGraceMs > 0 && !childExited) {
    const graceDeadline = Date.now() + safeGraceMs;
    void runTaskkill(['/PID', String(pid), '/T'], Math.max(1, safeGraceMs));
    const remaining = Math.max(0, graceDeadline - Date.now());
    if (remaining > 0 && !childExited) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          trackedChildClosed,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remaining);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    }
  }

  if (!childExited) {
    await runTaskkill(['/PID', String(pid), '/T', '/F'], 1200);
    if (!childExited) {
      killFn(pid, 'SIGKILL');
    }
    if (!childExited) {
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          trackedChildClosed,
          new Promise<void>((resolve) => {
            killTimer = setTimeout(resolve, 300);
          }),
        ]);
      } finally {
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
      }
    }
  }
}

export async function stopProcessGroupTree(
  pid: number,
  pgid: number | null,
  graceMs: number,
  childClosed: Promise<unknown>,
): Promise<void> {
  if (process.platform === 'win32') {
    await stopWin32ProcessTree(pid, graceMs, childClosed);
    return;
  }
  const currentPgid = readCurrentProcessPgid();
  const canUsePgid = pgid !== null && pgid === pid && pgid > 1 && pgid !== currentPgid;
  const safeGraceMs = Math.max(0, Math.floor(assertFiniteNumber(graceMs, 'graceMs')));

  let childExited = false;
  const trackedChildClosed = childClosed.then(() => {
    childExited = true;
  });

  const hasLiveGroupMembers = (): boolean => canUsePgid && hasLiveProcessGroupMembers(pgid!);

  const trackedDescendants = new Map<
    number,
    { readonly startTicks: string; readonly pgrp: number }
  >();

  const captureLinuxDescendants = (): void => {
    if (process.platform !== 'linux' || pid <= 1) {
      return;
    }
    for (const descPid of listProcDescendants(pid)) {
      if (descPid <= 1 || descPid === process.pid || trackedDescendants.has(descPid)) {
        continue;
      }
      const stat = readProcStat(descPid);
      if (stat !== null && stat.state !== 'Z' && stat.state !== 'X' && stat.state !== 'x') {
        trackedDescendants.set(descPid, { startTicks: stat.startTicks, pgrp: stat.pgrp });
      }
    }
  };

  const isTrackedDescendantAlive = (
    descPid: number,
    entry: { readonly startTicks: string; readonly pgrp: number },
  ): boolean => {
    const stat = readProcStat(descPid);
    return (
      stat !== null &&
      stat.startTicks === entry.startTicks &&
      stat.state !== 'Z' &&
      stat.state !== 'X' &&
      stat.state !== 'x'
    );
  };

  const hasLiveTrackedDescendants = (): boolean => {
    if (process.platform !== 'linux' || trackedDescendants.size === 0) {
      return false;
    }
    for (const [descPid, entry] of trackedDescendants) {
      if (isTrackedDescendantAlive(descPid, entry)) {
        return true;
      }
      trackedDescendants.delete(descPid);
    }
    return false;
  };

  const signalTrackedDescendants = (sig: NodeJS.Signals): void => {
    if (process.platform !== 'linux' || trackedDescendants.size === 0) {
      return;
    }
    for (const [descPid, entry] of trackedDescendants) {
      if (!isTrackedDescendantAlive(descPid, entry)) {
        trackedDescendants.delete(descPid);
        continue;
      }
      if (
        entry.pgrp === descPid &&
        entry.pgrp > 1 &&
        entry.pgrp !== currentPgid &&
        entry.pgrp !== pgid
      ) {
        safeKill(-entry.pgrp, sig);
      }
      safeKill(descPid, sig);
    }
  };

  captureLinuxDescendants();
  signalTrackedDescendants('SIGTERM');
  if (canUsePgid) {
    safeKill(-pgid!, 'SIGTERM');
  } else if (pid > 1) {
    safeKill(pid, 'SIGTERM');
  }

  const deadline = Date.now() + safeGraceMs;
  if (!childExited) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const remaining = Math.max(0, deadline - Date.now());
      await Promise.race([
        trackedChildClosed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remaining);
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  while (childExited && (hasLiveGroupMembers() || hasLiveTrackedDescendants())) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await sleepMs(Math.min(remaining, 20));
  }

  const groupStillAlive = hasLiveGroupMembers();
  const descendantsStillAlive = hasLiveTrackedDescendants();
  if (!childExited || groupStillAlive || descendantsStillAlive) {
    if (!childExited) {
      captureLinuxDescendants();
    }
    signalTrackedDescendants('SIGKILL');
    if (canUsePgid) {
      safeKill(-pgid!, 'SIGKILL');
    }
    if (!childExited && pid > 1) {
      safeKill(pid, 'SIGKILL');
    }

    const killDeadline = Date.now() + 500;
    if (!childExited) {
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        const remaining = Math.max(0, killDeadline - Date.now());
        await Promise.race([
          trackedChildClosed,
          new Promise<void>((resolve) => {
            killTimer = setTimeout(resolve, remaining);
          }),
        ]);
      } finally {
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
      }
    }
    while (
      (hasLiveGroupMembers() ||
        (canUsePgid && hasProcessGroupEntry(pgid!)) ||
        hasLiveTrackedDescendants()) &&
      Date.now() < killDeadline
    ) {
      await sleepMs(Math.min(Math.max(1, killDeadline - Date.now()), 10));
    }
  }
}
