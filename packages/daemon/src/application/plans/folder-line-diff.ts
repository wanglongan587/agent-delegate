import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { DiffHunk, DiffHunkLine, TurnFsSnapshot } from '@agent-delegate/contracts';
import { computeHunkKey, MAX_DIFF_BYTES } from './snapshot-diff-helpers.js';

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

export function hashFileStreamSync(absPath: string): string {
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
        const revOps: RawEditOp[] = [];
        let bx = n;
        let by = m;
        for (let stepD = d; stepD > 0; stepD -= 1) {
          const prevV = trace[stepD]!;
          const bk = bx - by;
          let prevK: number;
          if (
            bk === -stepD ||
            (bk !== stepD && prevV[offset + bk - 1]! < prevV[offset + bk + 1]!)
          ) {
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
