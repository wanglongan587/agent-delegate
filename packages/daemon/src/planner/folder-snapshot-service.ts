import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffFileEntry,
  type DiffHunk,
  type DiffHunkLine,
  EntityIdSchema,
  normalizeAllowPath,
  type TurnFsSnapshot,
} from '@agent-delegate/contracts';
import {
  assertPathContained,
  getErrnoCode,
  resolveFolderSnapshotDir,
  type StatePaths,
} from '../config/index.js';
import type { TurnFsSnapshotsRepository } from '../db/repositories/turn-snapshots.js';
import { DaemonServiceError } from '../services/service-errors.js';
import {
  buildTurnSnapshotMetaEntry,
  computeHunkKey,
  computeLiveDiskSha256,
  MAX_DIFF_BYTES,
  parseTurnSnapshotMeta,
} from './turn-snapshot-service.js';

export const MAX_FOLDER_FILE_BYTES = MAX_DIFF_BYTES; // 2 MiB
export const MAX_FOLDER_SNAPSHOTS_PER_WORKSPACE = 50;
const BINARY_SNIFF_BYTES = 8192;
const FILE_HASH_CHUNK_BYTES = 64 * 1024;
const CONTEXT_LINES = 3;
const MAX_LCS_DP_CELLS = 2_000_000;
const MAX_MYERS_EDIT_DISTANCE = 2000;

export const FOLDER_IGNORED_DIRS = new Set<string>([
  '.git',
  'node_modules',
  '.next',
  'dist',
  'build',
  'out',
]);

export interface FolderManifestFileEntry {
  readonly kind: 'file';
  readonly filePath: string;
  readonly isBinary: boolean;
  readonly tooLarge: boolean;
  readonly size: number;
  readonly sha256: string | null;
  readonly eol: '\r\n' | '\n';
  readonly trailingNewline: boolean;
}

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

export interface FolderSnapshotServiceOptions {
  readonly statePaths: StatePaths;
  readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

export function detectTextLineInfo(text: string): {
  readonly eol: '\r\n' | '\n';
  readonly trailingNewline: boolean;
  readonly lines: string[];
} {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  const lfTotalCount = (text.match(/\n/g) ?? []).length;
  const eol: '\r\n' | '\n' = crlfCount > 0 && crlfCount >= lfTotalCount / 2 ? '\r\n' : '\n';
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.length === 0) {
    return { eol, trailingNewline: false, lines: [] };
  }
  const trailingNewline = normalized.endsWith('\n');
  const trimmed = trailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    eol,
    trailingNewline,
    lines: trimmed.split('\n'),
  };
}

