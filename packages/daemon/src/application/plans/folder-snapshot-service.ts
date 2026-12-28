import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EntityIdSchema, normalizeAllowPath, type TurnFsSnapshot } from '@agent-delegate/contracts';
import {
  assertPathContained,
  resolveFolderSnapshotDir,
  type StatePaths,
} from '../../config/index.js';
import type { TurnFsSnapshotsRepositoryPort as TurnFsSnapshotsRepository } from '../../ports/repositories.js';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import {
  type ComputedFolderDiffResult,
  type ComputeFolderDiffInput,
  computeFolderDiffFromManifest,
  readFolderBaselineFileBuffer,
  walkFolderDirectoryFiles,
} from './folder-diff-computer.js';
import {
  detectTextLineInfo,
  type FolderManifestFileEntry,
  hashFileStreamSync,
  isBinaryBuffer,
  MAX_FOLDER_FILE_BYTES,
  MAX_FOLDER_SNAPSHOTS_PER_WORKSPACE,
} from './folder-line-diff.js';
import { buildTurnSnapshotMetaEntry, parseTurnSnapshotMeta } from './snapshot-diff-helpers.js';

export interface CaptureFolderSnapshotInput {
  readonly workspaceId: string;
  readonly channelId?: string | null;
  readonly runId?: string | null;
  readonly roleCode?: string | null;
  readonly targetDir: string;
  readonly isInitialBaseline?: boolean;
  readonly confirmedBaseline?: boolean;
  readonly driverRunId?: string | null;
}

export interface CaptureFolderPostTurnSnapshotInput {
  readonly workspaceId: string;
  readonly channelId?: string | null;
  readonly runId?: string | null;
  readonly roleCode?: string | null;
  readonly targetDir: string;
  readonly driverRunId: string;
  readonly changedFiles: readonly string[];
}

export interface FolderSnapshotServiceOptions {
  readonly statePaths: StatePaths;
  readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

export class FolderSnapshotService {
  private readonly statePaths: StatePaths;
  private readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  private readonly now: () => string;
  private readonly idGenerator: () => string;

  constructor(options: FolderSnapshotServiceOptions) {
    this.statePaths = options.statePaths;
    this.turnSnapshotsRepo = options.turnSnapshotsRepo;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? (() => `tfs_${randomUUID()}`);
  }

