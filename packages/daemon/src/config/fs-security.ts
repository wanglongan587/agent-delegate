import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export type StateRootSecurityErrorCode =
  | 'INVALID_PATH'
  | 'SYMLINK_REJECTED'
  | 'NOT_A_DIRECTORY'
  | 'NOT_A_REGULAR_FILE'
  | 'WRONG_OWNER'
  | 'PERMISSION_ENFORCEMENT_FAILED'
  | 'INVALID_TOKEN'
  | 'INVALID_DAEMON_INFO';

export class StateRootSecurityError extends Error {
  readonly code: StateRootSecurityErrorCode;
  readonly targetPath?: string;

  constructor(
    code: StateRootSecurityErrorCode,
    message: string,
    options?: { targetPath?: string; cause?: unknown },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'StateRootSecurityError';
    this.code = code;
    if (options?.targetPath !== undefined) {
      this.targetPath = options.targetPath;
    }
  }
}

export function isPosixPlatform(): boolean {
  return process.platform !== 'win32';
}

export function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

export function assertValidPathInput(rawPath: string, label: string): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.trim().length === 0) {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `${label} must be a non-empty path without NUL bytes.`,
    );
  }
  return rawPath;
}

export function assertPathContained(parentDir: string, childPath: string): void {
  const resolvedParent = path.resolve(parentDir);
  const resolvedChild = path.resolve(childPath);
  const rel = path.relative(resolvedParent, resolvedChild);
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new StateRootSecurityError(
      'INVALID_PATH',
      `Resolved path escapes parent directory: ${resolvedChild}`,
      { targetPath: resolvedChild },
    );
  }
}

export function assertOwnedByCurrentUid(stat: fs.Stats, targetPath: string): void {
  if (!isPosixPlatform() || typeof process.getuid !== 'function') {
    return;
  }
  const expectedUid = process.getuid();
  if (stat.uid !== expectedUid) {
    throw new StateRootSecurityError(
      'WRONG_OWNER',
      `Refusing to use ${targetPath}: owned by uid ${stat.uid}, expected uid ${expectedUid}.`,
      { targetPath },
    );
  }
}

export function writeAllSync(fd: number, data: Uint8Array): number {
  let offset = 0;
  while (offset < data.byteLength) {
    const written = fs.writeSync(fd, data, offset, data.byteLength - offset);
    if (written <= 0) {
      throw new Error(`Short write (0 bytes) while writing to fd ${fd}.`);
    }
    offset += written;
  }
  return offset;
}

