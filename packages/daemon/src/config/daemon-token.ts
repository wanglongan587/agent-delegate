import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDirectory,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from './fs-security.js';
import type { StatePaths } from './state-paths.js';

export const DAEMON_TOKEN_BYTE_LENGTH = 32;
export const DAEMON_TOKEN_HEX_LENGTH = 64;
export const DAEMON_TOKEN_REGEX = /^[0-9a-f]{64}$/;

export function generateDaemonToken(): string {
  return crypto.randomBytes(DAEMON_TOKEN_BYTE_LENGTH).toString('hex');
}

export function isValidDaemonToken(value: unknown): value is string {
  return typeof value === 'string' && DAEMON_TOKEN_REGEX.test(value);
}

function parseDaemonTokenContent(raw: string, tokenPath: string): string {
  // Strip at most one single trailing LF or CRLF (we write without trailing newline).
  const normalized = raw.replace(/\r?\n$/, '');
  if (!DAEMON_TOKEN_REGEX.test(normalized)) {
    throw new StateRootSecurityError(
      'INVALID_TOKEN',
      `Invalid daemon_token format at ${tokenPath}: expected 64 lowercase hexadecimal characters.`,
      { targetPath: tokenPath },
    );
  }
  return normalized;
}

/**
 * Reads and validates `<stateDir>/daemon_token` without following symlinks.
 * Returns `null` if the file does not exist (`ENOENT`).
 * Throws `StateRootSecurityError` on symlinks, non-regular files, wrong UID, or invalid format.
 */
export function readDaemonToken(paths: StatePaths): string | null {
  const opened = openExistingRegularFileNoFollow(paths.tokenPath);
  if (opened === null) {
    return null;
  }
  try {
    const raw = readFileFromFdUtf8(opened.fd);
    return parseDaemonTokenContent(raw, paths.tokenPath);
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * Idempotently loads or atomically creates `<stateDir>/daemon_token` (`0o600`, 64-char lowercase hex).
 * - Safe against concurrent multi-process startup via temp-file + `fsyncSync` + `fs.linkSync`
 *   (zero 0-byte window, zero `.tmp` residue, all racing initializers converge on the same token).
 * - Repairs overly permissive modes on existing user-owned token files via `fchmodSync(fd, 0o600)`.
 * - Refuses symlinks, non-regular files, wrong POSIX UID, and corrupted token contents.
 */
export function ensureDaemonToken(paths: StatePaths): string {
  const parentDir = path.dirname(paths.stateDir);
  if (parentDir !== paths.stateDir) {
    fs.mkdirSync(parentDir, { recursive: true });
  }
  ensurePrivateDirectory(paths.stateDir);

  const existing = openExistingRegularFileNoFollow(paths.tokenPath, {
    repairMode: PRIVATE_FILE_MODE,
  });
  if (existing !== null) {
    try {
      const raw = readFileFromFdUtf8(existing.fd);
      return parseDaemonTokenContent(raw, paths.tokenPath);
    } finally {
      fs.closeSync(existing.fd);
    }
  }

  const candidate = generateDaemonToken();
  const outcome = writePrivateFileAtomic(paths.tokenPath, candidate, {
    noOverwrite: true,
    mode: PRIVATE_FILE_MODE,
  });

  if (outcome === 'written') {
    return candidate;
  }

  // Lost creation race to a concurrent initializer; read and validate the winning token.
  const winner = openExistingRegularFileNoFollow(paths.tokenPath, {
    repairMode: PRIVATE_FILE_MODE,
  });
  if (winner === null) {
    throw new StateRootSecurityError(
      'INVALID_TOKEN',
      `daemon_token disappeared concurrently during initialization at ${paths.tokenPath}.`,
      { targetPath: paths.tokenPath },
    );
  }
  try {
    const raw = readFileFromFdUtf8(winner.fd);
    return parseDaemonTokenContent(raw, paths.tokenPath);
  } finally {
    fs.closeSync(winner.fd);
  }
}