export function joinTextLines(
  lines: readonly string[],
  eol: '\r\n' | '\n',
  trailingNewline: boolean,
): string {
  if (lines.length === 0) {
    return '';
  }
  return lines.join(eol) + (trailingNewline ? eol : '');
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const limit = Math.min(buf.byteLength, BINARY_SNIFF_BYTES);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function hashFileStreamSync(absPath: string): string {
  const fd = fs.openSync(absPath, 'r');
  try {
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(FILE_HASH_CHUNK_BYTES);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.byteLength, null);
      if (n === 0) {
        break;
      }
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

interface RawEditOp {
  readonly kind: 'context' | 'remove' | 'add';
  readonly oldLineNo: number | null;
  readonly newLineNo: number | null;
  readonly content: string;
}

function computeDpLcsEditOps(
  oldSlice: readonly string[],
  newSlice: readonly string[],
  oldOffset: number,
  newOffset: number,
): RawEditOp[] {
  const n = oldSlice.length;
  const m = newSlice.length;
  const cols = m + 1;
  const dp = new Int32Array((n + 1) * cols);

  for (let i = n - 1; i >= 0; i -= 1) {
    const rowBase = i * cols;
    const nextRowBase = (i + 1) * cols;
    const oldVal = oldSlice[i]!;
    for (let j = m - 1; j >= 0; j -= 1) {
      if (oldVal === newSlice[j]) {
        dp[rowBase + j] = dp[nextRowBase + j + 1]! + 1;
      } else {
        const down = dp[nextRowBase + j]!;
        const right = dp[rowBase + j + 1]!;
        dp[rowBase + j] = down >= right ? down : right;
      }
    }
  }

  const ops: RawEditOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldSlice[i] === newSlice[j]) {
      ops.push({
        kind: 'context',
        oldLineNo: oldOffset + i + 1,
        newLineNo: newOffset + j + 1,
        content: oldSlice[i]!,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      ops.push({
        kind: 'remove',
        oldLineNo: oldOffset + i + 1,
        newLineNo: null,
        content: oldSlice[i]!,
      });
      i += 1;
    } else {
      ops.push({
        kind: 'add',
        oldLineNo: null,
        newLineNo: newOffset + j + 1,
        content: newSlice[j]!,
      });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({
      kind: 'remove',
      oldLineNo: oldOffset + i + 1,
      newLineNo: null,
      content: oldSlice[i]!,
    });
    i += 1;
  }
  while (j < m) {
    ops.push({
      kind: 'add',
      oldLineNo: null,
      newLineNo: newOffset + j + 1,
      content: newSlice[j]!,
    });
    j += 1;
  }
  return ops;
}

function computeMyersEditOps(
  oldSlice: readonly string[],
  newSlice: readonly string[],
  oldOffset: number,
  newOffset: number,
): RawEditOp[] | null {
  const n = oldSlice.length;
  const m = newSlice.length;
  const maxD = Math.min(MAX_MYERS_EDIT_DISTANCE, n + m);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  v.fill(-1);
  v[offset + 1] = 0;
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxD; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) {
        x = v[offset + k + 1]!;
      } else {
        x = v[offset + k - 1]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && oldSlice[x] === newSlice[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        // Backtrack edit script
        const revOps: RawEditOp[] = [];
        let bx = n;
        let by = m;
        for (let stepD = d; stepD > 0; stepD -= 1) {
          const prevV = trace[stepD]!;
          const bk = bx - by;
          let prevK: number;
          if (bk === -stepD || (bk !== stepD && prevV[offset + bk - 1]! < prevV[offset + bk + 1]!)) {
            prevK = bk + 1;
          } else {
            prevK = bk - 1;
          }
          const prevX = prevV[offset + prevK]!;
          const prevY = prevX - prevK;

          while (bx > prevX && by > prevY) {
            bx -= 1;
            by -= 1;
            revOps.push({
              kind: 'context',
              oldLineNo: oldOffset + bx + 1,
              newLineNo: newOffset + by + 1,
              content: oldSlice[bx]!,
            });
          }

          if (bx > prevX) {
            bx -= 1;
            revOps.push({
              kind: 'remove',
              oldLineNo: oldOffset + bx + 1,
              newLineNo: null,
              content: oldSlice[bx]!,
            });
          } else if (by > prevY) {
            by -= 1;
            revOps.push({
              kind: 'add',
              oldLineNo: null,
              newLineNo: newOffset + by + 1,
              content: newSlice[by]!,
            });
          }
        }
        while (bx > 0 && by > 0) {
          bx -= 1;
          by -= 1;
          revOps.push({
            kind: 'context',
            oldLineNo: oldOffset + bx + 1,
            newLineNo: newOffset + by + 1,
            content: oldSlice[bx]!,
          });
        }
        revOps.reverse();
        return revOps;
      }
    }
  }
  return null;
}

export function computeLineDiffHunks(
  filePath: string,
  oldLines: readonly string[],
  newLines: readonly string[],
): { readonly hunks: DiffHunk[]; readonly additions: number; readonly deletions: number } {
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldLines.length - prefixLen &&
    suffixLen < newLines.length - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const oldMid = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const newMid = newLines.slice(prefixLen, newLines.length - suffixLen);

  if (oldMid.length === 0 && newMid.length === 0) {
    return { hunks: [], additions: 0, deletions: 0 };
  }

  let midOps: RawEditOp[];
  if (oldMid.length * newMid.length <= MAX_LCS_DP_CELLS) {
    midOps = computeDpLcsEditOps(oldMid, newMid, prefixLen, prefixLen);
  } else {
    const myersOps = computeMyersEditOps(oldMid, newMid, prefixLen, prefixLen);
    if (myersOps !== null) {
      midOps = myersOps;
    } else {
      // Bounded fallback for massive multi-thousand-line divergences without O(N*M) memory blowup.
      midOps = [
        ...oldMid.map((content, idx) => ({
          kind: 'remove' as const,
          oldLineNo: prefixLen + idx + 1,
          newLineNo: null,
          content,
        })),
        ...newMid.map((content, idx) => ({
          kind: 'add' as const,
          oldLineNo: null,
          newLineNo: prefixLen + idx + 1,
          content,
        })),
      ];
    }
  }

  const allOps: RawEditOp[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    allOps.push({ kind: 'context', oldLineNo: i + 1, newLineNo: i + 1, content: oldLines[i]! });
  }
  allOps.push(...midOps);
  const oldSuffixStart = oldLines.length - suffixLen;
  const newSuffixStart = newLines.length - suffixLen;
  for (let i = 0; i < suffixLen; i += 1) {
    allOps.push({
      kind: 'context',
      oldLineNo: oldSuffixStart + i + 1,
      newLineNo: newSuffixStart + i + 1,
      content: oldLines[oldSuffixStart + i]!,
    });
  }

  // Group changed ranges with 3 lines of context, splitting when gap > 6 context lines.
  const changeIndices: number[] = [];
  let additions = 0;
  let deletions = 0;
  for (let i = 0; i < allOps.length; i += 1) {
    const k = allOps[i]!.kind;
    if (k !== 'context') {
      changeIndices.push(i);
      if (k === 'add') additions += 1;
      else deletions += 1;
    }
  }
  if (changeIndices.length === 0) {
    return { hunks: [], additions: 0, deletions: 0 };
  }

  const groups: Array<{ start: number; end: number }> = [];
  let gStart = Math.max(0, changeIndices[0]! - CONTEXT_LINES);
  let gEnd = Math.min(allOps.length - 1, changeIndices[0]! + CONTEXT_LINES);

  for (let c = 1; c < changeIndices.length; c += 1) {
    const idx = changeIndices[c]!;
    const candStart = Math.max(0, idx - CONTEXT_LINES);
    const candEnd = Math.min(allOps.length - 1, idx + CONTEXT_LINES);
    if (candStart <= gEnd + 1) {
      gEnd = candEnd;
    } else {
      groups.push({ start: gStart, end: gEnd });
      gStart = candStart;
      gEnd = candEnd;
    }
  }
  groups.push({ start: gStart, end: gEnd });

  const occCounts = new Map<string, number>();
  const hunks: DiffHunk[] = [];

  for (const g of groups) {
    const slice = allOps.slice(g.start, g.end + 1);
    const hunkLines: DiffHunkLine[] = slice.map((op) => ({
      kind: op.kind,
      oldLineNo: op.oldLineNo,
      newLineNo: op.newLineNo,
      content: op.content,
    }));

    const oldNums = slice.map((op) => op.oldLineNo).filter((v): v is number => v !== null);
    const newNums = slice.map((op) => op.newLineNo).filter((v): v is number => v !== null);
    const oldCount = oldNums.length;
    const newCount = newNums.length;

    let oldStart: number;
    if (oldCount > 0) {
      oldStart = oldNums[0]!;
    } else {
      // Pure add: position after previous old line (or 0 if at file start).
      let prevOld = 0;
      for (let k = g.start - 1; k >= 0; k -= 1) {
        if (allOps[k]!.oldLineNo !== null) {
          prevOld = allOps[k]!.oldLineNo!;
          break;
        }
      }
      oldStart = prevOld;
    }

    let newStart: number;
    if (newCount > 0) {
      newStart = newNums[0]!;
    } else {
      let prevNew = 0;
      for (let k = g.start - 1; k >= 0; k -= 1) {
        if (allOps[k]!.newLineNo !== null) {
          prevNew = allOps[k]!.newLineNo!;
          break;
        }
      }
      newStart = prevNew;
    }

    const oldPart = oldCount === 1 ? `${oldStart}` : `${oldStart},${oldCount}`;
    const newPart = newCount === 1 ? `${newStart}` : `${newStart},${newCount}`;
    const header = `@@ -${oldPart} +${newPart} @@`;
    const hunkKey = computeHunkKey(filePath, hunkLines, occCounts);

    hunks.push({
      hunkKey,
      oldStart,
      oldLines: oldCount,
      newStart,
      newLines: newCount,
      header,
      lines: hunkLines,
      decision: null,
    });
  }

  return { hunks, additions, deletions };
}

export function parseFolderManifestEntries(snapshot: TurnFsSnapshot): FolderManifestFileEntry[] {
  try {
    const parsed: unknown = JSON.parse(snapshot.baselineManifestJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const entries: FolderManifestFileEntry[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') {
        continue;
      }
      const obj = item as Record<string, unknown>;
      if (obj['kind'] !== 'file' || typeof obj['filePath'] !== 'string') {
        continue;
      }
      entries.push({
        kind: 'file',
        filePath: obj['filePath'],
        isBinary: obj['isBinary'] === true,
        tooLarge: obj['tooLarge'] === true,
        size: typeof obj['size'] === 'number' ? obj['size'] : 0,
        sha256: typeof obj['sha256'] === 'string' ? obj['sha256'] : null,
        eol: obj['eol'] === '\r\n' ? '\r\n' : '\n',
        trailingNewline: obj['trailingNewline'] === true,
      });
    }
    return entries;
  } catch {
    return [];
  }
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

  private walkDirectoryFiles(realRoot: string): Array<{ relPath: string; absPath: string; size: number }> {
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
          (input.channelId === undefined || input.channelId === null || s.channelId === input.channelId)
        );
      });

    const normalizedChangedFiles = Array.from(
      new Set(
        input.changedFiles
          .map((p) => normalizeAllowPath(p.trim()))
          .filter((p) => p.length > 0),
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
    const walkedFiles = this.walkDirectoryFiles(realTargetDir);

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

    // `allFolder` is ordered newest-first (`created_at DESC, id DESC`).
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

    // Protect earliest un-confirmed `all_plan` baseline (earliest non-rolled-back after latestConfirmed).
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
    for (let i = allFolder.length - 1; i >= 0 && remaining > MAX_FOLDER_SNAPSHOTS_PER_WORKSPACE; i -= 1) {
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

  computeFolderDiff(input: ComputeFolderDiffInput): ComputedFolderDiffResult {
    const realTargetDir = this.normalizeRealTargetDir(input.targetDir);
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
            this.walkDirectoryFiles(realTargetDir).map((f) => [f.relPath, f]),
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
        // Deleted file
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
        const baseBuf = this.readBaselineFileBuffer(input.baselineSnapshot, relPath) ?? Buffer.alloc(0);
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
        // Added file
        const rightSize = afterEntry !== undefined ? afterEntry.size : diskEntry!.size;
        const rightTooLarge = afterEntry !== undefined ? afterEntry.tooLarge : rightSize > MAX_FOLDER_FILE_BYTES;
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
            ? (this.readBaselineFileBuffer(afterSnap, relPath) ?? Buffer.alloc(0))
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
        // Potentially modified file
        const rightSize = afterEntry !== undefined ? afterEntry.size : diskEntry!.size;
        const rightTooLarge = afterEntry !== undefined ? afterEntry.tooLarge : rightSize > MAX_FOLDER_FILE_BYTES;
        if (baseEntry.tooLarge || rightTooLarge) {
          const curHash =
            afterEntry !== undefined
              ? afterEntry.sha256
              : hashFileStreamSync(diskEntry!.absPath);
          if (baseEntry.tooLarge && baseEntry.sha256 === curHash && baseEntry.size === rightSize) {
            continue; // Unchanged oversized file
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
            ? (this.readBaselineFileBuffer(afterSnap, relPath) ?? Buffer.alloc(0))
            : fs.readFileSync(diskEntry!.absPath);
        const rightSha =
          afterEntry?.sha256 ?? createHash('sha256').update(rightBuf).digest('hex');
        if (baseEntry.sha256 !== null && baseEntry.sha256 === rightSha) {
          continue; // Byte-for-byte unchanged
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

        const baseBuf = this.readBaselineFileBuffer(input.baselineSnapshot, relPath) ?? Buffer.alloc(0);
        const baseInfo = detectTextLineInfo(baseBuf.toString('utf8'));
        const rightInfo = detectTextLineInfo(rightBuf.toString('utf8'));
        const { hunks, additions, deletions } = computeLineDiffHunks(
          relPath,
          baseInfo.lines,
          rightInfo.lines,
        );
        if (hunks.length === 0) {
          // AD-03 (F09): Byte content differs (EOL LF<->CRLF or trailing newline added/removed) even though normalized lines[] match.
          const trailingNewlineChanged = baseInfo.trailingNewline !== rightInfo.trailingNewline;
          const eolChanged =
            baseInfo.eol !== rightInfo.eol ||
            (!trailingNewlineChanged && Buffer.compare(baseBuf, rightBuf) !== 0);

          const oldStart = Math.max(1, baseInfo.lines.length);
          const newStart = Math.max(1, rightInfo.lines.length);
          const lastBaseLine = baseInfo.lines.length > 0 ? baseInfo.lines[baseInfo.lines.length - 1]! : '';
          const lastRightLine = rightInfo.lines.length > 0 ? rightInfo.lines[rightInfo.lines.length - 1]! : '';

          let baseDesc = [
            eolChanged ? `EOL: ${baseInfo.eol === '\r\n' ? 'CRLF' : 'LF'}` : null,
            trailingNewlineChanged ? `trailing-newline: ${baseInfo.trailingNewline ? 'yes' : 'no'}` : null,
          ]
            .filter(Boolean)
            .join(', ');
          let rightDesc = [
            eolChanged ? `EOL: ${rightInfo.eol === '\r\n' ? 'CRLF' : 'LF'}` : null,
            trailingNewlineChanged ? `trailing-newline: ${rightInfo.trailingNewline ? 'yes' : 'no'}` : null,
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
              content: lastRightLine.length > 0 ? `${lastRightLine} [${rightDesc}]` : `[${rightDesc}]`,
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
}