function tryFsyncDirectory(dirPath: string): void {
  if (!isPosixPlatform()) {
    return;
  }
  let dirFd: number | undefined;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_DIRECTORY ?? 0) |
      (fs.constants.O_NOFOLLOW ?? 0);
    dirFd = fs.openSync(dirPath, flags);
    fs.fsyncSync(dirFd);
  } catch {
    // Some filesystems do not support fsync on directories; best-effort only.
  } finally {
    if (dirFd !== undefined) {
      try {
        fs.closeSync(dirFd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Ensures `dirPath` exists as a real non-symlink directory owned by the current POSIX UID
 * with mode `0o700` regardless of process `umask`. Never modifies permissions of ancestor
 * directories outside `dirPath`.
 */
export function ensurePrivateDirectory(dirPath: string): void {
  const resolved = path.resolve(dirPath);

  let existingStat: fs.Stats | null = null;
  try {
    existingStat = fs.lstatSync(resolved);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }

  if (existingStat === null) {
    try {
      fs.mkdirSync(resolved, { mode: PRIVATE_DIR_MODE });
    } catch (err) {
      if (getErrnoCode(err) !== 'EEXIST') {
        throw err;
      }
    }
    existingStat = fs.lstatSync(resolved);
  }

  if (existingStat.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing symlink where private directory is required: ${resolved}`,
      { targetPath: resolved },
    );
  }
  if (!existingStat.isDirectory()) {
    throw new StateRootSecurityError(
      'NOT_A_DIRECTORY',
      `Expected private directory but found non-directory: ${resolved}`,
      { targetPath: resolved },
    );
  }
  assertOwnedByCurrentUid(existingStat, resolved);

  if (!isPosixPlatform()) {
    return;
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_DIRECTORY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(resolved, openFlags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ELOOP') {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink where private directory is required: ${resolved}`,
        { targetPath: resolved, cause: err },
      );
    }
    if (code === 'ENOTDIR') {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected private directory but found non-directory: ${resolved}`,
        { targetPath: resolved, cause: err },
      );
    }
    // Recover user-owned 0o000 / non-readable directory safely before opening with O_NOFOLLOW.
    if (code === 'EACCES') {
      const recheck = fs.lstatSync(resolved);
      if (recheck.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing symlink where private directory is required: ${resolved}`,
          { targetPath: resolved, cause: err },
        );
      }
      if (!recheck.isDirectory()) {
        throw new StateRootSecurityError(
          'NOT_A_DIRECTORY',
          `Expected private directory but found non-directory: ${resolved}`,
          { targetPath: resolved, cause: err },
        );
      }
      assertOwnedByCurrentUid(recheck, resolved);
      fs.chmodSync(resolved, PRIVATE_DIR_MODE);
      fd = fs.openSync(resolved, openFlags);
    } else {
      throw err;
    }
  }

  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected private directory but found non-directory: ${resolved}`,
        { targetPath: resolved },
      );
    }
    assertOwnedByCurrentUid(fdStat, resolved);

    if ((fdStat.mode & 0o777) !== PRIVATE_DIR_MODE) {
      fs.fchmodSync(fd, PRIVATE_DIR_MODE);
      const verified = fs.fstatSync(fd);
      if ((verified.mode & 0o777) !== PRIVATE_DIR_MODE) {
        throw new StateRootSecurityError(
          'PERMISSION_ENFORCEMENT_FAILED',
          `Failed to enforce 0700 mode on ${resolved} (observed 0${(verified.mode & 0o777).toString(8)}).`,
          { targetPath: resolved },
        );
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

export interface OpenPrivateFileResult {
  fd: number;
  stat: fs.Stats;
}

/**
 * Opens an existing regular file without following symlinks (`O_NOFOLLOW`), verifying
 * file type and POSIX UID ownership. Optionally enforces/repairs its POSIX mode via `fchmodSync`.
 * Returns `null` if the file does not exist (`ENOENT`).
 */
export function openExistingRegularFileNoFollow(
  filePath: string,
  options?: { repairMode?: number },
): OpenPrivateFileResult | null {
  const resolved = path.resolve(filePath);
  const supportsNoFollow =
    typeof fs.constants.O_NOFOLLOW === 'number' && fs.constants.O_NOFOLLOW !== 0;

  // Windows lacks POSIX O_NOFOLLOW, so fs.openSync would silently follow symlinks
  // or fail with EPERM on directories; explicitly reject them via lstatSync first.
  if (!supportsNoFollow) {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(resolved);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return null;
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink where private file is required: ${resolved}`,
        { targetPath: resolved },
      );
    }
    if (!lst.isFile()) {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `Expected regular file but found non-file: ${resolved}`,
        { targetPath: resolved },
      );
    }
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = fs.openSync(resolved, openFlags);
  } catch (err) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT') {
      return null;
    }
    if (code === 'ELOOP') {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing symlink where private file is required: ${resolved}`,
        { targetPath: resolved, cause: err },
      );
    }
    if (code === 'ENXIO' || code === 'EISDIR') {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `Expected regular file but found non-file: ${resolved}`,
        { targetPath: resolved, cause: err },
      );
    }
    if (code === 'EACCES' && isPosixPlatform()) {
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(resolved);
      } catch {
        throw err;
      }
      if (lst.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing symlink where private file is required: ${resolved}`,
          { targetPath: resolved, cause: err },
        );
      }
      if (!lst.isFile()) {
        throw new StateRootSecurityError(
          'NOT_A_REGULAR_FILE',
          `Expected regular file but found non-file: ${resolved}`,
          { targetPath: resolved, cause: err },
        );
      }
      assertOwnedByCurrentUid(lst, resolved);
      if (options?.repairMode !== undefined) {
        fs.chmodSync(resolved, options.repairMode);
        fd = fs.openSync(resolved, openFlags);
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `Expected regular file but found non-file: ${resolved}`,
        { targetPath: resolved },
      );
    }
    assertOwnedByCurrentUid(stat, resolved);

    if (
      options?.repairMode !== undefined &&
      isPosixPlatform() &&
      (stat.mode & 0o777) !== options.repairMode
    ) {
      fs.fchmodSync(fd, options.repairMode);
      const verified = fs.fstatSync(fd);
      if ((verified.mode & 0o777) !== options.repairMode) {
        throw new StateRootSecurityError(
          'PERMISSION_ENFORCEMENT_FAILED',
          `Failed to enforce mode 0${options.repairMode.toString(8)} on ${resolved}.`,
          { targetPath: resolved },
        );
      }
      return { fd, stat: verified };
    }

    return { fd, stat };
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore secondary close error.
    }
    throw err;
  }
}

