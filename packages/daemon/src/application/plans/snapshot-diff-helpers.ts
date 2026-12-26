import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffHunk,
  type DiffHunkLine,
  normalizeAllowPath,
  type TurnFsSnapshot,
} from '@agent-delegate/contracts';
import { assertPathContained, getErrnoCode } from '../../config/index.js';

export const MAX_DIFF_BYTES = 2 * 1024 * 1024; // 2 MiB
const DISK_HASH_CHUNK_BYTES = 64 * 1024;

export interface TurnSnapshotMetaEntry {
  readonly kind: 'meta';
  readonly targetDir: string;
  readonly worktreeSnapshotId: string | null;
  readonly planId: string | null;
  readonly subtaskId: string | null;
  readonly isInitialBaseline: boolean;
  readonly confirmedBaseline: boolean;
  readonly driverRunId?: string | null;
  readonly phase?: 'before' | 'after' | null;
  readonly beforeSnapshotId?: string | null;
  readonly beforeTreeOid?: string | null;
  readonly afterTreeOid?: string | null;
}

export function buildTurnSnapshotMetaEntry(input: {
  readonly targetDir: string;
  readonly worktreeSnapshotId?: string | null;
  readonly planId?: string | null;
  readonly subtaskId?: string | null;
  readonly isInitialBaseline?: boolean;
  readonly confirmedBaseline?: boolean;
  readonly driverRunId?: string | null;
  readonly phase?: 'before' | 'after' | null;
  readonly beforeSnapshotId?: string | null;
  readonly beforeTreeOid?: string | null;
  readonly afterTreeOid?: string | null;
}): TurnSnapshotMetaEntry {
  return {
    kind: 'meta',
    targetDir: input.targetDir,
    worktreeSnapshotId: input.worktreeSnapshotId ?? null,
    planId: input.planId ?? null,
    subtaskId: input.subtaskId ?? null,
    isInitialBaseline: input.isInitialBaseline ?? false,
    confirmedBaseline: input.confirmedBaseline ?? false,
    ...(input.driverRunId !== undefined ? { driverRunId: input.driverRunId } : {}),
    ...(input.phase !== undefined ? { phase: input.phase } : {}),
    ...(input.beforeSnapshotId !== undefined ? { beforeSnapshotId: input.beforeSnapshotId } : {}),
    ...(input.beforeTreeOid !== undefined ? { beforeTreeOid: input.beforeTreeOid } : {}),
    ...(input.afterTreeOid !== undefined ? { afterTreeOid: input.afterTreeOid } : {}),
  };
}

export function parseTurnSnapshotMeta(snapshot: TurnFsSnapshot): TurnSnapshotMetaEntry | null {
  try {
    const parsed: unknown = JSON.parse(snapshot.baselineManifestJson);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return null;
    }
    const first = parsed[0] as Record<string, unknown> | null;
    if (
      first === null ||
      typeof first !== 'object' ||
      first['kind'] !== 'meta' ||
      typeof first['targetDir'] !== 'string' ||
      first['targetDir'].length === 0
    ) {
      return null;
    }
    const rawPhase = first['phase'];
    const phase: 'before' | 'after' | null =
      rawPhase === 'before' || rawPhase === 'after' ? rawPhase : null;
    return {
      kind: 'meta',
      targetDir: first['targetDir'],
      worktreeSnapshotId:
        typeof first['worktreeSnapshotId'] === 'string' ? first['worktreeSnapshotId'] : null,
      planId: typeof first['planId'] === 'string' ? first['planId'] : null,
      subtaskId: typeof first['subtaskId'] === 'string' ? first['subtaskId'] : null,
      isInitialBaseline: first['isInitialBaseline'] === true,
      confirmedBaseline: first['confirmedBaseline'] === true,
      driverRunId: typeof first['driverRunId'] === 'string' ? first['driverRunId'] : null,
      phase,
      beforeSnapshotId:
        typeof first['beforeSnapshotId'] === 'string' ? first['beforeSnapshotId'] : null,
      beforeTreeOid: typeof first['beforeTreeOid'] === 'string' ? first['beforeTreeOid'] : null,
      afterTreeOid: typeof first['afterTreeOid'] === 'string' ? first['afterTreeOid'] : null,
    };
  } catch {
    return null;
  }
}

export function parseTurnChangedFilesJson(snapshot: TurnFsSnapshot): string[] {
  try {
    const parsed: unknown = JSON.parse(snapshot.changedFilesJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string' || item.trim().length === 0) {
        continue;
      }
      const norm = normalizeAllowPath(item.trim());
      if (norm.length > 0 && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function computeLiveDiskSha256(targetDir: string | null, relPath: string): string | null {
  if (targetDir === null || targetDir.length === 0) {
    return null;
  }
  const normalized = normalizeAllowPath(relPath);
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes('..') || segments.includes('.')) {
    return null;
  }
  let realRoot: string;
  try {
    realRoot = fs.realpathSync.native(targetDir);
  } catch {
    return null;
  }
  const fullPath = path.resolve(realRoot, ...segments);
  try {
    assertPathContained(realRoot, fullPath);
  } catch {
    return null;
  }
  let cur = realRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        return null;
      }
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return 'MISSING';
      }
      return null;
    }
  }
  let fd: number;
  try {
    fd = fs.openSync(fullPath, 'r');
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return 'MISSING';
    }
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return 'MISSING';
    }
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(DISK_HASH_CHUNK_BYTES);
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

