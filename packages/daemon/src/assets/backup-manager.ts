import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AssetBackupEntry,
  AssetBackupEntrySchema,
  type AssetKind,
  type AssetTargetCliId,
  type RollbackBackupResponse,
} from '@agent-delegate/shared';
import {
  assertOwnedByCurrentUid,
  assertPathContained,
  assertValidPathInput,
  ensurePrivateDirectory,
  getErrnoCode,
  isPosixPlatform,
  openExistingRegularFileNoFollow,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  StateRootSecurityError,
  writeAllSync,
} from '../config/index.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { assertSafeAssetSlug } from './cli-target-paths.js';

export const DEFAULT_MAX_BACKUPS = 30;
const RENAME_MAX_RETRIES = 3;
const RENAME_BASE_DELAY_MS = 15;

const SYNC_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) {
    return;
  }
  Atomics.wait(SYNC_SLEEP_VIEW, 0, 0, ms);
}

function isRetryableWindowsRenameError(err: unknown): boolean {
  const code = getErrnoCode(err);
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

export function computeSha256Hex(data: string | Uint8Array): string {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function computeDirectoryCompositeSha256(fileChecksums: Readonly<Record<string, string>>): string {
  const hash = crypto.createHash('sha256');
  const sortedKeys = Object.keys(fileChecksums).sort((a, b) => a.localeCompare(b));
  for (const key of sortedKeys) {
    hash.update(`${key}\0${fileChecksums[key]!}\n`, 'utf8');
  }
  return hash.digest('hex');
}

function renameSyncWithRetry(srcPath: string, destPath: string): void {
  for (let attempt = 0; attempt <= RENAME_MAX_RETRIES; attempt += 1) {
    try {
      fs.renameSync(srcPath, destPath);
      return;
    } catch (err) {
      if (attempt < RENAME_MAX_RETRIES && isRetryableWindowsRenameError(err)) {
        sleepSyncMs(RENAME_BASE_DELAY_MS * Math.pow(3, attempt));
        continue;
      }
      throw err;
    }
  }
}

function lstatIfExists(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function rejectSymlinkOrNonRegularTarget(resolved: string): void {
  const lst = lstatIfExists(resolved);
  if (lst === null) {
    return;
  }
  if (lst.isSymbolicLink()) {
    throw new StateRootSecurityError(
      'SYMLINK_REJECTED',
      `Refusing symlink at target path: ${resolved}`,
      { targetPath: resolved },
    );
  }
  if (!lst.isFile()) {
    throw new StateRootSecurityError(
      'NOT_A_REGULAR_FILE',
      `Refusing non-regular file at target path: ${resolved}`,
      { targetPath: resolved },
    );
  }
  assertOwnedByCurrentUid(lst, resolved);
}

/**
 * Atomically writes `content` to `filePath` using a unique same-directory temp file,
 * `fsyncSync`, and `renameSync` with exponential backoff retry on Windows `EPERM`/`EBUSY`.
 */
export function writeTempThenRenameWithRetry(
  filePath: string,
  content: string | Uint8Array,
  options?: { readonly mode?: number },
): void {
  assertValidPathInput(filePath, 'filePath');
  const resolved = path.resolve(filePath);
  const mode = options?.mode ?? PRIVATE_FILE_MODE;
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;

  fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  rejectSymlinkOrNonRegularTarget(resolved);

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
  let renamed = false;
  try {
    fd = fs.openSync(tmpPath, createFlags, mode);
    if (isPosixPlatform()) {
      fs.fchmodSync(fd, mode);
    }
    writeAllSync(fd, buf);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    rejectSymlinkOrNonRegularTarget(resolved);
    renameSyncWithRetry(tmpPath, resolved);
    renamed = true;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
    if (!renamed) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}

function readRegularFileBytesNoFollow(filePath: string): Buffer {
  const opened = openExistingRegularFileNoFollow(filePath);
  if (opened === null) {
    throw new DaemonServiceError(404, 'FILE_NOT_FOUND', `File does not exist: ${filePath}`);
  }
  try {
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(8192);
    for (;;) {
      const n = fs.readSync(opened.fd, scratch, 0, scratch.length, null);
      if (n === 0) {
        break;
      }
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    return Buffer.concat(chunks);
  } finally {
    fs.closeSync(opened.fd);
  }
}

function collectAndCopyTree(
  srcDir: string,
  destTreeDir: string,
): Record<string, string> {
  const realSrcDir = fs.realpathSync(srcDir);
  const fileChecksums: Record<string, string> = {};

  const walk = (currentSrc: string, currentDest: string, relParts: readonly string[]): void => {
    const entries = fs
      .readdirSync(currentSrc, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const srcEntry = path.join(currentSrc, entry.name);
      const destEntry = path.join(currentDest, entry.name);
      const nextRelParts = [...relParts, entry.name];
      assertPathContained(destTreeDir, destEntry);

      const st = fs.lstatSync(srcEntry);
      if (st.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = fs.realpathSync(srcEntry);
        } catch (err) {
          throw new StateRootSecurityError(
            'SYMLINK_REJECTED',
            `Rejected dangling symlink inside directory tree: ${srcEntry}`,
            { targetPath: srcEntry, cause: err },
          );
        }
        try {
          assertPathContained(realSrcDir, realTarget);
        } catch (err) {
          throw new StateRootSecurityError(
            'SYMLINK_REJECTED',
            `Rejected external symlink inside directory tree: ${srcEntry} -> ${realTarget}`,
            { targetPath: srcEntry, cause: err },
          );
        }
        const targetStat = fs.statSync(realTarget);
        assertOwnedByCurrentUid(targetStat, realTarget);
        if (targetStat.isFile()) {
          const bytes = fs.readFileSync(realTarget);
          const relPosix = nextRelParts.join('/');
          fileChecksums[relPosix] = computeSha256Hex(bytes);
          writeTempThenRenameWithRetry(destEntry, bytes, { mode: PRIVATE_FILE_MODE });
        }
        continue;
      }

      assertOwnedByCurrentUid(st, srcEntry);
      if (st.isDirectory()) {
        ensurePrivateDirectory(destEntry);
        walk(srcEntry, destEntry, nextRelParts);
      } else if (st.isFile()) {
        const bytes = readRegularFileBytesNoFollow(srcEntry);
        const relPosix = nextRelParts.join('/');
        fileChecksums[relPosix] = computeSha256Hex(bytes);
        writeTempThenRenameWithRetry(destEntry, bytes, { mode: PRIVATE_FILE_MODE });
      }
    }
  };

  ensurePrivateDirectory(destTreeDir);
  walk(realSrcDir, destTreeDir, []);
  return fileChecksums;
}

function verifyTreeChecksums(treeDir: string): Record<string, string> {
  const realTreeDir = fs.realpathSync(treeDir);
  const actualChecksums: Record<string, string> = {};

  const walk = (currentDir: string, relParts: readonly string[]): void => {
    const entries = fs
      .readdirSync(currentDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const entryPath = path.join(currentDir, entry.name);
      const nextRelParts = [...relParts, entry.name];
      const st = fs.lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Unexpected symlink inside backup tree: ${entryPath}`,
          { targetPath: entryPath },
        );
      }
      assertOwnedByCurrentUid(st, entryPath);
      if (st.isDirectory()) {
        walk(entryPath, nextRelParts);
      } else if (st.isFile()) {
        const bytes = readRegularFileBytesNoFollow(entryPath);
        actualChecksums[nextRelParts.join('/')] = computeSha256Hex(bytes);
      }
    }
  };

  walk(realTreeDir, []);
  return actualChecksums;
}

export interface BackupManagerOptions {
  readonly backupsDir: string;
  readonly maxBackups?: number;
  readonly now?: () => Date;
}

export interface CreateBackupInput {
  readonly reason: AssetBackupEntry['reason'];
  readonly assetKind: AssetKind;
  readonly assetId: string;
  readonly targetCli: AssetTargetCliId;
  readonly targetPath: string;
  readonly summary: string;
  readonly allowedSymlinkTargetRoot?: string;
}

/**
 * Manages atomic pre-write asset snapshots under `StatePaths.libraryBackupsDir`
 * with a rolling cap of 30 entries and verified rollback.
 */
export class BackupManager {
  private readonly backupsDir: string;
  private readonly maxBackups: number;
  private readonly now: () => Date;

  constructor(options: BackupManagerOptions) {
    assertValidPathInput(options.backupsDir, 'backupsDir');
    this.backupsDir = path.resolve(options.backupsDir);
    const cap = options.maxBackups ?? DEFAULT_MAX_BACKUPS;
    if (!Number.isSafeInteger(cap) || cap < 1) {
      throw new RangeError(`maxBackups must be a positive safe integer, received ${String(cap)}.`);
    }
    this.maxBackups = cap;
    this.now = options.now ?? (() => new Date());
  }

  private ensureBackupsRoot(): void {
    const parent = path.dirname(this.backupsDir);
    if (parent !== this.backupsDir) {
      fs.mkdirSync(parent, { recursive: true });
    }
    ensurePrivateDirectory(this.backupsDir);
  }

  createBackup(input: CreateBackupInput): AssetBackupEntry {
    assertValidPathInput(input.targetPath, 'targetPath');
    const resolvedTarget = path.resolve(input.targetPath);

    this.ensureBackupsRoot();
    const createdDate = this.now();
    const createdAt = createdDate.toISOString();
    const timestampCompact = createdAt.replace(/[-:.]/g, '');
    const backupId = `${timestampCompact}_${crypto.randomUUID().slice(0, 8)}`;
    const backupDir = path.join(this.backupsDir, backupId);
    assertPathContained(this.backupsDir, backupDir);
    ensurePrivateDirectory(backupDir);

    let success = false;
    try {
      const targetStat = lstatIfExists(resolvedTarget);
      let storageKind: 'single_file' | 'directory_tree' =
        input.assetKind === 'skill' ? 'directory_tree' : 'single_file';
      let originalExisted = false;
      let originalSha256: string | null = null;
      let fileChecksums: Record<string, string> | undefined;

      if (targetStat !== null) {
        if (targetStat.isSymbolicLink()) {
          if (input.assetKind === 'skill' && input.allowedSymlinkTargetRoot !== undefined) {
            let realTarget: string;
            let realAllowed: string;
            try {
              realTarget = fs.realpathSync(resolvedTarget);
              realAllowed = fs.realpathSync(input.allowedSymlinkTargetRoot);
              assertPathContained(realAllowed, realTarget);
            } catch (err) {
              throw new StateRootSecurityError(
                'SYMLINK_REJECTED',
                `Refusing to back up escaping or dangling symlink skill target: ${resolvedTarget}`,
                { targetPath: resolvedTarget, cause: err },
              );
            }
            originalExisted = true;
            storageKind = 'directory_tree';
            const treeDir = path.join(backupDir, 'tree');
            assertPathContained(backupDir, treeDir);
            fileChecksums = collectAndCopyTree(realTarget, treeDir);
            originalSha256 = computeDirectoryCompositeSha256(fileChecksums);
          } else {
            throw new StateRootSecurityError(
              'SYMLINK_REJECTED',
              `Refusing to back up symlink target: ${resolvedTarget}`,
              { targetPath: resolvedTarget },
            );
          }
        } else if (targetStat.isDirectory()) {
          assertOwnedByCurrentUid(targetStat, resolvedTarget);
          originalExisted = true;
          storageKind = 'directory_tree';
          const treeDir = path.join(backupDir, 'tree');
          assertPathContained(backupDir, treeDir);
          fileChecksums = collectAndCopyTree(resolvedTarget, treeDir);
          originalSha256 = computeDirectoryCompositeSha256(fileChecksums);
        } else if (targetStat.isFile()) {
          assertOwnedByCurrentUid(targetStat, resolvedTarget);
          originalExisted = true;
          storageKind = 'single_file';
          const bytes = readRegularFileBytesNoFollow(resolvedTarget);
          originalSha256 = computeSha256Hex(bytes);
          const payloadPath = path.join(backupDir, 'payload.bin');
          assertPathContained(backupDir, payloadPath);
          writeTempThenRenameWithRetry(payloadPath, bytes, { mode: PRIVATE_FILE_MODE });
        } else {
          throw new StateRootSecurityError(
            'NOT_A_REGULAR_FILE',
            `Refusing to back up special non-regular file: ${resolvedTarget}`,
            { targetPath: resolvedTarget },
          );
        }
      }

      const manifest = AssetBackupEntrySchema.parse({
        backupId,
        createdAt,
        reason: input.reason,
        assetKind: input.assetKind,
        assetId: input.assetId,
        targetCli: input.targetCli,
        targetPath: resolvedTarget,
        storageKind,
        originalExisted,
        originalSha256,
        ...(fileChecksums !== undefined ? { fileChecksums } : {}),
        summary: input.summary,
      });

      const manifestPath = path.join(backupDir, 'manifest.json');
      assertPathContained(backupDir, manifestPath);
      writeTempThenRenameWithRetry(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: PRIVATE_FILE_MODE,
      });

      success = true;
      this.pruneExcessBackups();
      return manifest;
    } finally {
      if (!success) {
        try {
          fs.rmSync(backupDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of failed backup staging dir.
        }
      }
    }
  }

  private readAllValidManifests(): AssetBackupEntry[] {
    const rootStat = lstatIfExists(this.backupsDir);
    if (rootStat === null) {
      return [];
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new StateRootSecurityError(
        rootStat.isSymbolicLink() ? 'SYMLINK_REJECTED' : 'NOT_A_DIRECTORY',
        `Invalid backups root directory: ${this.backupsDir}`,
        { targetPath: this.backupsDir },
      );
    }

    const entries = fs.readdirSync(this.backupsDir, { withFileTypes: true });
    const manifests: AssetBackupEntry[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const dirPath = path.join(this.backupsDir, entry.name);
      const manifestPath = path.join(dirPath, 'manifest.json');
      const opened = openExistingRegularFileNoFollow(manifestPath);
      if (opened === null) {
        continue;
      }
      try {
        const raw = fs.readFileSync(opened.fd, 'utf8');
        const parsed = AssetBackupEntrySchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          manifests.push(parsed.data);
        }
      } catch {
        // Skip malformed manifest entries during listing/pruning.
      } finally {
        fs.closeSync(opened.fd);
      }
    }
    return manifests;
  }

  private pruneExcessBackups(): void {
    const all = this.readAllValidManifests();
    if (all.length <= this.maxBackups) {
      return;
    }
    // Sort oldest-first so excess entries at the front are pruned.
    const oldestFirst = [...all].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.backupId.localeCompare(b.backupId),
    );
    const excessCount = oldestFirst.length - this.maxBackups;
    for (let i = 0; i < excessCount; i += 1) {
      const victim = oldestFirst[i]!;
      try {
        const safeId = assertSafeAssetSlug(victim.backupId, 'backupId');
        const victimDir = path.join(this.backupsDir, safeId);
        assertPathContained(this.backupsDir, victimDir);
        fs.rmSync(victimDir, { recursive: true, force: true });
      } catch {
        // Best-effort pruning of oldest backup.
      }
    }
  }

  listBackups(limit: number = DEFAULT_MAX_BACKUPS): AssetBackupEntry[] {
    const all = this.readAllValidManifests();
    const newestFirst = [...all].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.backupId.localeCompare(a.backupId),
    );
    return newestFirst.slice(0, Math.max(0, limit));
  }

  rollbackBackup(backupId: string): RollbackBackupResponse {
    const safeId = assertSafeAssetSlug(backupId, 'backupId');
    const backupDir = path.join(this.backupsDir, safeId);
    assertPathContained(this.backupsDir, backupDir);

    const manifestPath = path.join(backupDir, 'manifest.json');
    assertPathContained(backupDir, manifestPath);
    const openedManifest = openExistingRegularFileNoFollow(manifestPath);
    if (openedManifest === null) {
      throw new DaemonServiceError(404, 'BACKUP_NOT_FOUND', `Backup "${backupId}" not found.`);
    }

    let manifest: AssetBackupEntry;
    try {
      const rawJson = fs.readFileSync(openedManifest.fd, 'utf8');
      manifest = AssetBackupEntrySchema.parse(JSON.parse(rawJson));
    } catch (err) {
      throw new DaemonServiceError(500, 'BACKUP_CORRUPTED', `Backup "${backupId}" manifest is invalid.`, {
        cause: err,
      });
    } finally {
      fs.closeSync(openedManifest.fd);
    }

    const targetPath = path.resolve(manifest.targetPath);
    const targetStat = lstatIfExists(targetPath);

    if (targetStat !== null && targetStat.isSymbolicLink()) {
      const allowManagedJunctionRemoval =
        manifest.assetKind === 'skill' && manifest.originalExisted === false;
      if (!allowManagedJunctionRemoval) {
        throw new StateRootSecurityError(
          'SYMLINK_REJECTED',
          `Refusing rollback through unexpected symlink target: ${targetPath}`,
          { targetPath },
        );
      }
    }

    if (!manifest.originalExisted) {
      if (targetStat !== null) {
        if (targetStat.isSymbolicLink()) {
          fs.unlinkSync(targetPath);
        } else {
          fs.rmSync(targetPath, { recursive: true, force: true });
        }
      }
      return {
        backupId: manifest.backupId,
        restoredPath: manifest.targetPath,
        restoredSha256: null,
        removedIfNew: true,
      };
    }

    if (manifest.storageKind === 'single_file') {
      const payloadPath = path.join(backupDir, 'payload.bin');
      assertPathContained(backupDir, payloadPath);
      const payloadBytes = readRegularFileBytesNoFollow(payloadPath);
      const actualSha = computeSha256Hex(payloadBytes);
      if (manifest.originalSha256 === null || actualSha !== manifest.originalSha256) {
        throw new DaemonServiceError(
          500,
          'BACKUP_CORRUPTED',
          `Backup "${backupId}" payload checksum mismatch.`,
        );
      }
      writeTempThenRenameWithRetry(targetPath, payloadBytes, { mode: PRIVATE_FILE_MODE });
      return {
        backupId: manifest.backupId,
        restoredPath: manifest.targetPath,
        restoredSha256: manifest.originalSha256,
        removedIfNew: false,
      };
    }

    // directory_tree rollback: verify tree checksums BEFORE mutating targetPath.
    const treeDir = path.join(backupDir, 'tree');
    assertPathContained(backupDir, treeDir);
    const treeStat = lstatIfExists(treeDir);
    if (treeStat === null || treeStat.isSymbolicLink() || !treeStat.isDirectory()) {
      throw new DaemonServiceError(
        500,
        'BACKUP_CORRUPTED',
        `Backup "${backupId}" directory tree is missing or invalid.`,
      );
    }

    const actualFileChecksums = verifyTreeChecksums(treeDir);
    const actualComposite = computeDirectoryCompositeSha256(actualFileChecksums);
    const expectedChecksums = manifest.fileChecksums ?? {};
    const expectedKeys = Object.keys(expectedChecksums).sort();
    const actualKeys = Object.keys(actualFileChecksums).sort();

    if (
      manifest.originalSha256 === null ||
      actualComposite !== manifest.originalSha256 ||
      expectedKeys.length !== actualKeys.length ||
      expectedKeys.some((k, idx) => k !== actualKeys[idx] || expectedChecksums[k] !== actualFileChecksums[k])
    ) {
      throw new DaemonServiceError(
        500,
        'BACKUP_CORRUPTED',
        `Backup "${backupId}" directory tree checksum mismatch.`,
      );
    }

    const parentDir = path.dirname(targetPath);
    fs.mkdirSync(parentDir, { recursive: true, mode: PRIVATE_DIR_MODE });

    const stagingDir = path.join(
      parentDir,
      `.restore.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
    );
    const prevBakDir = path.join(
      parentDir,
      `.restore.bak.${process.pid}.${crypto.randomBytes(8).toString('hex')}`,
    );
    assertPathContained(parentDir, stagingDir);
    assertPathContained(parentDir, prevBakDir);

    let staged = false;
    let movedExisting = false;
    try {
      collectAndCopyTree(treeDir, stagingDir);
      staged = true;

      if (targetStat !== null) {
        renameSyncWithRetry(targetPath, prevBakDir);
        movedExisting = true;
      }

      renameSyncWithRetry(stagingDir, targetPath);
      staged = false;

      if (movedExisting) {
        try {
          fs.rmSync(prevBakDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of previous target dir.
        }
      }
    } catch (err) {
      if (movedExisting && lstatIfExists(targetPath) === null) {
        try {
          renameSyncWithRetry(prevBakDir, targetPath);
        } catch {
          // Best-effort restore on failure.
        }
      }
      throw err;
    } finally {
      if (staged) {
        try {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // Ignore staging cleanup error.
        }
      }
    }

    return {
      backupId: manifest.backupId,
      restoredPath: manifest.targetPath,
      restoredSha256: manifest.originalSha256,
      removedIfNew: false,
    };
  }
}
