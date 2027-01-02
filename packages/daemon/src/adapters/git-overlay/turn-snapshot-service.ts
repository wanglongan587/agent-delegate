import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffFileEntry,
  type DiffHunk,
  EntityIdSchema,
  normalizeAllowPath,
  type TurnFsSnapshot,
} from '@agent-delegate/contracts';
import type { StatePaths } from '../../config/index.js';
import type { TurnFsSnapshotsRepositoryPort as TurnFsSnapshotsRepository } from '../../ports/repositories.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import {
  buildTurnSnapshotMetaEntry,
  computeLiveDiskSha256,
  isUnbornNestedGitRepo,
  MAX_DIFF_BYTES,
  parseNameStatusZ,
  parseNumstatZ,
  parseTurnSnapshotMeta,
  parseUnifiedDiffToHunksByFile,
  truncateUtf8BufferAtLineBoundary,
} from './snapshot-diff-helpers.js';
import { EMPTY_GIT_TREE_OID } from './worktree-types.js';
import type { WorktreeManager } from './worktree-manager.js';

const MAX_SNAPSHOT_UNTRACKED_FILES = 5_000;
const MAX_SNAPSHOT_UNTRACKED_BYTES = 100 * 1024 * 1024; // 100 MiB

interface CaptureGitSnapshotInput {
  readonly workspaceId: string;
  readonly channelId?: string | null;
  readonly runId?: string | null;
  readonly roleCode?: string | null;
  readonly targetDir: string;
  readonly worktreeSnapshotId?: string | null;
  readonly planId?: string | null;
  readonly subtaskId?: string | null;
  readonly isInitialBaseline?: boolean;
  readonly confirmedBaseline?: boolean;
  readonly driverRunId?: string | null;
}

interface CaptureGitPostTurnSnapshotInput {
  readonly workspaceId: string;
  readonly channelId?: string | null;
  readonly runId?: string | null;
  readonly roleCode?: string | null;
  readonly targetDir: string;
  readonly driverRunId: string;
  readonly changedFiles: readonly string[];
  readonly worktreeSnapshotId?: string | null;
  readonly planId?: string | null;
  readonly subtaskId?: string | null;
}

interface ComputeGitDiffInput {
  readonly targetDir: string;
  readonly beforeTreeOid: string;
  readonly afterTreeOid?: string;
  readonly allowedPaths?: readonly string[] | null;
  readonly liveDiskDir?: string | null;
  readonly statOnly?: boolean;
}

interface ComputedGitDiffResult {
  readonly beforeTreeOid: string;
  readonly afterTreeOid: string;
  readonly files: DiffFileEntry[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly truncated: boolean;
}

interface TurnSnapshotServiceOptions {
  readonly statePaths: StatePaths;
  readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  readonly worktreeManager: WorktreeManager;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

export class TurnSnapshotService {
  private readonly statePaths: StatePaths;
  private readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  private readonly worktreeManager: WorktreeManager;
  private readonly now: () => string;
  private readonly idGenerator: () => string;

  constructor(options: TurnSnapshotServiceOptions) {
    this.statePaths = options.statePaths;
    this.turnSnapshotsRepo = options.turnSnapshotsRepo;
    this.worktreeManager = options.worktreeManager;
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? (() => `tfs_${randomUUID()}`);
  }

  private normalizeRealTargetDir(targetDir: string): string {
    if (!targetDir || targetDir.includes('\0') || !fs.existsSync(targetDir)) {
      throw new DaemonServiceError(
        400,
        'INVALID_PATH',
        `Snapshot target directory does not exist: ${String(targetDir)}`,
      );
    }
    return fs.realpathSync.native(targetDir);
  }