export function computeHunkKey(
  filePath: string,
  lines: readonly Pick<DiffHunkLine, 'kind' | 'content'>[],
  occurrenceCounts: Map<string, number>,
): string {
  const normalizedBody = lines
    .map((line) => {
      const prefix = line.kind === 'add' ? '+' : line.kind === 'remove' ? '-' : ' ';
      return `${prefix}${line.content}`;
    })
    .join('\n');
  const baseKey = `${filePath}:${normalizedBody}`;
  const occ = occurrenceCounts.get(baseKey) ?? 0;
  occurrenceCounts.set(baseKey, occ + 1);
  return createHash('sha256').update(`${baseKey}:${occ}`).digest('hex').slice(0, 16);
}

interface GitNameStatusRecord {
  readonly filePath: string;
  readonly oldPath: string | null;
  readonly status: 'added' | 'modified' | 'deleted' | 'renamed';
}

interface GitNumstatRecord {
  readonly additions: number;
  readonly deletions: number;
  readonly isBinary: boolean;
}

export function parseNameStatusZ(stdout: string): GitNameStatusRecord[] {
  if (stdout.length === 0) {
    return [];
  }
  const tokens = stdout.split('\0');
  const out: GitNameStatusRecord[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const code = tokens[i];
    if (!code) {
      continue;
    }
    const letter = code[0];
    if (letter === 'R' || letter === 'C') {
      const oldRaw = tokens[i + 1] ?? '';
      const newRaw = tokens[i + 2] ?? '';
      i += 2;
      if (newRaw.length > 0) {
        out.push({
          filePath: normalizeAllowPath(newRaw),
          oldPath: oldRaw.length > 0 ? normalizeAllowPath(oldRaw) : null,
          status: letter === 'R' ? 'renamed' : 'added',
        });
      }
    } else {
      const fileRaw = tokens[i + 1] ?? '';
      i += 1;
      if (fileRaw.length > 0) {
        const status: GitNameStatusRecord['status'] =
          letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified';
        out.push({
          filePath: normalizeAllowPath(fileRaw),
          oldPath: null,
          status,
        });
      }
    }
  }
  return out;
}

export function parseNumstatZ(stdout: string): Map<string, GitNumstatRecord> {
  const map = new Map<string, GitNumstatRecord>();
  if (stdout.length === 0) {
    return map;
  }
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    const t1 = token.indexOf('\t');
    const t2 = t1 >= 0 ? token.indexOf('\t', t1 + 1) : -1;
    if (t1 < 0 || t2 < 0) {
      continue;
    }
    const addRaw = token.slice(0, t1);
    const delRaw = token.slice(t1 + 1, t2);
    const rest = token.slice(t2 + 1);
    const isBinary = addRaw === '-' && delRaw === '-';
    const additions = isBinary ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = isBinary ? 0 : Number.parseInt(delRaw, 10) || 0;

    if (rest.length === 0) {
      const newRaw = tokens[i + 2] ?? '';
      i += 2;
      if (newRaw.length > 0) {
        map.set(normalizeAllowPath(newRaw), { additions, deletions, isBinary });
      }
    } else {
      map.set(normalizeAllowPath(rest), { additions, deletions, isBinary });
    }
  }
  return map;
}

