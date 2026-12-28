import fs from 'node:fs';
import path from 'node:path';
import { getUtf8ByteLength, MAX_MEMORY_MARKDOWN_BYTES } from '@agent-delegate/contracts';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  ensurePrivateDirectory,
  getErrnoCode,
  openExistingRegularFileNoFollow,
  PRIVATE_FILE_MODE,
  readFileFromFdUtf8,
  StateRootSecurityError,
  writePrivateFileAtomic,
} from '../../config/index.js';
import type {
  MarkdownMemoryReadResult,
  MemoryFilesPort,
  WriteMarkdownMemoryOptions,
} from '../../ports/local-fs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';

/**
 * Reads a UTF-8 Markdown memory file without following symlinks (`O_NOFOLLOW`),
 * enforcing `MAX_MEMORY_MARKDOWN_BYTES` (1 MiB) via `fstatSync` and UTF-8 byte count.
 * Returns `{ contentMarkdown: '', updatedAt: null }` when the file does not exist (`ENOENT`).
 */
export function readMarkdownMemory(filePath: string): MarkdownMemoryReadResult {
  assertValidPathInput(filePath, 'memoryFilePath');
  const resolved = path.resolve(filePath);
  const opened = openExistingRegularFileNoFollow(resolved);
  if (opened === null) {
    return { contentMarkdown: '', updatedAt: null };
  }

  try {
    const stat = fs.fstatSync(opened.fd);
    if (stat.size > MAX_MEMORY_MARKDOWN_BYTES) {
      throw new DaemonServiceError(
        400,
        'MEMORY_TOO_LARGE',
        `Memory file exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes): ${resolved}`,
        {
          details: {
            targetPath: resolved,
            maxBytes: MAX_MEMORY_MARKDOWN_BYTES,
            actualBytes: stat.size,
          },
        },
      );
    }

    const contentMarkdown = readFileFromFdUtf8(opened.fd);
    const utf8ByteLength = getUtf8ByteLength(contentMarkdown);
    if (utf8ByteLength > MAX_MEMORY_MARKDOWN_BYTES) {
      throw new DaemonServiceError(
        400,
        'MEMORY_TOO_LARGE',
        `Memory file exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes): ${resolved}`,
        {
          details: {
            targetPath: resolved,
            maxBytes: MAX_MEMORY_MARKDOWN_BYTES,
            actualBytes: utf8ByteLength,
          },
        },
      );
    }

    return {
      contentMarkdown,
      updatedAt: stat.mtime.toISOString(),
    };
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * Validates `MAX_MEMORY_MARKDOWN_BYTES` (1 MiB UTF-8), ensures the immediate parent directory
 * exists with mode `0700`, and atomically writes `0600` Markdown content without following symlinks.
 * Returns the file's ISO-8601 `mtime` timestamp.
 */
export function writeMarkdownMemory(
  filePath: string,
  contentMarkdown: string,
  opts?: WriteMarkdownMemoryOptions,
): string {
  assertValidPathInput(filePath, 'memoryFilePath');
  const utf8ByteLength = getUtf8ByteLength(contentMarkdown);
  if (utf8ByteLength > MAX_MEMORY_MARKDOWN_BYTES) {
    throw new DaemonServiceError(
      400,
      'MEMORY_TOO_LARGE',
      `Markdown memory exceeds maximum allowed size (${MAX_MEMORY_MARKDOWN_BYTES} bytes).`,
      { details: { maxBytes: MAX_MEMORY_MARKDOWN_BYTES, actualBytes: utf8ByteLength } },
    );
  }

  const resolved = path.resolve(filePath);
  ensurePrivateDirectory(path.dirname(resolved));

  writePrivateFileAtomic(resolved, contentMarkdown, {
    noOverwrite: opts?.noOverwrite ?? false,
    mode: PRIVATE_FILE_MODE,
  });

  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing symlink after writing memory file: ${resolved}`,
      { targetPath: resolved },
    );
  }
  return stat.mtime.toISOString();
}

/**
 * Initializes an empty `0600` Markdown memory file when absent (`noOverwrite: true`),
 * safely ignoring `EEXIST` if already initialized.
 */
export function initializeEmptyMarkdownMemory(filePath: string): void {
  writeMarkdownMemory(filePath, '', { noOverwrite: true });
}

/**
 * Safely deletes a regular non-symlink Markdown memory file contained inside `expectedParentDir`.
 * Ignores `ENOENT` if already removed.
 */
export function removeMemoryFileIfPresent(filePath: string, expectedParentDir: string): void {
  assertValidPathInput(filePath, 'memoryFilePath');
  assertValidPathInput(expectedParentDir, 'expectedParentDir');

  const resolvedParent = path.resolve(expectedParentDir);
  const resolvedFile = path.resolve(filePath);
  assertPathContained(resolvedParent, resolvedFile);

  let parentStat: fs.Stats | null = null;
  try {
    parentStat = fs.lstatSync(resolvedParent);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }
  if (parentStat !== null) {
    if (parentStat.isSymbolicLink()) {
      throw new StateRootSecurityError(
        'SYMLINK_REJECTED',
        `Expected non-symlink parent directory: ${resolvedParent}`,
        { targetPath: resolvedParent },
      );
    }
    if (!parentStat.isDirectory()) {
      throw new StateRootSecurityError(
        'NOT_A_DIRECTORY',
        `Expected parent directory: ${resolvedParent}`,
        { targetPath: resolvedParent },
      );
    }
  }

  let fileStat: fs.Stats;
  try {
    fileStat = fs.lstatSync(resolvedFile);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (fileStat.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing to unlink symlink memory file: ${resolvedFile}`,
      { targetPath: resolvedFile },
    );
  }
  if (!fileStat.isFile()) {
    throw new StateRootSecurityError(
      'NOT_A_REGULAR_FILE',
      `Refusing to unlink non-regular memory file: ${resolvedFile}`,
      { targetPath: resolvedFile },
    );
  }
  assertOwnedByCurrentUid(fileStat, resolvedFile);

  const realParent = fs.realpathSync(resolvedParent);
  const realFile = fs.realpathSync(resolvedFile);
  assertPathContained(realParent, realFile);

  try {
    fs.unlinkSync(resolvedFile);
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') {
      throw err;
    }
  }
}

export const memoryFilesAdapter: MemoryFilesPort = {
  readMarkdownMemory,
  writeMarkdownMemory,
  initializeEmptyMarkdownMemory,
  removeMemoryFileIfPresent,
};
