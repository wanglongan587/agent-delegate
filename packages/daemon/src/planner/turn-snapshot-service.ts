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
} from '@agent-delegate/shared';
import { assertPathContained, getErrnoCode, type StatePaths } from '../config/index.js';
import type { TurnFsSnapshotsRepository } from '../db/repositories/turn-snapshots.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { EMPTY_GIT_TREE_OID, type WorktreeManager } from './worktree-manager.js';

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

export interface CaptureGitSnapshotInput {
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

export interface CaptureGitPostTurnSnapshotInput {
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

export interface ComputeGitDiffInput {
  readonly targetDir: string;
  readonly beforeTreeOid: string;
  readonly afterTreeOid?: string;
  readonly allowedPaths?: readonly string[] | null;
  readonly liveDiskDir?: string | null;
  readonly statOnly?: boolean;
}

export interface ComputedGitDiffResult {
  readonly beforeTreeOid: string;
  readonly afterTreeOid: string;
  readonly files: DiffFileEntry[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly truncated: boolean;
}

export interface TurnSnapshotServiceOptions {
  readonly statePaths: StatePaths;
  readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  readonly worktreeManager: WorktreeManager;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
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

function parseNameStatusZ(stdout: string): GitNameStatusRecord[] {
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

function parseNumstatZ(stdout: string): Map<string, GitNumstatRecord> {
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

function parseUnifiedDiffToHunksByFile(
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
            // `\ No newline at end of file`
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

function truncateUtf8BufferAtLineBoundary(buf: Buffer, maxBytes: number): { text: string; truncated: boolean } {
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

  async captureWorkingTreeOid(targetDir: string): Promise<string> {
    const realTargetDir = this.normalizeRealTargetDir(targetDir);
    const gitPathOut = (
      await this.worktreeManager.runGitOrThrow(realTargetDir, ['rev-parse', '--git-path', 'index'])
    ).trim();
    const realIndexPath = path.resolve(realTargetDir, gitPathOut);

    fs.mkdirSync(this.statePaths.stateDir, { recursive: true });
    const tempIndexFile = path.join(this.statePaths.stateDir, `tmp-idx-${randomUUID()}`);
    if (fs.existsSync(realIndexPath)) {
      fs.copyFileSync(realIndexPath, tempIndexFile);
    }

    const indexEnv = { GIT_INDEX_FILE: tempIndexFile };
    try {
      await this.worktreeManager.runGitOrThrow(
        realTargetDir,
        ['add', '-A'],
        'GIT_COMMAND_FAILED',
        500,
        indexEnv,
      );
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

  async captureGitPostTurnSnapshot(input: CaptureGitPostTurnSnapshotInput): Promise<TurnFsSnapshot> {
    const validWsId = EntityIdSchema.parse(input.workspaceId);
    const realTargetDir = this.normalizeRealTargetDir(input.targetDir);
    const afterTreeOid = await this.captureWorkingTreeOid(realTargetDir);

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
          (input.channelId === undefined || input.channelId === null || s.channelId === input.channelId)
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
      beforeTreeOid = headRes.ok && headRes.stdout.trim().length > 0 ? headRes.stdout.trim() : EMPTY_GIT_TREE_OID;
    }

    const normalizedChangedFiles = Array.from(
      new Set(
        input.changedFiles
          .map((p) => normalizeAllowPath(p.trim()))
          .filter((p) => p.length > 0),
      ),
    ).sort();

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
    const afterTreeOid = input.afterTreeOid ?? (await this.captureWorkingTreeOid(realTargetDir));
    const effectiveDiskDir =
      input.liveDiskDir !== undefined
        ? input.liveDiskDir
        : input.afterTreeOid === undefined
          ? realTargetDir
          : null;

    if (
      input.beforeTreeOid === afterTreeOid ||
      (input.allowedPaths !== undefined && input.allowedPaths !== null && input.allowedPaths.length === 0)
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

    const [nameStatusStdout, numstatStdout] = await Promise.all([
      this.worktreeManager.runGitOrThrow(realTargetDir, [
        'diff',
        '--name-status',
        '--find-renames',
        '-M',
        '-z',
        input.beforeTreeOid,
        afterTreeOid,
      ]),
      this.worktreeManager.runGitOrThrow(realTargetDir, [
        'diff',
        '--numstat',
        '--find-renames',
        '-M',
        '-z',
        input.beforeTreeOid,
        afterTreeOid,
      ]),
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

      // Check oversized individual text file (> 2 MiB on disk/tree) if hunks exceed cap.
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
