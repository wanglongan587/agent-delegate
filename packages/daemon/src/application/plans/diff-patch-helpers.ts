import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffFileEntry,
  type DiffHunk,
  type DiffReviewMark,
  type DiffScope,
  normalizeAllowPath,
  type TurnFsSnapshot,
  type Workspace,
} from '@agent-delegate/contracts';
import { assertPathContained, getErrnoCode } from '../../config/index.js';
import type { DiffReviewMarksRepositoryPort as DiffReviewMarksRepository } from '../../ports/repositories.js';
import { isGitMetadataPath } from '../../domain/allow-paths/path-policy.js';
import { WorktreeManagerError } from '../../ports/workspace-vcs.js';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import {
  FILE_LEVEL_HUNK_KEY,
  type HunkUndoPayload,
  type StoredUndoPayload,
} from './diff-revert-types.js';
import { isBinaryBuffer } from './folder-line-diff.js';
import { parseTurnSnapshotMeta } from './snapshot-diff-helpers.js';

export function rethrowWorktreeErr(err: unknown): never {
  if (err instanceof WorktreeManagerError) {
    throw new DaemonServiceError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  throw err;
}

export function getScopeLabel(scope: DiffScope, kind: Workspace['kind']): string {
  if (scope === 'last_turn') {
    return kind === 'folder' ? '本轮修订' : 'Last Turn';
  }
  if (scope === 'all_plan') {
    return kind === 'folder' ? '全部修订' : 'All Plan';
  }
  if (scope === 'working_tree') {
    return kind === 'folder' ? '当前草稿' : 'Working Tree';
  }
  const code = scope.slice('role:'.length);
  return kind === 'folder' ? `协作者: ${code}` : `Role: ${code}`;
}

export function assertSafeRepoRelativePath(realRoot: string, rawRelPath: string): string {
  if (
    !rawRelPath ||
    rawRelPath.includes('\0') ||
    rawRelPath.startsWith('/') ||
    rawRelPath.startsWith('\\') ||
    /^[A-Za-z]:/.test(rawRelPath)
  ) {
    throw new DaemonServiceError(
      400,
      'INVALID_PATH',
      `Invalid file path: ${JSON.stringify(rawRelPath)}`,
    );
  }
  const normalized = normalizeAllowPath(rawRelPath);
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes('..') || segments.includes('.')) {
    throw new DaemonServiceError(400, 'INVALID_PATH', `Invalid relative path: ${rawRelPath}`);
  }
  if (isGitMetadataPath(normalized)) {
    throw new DaemonServiceError(
      400,
      'INVALID_PATH',
      `Refusing access to Git metadata path: ${normalized}`,
    );
  }
  const fullPath = path.resolve(realRoot, ...segments);
  assertPathContained(realRoot, fullPath);

  let cur = realRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new DaemonServiceError(
          400,
          'SYMLINK_REJECTED',
          `Refusing symlink path: ${normalized}`,
        );
      }
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        break;
      }
      if (err instanceof DaemonServiceError) {
        throw err;
      }
      throw err;
    }
  }
  return fullPath;
}

export function encodeBufferForUndo(buf: Buffer): { encoding: 'utf8' | 'base64'; content: string } {
  if (isBinaryBuffer(buf)) {
    return { encoding: 'base64', content: buf.toString('base64') };
  }
  return { encoding: 'utf8', content: buf.toString('utf8') };
}

export function decodeUndoContent(encoding: 'utf8' | 'base64', content: string): Buffer {
  return Buffer.from(content, encoding);
}

export function pruneEmptyParentDirs(fullFilePath: string, realRoot: string): void {
  let dir = path.dirname(fullFilePath);
  const normalizedRoot = path.resolve(realRoot);
  while (
    path.resolve(dir) !== normalizedRoot &&
    path.resolve(dir).startsWith(normalizedRoot + path.sep)
  ) {
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
        dir = path.dirname(dir);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

function findSequenceMatchIndex(
  haystack: readonly string[],
  needle: readonly string[],
  expectedStartIdx: number,
): number {
  if (needle.length === 0) {
    return Math.min(haystack.length, Math.max(0, expectedStartIdx));
  }
  const maxStart = haystack.length - needle.length;
  if (maxStart < 0) {
    return -1;
  }

  const matchesAt = (idx: number): boolean => {
    if (idx < 0 || idx > maxStart) {
      return false;
    }
    for (let k = 0; k < needle.length; k += 1) {
      if (haystack[idx + k] !== needle[k]) {
        return false;
      }
    }
    return true;
  };

  const clampedExpected = Math.min(maxStart, Math.max(0, expectedStartIdx));
  if (matchesAt(clampedExpected)) {
    return clampedExpected;
  }

  const maxDelta = Math.max(clampedExpected, maxStart - clampedExpected);
  for (let delta = 1; delta <= maxDelta; delta += 1) {
    if (clampedExpected - delta >= 0 && matchesAt(clampedExpected - delta)) {
      return clampedExpected - delta;
    }
    if (clampedExpected + delta <= maxStart && matchesAt(clampedExpected + delta)) {
      return clampedExpected + delta;
    }
  }
  return -1;
}

export function applyHunkPatchLines(
  diskLines: readonly string[],
  hunk: DiffHunk,
  direction: 'reverse' | 'forward',
): string[] | null {
  const oldSeq = hunk.lines
    .filter((l) => l.kind === 'context' || l.kind === 'remove')
    .map((l) => l.content);
  const newSeq = hunk.lines
    .filter((l) => l.kind === 'context' || l.kind === 'add')
    .map((l) => l.content);

  const searchSeq = direction === 'reverse' ? newSeq : oldSeq;
  const replaceSeq = direction === 'reverse' ? oldSeq : newSeq;
  const expectedOneBased = direction === 'reverse' ? hunk.newStart : hunk.oldStart;
  const expectedIdx = searchSeq.length === 0 ? expectedOneBased : Math.max(0, expectedOneBased - 1);

  const matchIdx = findSequenceMatchIndex(diskLines, searchSeq, expectedIdx);
  if (matchIdx < 0) {
    return null;
  }
  const nextLines = [...diskLines];
  nextLines.splice(matchIdx, searchSeq.length, ...replaceSeq);
  return nextLines;
}

export function selectLatestEffectiveTurnSnapshot(
  snaps: readonly TurnFsSnapshot[],
): TurnFsSnapshot | undefined {
  const completedRunIds = new Set<string>();
  for (const snap of snaps) {
    const meta = parseTurnSnapshotMeta(snap);
    if (meta?.phase === 'after' && meta.driverRunId) {
      completedRunIds.add(meta.driverRunId);
    }
  }
  return snaps.find((snap) => {
    const meta = parseTurnSnapshotMeta(snap);
    if (meta?.phase === 'before' && meta.driverRunId && completedRunIds.has(meta.driverRunId)) {
      return false;
    }
    return true;
  });
}

export function parseUndoPayload(raw: string | null): StoredUndoPayload | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') {
      return null;
    }
    if (parsed['mode'] === 'file' || parsed['mode'] === 'hunk') {
      return parsed as unknown as StoredUndoPayload;
    }
    return null;
  } catch {
    return null;
  }
}

