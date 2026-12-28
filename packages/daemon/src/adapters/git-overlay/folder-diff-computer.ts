import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffFileEntry,
  type DiffHunk,
  type DiffHunkLine,
  normalizeAllowPath,
  type TurnFsSnapshot,
} from '@agent-delegate/contracts';
import { assertPathContained, getErrnoCode } from '../../config/index.js';
import {
  computeLineDiffHunks,
  detectTextLineInfo,
  FOLDER_IGNORED_DIRS,
  type FolderManifestFileEntry,
  hashFileStreamSync,
  isBinaryBuffer,
  MAX_FOLDER_FILE_BYTES,
  parseFolderManifestEntries,
} from './folder-line-diff.js';
import { computeHunkKey, computeLiveDiskSha256, MAX_DIFF_BYTES } from './snapshot-diff-helpers.js';

export interface ComputeFolderDiffInput {
  readonly baselineSnapshot: TurnFsSnapshot;
  readonly afterSnapshot?: TurnFsSnapshot | null;
  readonly allowedPaths?: readonly string[] | null;
  readonly targetDir: string;
  readonly statOnly?: boolean;
}

export interface ComputedFolderDiffResult {
  readonly files: DiffFileEntry[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly truncated: boolean;
}

export function walkFolderDirectoryFiles(
  realRoot: string,
): Array<{ relPath: string; absPath: string; size: number }> {
  const out: Array<{ relPath: string; absPath: string; size: number }> = [];

  const walk = (absDir: string, relPrefix: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const absEntry = path.join(absDir, entry.name);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(absEntry);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        continue;
      }
      const relPosix = relPrefix.length > 0 ? `${relPrefix}/${entry.name}` : entry.name;
      if (lst.isDirectory()) {
        if (FOLDER_IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        walk(absEntry, relPosix);
        continue;
      }
      if (lst.isFile()) {
        assertPathContained(realRoot, absEntry);
        out.push({ relPath: relPosix, absPath: absEntry, size: lst.size });
      }
    }
  };

  walk(realRoot, '');
  return out;
}

