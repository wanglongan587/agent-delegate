import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  EntityIdSchema,
  type FileContentResponse,
  type FileGitStatus,
  type FileSearchEntry,
  type FileSearchResponse,
  type FileTreeEntry,
  type FileTreeResponse,
  type Workspace,
} from '@agent-delegate/contracts';
import { getErrnoCode, type StatePaths } from '../../config/index.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';
import type {
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtaskRunsRepositoryPort as SubtaskRunsRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { WorktreeSnapshotsRepositoryPort as WorktreeSnapshotsRepository } from '../../ports/repositories.js';
import type { ScopedDiffLookupPort, WorkspaceGitCommandPort } from '../../ports/workspace-vcs.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { readGitPorcelainStatusMap } from './workspace-file-git-status.js';
import {
  type EffectiveRootContext,
  resolveWorkspaceEffectiveRootContext,
  resolveWorkspaceTargetFile,
  type WorkspaceFileResolverDeps,
} from './workspace-file-resolver.js';
import {
  assertNoSymlinksAlongSegments,
  BINARY_SNIFF_BYTES,
  BUILTIN_IGNORED_DIRS,
  computeFileSha256,
  countLinesFromFd,
  countLinesInBuffer,
  detectMimeType,
  FOLDER_SEARCH_BUDGET_MS,
  FOLDER_SEARCH_MAX_ENTRIES,
  hasNullByte,
  isPathInsideRoot,
  KNOWN_BINARY_EXTS,
  mapFsErrorToDaemonError,
  MAX_FULL_READ_BYTES,
  MAX_HASH_BYTES,
  MAX_RAW_IMAGE_BYTES,
  resolveCanonicalPath,
  SAFE_IMAGE_MIME_BY_EXT,
  scoreSearchMatch,
  stripWindowsVerbatimPrefix,
  toPosixPath,
  TRUNCATED_TEXT_BYTES,
} from './workspace-file-security.js';

export interface WorkspaceFileServiceOptions {
  readonly statePaths: StatePaths;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo?: ChannelsRepository;
  readonly messagesRepo?: MessagesRepository;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: Pick<SubtasksRepository, 'findById'>;
  readonly subtaskRunsRepo?: Pick<SubtaskRunsRepository, 'listByProcessRunIds'>;
  readonly worktreeSnapshotsRepo?: WorktreeSnapshotsRepository;
  readonly worktreeManager?: WorkspaceGitCommandPort;
  readonly diffRevert?: ScopedDiffLookupPort;
  readonly getActiveReferencedPaths?: (input: {
    readonly workspaceId: string;
    readonly channelId: string;
  }) => ReadonlySet<string>;
  readonly userHomeDir?: string;
}

export interface RawWorkspaceImageResult {
  readonly buffer: Buffer;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export class WorkspaceFileService {
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly worktreeManager: WorkspaceGitCommandPort | undefined;
  private readonly diffRevert: ScopedDiffLookupPort | undefined;
  private readonly resolverDeps: WorkspaceFileResolverDeps;

  constructor(options: WorkspaceFileServiceOptions) {
    this.workspacesRepo = options.workspacesRepo;
    this.worktreeManager = options.worktreeManager;
    this.diffRevert = options.diffRevert;
    this.resolverDeps = {
      statePaths: options.statePaths,
      ...(options.channelsRepo !== undefined ? { channelsRepo: options.channelsRepo } : {}),
      ...(options.messagesRepo !== undefined ? { messagesRepo: options.messagesRepo } : {}),
      ...(options.executionPlansRepo !== undefined
        ? { executionPlansRepo: options.executionPlansRepo }
        : {}),
      ...(options.subtasksRepo !== undefined ? { subtasksRepo: options.subtasksRepo } : {}),
      ...(options.subtaskRunsRepo !== undefined
        ? { subtaskRunsRepo: options.subtaskRunsRepo }
        : {}),
      ...(options.worktreeSnapshotsRepo !== undefined
        ? { worktreeSnapshotsRepo: options.worktreeSnapshotsRepo }
        : {}),
      ...(options.getActiveReferencedPaths !== undefined
        ? { getActiveReferencedPaths: options.getActiveReferencedPaths }
        : {}),
      ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
    };
  }

  private requireWorkspace(workspaceId: string): Workspace {
    const parsed = EntityIdSchema.safeParse(workspaceId);
    if (!parsed.success) {
      throw new DaemonServiceError(
        400,
        'INVALID_ID',
        `Invalid workspace id "${String(workspaceId)}".`,
      );
    }
    const ws = this.workspacesRepo.findById(parsed.data);
    if (ws === null) {
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${parsed.data}" not found.`,
      );
    }
    return ws;
  }

  resolveEffectiveRootContext(
    workspace: Workspace,
    options?: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
    },
  ): EffectiveRootContext {
    return resolveWorkspaceEffectiveRootContext(this.resolverDeps, workspace, options);
  }

  resolveEffectiveRoot(workspace: Workspace, channelId?: string): string | null {
    return this.resolveEffectiveRootContext(
      workspace,
      channelId !== undefined ? { channelId } : undefined,
    ).effectiveRoot;
  }

  private async getStatusMap(
    workspace: Workspace,
    channelId?: string,
    effectiveRoot?: string | null,
    targetRelPath?: string | null,
  ): Promise<ReadonlyMap<string, FileGitStatus>> {
    if (workspace.kind === 'virtual') {
      return new Map();
    }
    if (
      workspace.kind === 'git' &&
      this.worktreeManager !== undefined &&
      effectiveRoot !== undefined &&
      effectiveRoot !== null
    ) {
      const fast = await readGitPorcelainStatusMap(
        this.worktreeManager,
        effectiveRoot,
        targetRelPath ?? undefined,
      );
      if (fast !== null) {
        return fast;
      }
    }
    if (this.diffRevert === undefined) {
      return new Map();
    }
    try {
      const diff = await this.diffRevert.getScopedDiff(workspace.id, {
        scope: 'working_tree',
        ...(channelId !== undefined ? { channelId } : {}),
        statOnly: true,
      });
      const map = new Map<string, FileGitStatus>();
      for (const f of diff.files) {
        const norm = toPosixPath(f.filePath).replace(/^\.\//, '');
        map.set(norm, f.status);
      }
      return map;
    } catch {
      return new Map();
    }
  }

  private buildModifiedDirSet(statusMap: ReadonlyMap<string, FileGitStatus>): ReadonlySet<string> {
    const dirs = new Set<string>();
    for (const relPath of statusMap.keys()) {
      const parts = relPath.split('/');
      for (let i = 1; i < parts.length; i += 1) {
        dirs.add(parts.slice(0, i).join('/'));
      }
    }
    return dirs;
  }

  private async detectGitIgnoredEntries(
    effectiveRoot: string,
    workspaceKind: Workspace['kind'],
    relativePaths: readonly string[],
  ): Promise<ReadonlySet<string>> {
    const ignored = new Set<string>();
    if (
      workspaceKind !== 'git' ||
      this.worktreeManager === undefined ||
      relativePaths.length === 0
    ) {
      return ignored;
    }
    try {
      const res = await this.worktreeManager.runGit(effectiveRoot, [
        'check-ignore',
        '--',
        ...relativePaths,
      ]);
      if (res.stdout.trim().length > 0) {
        for (const line of res.stdout.replace(/\r\n/g, '\n').split('\n')) {
          const clean = toPosixPath(line.trim()).replace(/\/+$/, '');
          if (clean.length > 0) {
            ignored.add(clean);
          }
        }
      }
    } catch {
      // Fallback to built-in ignored dirs only
    }
    return ignored;
  }

  async getTree(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly dirPath?: string;
    } = {},
  ): Promise<FileTreeResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const { effectiveRoot } = this.resolveEffectiveRootContext(workspace, query);

    if (effectiveRoot === null) {
      return {
        effectiveRoot: null,
        workspaceKind: workspace.kind,
        dirPath: '',
        entries: [],
      };
    }

    const cleanDirPath = toPosixPath((query.dirPath ?? '').trim())
      .replace(/^\/+/, '')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');

    let targetDir = effectiveRoot;
    if (cleanDirPath.length > 0) {
      const segments = cleanDirPath.split('/').filter((s) => s.length > 0);
      if (segments.some((s) => s === '..' || s === '.') || segments[0] === '.git') {
        throw new DaemonServiceError(
          400,
          'INVALID_PATH',
          `Invalid directory path "${cleanDirPath}".`,
        );
      }
      assertNoSymlinksAlongSegments(effectiveRoot, segments, cleanDirPath);
      const candidate = path.resolve(effectiveRoot, ...segments);
      const canonical = resolveCanonicalPath(candidate);
      if (!isPathInsideRoot(canonical, effectiveRoot)) {
        throw new DaemonServiceError(
          403,
          'PATH_FORBIDDEN',
          'Directory resolves outside workspace root.',
        );
      }
      targetDir = canonical;
    }

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(targetDir, { withFileTypes: true });
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT') {
        throw new DaemonServiceError(
          404,
          'FILE_NOT_FOUND',
          `Directory "${cleanDirPath}" not found.`,
        );
      }
      if (code === 'ENOTDIR') {
        throw new DaemonServiceError(
          400,
          'NOT_A_DIRECTORY',
          `"${cleanDirPath}" is not a directory.`,
        );
      }
      throw mapFsErrorToDaemonError(err, `"${cleanDirPath}"`);
    }

    const statusMap = await this.getStatusMap(workspace, query.channelId, effectiveRoot);
    const modifiedDirs = this.buildModifiedDirSet(statusMap);

    const visibleDirents = dirents.filter((d) => d.name !== '.git');
    const relPaths = visibleDirents.map((d) =>
      cleanDirPath.length > 0 ? `${cleanDirPath}/${d.name}` : d.name,
    );
    const gitIgnored = await this.detectGitIgnoredEntries(effectiveRoot, workspace.kind, relPaths);

    const entries: FileTreeEntry[] = [];
    for (let i = 0; i < visibleDirents.length; i += 1) {
      const d = visibleDirents[i]!;
      const relPath = relPaths[i]!;
      const fullPath = path.join(targetDir, d.name);

      let kind: 'file' | 'directory' = d.isDirectory() ? 'directory' : 'file';
      let sizeBytes: number | undefined;
      if (d.isSymbolicLink()) {
        try {
          const st = fs.statSync(fullPath);
          kind = st.isDirectory() ? 'directory' : 'file';
          if (kind === 'file') {
            sizeBytes = st.size;
          }
        } catch {
          kind = 'file';
        }
      } else if (kind === 'file') {
        try {
          sizeBytes = fs.statSync(fullPath).size;
        } catch {
          // Ignore transient stat failure
        }
      }

      const isIgnored =
        BUILTIN_IGNORED_DIRS.has(d.name) ||
        gitIgnored.has(relPath) ||
        gitIgnored.has(`${relPath}/`);

      if (kind === 'directory') {
        entries.push({
          name: d.name,
          relativePath: relPath,
          kind: 'directory',
          gitStatus: null,
          hasModifiedDescendant: modifiedDirs.has(relPath),
          isIgnored,
        });
      } else {
        entries.push({
          name: d.name,
          relativePath: relPath,
          kind: 'file',
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          gitStatus: statusMap.get(relPath) ?? null,
          isIgnored,
        });
      }
    }

    entries.sort((a, b) => {
      if (a.kind !== b.kind) {
        return a.kind === 'directory' ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true });
    });

    return {
      effectiveRoot: toPosixPath(effectiveRoot),
      workspaceKind: workspace.kind,
      dirPath: cleanDirPath,
      entries,
    };
  }

  async searchFiles(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly q?: string;
      readonly limit?: number;
    } = {},
  ): Promise<FileSearchResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const { effectiveRoot } = this.resolveEffectiveRootContext(workspace, query);
    const q = (query.q ?? '').trim();
    const limit = Math.max(1, Math.min(500, query.limit ?? 100));

    if (effectiveRoot === null) {
      return {
        effectiveRoot: null,
        workspaceKind: workspace.kind,
        query: q,
        truncated: false,
        entries: [],
      };
    }

    const statusMap = await this.getStatusMap(workspace, query.channelId, effectiveRoot);
    let allPaths: string[] | null = null;
    let truncated = false;

    if (workspace.kind === 'git' && this.worktreeManager !== undefined) {
      try {
        const res = await this.worktreeManager.runGit(effectiveRoot, [
          'ls-files',
          '--cached',
          '--others',
          '--exclude-standard',
          '-z',
        ]);
        if (res.ok) {
          const seen = new Set<string>();
          allPaths = [];
          for (const raw of res.stdout.split('\0')) {
            const clean = toPosixPath(raw.trim()).replace(/^\.\//, '');
            if (clean.length > 0 && !clean.startsWith('.git/') && !seen.has(clean)) {
              seen.add(clean);
              allPaths.push(clean);
            }
          }
        }
      } catch {
        allPaths = null;
      }
    }

    if (allPaths === null) {
      allPaths = [];
      const queue: string[] = [''];
      const startedAt = Date.now();
      let scanned = 0;

      while (queue.length > 0) {
        if (
          scanned >= FOLDER_SEARCH_MAX_ENTRIES ||
          Date.now() - startedAt >= FOLDER_SEARCH_BUDGET_MS
        ) {
          truncated = true;
          break;
        }
        const relDir = queue.shift()!;
        const absDir = relDir.length > 0 ? path.join(effectiveRoot, relDir) : effectiveRoot;
        let dirents: fs.Dirent[];
        try {
          dirents = fs.readdirSync(absDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const d of dirents) {
          scanned += 1;
          if (scanned > FOLDER_SEARCH_MAX_ENTRIES) {
            truncated = true;
            break;
          }
          if (d.name === '.git') {
            continue;
          }
          const relPath = relDir.length > 0 ? `${relDir}/${d.name}` : d.name;
          if (d.isDirectory()) {
            if (BUILTIN_IGNORED_DIRS.has(d.name)) {
              continue;
            }
            queue.push(relPath);
          } else if (d.isFile()) {
            allPaths.push(relPath);
          }
        }
      }
    }

    const qLower = q.toLowerCase();
    const scored: Array<{ readonly relPath: string; readonly score: number }> = [];
    for (const relPath of allPaths) {
      const score = scoreSearchMatch(relPath, qLower);
      if (score > 0) {
        scored.push({ relPath, score });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.relPath.localeCompare(b.relPath);
    });

    if (scored.length > limit) {
      truncated = true;
    }

    const entries: FileSearchEntry[] = scored.slice(0, limit).map(({ relPath }) => ({
      name: path.posix.basename(relPath),
      relativePath: relPath,
      kind: 'file',
      gitStatus: statusMap.get(relPath) ?? null,
    }));

    return {
      effectiveRoot: toPosixPath(effectiveRoot),
      workspaceKind: workspace.kind,
      query: q,
      truncated,
      entries,
    };
  }

  async getFileContent(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly path: string;
    },
  ): Promise<FileContentResponse> {
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = resolveWorkspaceTargetFile(this.resolverDeps, workspace, query, query.path);
    const statusMap = resolved.isExternal
      ? new Map<string, FileGitStatus>()
      : await this.getStatusMap(
          workspace,
          query.channelId,
          resolved.effectiveRoot,
          resolved.relativePath,
        );
    const gitStatus =
      resolved.relativePath !== null ? (statusMap.get(resolved.relativePath) ?? null) : null;
    const cleanResolvedPath = toPosixPath(stripWindowsVerbatimPrefix(resolved.resolvedPath));

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.resolvedPath);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (!resolved.isExternal && gitStatus === 'deleted') {
          return {
            kind: 'file',
            relativePath: resolved.relativePath,
            displayPath: resolved.displayPath,
            resolvedPath: cleanResolvedPath,
            isExternal: false,
            exists: false,
            isDeleted: true,
            isBinary: false,
            mimeType: detectMimeType(resolved.resolvedPath, false),
            sizeBytes: 0,
            truncated: false,
            content: null,
            diskSha256: null,
            gitStatus: 'deleted',
            ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
            ...(resolved.degraded === true ? { degraded: true } : {}),
          };
        }
        throw new DaemonServiceError(
          404,
          'FILE_NOT_FOUND',
          `File "${resolved.displayPath}" does not exist.`,
        );
      }
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }

    if (stat.isDirectory()) {
      return {
        kind: 'directory',
        relativePath: resolved.relativePath,
        resolvedPath: cleanResolvedPath,
        isExternal: resolved.isExternal,
        ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
        ...(resolved.degraded === true ? { degraded: true } : {}),
      };
    }

    if (!stat.isFile()) {
      throw new DaemonServiceError(
        400,
        'NOT_A_REGULAR_FILE',
        `Target "${resolved.displayPath}" is not a regular file.`,
      );
    }

    const sizeBytes = stat.size;
    const ext = path.extname(resolved.resolvedPath).toLowerCase();

    try {
      const diskSha256 = computeFileSha256(resolved.resolvedPath, stat);
      const fd = fs.openSync(resolved.resolvedPath, 'r');
      try {
        const sniffLen = Math.min(sizeBytes, BINARY_SNIFF_BYTES);
        const sniffBuf = Buffer.allocUnsafe(sniffLen);
        const sniffRead = sniffLen > 0 ? fs.readSync(fd, sniffBuf, 0, sniffLen, 0) : 0;
        const sniffSlice = sniffBuf.subarray(0, sniffRead);
        const isBinary = KNOWN_BINARY_EXTS.has(ext) || hasNullByte(sniffSlice);
        const mimeType = detectMimeType(resolved.resolvedPath, isBinary);

        if (isBinary) {
          return {
            kind: 'file',
            relativePath: resolved.relativePath,
            displayPath: resolved.displayPath,
            resolvedPath: cleanResolvedPath,
            isExternal: resolved.isExternal,
            exists: true,
            isDeleted: false,
            isBinary: true,
            mimeType,
            sizeBytes,
            truncated: false,
            content: null,
            diskSha256,
            gitStatus,
            ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
            ...(resolved.degraded === true ? { degraded: true } : {}),
          };
        }

        if (sizeBytes > MAX_FULL_READ_BYTES) {
          const readLen = Math.min(sizeBytes, TRUNCATED_TEXT_BYTES);
          const buf = Buffer.allocUnsafe(readLen);
          const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
          const decoder = new StringDecoder('utf8');
          const content = decoder.write(buf.subarray(0, bytesRead));
          const totalLines =
            sizeBytes <= MAX_HASH_BYTES ? countLinesFromFd(fd, sizeBytes) : undefined;
          return {
            kind: 'file',
            relativePath: resolved.relativePath,
            displayPath: resolved.displayPath,
            resolvedPath: cleanResolvedPath,
            isExternal: resolved.isExternal,
            exists: true,
            isDeleted: false,
            isBinary: false,
            mimeType,
            sizeBytes,
            truncated: true,
            content,
            diskSha256,
            gitStatus,
            ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
            ...(resolved.degraded === true ? { degraded: true } : {}),
            ...(totalLines !== undefined ? { totalLines } : {}),
          };
        }

        const fullBuf = Buffer.allocUnsafe(sizeBytes);
        let offset = 0;
        while (offset < sizeBytes) {
          const n = fs.readSync(fd, fullBuf, offset, sizeBytes - offset, offset);
          if (n <= 0) {
            break;
          }
          offset += n;
        }
        const slice = fullBuf.subarray(0, offset);
        const totalLines = countLinesInBuffer(slice);
        return {
          kind: 'file',
          relativePath: resolved.relativePath,
          displayPath: resolved.displayPath,
          resolvedPath: cleanResolvedPath,
          isExternal: resolved.isExternal,
          exists: true,
          isDeleted: false,
          isBinary: false,
          mimeType,
          sizeBytes,
          truncated: false,
          content: slice.toString('utf8'),
          diskSha256,
          gitStatus,
          ...(resolved.sourceRoot !== undefined ? { sourceRoot: resolved.sourceRoot } : {}),
          ...(resolved.degraded === true ? { degraded: true } : {}),
          totalLines,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch (err) {
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }
  }

  async getRawImageFile(
    workspaceId: string,
    query: {
      readonly channelId?: string;
      readonly subtaskId?: string;
      readonly runId?: string;
      readonly path: string;
    },
  ): Promise<RawWorkspaceImageResult> {
    const workspace = this.requireWorkspace(workspaceId);
    const resolved = resolveWorkspaceTargetFile(this.resolverDeps, workspace, query, query.path);

    const ext = path.extname(resolved.resolvedPath).toLowerCase();
    const mimeType = SAFE_IMAGE_MIME_BY_EXT[ext];
    if (mimeType === undefined) {
      throw new DaemonServiceError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        `Only safe image extensions are supported by /files/raw (got "${ext || 'none'}").`,
      );
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolved.resolvedPath);
    } catch (err) {
      const code = getErrnoCode(err);
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new DaemonServiceError(
          404,
          'FILE_NOT_FOUND',
          `Image "${resolved.displayPath}" does not exist.`,
        );
      }
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }

    if (!stat.isFile()) {
      throw new DaemonServiceError(
        400,
        'NOT_A_REGULAR_FILE',
        'Requested raw target is not a file.',
      );
    }
    if (stat.size > MAX_RAW_IMAGE_BYTES) {
      throw new DaemonServiceError(
        413,
        'FILE_TOO_LARGE',
        `Image exceeds maximum raw preview size of ${MAX_RAW_IMAGE_BYTES} bytes.`,
      );
    }

    try {
      const buffer = fs.readFileSync(resolved.resolvedPath);
      return {
        buffer,
        mimeType,
        sizeBytes: buffer.byteLength,
      };
    } catch (err) {
      throw mapFsErrorToDaemonError(err, `"${resolved.displayPath}"`);
    }
  }
}
