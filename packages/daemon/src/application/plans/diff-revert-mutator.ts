import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffRevertResponse,
  DiffRevertRequestSchema,
  DiffRevertResponseSchema,
  type DiffScope,
  type DiffUndoResponse,
  DiffUndoRequestSchema,
  DiffUndoResponseSchema,
  EntityIdSchema,
  normalizeAllowPath,
} from '@agent-delegate/contracts';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import {
  computeRawScopedDiff,
  resolveDiffContext,
} from './diff-context-resolver.js';
import { requireDiffWorkspace } from './diff-scope-helpers.js';
import {
  applyHunkPatchLines,
  assertSafeRepoRelativePath,
  decodeUndoContent,
  encodeBufferForUndo,
  parseUndoPayload,
  pruneEmptyParentDirs,
} from './diff-patch-helpers.js';
import {
  type DiffComputationContext,
  type DiffRevertDeps,
  FILE_LEVEL_HUNK_KEY,
  type StoredUndoPayload,
} from './diff-revert-types.js';
import { detectTextLineInfo, joinTextLines } from './folder-line-diff.js';
import { computeLiveDiskSha256 } from './snapshot-diff-helpers.js';
import { EMPTY_GIT_TREE_OID } from './worktree-types.js';

export function assertFileNotRevertedAtFileLevel(
  deps: DiffRevertDeps,
  workspaceId: string,
  diffScope: DiffScope,
  filePath: string,
  hunkKey: string,
): void {
  if (hunkKey === FILE_LEVEL_HUNK_KEY) {
    return;
  }
  const fileMark = deps.diffMarksRepo.findByKey(
    workspaceId,
    diffScope,
    filePath,
    FILE_LEVEL_HUNK_KEY,
  );
  if (fileMark !== null && fileMark.decision === 'reverted') {
    throw new DaemonServiceError(
      409,
      'FILE_ALREADY_REVERTED',
      `File "${filePath}" is already reverted at the file level; undo the file revert before modifying individual hunks.`,
    );
  }
}

export function clearChildHunkMarks(
  deps: DiffRevertDeps,
  workspaceId: string,
  diffScope: DiffScope,
  filePath: string,
): void {
  const marks = deps.diffMarksRepo.listByScope(workspaceId, diffScope, { filePath });
  for (const m of marks) {
    if (m.hunkKey !== FILE_LEVEL_HUNK_KEY) {
      deps.diffMarksRepo.delete(m.id);
    }
  }
}

async function readBaselineBytesForFile(
  deps: DiffRevertDeps,
  context: DiffComputationContext,
  relPath: string,
): Promise<Buffer | null> {
  if (
    context.kind === 'git_tree' ||
    (context.kind === 'git_ref_pair' && context.targetPath !== null)
  ) {
    if (context.beforeTreeOid === EMPTY_GIT_TREE_OID) {
      return null;
    }
    try {
      return await deps.turnSnapshotService.readBlobBuffer(
        context.targetPath!,
        context.beforeTreeOid,
        relPath,
      );
    } catch {
      return null;
    }
  }
  if (context.kind === 'folder_snapshot') {
    return deps.folderSnapshotService.readBaselineFileBuffer(context.baselineSnapshot, relPath);
  }
  return null;
}