  private normalizeRealTargetDir(targetDir: string): string {
    if (!targetDir || targetDir.includes('\0') || !fs.existsSync(targetDir)) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        `Folder snapshot target directory does not exist: ${String(targetDir)}`,
      );
    }
    return fs.realpathSync.native(targetDir);
  }

  captureFolderSnapshot(input: CaptureFolderSnapshotInput): TurnFsSnapshot {
    return this.captureFolderSnapshotInternal({
      ...input,
      ...(input.driverRunId !== undefined && input.driverRunId !== null
        ? { phase: 'before' as const }
        : {}),
    });
  }

  captureFolderPostTurnSnapshot(input: CaptureFolderPostTurnSnapshotInput): TurnFsSnapshot {
    const validWsId = EntityIdSchema.parse(input.workspaceId);
    const workspaceSnaps = this.turnSnapshotsRepo
      .listByWorkspace(validWsId)
      .filter((s) => s.kind === 'folder_snapshot' && s.rolledBackAt === null);
    const preSnap =
      workspaceSnaps.find((s) => {
        const meta = parseTurnSnapshotMeta(s);
        return meta?.driverRunId === input.driverRunId && meta.phase !== 'after';
      }) ??
      workspaceSnaps.find((s) => {
        const meta = parseTurnSnapshotMeta(s);
        return (
          meta?.phase !== 'after' &&
          (input.channelId === undefined ||
            input.channelId === null ||
            s.channelId === input.channelId)
        );
      });

    const normalizedChangedFiles = Array.from(
      new Set(
        input.changedFiles.map((p) => normalizeAllowPath(p.trim())).filter((p) => p.length > 0),
      ),
    ).sort();

    return this.captureFolderSnapshotInternal({
      workspaceId: validWsId,
      channelId: input.channelId ?? null,
      runId: input.runId ?? null,
      roleCode: input.roleCode ?? null,
      targetDir: input.targetDir,
      driverRunId: input.driverRunId,
      phase: 'after',
      beforeSnapshotId: preSnap?.id ?? null,
      changedFilesJson: JSON.stringify(normalizedChangedFiles),
    });
  }

  private captureFolderSnapshotInternal(
    input: CaptureFolderSnapshotInput & {
      readonly phase?: 'before' | 'after';
      readonly beforeSnapshotId?: string | null;
      readonly changedFilesJson?: string;
    },
  ): TurnFsSnapshot {
    const validWsId = EntityIdSchema.parse(input.workspaceId);
    const realTargetDir = this.normalizeRealTargetDir(input.targetDir);
    const snapshotId = EntityIdSchema.parse(this.idGenerator());

    fs.mkdirSync(this.statePaths.folderSnapshotsDir, { recursive: true, mode: 0o700 });
    const backupDir = resolveFolderSnapshotDir(this.statePaths, snapshotId);
    const filesDir = path.join(backupDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });

    const meta = buildTurnSnapshotMetaEntry({
      targetDir: realTargetDir,
      isInitialBaseline: input.isInitialBaseline ?? false,
      confirmedBaseline: input.confirmedBaseline ?? false,
      ...(input.driverRunId !== undefined && input.driverRunId !== null
        ? { driverRunId: input.driverRunId }
        : {}),
      ...(input.phase !== undefined ? { phase: input.phase } : {}),
      ...(input.beforeSnapshotId !== undefined ? { beforeSnapshotId: input.beforeSnapshotId } : {}),
    });

    const manifestEntries: FolderManifestFileEntry[] = [];
    const walkedFiles = walkFolderDirectoryFiles(realTargetDir);

    try {
      for (const f of walkedFiles) {
        if (f.size > MAX_FOLDER_FILE_BYTES) {
          manifestEntries.push({
            kind: 'file',
            filePath: f.relPath,
            isBinary: false,
            tooLarge: true,
            size: f.size,
            sha256: hashFileStreamSync(f.absPath),
            eol: '\n',
            trailingNewline: true,
          });
          continue;
        }

        const buf = fs.readFileSync(f.absPath);
        const binary = isBinaryBuffer(buf);
        const sha256 = createHash('sha256').update(buf).digest('hex');

        const dstPath = path.join(filesDir, ...f.relPath.split('/'));
        assertPathContained(filesDir, dstPath);
        fs.mkdirSync(path.dirname(dstPath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(dstPath, buf, { mode: 0o600 });

        if (binary) {
          manifestEntries.push({
            kind: 'file',
            filePath: f.relPath,
            isBinary: true,
            tooLarge: false,
            size: buf.byteLength,
            sha256,
            eol: '\n',
            trailingNewline: false,
          });
        } else {
          const info = detectTextLineInfo(buf.toString('utf8'));
          manifestEntries.push({
            kind: 'file',
            filePath: f.relPath,
            isBinary: false,
            tooLarge: false,
            size: buf.byteLength,
            sha256,
            eol: info.eol,
            trailingNewline: info.trailingNewline,
          });
        }
      }

      const snapshot = this.turnSnapshotsRepo.create({
        id: snapshotId,
        workspaceId: validWsId,
        channelId: input.channelId ?? null,
        runId: input.runId ?? null,
        roleCode: input.roleCode ?? null,
        kind: 'folder_snapshot',
        treeOid: null,
        backupDir,
        baselineManifestJson: JSON.stringify([meta, ...manifestEntries]),
        changedFilesJson: input.changedFilesJson ?? '[]',
        createdAt: this.now(),
      });

      this.pruneFolderSnapshots(validWsId);
      return snapshot;
    } catch (err) {
      fs.rmSync(backupDir, { recursive: true, force: true });
      throw err;
    }
  }

  pruneFolderSnapshots(workspaceId: string): number {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const allFolder = this.turnSnapshotsRepo
      .listByWorkspace(validWsId)
      .filter((s) => s.kind === 'folder_snapshot');

    if (allFolder.length <= MAX_FOLDER_SNAPSHOTS_PER_WORKSPACE) {
      return 0;
    }

    const protectedIds = new Set<string>();
    let latestConfirmedIdx = -1;
    let latestTurnProtected = false;
    const seenRoleCodes = new Set<string>();

    const protectWithPairedBefore = (snap: TurnFsSnapshot): void => {
      protectedIds.add(snap.id);
      const beforeId = parseTurnSnapshotMeta(snap)?.beforeSnapshotId;
      if (beforeId) {
        protectedIds.add(beforeId);
      }
    };

    for (let i = 0; i < allFolder.length; i += 1) {
      const snap = allFolder[i]!;
      const meta = parseTurnSnapshotMeta(snap);

      if (meta?.isInitialBaseline) {
        protectWithPairedBefore(snap);
      }
      if (meta?.confirmedBaseline && latestConfirmedIdx === -1) {
        latestConfirmedIdx = i;
        protectWithPairedBefore(snap);
      }
      if (snap.rolledBackAt === null) {
        if (!latestTurnProtected) {
          protectWithPairedBefore(snap);
          latestTurnProtected = true;
        }
        if (snap.roleCode !== null && !seenRoleCodes.has(snap.roleCode)) {
          seenRoleCodes.add(snap.roleCode);
          protectWithPairedBefore(snap);
        }
      }
    }

    const boundIdx = latestConfirmedIdx >= 0 ? latestConfirmedIdx : allFolder.length;
    for (let i = boundIdx - 1; i >= 0; i -= 1) {
      const snap = allFolder[i]!;
      if (snap.rolledBackAt === null) {
        protectWithPairedBefore(snap);
        break;
      }
    }
    if (latestConfirmedIdx === -1) {
      for (let i = allFolder.length - 1; i >= 0; i -= 1) {
        if (allFolder[i]!.rolledBackAt === null) {
          protectWithPairedBefore(allFolder[i]!);
          break;
        }
      }
    }

    let remaining = allFolder.length;
    let prunedCount = 0;
    for (
      let i = allFolder.length - 1;
      i >= 0 && remaining > MAX_FOLDER_SNAPSHOTS_PER_WORKSPACE;
      i -= 1
    ) {
      const snap = allFolder[i]!;
      if (protectedIds.has(snap.id)) {
        continue;
      }
      this.turnSnapshotsRepo.delete(snap.id);
      if (snap.backupDir !== null) {
        try {
          const resolved = path.resolve(snap.backupDir);
          assertPathContained(this.statePaths.folderSnapshotsDir, resolved);
          fs.rmSync(resolved, { recursive: true, force: true });
        } catch {
          // Best-effort backup directory removal.
        }
      }
      remaining -= 1;
      prunedCount += 1;
    }

    return prunedCount;
  }

  readBaselineFileBuffer(baselineSnapshot: TurnFsSnapshot, relPath: string): Buffer | null {
    return readFolderBaselineFileBuffer(baselineSnapshot, relPath);
  }

  computeFolderDiff(input: ComputeFolderDiffInput): ComputedFolderDiffResult {
    const realTargetDir = this.normalizeRealTargetDir(input.targetDir);
    return computeFolderDiffFromManifest(realTargetDir, input);
  }
}