export function mergeMarksAndReconstructReverted(
  diffMarksRepo: DiffReviewMarksRepository,
  workspaceId: string,
  scope: DiffScope,
  liveFiles: DiffFileEntry[],
): DiffFileEntry[] {
  const marks = diffMarksRepo.listByScope(workspaceId, scope);
  if (marks.length === 0) {
    return liveFiles;
  }

  const fileMap = new Map<string, DiffFileEntry>();
  for (const f of liveFiles) {
    fileMap.set(f.filePath, {
      ...f,
      hunks: f.hunks.map((h) => ({ ...h })),
    });
  }

  const fileMarks = new Map<string, DiffReviewMark>();
  const hunkMarksByFile = new Map<string, Map<string, DiffReviewMark>>();

  for (const mark of marks) {
    if (mark.hunkKey === FILE_LEVEL_HUNK_KEY) {
      fileMarks.set(mark.filePath, mark);
    } else {
      let m = hunkMarksByFile.get(mark.filePath);
      if (m === undefined) {
        m = new Map();
        hunkMarksByFile.set(mark.filePath, m);
      }
      m.set(mark.hunkKey, mark);
    }
  }

  for (const [filePath, mark] of fileMarks.entries()) {
    const existing = fileMap.get(filePath);
    if (existing !== undefined) {
      existing.fileDecision = mark.decision;
      if (mark.decision === 'reverted') {
        existing.hunks = existing.hunks.map((h) => ({ ...h, decision: 'reverted' }));
      }
    } else if (mark.decision === 'reverted') {
      const payload = parseUndoPayload(mark.undoPayloadJson);
      if (payload?.mode === 'file') {
        const snap = payload.fileEntrySnapshot;
        fileMap.set(filePath, {
          ...snap,
          fileDecision: 'reverted',
          hunks: snap.hunks.map((h) => ({ ...h, decision: 'reverted' })),
        });
      }
    }
  }

  for (const [filePath, hMap] of hunkMarksByFile.entries()) {
    let existing = fileMap.get(filePath);
    const fileMark = fileMarks.get(filePath);
    if (fileMark?.decision === 'reverted') {
      continue;
    }

    if (existing !== undefined) {
      const liveHunkKeys = new Set(existing.hunks.map((h) => h.hunkKey));
      for (const h of existing.hunks) {
        const hm = hMap.get(h.hunkKey);
        if (hm !== undefined) {
          h.decision = hm.decision;
        }
      }
      for (const [hKey, hm] of hMap.entries()) {
        if (hm.decision === 'reverted' && !liveHunkKeys.has(hKey)) {
          const payload = parseUndoPayload(hm.undoPayloadJson);
          if (payload?.mode === 'hunk') {
            existing.hunks.push({ ...payload.hunk, decision: 'reverted' });
          }
        }
      }
      existing.hunks.sort((a, b) => a.oldStart - b.oldStart || a.newStart - b.newStart);
    } else {
      const reconstructedHunks: DiffHunk[] = [];
      let summary: HunkUndoPayload['fileEntrySummary'] | null = null;
      for (const hm of hMap.values()) {
        if (hm.decision !== 'reverted') {
          continue;
        }
        const payload = parseUndoPayload(hm.undoPayloadJson);
        if (payload?.mode === 'hunk') {
          summary ??= payload.fileEntrySummary;
          reconstructedHunks.push({ ...payload.hunk, decision: 'reverted' });
        }
      }
      if (summary !== null && reconstructedHunks.length > 0) {
        reconstructedHunks.sort((a, b) => a.oldStart - b.oldStart || a.newStart - b.newStart);
        existing = {
          filePath: summary.filePath,
          status: summary.status,
          oldPath: summary.oldPath,
          additions: summary.additions,
          deletions: summary.deletions,
          isBinary: summary.isBinary,
          tooLarge: summary.tooLarge,
          skippedReason: summary.skippedReason,
          hunks: reconstructedHunks,
          fileDecision: null,
        };
        fileMap.set(filePath, existing);
      }
    }
  }

  return [...fileMap.values()].sort((a, b) => a.filePath.localeCompare(b.filePath));
}