  async captureWorkingTreeOid(
    targetDir: string,
    opts?: { readonly extraPaths?: readonly string[] },
  ): Promise<string> {
    const realTargetDir = this.normalizeRealTargetDir(targetDir);
    const gitPathOut = (
      await this.worktreeManager.runGitOrThrow(realTargetDir, ['rev-parse', '--git-path', 'index'])
    ).trim();
    const realIndexPath = path.resolve(realTargetDir, gitPathOut);

    const statusRes = await this.worktreeManager.runGit(realTargetDir, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    if (statusRes.ok && statusRes.stdout.length === 0) {
      const headTreeRes = await this.worktreeManager.runGit(realTargetDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD^{tree}',
      ]);
      if (headTreeRes.ok && headTreeRes.stdout.trim().length > 0) {
        return headTreeRes.stdout.trim();
      }
    }
    let untrackedCount = 0;
    let untrackedBytes = 0;
    let skipBulkUntracked = false;
    const proactiveUnbornSubrepos: string[] = [];
    if (statusRes.ok && statusRes.stdout.length > 0) {
      const tokens = statusRes.stdout.split('\0');
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (tok.length < 4 || tok[2] !== ' ') {
          continue;
        }
        const xy = tok.slice(0, 2);
        const rel = tok.slice(3);
        if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
          i += 1;
          continue;
        }
        if (xy === '??') {
          untrackedCount += 1;
          if (rel.endsWith('/')) {
            const cleanSub = rel.replace(/\/+$/, '');
            if (cleanSub.length > 0 && isUnbornNestedGitRepo(path.join(realTargetDir, cleanSub))) {
              proactiveUnbornSubrepos.push(cleanSub);
            }
            continue;
          }
          if (untrackedCount > MAX_SNAPSHOT_UNTRACKED_FILES) {
            skipBulkUntracked = true;
            break;
          }
          try {
            const st = fs.lstatSync(path.join(realTargetDir, rel));
            if (st.isFile()) {
              untrackedBytes += st.size;
              if (untrackedBytes > MAX_SNAPSHOT_UNTRACKED_BYTES) {
                skipBulkUntracked = true;
                break;
              }
            }
          } catch {
            // Ignore concurrently removed or unreadable untracked entry.
          }
        }
      }
    }

    fs.mkdirSync(this.statePaths.stateDir, { recursive: true });
    const tempIndexFile = path.join(this.statePaths.stateDir, `tmp-idx-${randomUUID()}`);
    if (fs.existsSync(realIndexPath)) {
      const realIndexStat = fs.statSync(realIndexPath);
      fs.copyFileSync(realIndexPath, tempIndexFile);
      // Preserve real index mtime (floored to whole seconds, >= 1) so Linux copyFileSync
      // does not advance tempIndexFile.mtime past racily-clean entries and hide same-size edits.
      const preservedMtimeSec = Math.max(1, Math.floor(realIndexStat.mtimeMs / 1000));
      fs.utimesSync(tempIndexFile, realIndexStat.atime, preservedMtimeSec);
    }

