// M1（07-FINAL-DESIGN §7 hunk 决定契约）：计划 unified diff → ScopedDiffResponse 的共享解析器。
// web 与 daemon 必须用同一解析器，hunkKey（`legacy-<filePath>-<index>`）才能跨端一致，
// hunk 级接受/拒绝决定才能可靠写回并在合入时按 hunk 过滤。
// 本文件由 RightWorkbench 的 planDiffToScopedDiff 原样抽取（M0 行为不变），不得改变键位算法。
import type {
  DiffFileEntry,
  DiffHunk,
  DiffHunkLine,
  DiffScope,
  ScopedDiffResponse,
} from './diff.js';
import type { WorkspaceKind } from './enums.js';
import type { PlanDiffResponse } from '../api/plans.js';

export function planHunkKey(filePath: string, index: number): string {
  return `legacy-${filePath}-${index}`;
}

// hunkKey 含路径分隔符，不能直接作为 URL 路径参数（daemon 安全层拒绝编码斜杠）。
// hunkId = base64url(hunkKey)，无斜杠、可逆。web 编码、daemon 解码，两端一致。
// 纯 ES 实现（不依赖 btoa/Buffer/TextEncoder，同构于 browser 与 node）。
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function utf8Bytes(str: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    const cp = str.codePointAt(i)!;
    if (cp > 0xffff) i += 1;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000)
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return out;
}

function bytesToUtf8Strict(bytes: readonly number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length;) {
    const b0 = bytes[i]!;
    let cp: number;
    if (b0 < 0x80) {
      cp = b0;
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= bytes.length) throw new Error('Truncated 2-byte UTF-8 sequence.');
      const b1 = bytes[i + 1]!;
      if ((b1 & 0xc0) !== 0x80) throw new Error('Invalid UTF-8 continuation byte.');
      cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= bytes.length) throw new Error('Truncated 3-byte UTF-8 sequence.');
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        throw new Error('Invalid UTF-8 continuation byte.');
      }
      if ((b0 === 0xe0 && b1 < 0xa0) || (b0 === 0xed && b1 >= 0xa0)) {
        throw new Error('Overlong or surrogate UTF-8 sequence.');
      }
      cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= bytes.length) throw new Error('Truncated 4-byte UTF-8 sequence.');
      const b1 = bytes[i + 1]!;
      const b2 = bytes[i + 2]!;
      const b3 = bytes[i + 3]!;
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new Error('Invalid UTF-8 continuation byte.');
      }
      if ((b0 === 0xf0 && b1 < 0x90) || (b0 === 0xf4 && b1 > 0x8f)) {
        throw new Error('Overlong or out-of-range UTF-8 sequence.');
      }
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      i += 4;
    } else {
      throw new Error('Invalid UTF-8 leading byte.');
    }
    if (cp <= 0x1f || cp === 0x7f) {
      throw new Error('Decoded hunkKey contains forbidden ASCII control characters.');
    }
    out += String.fromCodePoint(cp);
  }
  return out;
}

