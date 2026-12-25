import fs from 'node:fs';
import path from 'node:path';
import { type DaemonInfo, DaemonInfoSchema } from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  ensurePrivateDirectory,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from './fs-security.js';
import type { StatePaths } from './state-paths.js';

export interface DaemonInfoMatchCriteria {
  pid: number;
  port?: number;
  startedAt?: string;
}

/**
 * Validates `info` with `DaemonInfoSchema` and atomically writes `<stateDir>/daemon.json` with mode `0o600`.
 */
export function writeDaemonInfo(paths: StatePaths, info: DaemonInfo): DaemonInfo {
  const parsedResult = DaemonInfoSchema.safeParse(info);
  if (!parsedResult.success) {
    throw new StateRootSecurityError(
      'INVALID_DAEMON_INFO',
      `Invalid daemon.json payload: ${parsedResult.error.message}`,
      { targetPath: paths.daemonInfoPath, cause: parsedResult.error },
    );
  }

  const parentDir = path.dirname(paths.stateDir);
  if (parentDir !== paths.stateDir) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  ensurePrivateDirectory(paths.stateDir);

  const payload = `${JSON.stringify(parsedResult.data, null, 2)}\n`;
  writePrivateFileAtomic(paths.daemonInfoPath, payload, {
    noOverwrite: false,
    mode: PRIVATE_FILE_MODE,
  });

  return parsedResult.data;
}

/**
 * Reads and validates `<stateDir>/daemon.json` via `DaemonInfoSchema` without following symlinks.
 * Returns `null` if the file does not exist (`ENOENT`).
 * Throws `StateRootSecurityError` on symlinks, non-regular files, wrong UID, invalid JSON, or schema mismatch.
 */
export function readDaemonInfo(paths: StatePaths): DaemonInfo | null {
  const opened = openExistingRegularFileNoFollow(paths.daemonInfoPath);
  if (opened === null) {
    return null;
  }

  let raw: string;
  try {
    raw = readFileFromFdUtf8(opened.fd);
  } finally {
    fs.closeSync(opened.fd);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new StateRootSecurityError(
      'INVALID_DAEMON_INFO',
      `Corrupt JSON in ${paths.daemonInfoPath}.`,
      { targetPath: paths.daemonInfoPath, cause: err },
    );
  }

  const validated = DaemonInfoSchema.safeParse(parsedJson);
  if (!validated.success) {
    throw new StateRootSecurityError(
      'INVALID_DAEMON_INFO',
      `Invalid daemon.json schema in ${paths.daemonInfoPath}: ${validated.error.message}`,
      { targetPath: paths.daemonInfoPath, cause: validated.error },
    );
  }

  return validated.data;
}

/**
 * Idempotently removes `<stateDir>/daemon.json` after verifying it is a user-owned regular non-symlink file.
 * Returns `true` if the file was removed, `false` if it was already absent.
 */
export function removeDaemonInfo(paths: StatePaths): boolean {
  const resolved = path.resolve(paths.daemonInfoPath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return false;
    }
    throw err;
  }

  if (lst.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing to remove symlink at ${resolved}.`,
      { targetPath: resolved },
    );
  }
  if (!lst.isFile()) {
    throw new StateRootSecurityError(
      'NOT_A_REGULAR_FILE',
      `Refusing to remove non-regular file at ${resolved}.`,
      { targetPath: resolved },
    );
  }
  assertOwnedByCurrentUid(lst, resolved);

  try {
    fs.unlinkSync(resolved);
    return true;
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Removes `<stateDir>/daemon.json` only if its contents match `match` (useful on daemon shutdown so
 * an exiting old instance never deletes a newer instance's `daemon.json`).
 */
export function removeDaemonInfoIfMatches(
  paths: StatePaths,
  match: DaemonInfoMatchCriteria,
): boolean {
  const current = readDaemonInfo(paths);
  if (current === null) {
    return false;
  }
  if (current.pid !== match.pid) {
    return false;
  }
  if (match.port !== undefined && current.port !== match.port) {
    return false;
  }
  if (match.startedAt !== undefined && current.startedAt !== match.startedAt) {
    return false;
  }
  return removeDaemonInfo(paths);
}