export function parseUnifiedDiffToHunksByFile(
  diffText: string,
  knownFilePaths: ReadonlySet<string>,
): Map<string, { hunks: DiffHunk[]; isBinaryFromPatch: boolean }> {
  const result = new Map<string, { hunks: DiffHunk[]; isBinaryFromPatch: boolean }>();
  if (diffText.length === 0) {
    return result;
  }

  const lines = diffText.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  let idx = 0;

  const resolveCandidatePath = (raw: string): string => {
    const trimmedTab = raw.endsWith('\t') ? raw.slice(0, -1) : raw;
    const norm = normalizeAllowPath(trimmedTab);
    if (knownFilePaths.has(norm)) {
      return norm;
    }
    const normRaw = normalizeAllowPath(raw);
    return knownFilePaths.has(normRaw) ? normRaw : norm;
  };

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (!line.startsWith('diff --git ')) {
      idx += 1;
      continue;
    }

    idx += 1;
    let currentFilePath: string | null = null;
    let oldPathFromHeader: string | null = null;
    let isBinaryFromPatch = false;
    const hunks: DiffHunk[] = [];
    const occCounts = new Map<string, number>();

    while (idx < lines.length && !lines[idx]!.startsWith('diff --git ')) {
      const cur = lines[idx]!;
      if (cur.startsWith('rename to ')) {
        currentFilePath = resolveCandidatePath(cur.slice('rename to '.length));
        idx += 1;
        continue;
      }
      if (cur.startsWith('rename from ')) {
        oldPathFromHeader = resolveCandidatePath(cur.slice('rename from '.length));
        idx += 1;
        continue;
      }
      if (cur.startsWith('--- ')) {
        const rawOld = cur.slice(4);
        if (rawOld !== '/dev/null') {
          const stripped = rawOld.startsWith('a/') ? rawOld.slice(2) : rawOld;
          oldPathFromHeader = resolveCandidatePath(stripped);
        }
        idx += 1;
        continue;
      }
      if (cur.startsWith('+++ ')) {
        const rawNew = cur.slice(4);
        if (rawNew !== '/dev/null') {
          const stripped = rawNew.startsWith('b/') ? rawNew.slice(2) : rawNew;
          currentFilePath = resolveCandidatePath(stripped);
        } else if (oldPathFromHeader !== null) {
          currentFilePath = oldPathFromHeader;
        }
        idx += 1;
        continue;
      }
      if (cur.startsWith('Binary files ') || cur === 'GIT binary patch') {
        isBinaryFromPatch = true;
        idx += 1;
        continue;
      }
      if (cur.startsWith('@@ ')) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(cur);
        if (!match) {
          idx += 1;
          continue;
        }
        const oldStart = Number.parseInt(match[1]!, 10);
        const oldLines = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
        const newStart = Number.parseInt(match[3]!, 10);
        const newLines = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
        const header = cur;
        idx += 1;

        const hunkLines: DiffHunkLine[] = [];
        let curOld = oldStart;
        let curNew = newStart;

        while (idx < lines.length) {
          const hLine = lines[idx]!;
          if (hLine.startsWith('diff --git ') || hLine.startsWith('@@ ')) {
            break;
          }
          if (hLine.startsWith('\\')) {
            idx += 1;
            continue;
          }
          if (hLine.startsWith('+')) {
            hunkLines.push({
              kind: 'add',
              oldLineNo: null,
              newLineNo: curNew,
              content: hLine.slice(1),
            });
            curNew += 1;
            idx += 1;
            continue;
          }
          if (hLine.startsWith('-')) {
            hunkLines.push({
              kind: 'remove',
              oldLineNo: curOld,
              newLineNo: null,
              content: hLine.slice(1),
            });
            curOld += 1;
            idx += 1;
            continue;
          }
          if (hLine.startsWith(' ')) {
            hunkLines.push({
              kind: 'context',
              oldLineNo: curOld,
              newLineNo: curNew,
              content: hLine.slice(1),
            });
            curOld += 1;
            curNew += 1;
            idx += 1;
            continue;
          }
          if (hLine === '' && idx === lines.length - 1) {
            idx += 1;
            break;
          }
          break;
        }

        const effectiveFilePath = currentFilePath ?? oldPathFromHeader ?? '';
        const hunkKey = computeHunkKey(effectiveFilePath, hunkLines, occCounts);
        hunks.push({
          hunkKey,
          oldStart,
          oldLines,
          newStart,
          newLines,
          header,
          lines: hunkLines,
          decision: null,
        });
        continue;
      }

      idx += 1;
    }

    const finalPath = currentFilePath ?? oldPathFromHeader;
    if (finalPath !== null && finalPath.length > 0) {
      result.set(finalPath, { hunks, isBinaryFromPatch });
    }
  }

  return result;
}

export function truncateUtf8BufferAtLineBoundary(
  buf: Buffer,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (buf.byteLength <= maxBytes) {
    return { text: buf.toString('utf8'), truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  if (end > 0 && (buf[end]! & 0b1100_0000) === 0b1100_0000) {
    const lead = buf[end]!;
    const seqLen =
      (lead & 0b1110_0000) === 0b1100_0000 ? 2 : (lead & 0b1111_0000) === 0b1110_0000 ? 3 : 4;
    if (end + seqLen <= maxBytes) {
      end += seqLen;
    }
  }
  const sliced = buf.subarray(0, end).toString('utf8');
  const lastNewline = sliced.lastIndexOf('\n');
  return {
    text: lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced,
    truncated: true,
  };
}

export function isUnbornNestedGitRepo(absDir: string): boolean {
  const dotGit = path.join(absDir, '.git');
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dotGit);
  } catch {
    return false;
  }
  if (!st.isDirectory()) {
    return false;
  }
  try {
    const headRaw = fs.readFileSync(path.join(dotGit, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(headRaw)) {
      return false;
    }
    const refMatch = /^ref:\s*(.+)$/.exec(headRaw);
    if (!refMatch) {
      return true;
    }
    const refRel = refMatch[1]!.trim();
    if (fs.existsSync(path.join(dotGit, ...refRel.split('/')))) {
      return false;
    }
    const packedPath = path.join(dotGit, 'packed-refs');
    if (fs.existsSync(packedPath)) {
      const packed = fs.readFileSync(packedPath, 'utf8');
      if (packed.includes(` ${refRel}\n`) || packed.endsWith(` ${refRel}`)) {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}