export function encodeHunkId(hunkKey: string): string {
  const bytes = utf8Bytes(hunkKey);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64URL[b0 >> 2];
    out += B64URL[((b0 & 3) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? '' : B64URL[((b1 & 15) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? '' : B64URL[b2 & 63];
  }
  return out;
}

const STRICT_BASE64URL_RE = /^[A-Za-z0-9\-_]+$/;

export function decodeHunkId(hunkId: string): string {
  if (typeof hunkId !== 'string' || !STRICT_BASE64URL_RE.test(hunkId) || hunkId.length % 4 === 1) {
    throw new Error('Invalid base64url hunkId.');
  }
  const bytes: number[] = [];
  for (let i = 0; i < hunkId.length; i += 4) {
    const n0 = B64URL.indexOf(hunkId[i]!);
    const n1 = B64URL.indexOf(hunkId[i + 1]!);
    const n2 = hunkId[i + 2] !== undefined ? B64URL.indexOf(hunkId[i + 2]!) : -1;
    const n3 = hunkId[i + 3] !== undefined ? B64URL.indexOf(hunkId[i + 3]!) : -1;
    if (n0 < 0 || n1 < 0) throw new Error('Invalid base64url hunkId.');
    if (n2 < 0 && (n1 & 0x0f) !== 0) throw new Error('Invalid base64url trailing bits.');
    if (n2 >= 0 && n3 < 0 && (n2 & 0x03) !== 0) {
      throw new Error('Invalid base64url trailing bits.');
    }
    bytes.push((n0 << 2) | (n1 >> 4));
    if (n2 >= 0) bytes.push(((n1 & 15) << 4) | (n2 >> 2));
    if (n3 >= 0) bytes.push(((n2 & 3) << 6) | n3);
  }
  return bytesToUtf8Strict(bytes);
}

function normalizeLegacyStatus(
  status: PlanDiffResponse['files'][number]['status'] | undefined,
): DiffFileEntry['status'] {
  switch (status) {
    case 'added':
    case 'deleted':
    case 'renamed':
      return status;
    default:
      return 'modified';
  }
}

export function parsePlanDiffToScopedDiff(
  workspaceId: string,
  workspaceKind: WorkspaceKind,
  scope: DiffScope,
  planDiff: PlanDiffResponse,
): ScopedDiffResponse {
  const fileMetaByPath = new Map(planDiff.files.map((f) => [f.path, f]));
  const parsedEntries: DiffFileEntry[] = [];

  const unifiedText = planDiff.unifiedDiff ?? '';
  if (unifiedText.trim().length > 0) {
    const lines = unifiedText.replace(/\r\n/g, '\n').split('\n');
    let currentFile: {
      filePath: string;
      oldPath: string | null;
      status: DiffFileEntry['status'];
      additions: number;
      deletions: number;
      hunks: Array<{
        hunkKey: string;
        oldStart: number;
        oldLines: number;
        newStart: number;
        newLines: number;
        header: string;
        lines: DiffHunkLine[];
      }>;
    } | null = null;
    let currentHunk: {
      hunkKey: string;
      oldStart: number;
      oldLines: number;
      newStart: number;
      newLines: number;
      header: string;
      lines: DiffHunkLine[];
    } | null = null;
    let oldLine = 0;
    let newLine = 0;

    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
        const filePath = match?.[2] ?? line.slice('diff --git '.length).trim();
        const meta = fileMetaByPath.get(filePath);
        currentFile = {
          filePath,
          oldPath: meta?.previousPath ?? null,
          status: normalizeLegacyStatus(meta?.status),
          additions: 0,
          deletions: 0,
          hunks: [],
        };
        parsedEntries.push(currentFile as unknown as DiffFileEntry);
        currentHunk = null;
        continue;
      }

      if (line.startsWith('+++ b/') && currentFile !== null) {
        const nextPath = line.slice('+++ b/'.length);
        currentFile.filePath = nextPath;
        const meta = fileMetaByPath.get(nextPath);
        if (meta !== undefined) {
          currentFile.status = normalizeLegacyStatus(meta.status);
          currentFile.oldPath = meta.previousPath ?? null;
        }
        continue;
      }

      if (line.startsWith('@@ ')) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
        oldLine = match ? Number(match[1]) : 1;
        const oldCount = match && match[2] !== undefined ? Number(match[2]) : 1;
        newLine = match ? Number(match[3]) : 1;
        const newCount = match && match[4] !== undefined ? Number(match[4]) : 1;
        if (currentFile === null) {
          currentFile = {
            filePath: 'changes',
            oldPath: null,
            status: 'modified',
            additions: 0,
            deletions: 0,
            hunks: [],
          };
          parsedEntries.push(currentFile as unknown as DiffFileEntry);
        }
        currentHunk = {
          hunkKey: planHunkKey(currentFile.filePath, currentFile.hunks.length),
          oldStart: oldLine,
          oldLines: oldCount,
          newStart: newLine,
          newLines: newCount,
          header: line,
          lines: [],
        };
        currentFile.hunks.push(currentHunk);
        continue;
      }

      if (currentHunk === null || currentFile === null) {
        continue;
      }

      if (line.startsWith('+') && !line.startsWith('+++')) {
        currentFile.additions += 1;
        currentHunk.lines.push({
          kind: 'add',
          oldLineNo: null,
          newLineNo: newLine++,
          content: line.slice(1),
        });
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        currentFile.deletions += 1;
        currentHunk.lines.push({
          kind: 'remove',
          oldLineNo: oldLine++,
          newLineNo: null,
          content: line.slice(1),
        });
      } else if (line.startsWith(' ')) {
        currentHunk.lines.push({
          kind: 'context',
          oldLineNo: oldLine++,
          newLineNo: newLine++,
          content: line.slice(1),
        });
      }
    }
  }

  const finalEntries: DiffFileEntry[] =
    parsedEntries.length > 0
      ? parsedEntries.map((entry) => {
          const meta = fileMetaByPath.get(entry.filePath);
          const hunks: DiffHunk[] = entry.hunks.map((h) => ({
            ...h,
            decision: null,
          }));
          return {
            filePath: entry.filePath,
            status: entry.status,
            oldPath: entry.oldPath,
            additions: meta?.additions ?? entry.additions,
            deletions: meta?.deletions ?? entry.deletions,
            isBinary: false,
            tooLarge: false,
            skippedReason: null,
            hunks,
            fileDecision: null,
          };
        })
      : planDiff.files.map((f) => ({
          filePath: f.path,
          status: normalizeLegacyStatus(f.status),
          oldPath: f.previousPath ?? null,
          additions: f.additions,
          deletions: f.deletions,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          hunks: [],
          fileDecision: null,
        }));

  return {
    workspaceId,
    workspaceKind,
    scope,
    scopeLabel: scope,
    totalAdditions: finalEntries.reduce((sum, f) => sum + f.additions, 0),
    totalDeletions: finalEntries.reduce((sum, f) => sum + f.deletions, 0),
    files: finalEntries,
    generatedAt: new Date().toISOString(),
    availableRoleCodes: [],
    activePlanId: planDiff.planId,
    truncated: planDiff.truncated,
  };
}