    const indexEnv = { GIT_INDEX_FILE: tempIndexFile };
    try {
      if (skipBulkUntracked) {
        await this.worktreeManager.runGitOrThrow(
          realTargetDir,
          ['add', '-u'],
          'GIT_COMMAND_FAILED',
          500,
          indexEnv,
        );
        const explicitPaths = (opts?.extraPaths ?? [])
          .map((p) => normalizeAllowPath(p.trim()))
          .filter((p) => p.length > 0 && fs.existsSync(path.join(realTargetDir, p)));
        if (explicitPaths.length > 0) {
          await this.worktreeManager.runGit(
            realTargetDir,
            ['add', '-A', '--', ...explicitPaths],
            indexEnv,
          );
        }
      } else {
        const excludedUnbornSubrepos = [...proactiveUnbornSubrepos];
        const maxUnbornRetries = 32;
        for (let attempt = 0; attempt <= maxUnbornRetries; attempt += 1) {
          const addArgs =
            excludedUnbornSubrepos.length === 0
              ? ['add', '-A']
              : ['add', '-A', '--', '.', ...excludedUnbornSubrepos.map((p) => `:(exclude)${p}`)];
          const addRes = await this.worktreeManager.runGit(realTargetDir, addArgs, indexEnv);
          if (addRes.ok) {
            break;
          }
          const newlyFound: string[] = [];
          const unbornRegex = /error:\s+'([^']+)'\s+does not have a commit checked out/g;
          let match: RegExpExecArray | null;
          while ((match = unbornRegex.exec(addRes.stderr)) !== null) {
            const rawSub = match[1]!.replace(/\\/g, '/').replace(/\/+$/, '');
            if (rawSub.length > 0 && !excludedUnbornSubrepos.includes(rawSub)) {
              newlyFound.push(rawSub);
            }
          }
          if (newlyFound.length === 0 || attempt === maxUnbornRetries) {
            throw new DaemonServiceError(
              500,
              'GIT_COMMAND_FAILED',
              `git ${addArgs.join(' ')} failed (exit ${addRes.exitCode ?? 'unknown'}): ${addRes.stderr.trim() || addRes.stdout.trim()}`,
            );
          }
          excludedUnbornSubrepos.push(...newlyFound);
        }
      }
      const treeOid = (
        await this.worktreeManager.runGitOrThrow(
          realTargetDir,
          ['write-tree'],
          'GIT_COMMAND_FAILED',
          500,
          indexEnv,
        )
      ).trim();
      return treeOid.length > 0 ? treeOid : EMPTY_GIT_TREE_OID;
    } finally {
      fs.rmSync(tempIndexFile, { force: true });
    }
  }

  async captureGitSnapshot(input: CaptureGitSnapshotInput): Promise<TurnFsSnapshot> {
    const validWsId = EntityIdSchema.parse(input.workspaceId);
    const realTargetDir = this.normalizeRealTargetDir(input.targetDir);
    const treeOid = await this.captureWorkingTreeOid(realTargetDir);
    const meta = buildTurnSnapshotMetaEntry({
      targetDir: realTargetDir,
      worktreeSnapshotId: input.worktreeSnapshotId ?? null,
      planId: input.planId ?? null,
      subtaskId: input.subtaskId ?? null,
      isInitialBaseline: input.isInitialBaseline ?? false,
      confirmedBaseline: input.confirmedBaseline ?? false,
      ...(input.driverRunId !== undefined && input.driverRunId !== null
        ? { driverRunId: input.driverRunId, phase: 'before' as const }
        : {}),
    });

    return this.turnSnapshotsRepo.create({
      id: EntityIdSchema.parse(this.idGenerator()),
      workspaceId: validWsId,
      channelId: input.channelId ?? null,
      runId: input.runId ?? null,
      roleCode: input.roleCode ?? null,
      kind: 'git_tree',
      treeOid,
      backupDir: null,
      baselineManifestJson: JSON.stringify([meta]),
      changedFilesJson: '[]',
      createdAt: this.now(),
    });
  }

  async captureGitPostTurnSnapshot(
    input: CaptureGitPostTurnSnapshotInput,
  ): Promise<TurnFsSnapshot> {
    const validWsId = EntityIdSchema.parse(input.workspaceId);
    const realTargetDir = this.normalizeRealTargetDir(input.targetDir);
    const normalizedChangedFiles = Array.from(
      new Set(
        input.changedFiles.map((p) => normalizeAllowPath(p.trim())).filter((p) => p.length > 0),
      ),
    ).sort();
    const afterTreeOid = await this.captureWorkingTreeOid(realTargetDir, {
      extraPaths: normalizedChangedFiles,
    });

    const workspaceSnaps = this.turnSnapshotsRepo
      .listByWorkspace(validWsId)
      .filter((s) => s.kind === 'git_tree' && s.rolledBackAt === null && s.treeOid !== null);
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

    let beforeTreeOid = preSnap?.treeOid ?? null;
    if (beforeTreeOid === null) {
      const headRes = await this.worktreeManager.runGit(realTargetDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD^{commit}',
      ]);
      beforeTreeOid =
        headRes.ok && headRes.stdout.trim().length > 0 ? headRes.stdout.trim() : EMPTY_GIT_TREE_OID;
    }

    const meta = buildTurnSnapshotMetaEntry({
      targetDir: realTargetDir,
      worktreeSnapshotId: input.worktreeSnapshotId ?? null,
      planId: input.planId ?? null,
      subtaskId: input.subtaskId ?? null,
      isInitialBaseline: false,
      confirmedBaseline: false,
      driverRunId: input.driverRunId,
      phase: 'after',
      beforeSnapshotId: preSnap?.id ?? null,
      beforeTreeOid,
      afterTreeOid,
    });

    return this.turnSnapshotsRepo.create({
      id: EntityIdSchema.parse(this.idGenerator()),
      workspaceId: validWsId,
      channelId: input.channelId ?? null,
      runId: input.runId ?? null,
      roleCode: input.roleCode ?? null,
      kind: 'git_tree',
      treeOid: beforeTreeOid,
      backupDir: null,
      baselineManifestJson: JSON.stringify([meta]),
      changedFilesJson: JSON.stringify(normalizedChangedFiles),
      createdAt: this.now(),
    });
  }

  async execGitBuffer(cwd: string, args: readonly string[]): Promise<Buffer> {
    return this.worktreeManager.execGitBuffer(cwd, args);
  }

  async readBlobBuffer(targetDir: string, treeOid: string, posixFilePath: string): Promise<Buffer> {
    const realTargetDir = this.normalizeRealTargetDir(targetDir);
    return this.execGitBuffer(realTargetDir, ['show', `${treeOid}:${posixFilePath}`]);
  }

  async computeGitDiff(input: ComputeGitDiffInput): Promise<ComputedGitDiffResult> {
    const realTargetDir = this.normalizeRealTargetDir(input.targetDir);
    const afterTreeOid =
      input.afterTreeOid ??
      (await this.captureWorkingTreeOid(realTargetDir, {
        ...(input.allowedPaths !== undefined && input.allowedPaths !== null
          ? { extraPaths: input.allowedPaths }
          : {}),
      }));
    const effectiveDiskDir =
      input.liveDiskDir !== undefined
        ? input.liveDiskDir
        : input.afterTreeOid === undefined
          ? realTargetDir
          : null;

    if (
      input.beforeTreeOid === afterTreeOid ||
      (input.allowedPaths !== undefined &&
        input.allowedPaths !== null &&
        input.allowedPaths.length === 0)
    ) {
      return {
        beforeTreeOid: input.beforeTreeOid,
        afterTreeOid,
        files: [],
        totalAdditions: 0,
        totalDeletions: 0,
        truncated: false,
      };
    }

    const allowedSet =
      input.allowedPaths !== undefined && input.allowedPaths !== null
        ? new Set(input.allowedPaths.map((p) => normalizeAllowPath(p)))
        : null;

    const nameStatusStdout = await this.worktreeManager.runGitOrThrow(realTargetDir, [
      'diff',
      '--name-status',
      '--find-renames',
      '-M',
      '-z',
      input.beforeTreeOid,
      afterTreeOid,
    ]);
    const numstatStdout = await this.worktreeManager.runGitOrThrow(realTargetDir, [
      'diff',
      '--numstat',
      '--find-renames',
      '-M',
      '-z',
      input.beforeTreeOid,
      afterTreeOid,
    ]);

    const rawNameRecords = parseNameStatusZ(nameStatusStdout);
    const nameRecords =
      allowedSet === null
        ? rawNameRecords
        : rawNameRecords.filter(
            (r) => allowedSet.has(r.filePath) || (r.oldPath !== null && allowedSet.has(r.oldPath)),
          );
    const numstatMap = parseNumstatZ(numstatStdout);
    const knownPaths = new Set(nameRecords.map((r) => r.filePath));

    let truncated = false;
    let hunksByFile = new Map<string, { hunks: DiffHunk[]; isBinaryFromPatch: boolean }>();

    if (!input.statOnly && nameRecords.length > 0) {
      const diffArgs = [
        'diff',
        '--unified=3',
        '--find-renames',
        '-M',
        '--no-color',
        input.beforeTreeOid,
        afterTreeOid,
        ...(allowedSet !== null
          ? [
              '--',
              ...Array.from(
                new Set(
                  nameRecords.flatMap((r) =>
                    r.oldPath !== null ? [r.oldPath, r.filePath] : [r.filePath],
                  ),
                ),
              ),
            ]
          : []),
      ];
      const rawDiffBuf = await this.execGitBuffer(realTargetDir, diffArgs);
      const bounded = truncateUtf8BufferAtLineBoundary(rawDiffBuf, MAX_DIFF_BYTES);
      truncated = bounded.truncated;
      hunksByFile = parseUnifiedDiffToHunksByFile(bounded.text, knownPaths);
    }

    let totalAdditions = 0;
    let totalDeletions = 0;
    const files: DiffFileEntry[] = [];

    for (const rec of nameRecords) {
      const counts = numstatMap.get(rec.filePath);
      const parsedPatch = hunksByFile.get(rec.filePath);
      const isBinary = (counts?.isBinary ?? false) || (parsedPatch?.isBinaryFromPatch ?? false);
      const additions = counts?.additions ?? 0;
      const deletions = counts?.deletions ?? 0;
      totalAdditions += additions;
      totalDeletions += deletions;

      let tooLarge = false;
      let skippedReason: string | null = isBinary ? 'binary' : null;
      let hunks = isBinary ? [] : (parsedPatch?.hunks ?? []);

      if (!isBinary && !input.statOnly && hunks.length === 0 && truncated) {
        tooLarge = true;
        skippedReason = 'truncated';
      }

      if (!isBinary && !input.statOnly && hunks.length > 0) {
        const diskPath = path.resolve(realTargetDir, ...rec.filePath.split('/'));
        try {
          if (fs.existsSync(diskPath)) {
            const st = fs.lstatSync(diskPath);
            if (!st.isSymbolicLink() && st.isFile() && st.size > MAX_DIFF_BYTES) {
              tooLarge = true;
              skippedReason = 'too_large';
              hunks = [];
            }
          }
        } catch {
          // Ignore stat failures.
        }
      }

      files.push({
        filePath: rec.filePath,
        status: rec.status,
        oldPath: rec.oldPath,
        additions,
        deletions,
        isBinary,
        tooLarge,
        skippedReason,
        diskSha256: computeLiveDiskSha256(effectiveDiskDir, rec.filePath),
        hunks,
        fileDecision: null,
      });
    }

    return {
      beforeTreeOid: input.beforeTreeOid,
      afterTreeOid,
      files,
      totalAdditions,
      totalDeletions,
      truncated,
    };
  }
}