export async function executeRevertDiff(
  deps: DiffRevertDeps,
  workspaceId: string,
  rawBody: unknown,
): Promise<DiffRevertResponse> {
  const ws = requireDiffWorkspace(deps, workspaceId);
  const parsed = DiffRevertRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid diff revert request.', {
      details: parsed.error.issues,
    });
  }
  const req = parsed.data;
  const normalizedPath = normalizeAllowPath(req.filePath);

  assertFileNotRevertedAtFileLevel(deps, ws.id, req.diffScope, normalizedPath, req.hunkKey);

  const { context, files } = await computeRawScopedDiff(deps, ws, {
    scope: req.diffScope,
    ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
    ...(req.planId !== undefined ? { planId: req.planId } : {}),
    ...(req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : {}),
    statOnly: false,
  });

  if (
    context.targetPath === null ||
    (context.kind !== 'git_tree' &&
      context.kind !== 'git_ref_pair' &&
      context.kind !== 'folder_snapshot')
  ) {
    throw new DaemonServiceError(
      409,
      'WORKTREE_NOT_ON_DISK',
      'Cannot revert diff because no live target directory exists on disk for this scope.',
    );
  }

  const realRoot = fs.realpathSync.native(context.targetPath);
  const fullFilePath = assertSafeRepoRelativePath(realRoot, normalizedPath);

  const currentSha = computeLiveDiskSha256(realRoot, normalizedPath) ?? 'MISSING';
  if (req.expectedSha !== undefined && req.expectedSha !== currentSha) {
    throw new DaemonServiceError(
      409,
      'REVERT_CONFLICT',
      `File "${normalizedPath}" has been modified on disk since the diff was loaded (expected ${req.expectedSha}, found ${currentSha}).`,
      { details: { expectedSha: req.expectedSha, currentSha } },
    );
  }

  const fileEntry = files.find((f) => f.filePath === normalizedPath);
  if (fileEntry === undefined) {
    throw new DaemonServiceError(
      404,
      'DIFF_FILE_NOT_FOUND',
      `File "${normalizedPath}" has no changes in scope "${req.diffScope}".`,
    );
  }

  const isFileLevel = req.hunkKey === FILE_LEVEL_HUNK_KEY;
  if (!isFileLevel) {
    if (fileEntry.isBinary) {
      throw new DaemonServiceError(
        400,
        'BINARY_FILE_UNSUPPORTED',
        `Hunk-level revert is not supported for binary file "${normalizedPath}".`,
      );
    }
    if (fileEntry.tooLarge) {
      throw new DaemonServiceError(
        400,
        'TOO_LARGE_UNSUPPORTED',
        `Hunk-level revert is not supported for oversized file "${normalizedPath}".`,
      );
    }
  } else if (fileEntry.tooLarge && context.kind === 'folder_snapshot') {
    throw new DaemonServiceError(
      400,
      'TOO_LARGE_UNSUPPORTED',
      `File-level revert is not supported for oversized folder file "${normalizedPath}".`,
    );
  }

  const revertedPaths: string[] = [normalizedPath];
  let undoPayload: StoredUndoPayload;

  if (isFileLevel || fileEntry.isBinary) {
    if (isFileLevel) {
      clearChildHunkMarks(deps, ws.id, req.diffScope, normalizedPath);
    }

    const existed = fs.existsSync(fullFilePath);
    const currentBytes = existed ? fs.readFileSync(fullFilePath) : null;
    const encodedCurrent = currentBytes !== null ? encodeBufferForUndo(currentBytes) : null;

    let oldPathData: {
      oldPath?: string | null;
      oldExisted?: boolean;
      oldEncoding?: 'utf8' | 'base64';
      oldContent?: string | null;
    } = {};

    if (fileEntry.status === 'renamed' && fileEntry.oldPath !== null) {
      const fullOldPath = assertSafeRepoRelativePath(realRoot, fileEntry.oldPath);
      const oldExisted = fs.existsSync(fullOldPath);
      const oldBytes = oldExisted ? fs.readFileSync(fullOldPath) : null;
      const encodedOld = oldBytes !== null ? encodeBufferForUndo(oldBytes) : null;
      oldPathData = {
        oldPath: fileEntry.oldPath,
        oldExisted,
        ...(encodedOld !== null
          ? { oldEncoding: encodedOld.encoding, oldContent: encodedOld.content }
          : { oldContent: null }),
      };

      const baselineOldBytes = await readBaselineBytesForFile(deps, context, fileEntry.oldPath);
      if (existed) {
        fs.rmSync(fullFilePath, { force: true });
        pruneEmptyParentDirs(fullFilePath, realRoot);
      }
      if (baselineOldBytes !== null) {
        fs.mkdirSync(path.dirname(fullOldPath), { recursive: true });
        fs.writeFileSync(fullOldPath, baselineOldBytes);
      }
      revertedPaths.push(fileEntry.oldPath);
    } else if (fileEntry.status === 'added' || fileEntry.status === 'untracked') {
      if (existed) {
        fs.rmSync(fullFilePath, { force: true });
        pruneEmptyParentDirs(fullFilePath, realRoot);
      }
    } else {
      const baselineBytes = await readBaselineBytesForFile(deps, context, normalizedPath);
      if (baselineBytes === null) {
        throw new DaemonServiceError(
          500,
          'BASELINE_READ_FAILED',
          `Unable to read baseline bytes for "${normalizedPath}".`,
        );
      }
      fs.mkdirSync(path.dirname(fullFilePath), { recursive: true });
      fs.writeFileSync(fullFilePath, baselineBytes);
    }

    undoPayload = {
      mode: 'file',
      fileEntrySnapshot: fileEntry,
      existed,
      encoding: encodedCurrent?.encoding ?? 'utf8',
      content: encodedCurrent?.content ?? null,
      ...oldPathData,
    };
  } else {
    const targetHunk = fileEntry.hunks.find((h) => h.hunkKey === req.hunkKey);
    if (targetHunk === undefined) {
      throw new DaemonServiceError(
        404,
        'HUNK_NOT_FOUND',
        `Hunk "${req.hunkKey}" not found in "${normalizedPath}".`,
      );
    }

    const diskExists = fs.existsSync(fullFilePath);
    const diskBuf = diskExists ? fs.readFileSync(fullFilePath) : Buffer.alloc(0);
    const diskText = diskBuf.toString('utf8');
    const info = detectTextLineInfo(diskText);

    if (
      (fileEntry.eolChanged || fileEntry.trailingNewlineChanged) &&
      fileEntry.hunks.length === 1
    ) {
      const baselineBytes = await readBaselineBytesForFile(deps, context, normalizedPath);
      if (baselineBytes === null) {
        throw new DaemonServiceError(
          500,
          'BASELINE_READ_FAILED',
          `Unable to read baseline bytes for "${normalizedPath}".`,
        );
      }
      const baselineInfo = detectTextLineInfo(baselineBytes.toString('utf8'));
      const sameLines =
        info.lines.length === baselineInfo.lines.length &&
        info.lines.every((line, i) => line === baselineInfo.lines[i]);
      if (!diskExists || !sameLines) {
        throw new DaemonServiceError(
          409,
          'REVERT_CONFLICT',
          `File "${normalizedPath}" has drifted and hunk "${req.hunkKey}" cannot be cleanly reverted.`,
        );
      }
      fs.mkdirSync(path.dirname(fullFilePath), { recursive: true });
      fs.writeFileSync(fullFilePath, baselineBytes);

      const encodedBefore = encodeBufferForUndo(diskBuf);
      const encodedAfter = encodeBufferForUndo(baselineBytes);
      undoPayload = {
        mode: 'hunk',
        fileEntrySummary: {
          filePath: fileEntry.filePath,
          status: fileEntry.status,
          oldPath: fileEntry.oldPath,
          additions: fileEntry.additions,
          deletions: fileEntry.deletions,
          isBinary: fileEntry.isBinary,
          tooLarge: fileEntry.tooLarge ?? false,
          skippedReason: fileEntry.skippedReason ?? null,
        },
        hunk: targetHunk,
        eol: info.eol,
        trailingNewline: info.trailingNewline,
        eolOnlyRestore: {
          beforeEncoding: encodedBefore.encoding,
          beforeContent: encodedBefore.content,
          afterEncoding: encodedAfter.encoding,
          afterContent: encodedAfter.content,
        },
      };
    } else {
      const patchedLines = applyHunkPatchLines(info.lines, targetHunk, 'reverse');
      if (patchedLines === null) {
        throw new DaemonServiceError(
          409,
          'REVERT_CONFLICT',
          `File "${normalizedPath}" has drifted and hunk "${req.hunkKey}" cannot be cleanly reverted.`,
        );
      }

      if (
        (fileEntry.status === 'added' || fileEntry.status === 'untracked') &&
        patchedLines.length === 0
      ) {
        if (diskExists) {
          fs.rmSync(fullFilePath, { force: true });
          pruneEmptyParentDirs(fullFilePath, realRoot);
        }
      } else {
        fs.mkdirSync(path.dirname(fullFilePath), { recursive: true });
        fs.writeFileSync(
          fullFilePath,
          joinTextLines(patchedLines, info.eol, info.trailingNewline),
          'utf8',
        );
      }

      undoPayload = {
        mode: 'hunk',
        fileEntrySummary: {
          filePath: fileEntry.filePath,
          status: fileEntry.status,
          oldPath: fileEntry.oldPath,
          additions: fileEntry.additions,
          deletions: fileEntry.deletions,
          isBinary: fileEntry.isBinary,
          tooLarge: fileEntry.tooLarge ?? false,
          skippedReason: fileEntry.skippedReason ?? null,
        },
        hunk: targetHunk,
        eol: info.eol,
        trailingNewline: info.trailingNewline,
      };
    }
  }

  const mark = deps.diffMarksRepo.upsert({
    id: EntityIdSchema.parse(deps.idGenerator()),
    workspaceId: ws.id,
    diffScope: req.diffScope,
    filePath: normalizedPath,
    hunkKey: isFileLevel || fileEntry.isBinary ? FILE_LEVEL_HUNK_KEY : req.hunkKey,
    decision: 'reverted',
    undoPayloadJson: JSON.stringify(undoPayload),
    updatedAt: deps.now(),
  });

  const diff = await deps.getScopedDiff(ws.id, {
    scope: req.diffScope,
    ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
    ...(req.planId !== undefined ? { planId: req.planId } : {}),
    ...(req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : {}),
  });

  return DiffRevertResponseSchema.parse({
    workspaceId: ws.id,
    mark,
    revertedPaths,
    diff,
  });
}