export function readFolderBaselineFileBuffer(
  baselineSnapshot: TurnFsSnapshot,
  relPath: string,
): Buffer | null {
  if (baselineSnapshot.backupDir === null) {
    return null;
  }
  const filesDir = path.join(baselineSnapshot.backupDir, 'files');
  const target = path.join(filesDir, ...relPath.split('/'));
  assertPathContained(filesDir, target);
  try {
    return fs.readFileSync(target);
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export function computeFolderDiffFromManifest(
  realTargetDir: string,
  input: ComputeFolderDiffInput,
): ComputedFolderDiffResult {
  const baselineEntries = parseFolderManifestEntries(input.baselineSnapshot);
  const baselineMap = new Map<string, FolderManifestFileEntry>(
    baselineEntries.map((e) => [e.filePath, e]),
  );

  const afterSnap = input.afterSnapshot ?? null;
  const afterManifestMap =
    afterSnap !== null
      ? new Map<string, FolderManifestFileEntry>(
          parseFolderManifestEntries(afterSnap).map((e) => [e.filePath, e]),
        )
      : null;
  const diskMap =
    afterManifestMap === null
      ? new Map<string, { relPath: string; absPath: string; size: number }>(
          walkFolderDirectoryFiles(realTargetDir).map((f) => [f.relPath, f]),
        )
      : null;

  const allowedSet =
    input.allowedPaths !== undefined && input.allowedPaths !== null
      ? new Set(input.allowedPaths.map((p) => normalizeAllowPath(p)))
      : null;

  const rightKeys = afterManifestMap !== null ? afterManifestMap.keys() : diskMap!.keys();
  const allPaths = Array.from(new Set([...baselineMap.keys(), ...rightKeys]))
    .filter((relPath) => allowedSet === null || allowedSet.has(relPath))
    .sort();

  const files: DiffFileEntry[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;
  let accumulatedDiffBytes = 0;
  let truncated = false;

  for (const relPath of allPaths) {
    const baseEntry = baselineMap.get(relPath);
    const afterEntry = afterManifestMap?.get(relPath);
    const diskEntry = diskMap?.get(relPath);
    const hasRight = afterManifestMap !== null ? afterEntry !== undefined : diskEntry !== undefined;
    const diskSha256 = computeLiveDiskSha256(realTargetDir, relPath);

    if (baseEntry !== undefined && !hasRight) {
      if (baseEntry.tooLarge) {
        files.push({
          filePath: relPath,
          status: 'deleted',
          oldPath: null,
          additions: 0,
          deletions: 0,
          isBinary: false,
          tooLarge: true,
          skippedReason: 'too_large',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }
      if (baseEntry.isBinary) {
        files.push({
          filePath: relPath,
          status: 'deleted',
          oldPath: null,
          additions: 0,
          deletions: 0,
          isBinary: true,
          tooLarge: false,
          skippedReason: 'binary',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }
      const baseBuf =
        readFolderBaselineFileBuffer(input.baselineSnapshot, relPath) ?? Buffer.alloc(0);
      const baseInfo = detectTextLineInfo(baseBuf.toString('utf8'));
      const { hunks, additions, deletions } = computeLineDiffHunks(relPath, baseInfo.lines, []);
      totalAdditions += additions;
      totalDeletions += deletions;

      const approxBytes = baseBuf.byteLength;
      if (!input.statOnly && accumulatedDiffBytes + approxBytes > MAX_DIFF_BYTES) {
        truncated = true;
        files.push({
          filePath: relPath,
          status: 'deleted',
          oldPath: null,
          additions,
          deletions,
          isBinary: false,
          tooLarge: true,
          skippedReason: 'truncated',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }
      accumulatedDiffBytes += approxBytes;
      files.push({
        filePath: relPath,
        status: 'deleted',
        oldPath: null,
        additions,
        deletions,
        isBinary: false,
        tooLarge: false,
        skippedReason: null,
        diskSha256,
        hunks: input.statOnly ? [] : hunks,
        fileDecision: null,
      });
      continue;
    }

    if (baseEntry === undefined && hasRight) {
      const rightSize = afterEntry !== undefined ? afterEntry.size : diskEntry!.size;
      const rightTooLarge =
        afterEntry !== undefined ? afterEntry.tooLarge : rightSize > MAX_FOLDER_FILE_BYTES;
      if (rightTooLarge) {
        files.push({
          filePath: relPath,
          status: 'added',
          oldPath: null,
          additions: 0,
          deletions: 0,
          isBinary: false,
          tooLarge: true,
          skippedReason: 'too_large',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }
      const rightBuf =
        afterSnap !== null
          ? (readFolderBaselineFileBuffer(afterSnap, relPath) ?? Buffer.alloc(0))
          : fs.readFileSync(diskEntry!.absPath);
      if (afterEntry?.isBinary || isBinaryBuffer(rightBuf)) {
        files.push({
          filePath: relPath,
          status: 'added',
          oldPath: null,
          additions: 0,
          deletions: 0,
          isBinary: true,
          tooLarge: false,
          skippedReason: 'binary',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }
      const rightInfo = detectTextLineInfo(rightBuf.toString('utf8'));
      const { hunks, additions, deletions } = computeLineDiffHunks(relPath, [], rightInfo.lines);
      totalAdditions += additions;
      totalDeletions += deletions;

      const approxBytes = rightBuf.byteLength;
      if (!input.statOnly && accumulatedDiffBytes + approxBytes > MAX_DIFF_BYTES) {
        truncated = true;
        files.push({
          filePath: relPath,
          status: 'added',
          oldPath: null,
          additions,
          deletions,
          isBinary: false,
          tooLarge: true,
          skippedReason: 'truncated',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }
      accumulatedDiffBytes += approxBytes;
      files.push({
        filePath: relPath,
        status: 'added',
        oldPath: null,
        additions,
        deletions,
        isBinary: false,
        tooLarge: false,
        skippedReason: null,
        diskSha256,
        hunks: input.statOnly ? [] : hunks,
        fileDecision: null,
      });
      continue;
    }

    if (baseEntry !== undefined && hasRight) {
      const rightSize = afterEntry !== undefined ? afterEntry.size : diskEntry!.size;
      const rightTooLarge =
        afterEntry !== undefined ? afterEntry.tooLarge : rightSize > MAX_FOLDER_FILE_BYTES;
      if (baseEntry.tooLarge || rightTooLarge) {
        const curHash =
          afterEntry !== undefined ? afterEntry.sha256 : hashFileStreamSync(diskEntry!.absPath);
        if (baseEntry.tooLarge && baseEntry.sha256 === curHash && baseEntry.size === rightSize) {
          continue;
        }
        files.push({
          filePath: relPath,
          status: 'modified',
          oldPath: null,
          additions: 0,
          deletions: 0,
          isBinary: false,
          tooLarge: true,
          skippedReason: 'too_large',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }

      const rightBuf =
        afterSnap !== null
          ? (readFolderBaselineFileBuffer(afterSnap, relPath) ?? Buffer.alloc(0))
          : fs.readFileSync(diskEntry!.absPath);
      const rightSha = afterEntry?.sha256 ?? createHash('sha256').update(rightBuf).digest('hex');
      if (baseEntry.sha256 !== null && baseEntry.sha256 === rightSha) {
        continue;
      }

      const rightBinary = afterEntry?.isBinary || isBinaryBuffer(rightBuf);
      if (baseEntry.isBinary || rightBinary) {
        files.push({
          filePath: relPath,
          status: 'modified',
          oldPath: null,
          additions: 0,
          deletions: 0,
          isBinary: true,
          tooLarge: false,
          skippedReason: 'binary',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }

      const baseBuf =
        readFolderBaselineFileBuffer(input.baselineSnapshot, relPath) ?? Buffer.alloc(0);
      const baseInfo = detectTextLineInfo(baseBuf.toString('utf8'));
      const rightInfo = detectTextLineInfo(rightBuf.toString('utf8'));
      const { hunks, additions, deletions } = computeLineDiffHunks(
        relPath,
        baseInfo.lines,
        rightInfo.lines,
      );
      if (hunks.length === 0) {
        const trailingNewlineChanged = baseInfo.trailingNewline !== rightInfo.trailingNewline;
        const eolChanged =
          baseInfo.eol !== rightInfo.eol ||
          (!trailingNewlineChanged && Buffer.compare(baseBuf, rightBuf) !== 0);

        const oldStart = Math.max(1, baseInfo.lines.length);
        const newStart = Math.max(1, rightInfo.lines.length);
        const lastBaseLine =
          baseInfo.lines.length > 0 ? baseInfo.lines[baseInfo.lines.length - 1]! : '';
        const lastRightLine =
          rightInfo.lines.length > 0 ? rightInfo.lines[rightInfo.lines.length - 1]! : '';

        let baseDesc = [
          eolChanged ? `EOL: ${baseInfo.eol === '\r\n' ? 'CRLF' : 'LF'}` : null,
          trailingNewlineChanged
            ? `trailing-newline: ${baseInfo.trailingNewline ? 'yes' : 'no'}`
            : null,
        ]
          .filter(Boolean)
          .join(', ');
        let rightDesc = [
          eolChanged ? `EOL: ${rightInfo.eol === '\r\n' ? 'CRLF' : 'LF'}` : null,
          trailingNewlineChanged
            ? `trailing-newline: ${rightInfo.trailingNewline ? 'yes' : 'no'}`
            : null,
        ]
          .filter(Boolean)
          .join(', ');
        if (baseDesc === rightDesc) {
          baseDesc = 'EOL: original bytes';
          rightDesc = 'EOL: modified bytes';
        }

        const synthLines: DiffHunkLine[] = [
          {
            kind: 'remove',
            oldLineNo: oldStart,
            newLineNo: null,
            content: lastBaseLine.length > 0 ? `${lastBaseLine} [${baseDesc}]` : `[${baseDesc}]`,
          },
          {
            kind: 'add',
            oldLineNo: null,
            newLineNo: newStart,
            content:
              lastRightLine.length > 0 ? `${lastRightLine} [${rightDesc}]` : `[${rightDesc}]`,
          },
        ];
        const reasonLabel =
          eolChanged && trailingNewlineChanged
            ? 'EOL and trailing newline changed'
            : eolChanged
              ? 'EOL changed'
              : 'trailing newline changed';
        const synthHunk: DiffHunk = {
          hunkKey: computeHunkKey(relPath, synthLines, new Map()),
          oldStart,
          oldLines: 1,
          newStart,
          newLines: 1,
          header: `@@ -${oldStart},1 +${newStart},1 @@ (${reasonLabel})`,
          lines: synthLines,
          decision: null,
        };

        totalAdditions += 1;
        totalDeletions += 1;
        const approxBytes = synthLines.reduce((s, l) => s + l.content.length + 2, 0);
        if (!input.statOnly && accumulatedDiffBytes + approxBytes > MAX_DIFF_BYTES) {
          truncated = true;
          files.push({
            filePath: relPath,
            status: 'modified',
            oldPath: null,
            additions: 1,
            deletions: 1,
            isBinary: false,
            tooLarge: true,
            skippedReason: 'truncated',
            diskSha256,
            eolChanged,
            trailingNewlineChanged,
            hunks: [],
            fileDecision: null,
          });
          continue;
        }
        accumulatedDiffBytes += approxBytes;
        files.push({
          filePath: relPath,
          status: 'modified',
          oldPath: null,
          additions: 1,
          deletions: 1,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          diskSha256,
          eolChanged,
          trailingNewlineChanged,
          hunks: input.statOnly ? [] : [synthHunk],
          fileDecision: null,
        });
        continue;
      }
      totalAdditions += additions;
      totalDeletions += deletions;

      const approxBytes = hunks.reduce(
        (sum, h) => sum + h.lines.reduce((s, l) => s + l.content.length + 2, 0),
        0,
      );
      if (!input.statOnly && accumulatedDiffBytes + approxBytes > MAX_DIFF_BYTES) {
        truncated = true;
        files.push({
          filePath: relPath,
          status: 'modified',
          oldPath: null,
          additions,
          deletions,
          isBinary: false,
          tooLarge: true,
          skippedReason: 'truncated',
          diskSha256,
          hunks: [],
          fileDecision: null,
        });
        continue;
      }
      accumulatedDiffBytes += approxBytes;
      files.push({
        filePath: relPath,
        status: 'modified',
        oldPath: null,
        additions,
        deletions,
        isBinary: false,
        tooLarge: false,
        skippedReason: null,
        diskSha256,
        hunks: input.statOnly ? [] : hunks,
        fileDecision: null,
      });
    }
  }

  return {
    files,
    totalAdditions,
    totalDeletions,
    truncated,
  };
}
