import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { readDaemonToken } from '../../config/daemon-token.js';
import {
  assertOwnedByCurrentUid,
  getErrnoCode,
  isPosixPlatform,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
} from '../../config/fs-security.js';
import type { StatePaths } from '../../config/state-paths.js';
import { isDeadProcState, isPidAlive, readProcStat } from '../../supervisor/proc-identity.js';
import { sanitizeSecretText } from '../io.js';

const DEFAULT_START_TIMEOUT_MS = 20_000;
export const POLL_INTERVAL_MS = 25;
const MAX_CRASH_STDERR_BYTES = 4096;

export const DEAD_PORT_ERRNO_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ECONNRESET',
]);

export function sanitizeStartupText(
  text: string,
  token: string | null,
  l2ApiKey?: string | null,
): string {
  const afterToken = sanitizeSecretText(text, token);
  const trimmedL2 = l2ApiKey?.trim();
  return trimmedL2 ? sanitizeSecretText(afterToken, trimmedL2) : afterToken;
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function isLiveNonZombiePid(pid: number): boolean {
  if (process.platform === 'linux') {
    const stat = readProcStat(pid);
    return stat !== null && !isDeadProcState(stat.state);
  }
  return isPidAlive(pid);
}

export function isSameProcessAlive(pid: number, verifiedStartTicks: string | null): boolean {
  if (process.platform === 'linux') {
    const stat = readProcStat(pid);
    if (stat === null || isDeadProcState(stat.state)) {
      return false;
    }
    if (verifiedStartTicks !== null && stat.startTicks !== verifiedStartTicks) {
      return false;
    }
    return true;
  }
  return isPidAlive(pid);
}

export function resolveStartTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env['AGENT_DELEGATE_START_TIMEOUT_MS'];
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 120_000) {
      return parsed;
    }
  }
  return DEFAULT_START_TIMEOUT_MS;
}

export function openPrivateAppendLogFile(logPath: string): { fd: number; startOffset: number } {
  const resolved = path.resolve(logPath);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

  let fd: number;
  try {
    fd = fs.openSync(resolved, flags, PRIVATE_FILE_MODE);
  } catch (err) {
    if (getErrnoCode(err) === 'ELOOP') {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing to open symlinked daemon stderr log at ${resolved}.`,
        { targetPath: resolved, cause: err },
      );
    }
    throw err;
  }

  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `Refusing to use non-regular daemon stderr log at ${resolved}.`,
        { targetPath: resolved },
      );
    }
    assertOwnedByCurrentUid(st, resolved);
    if (isPosixPlatform()) {
      fs.fchmodSync(fd, PRIVATE_FILE_MODE);
    }
    return { fd, startOffset: st.size };
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    throw err;
  }
}

export function readLogSliceFromOffset(logPath: string, startOffset: number): string {
  try {
    const flags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    const fd = fs.openSync(logPath, flags);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size <= startOffset) {
        return '';
      }
      const bytesToRead = Math.min(st.size - startOffset, MAX_CRASH_STDERR_BYTES);
      const buf = Buffer.alloc(bytesToRead);
      const readCount = fs.readSync(fd, buf, 0, bytesToRead, startOffset);
      return buf.subarray(0, readCount).toString('utf8').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export function hostsCompatible(requestedHost: string, runningHost: string): boolean {
  if (requestedHost === runningHost) {
    return true;
  }
  if (requestedHost === 'localhost' && (runningHost === '127.0.0.1' || runningHost === '::1')) {
    return true;
  }
  return false;
}

export function safeReadToken(paths: StatePaths): string | null {
  try {
    return readDaemonToken(paths);
  } catch {
    return null;
  }
}

export async function probeServePortAvailability(
  host: string,
  port: number,
): Promise<Error | null> {
  if (port === 0 || (host !== '127.0.0.1' && host !== '::1')) {
    return null;
  }
  const probe = net.createServer();
  probe.unref();
  return await new Promise<Error | null>((resolve) => {
    const finish = (result: Error | null): void => {
      probe.off('error', onError);
      probe.off('listening', onListening);
      if (probe.listening) {
        probe.close(() => {
          resolve(result);
        });
      } else {
        resolve(result);
      }
    };
    const onError = (err: Error): void => {
      const code = getErrnoCode(err);
      finish(code === 'EADDRINUSE' || code === 'EACCES' ? err : null);
    };
    const onListening = (): void => {
      finish(null);
    };
    probe.once('error', onError);
    probe.once('listening', onListening);
    probe.listen({ host, port, exclusive: true });
  });
}