export async function executeUndoRevert(
  deps: DiffRevertDeps,
  workspaceId: string,
  rawBody: unknown,
): Promise<DiffUndoResponse> {
  const ws = requireDiffWorkspace(deps, workspaceId);
  const parsed = DiffUndoRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid diff undo request.', {
      details: parsed.error.issues,
    });
  }
  const req = parsed.data;
  const normalizedPath = normalizeAllowPath(req.filePath);

  assertFileNotRevertedAtFileLevel(deps, ws.id, req.diffScope, normalizedPath, req.hunkKey);

  const mark = deps.diffMarksRepo.findByKey(ws.id, req.diffScope, normalizedPath, req.hunkKey);
  if (mark === null || mark.decision !== 'reverted' || mark.undoPayloadJson === null) {
    throw new DaemonServiceError(
      404,
      'REVERT_MARK_NOT_FOUND',
      `No reverted mark found for "${normalizedPath}" (${req.hunkKey}) in scope "${req.diffScope}".`,
    );
  }

  const payload = parseUndoPayload(mark.undoPayloadJson);
  if (payload === null) {
    throw new DaemonServiceError(
      409,
      'INVALID_UNDO_PAYLOAD',
      `Stored undo payload for "${normalizedPath}" is missing or malformed.`,
    );
  }

  const context = await resolveDiffContext(deps, ws, {
    scope: req.diffScope,
    ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
    ...(req.planId !== undefined ? { planId: req.planId } : {}),
    ...(req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : {}),
    statOnly: true,
  });
  if (context.targetPath === null) {
    throw new DaemonServiceError(
      409,
      'WORKTREE_NOT_ON_DISK',
      'Cannot undo revert because no live target directory exists on disk for this scope.',
    );
  }

  const realRoot = fs.realpathSync.native(context.targetPath);
  const fullFilePath = assertSafeRepoRelativePath(realRoot, normalizedPath);
  const restoredPaths: string[] = [normalizedPath];

  if (payload.mode === 'file') {
    if (payload.existed && payload.content !== null) {
      fs.mkdirSync(path.dirname(fullFilePath), { recursive: true });
      fs.writeFileSync(fullFilePath, decodeUndoContent(payload.encoding, payload.content));
    } else if (!payload.existed && fs.existsSync(fullFilePath)) {
      fs.rmSync(fullFilePath, { force: true });
      pruneEmptyParentDirs(fullFilePath, realRoot);
    }

    if (payload.oldPath) {
      const fullOldPath = assertSafeRepoRelativePath(realRoot, payload.oldPath);
      if (payload.oldExisted && payload.oldContent !== undefined && payload.oldContent !== null) {
        fs.mkdirSync(path.dirname(fullOldPath), { recursive: true });
        fs.writeFileSync(
          fullOldPath,
          decodeUndoContent(payload.oldEncoding ?? 'utf8', payload.oldContent),
        );
      } else if (!payload.oldExisted && fs.existsSync(fullOldPath)) {
        fs.rmSync(fullOldPath, { force: true });
        pruneEmptyParentDirs(fullOldPath, realRoot);
      }
      restoredPaths.push(payload.oldPath);
    }
  } else if (payload.eolOnlyRestore !== undefined) {
    const diskExists = fs.existsSync(fullFilePath);
    const diskBuf = diskExists ? fs.readFileSync(fullFilePath) : Buffer.alloc(0);
    const expectedAfterBuf = decodeUndoContent(
      payload.eolOnlyRestore.afterEncoding,
      payload.eolOnlyRestore.afterContent,
    );
    if (!diskExists || Buffer.compare(diskBuf, expectedAfterBuf) !== 0) {
      throw new DaemonServiceError(
        409,
        'UNDO_CONFLICT',
        `File "${normalizedPath}" has drifted and hunk "${req.hunkKey}" cannot be cleanly restored.`,
      );
    }
    fs.mkdirSync(path.dirname(fullFilePath), { recursive: true });
    fs.writeFileSync(
      fullFilePath,
      decodeUndoContent(
        payload.eolOnlyRestore.beforeEncoding,
        payload.eolOnlyRestore.beforeContent,
      ),
    );
  } else {
    const diskExists = fs.existsSync(fullFilePath);
    const diskText = diskExists ? fs.readFileSync(fullFilePath, 'utf8') : '';
    const info = diskExists
      ? detectTextLineInfo(diskText)
      : { eol: payload.eol, trailingNewline: payload.trailingNewline, lines: [] as string[] };
    const patchedLines = applyHunkPatchLines(info.lines, payload.hunk, 'forward');
    if (patchedLines === null) {
      throw new DaemonServiceError(
        409,
        'UNDO_CONFLICT',
        `File "${normalizedPath}" has drifted and hunk "${req.hunkKey}" cannot be cleanly restored.`,
      );
    }

    if (payload.fileEntrySummary.status === 'deleted' && patchedLines.length === 0) {
      if (diskExists) {
        fs.rmSync(fullFilePath, { force: true });
        pruneEmptyParentDirs(fullFilePath, realRoot);
      }
    } else {
      fs.mkdirSync(path.dirname(fullFilePath), { recursive: true });
      fs.writeFileSync(
        fullFilePath,
        joinTextLines(patchedLines, info.eol, info.trailingNewline),
        'utf8',
      );
    }
  }

  deps.diffMarksRepo.delete(mark.id);

  const diff = await deps.getScopedDiff(ws.id, {
    scope: req.diffScope,
    ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
    ...(req.planId !== undefined ? { planId: req.planId } : {}),
    ...(req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : {}),
  });

  return DiffUndoResponseSchema.parse({
    workspaceId: ws.id,
    clearedMarkId: mark.id,
    restoredPaths,
    diff,
  });
}