/** 单个 hunk 的 +/- 行数（总计只统计未拒绝 hunk 时用）。 */
export function hunkLineStats(hunk: DiffHunk): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const ln of hunk.lines) {
    if (ln.kind === 'add') add += 1;
    else if (ln.kind === 'remove') del += 1;
  }
  return { add, del };
}

/**
 * M1：从原始 unified diff 文本中逐字抽取被拒绝的 hunk，拼成可 `git apply --reverse` 的补丁。
 * 逐字保留（含 `\ No newline at end of file` 标记与文件头），避免重建补丁时字节失配。
 * hunkKey 与 parsePlanDiffToScopedDiff 同构（`legacy-<path>-<index>`）。
 * 返回空串表示没有可抽取的被拒 hunk。
 */
export function extractRejectedHunksPatch(
  unifiedDiff: string,
  rejectedKeys: ReadonlySet<string>,
): string {
  const lines = unifiedDiff.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let curPath: string | null = null;
  let hunkIndex = -1;
  let fileHeader: string[] = [];
  let headerEmitted = false;
  let emitting = false;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      curPath = m?.[2] ?? line.slice('diff --git '.length).trim();
      hunkIndex = -1;
      fileHeader = [line];
      headerEmitted = false;
      emitting = false;
      continue;
    }
    if (curPath === null) continue;
    if (line.startsWith('+++ b/')) {
      curPath = line.slice('+++ b/'.length);
      fileHeader.push(line);
      continue;
    }
    if (line.startsWith('@@ ')) {
      hunkIndex += 1;
      emitting = rejectedKeys.has(planHunkKey(curPath, hunkIndex));
      if (emitting) {
        if (!headerEmitted) {
          out.push(...fileHeader);
          headerEmitted = true;
        }
        out.push(line);
      }
      continue;
    }
    if (hunkIndex === -1) {
      fileHeader.push(line);
      continue;
    }
    if (emitting) out.push(line);
  }
  return out.length > 0 ? out.join('\n') + '\n' : '';
}