export function readFileFromFdUtf8(fd: number): string {
  const chunks: Buffer[] = [];
  const scratch = Buffer.allocUnsafe(4096);
  for (;;) {
    const bytesRead = fs.readSync(fd, scratch, 0, scratch.length, null);
    if (bytesRead === 0) {
      break;
    }
    chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function rejectExistingSymlinkOrNonFile(resolved: string): void {
  let lst: fs.Stats | null = null;
  try {
    lst = fs.lstatSync(resolved);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }
  if (lst !== null) {
    if (lst.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Refusing to overwrite symlink: ${resolved}`,
        { targetPath: resolved },
      );
    }
    if (!lst.isFile()) {
      throw new StateRootSecurityError(
        'NOT_A_REGULAR_FILE',
        `Refusing to overwrite non-regular file: ${resolved}`,
        { targetPath: resolved },
      );
    }
    assertOwnedByCurrentUid(lst, resolved);
  }
}

/**
 * Atomically writes a private `0o600` file via a unique same-directory temp file + `fchmodSync` + `fsyncSync`.
 * - When `noOverwrite: true`, publishes with `fs.linkSync(tmp, target)` so concurrent creators converge
 *   without ever exposing a 0-byte window or clobbering an existing file, and always unlinks `tmp`.
 * - When `noOverwrite: false` (default), publishes with `fs.renameSync(tmp, target)` after refusing symlinks.
 */
export function writePrivateFileAtomic(
  filePath: string,
  content: string | Uint8Array,
  options?: { noOverwrite?: boolean; mode?: number },
): 'written' | 'exists' {
  const resolved = path.resolve(filePath);
  const mode = options?.mode ?? PRIVATE_FILE_MODE;
  const noOverwrite = options?.noOverwrite ?? false;
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;

  rejectExistingSymlinkOrNonFile(resolved);

  const tmpPath = path.join(
    dir,
    `.${base}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
  );
  const createFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  let tmpMovedAway = false;
  try {
    fd = fs.openSync(tmpPath, createFlags, mode);
    if (isPosixPlatform()) {
      fs.fchmodSync(fd, mode);
    }
    writeAllSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    if (noOverwrite) {
      try {
        fs.linkSync(tmpPath, resolved);
        tryFsyncDirectory(dir);
        return 'written';
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'EEXIST') {
          return 'exists';
        }
        // Fallback only when filesystem does not support hard links.
        if (code === 'ENOTSUP' || code === 'EPERM' || code === 'EXDEV' || code === 'ENOSYS') {
          let directFd: number | undefined;
          try {
            directFd = fs.openSync(resolved, createFlags, mode);
            if (isPosixPlatform()) {
              fs.fchmodSync(directFd, mode);
            }
            writeAllSync(directFd, buf);
            fs.fsyncSync(directFd);
            tryFsyncDirectory(dir);
            return 'written';
          } catch (directErr) {
            if (getErrnoCode(directErr) === 'EEXIST') {
              return 'exists';
            }
            throw directErr;
          } finally {
            if (directFd !== undefined) {
              fs.closeSync(directFd);
            }
          }
        }
        throw err;
      }
    }

    rejectExistingSymlinkOrNonFile(resolved);
    fs.renameSync(tmpPath, resolved);
    tmpMovedAway = true;
    tryFsyncDirectory(dir);
    return 'written';
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    if (!tmpMovedAway) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}
