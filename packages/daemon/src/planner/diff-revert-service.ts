import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type DiffDecisionResponse,
  DiffDecisionResponseSchema,
  type DiffFileEntry,
  type DiffHunk,
  type DiffRevertResponse,
  DiffRevertResponseSchema,
  type DiffReviewMark,
  type DiffScope,
  type DiffUndoResponse,
  DiffUndoResponseSchema,
  type DiscardChannelWorktreeResponse,
  DiscardChannelWorktreeResponseSchema,
  EntityIdSchema,
  type ExecutionPlan,
  type GetWorkspaceDiffQuery,
  GetWorkspaceDiffQuerySchema,
  normalizeAllowPath,
  type ScopedDiffResponse,
  ScopedDiffResponseSchema,
  type TurnFsSnapshot,
  type Workspace,
  type WorkspaceApplyMode,
  type WorkspaceApplyRequest,
  WorkspaceApplyRequestSchema,
  type WorkspaceApplyResponse,
  WorkspaceApplyResponseSchema,
  type WorktreeSnapshot,
} from '@agent-delegate/contracts';
import type { EventBus } from '../bus/event-bus.js';
import { assertPathContained, getErrnoCode, type StatePaths } from '../config/index.js';
import type { DiffReviewMarksRepository } from '../db/repositories/diff-marks.js';
import type { ChannelsRepository } from '../db/repositories/channels.js';
import type { ExecutionPlansRepository, SubtasksRepository } from '../db/repositories/plans.js';
import type { RosterAgentsRepository } from '../db/repositories/roster-agents.js';
import type { TurnFsSnapshotsRepository } from '../db/repositories/turn-snapshots.js';
import type { WorkspacesRepository } from '../db/repositories/workspaces.js';
import type { WorktreeSnapshotsRepository } from '../db/repositories/worktree-snapshots.js';
import { isGitMetadataPath } from '../domain/allow-paths/path-policy.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { isPlanNonTerminalActiveStatus } from '../domain/plan/plan-readiness.js';
import {
  detectTextLineInfo,
  FolderSnapshotService,
  isBinaryBuffer,
  joinTextLines,
} from './folder-snapshot-service.js';
import type { PlanService } from './plan-service.js';
import {
  computeLiveDiskSha256,
  parseTurnChangedFilesJson,
  parseTurnSnapshotMeta,
  TurnSnapshotService,
} from './turn-snapshot-service.js';
import { WorktreeManagerError } from '../ports/workspace-vcs.js';
import {
  EMPTY_GIT_TREE_OID,
  WorktreeManager,
} from './worktree-manager.js';
import type { WorktreeSnapshotService } from './worktree-snapshot-service.js';

export const FILE_LEVEL_HUNK_KEY = '__file__';

interface FileUndoPayload {
  readonly mode: 'file';
  readonly fileEntrySnapshot: DiffFileEntry;
  readonly existed: boolean;
  readonly encoding: 'utf8' | 'base64';
  readonly content: string | null;
  readonly oldPath?: string | null;
  readonly oldExisted?: boolean;
  readonly oldEncoding?: 'utf8' | 'base64';
  readonly oldContent?: string | null;
}

interface HunkUndoPayload {
  readonly mode: 'hunk';
  readonly fileEntrySummary: {
    readonly filePath: string;
    readonly status: DiffFileEntry['status'];
    readonly oldPath: string | null;
    readonly additions: number;
    readonly deletions: number;
    readonly isBinary: boolean;
    readonly tooLarge: boolean;
    readonly skippedReason: string | null;
  };
  readonly hunk: DiffHunk;
  readonly eol: '\r\n' | '\n';
  readonly trailingNewline: boolean;
  readonly eolOnlyRestore?: {
    readonly beforeEncoding: 'utf8' | 'base64';
    readonly beforeContent: string;
    readonly afterEncoding: 'utf8' | 'base64';
    readonly afterContent: string;
  };
}

type StoredUndoPayload = FileUndoPayload | HunkUndoPayload;

type DiffComputationContext =
  | {
      readonly kind: 'empty';
      readonly targetPath: string | null;
      readonly activePlan: ExecutionPlan | null;
      readonly directWorktree: WorktreeSnapshot | null;
      readonly snapshotId: string | null;
      readonly scopeLabel: string;
    }
  | {
      readonly kind: 'git_tree';
      readonly targetPath: string;
      readonly beforeTreeOid: string;
      readonly activePlan: ExecutionPlan | null;
      readonly directWorktree: WorktreeSnapshot | null;
      readonly snapshotId: string | null;
      readonly scopeLabel: string;
    }
  | {
      readonly kind: 'git_ref_pair';
      readonly targetPath: string | null;
      readonly repoPath: string;
      readonly beforeTreeOid: string;
      readonly afterTreeOid: string;
      readonly allowedPaths?: readonly string[] | null;
      readonly activePlan: ExecutionPlan | null;
      readonly directWorktree: WorktreeSnapshot | null;
      readonly snapshotId: string | null;
      readonly scopeLabel: string;
    }
  | {
      readonly kind: 'folder_snapshot';
      readonly targetPath: string;
      readonly baselineSnapshot: TurnFsSnapshot;
      readonly afterSnapshot?: TurnFsSnapshot | null;
      readonly allowedPaths?: readonly string[] | null;
      readonly activePlan: ExecutionPlan | null;
      readonly directWorktree: WorktreeSnapshot | null;
      readonly snapshotId: string | null;
      readonly scopeLabel: string;
    };

export interface DiffRevertServiceOptions {
  readonly statePaths: StatePaths;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo?: ChannelsRepository;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: SubtasksRepository;
  readonly rosterAgentsRepo?: RosterAgentsRepository;
  readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  readonly worktreeSnapshotsRepo?: WorktreeSnapshotsRepository;
  readonly diffMarksRepo: DiffReviewMarksRepository;
  readonly worktreeManager: WorktreeManager;
  readonly turnSnapshotService: TurnSnapshotService;
  readonly folderSnapshotService: FolderSnapshotService;
  readonly worktreeSnapshotService?: WorktreeSnapshotService;
  readonly planDelivery?: Pick<PlanService, 'mergePlan' | 'createPlanPr'>;
  readonly isRunActiveForWorkspace?: (workspaceId: string) => boolean;
  readonly eventBus?: Pick<EventBus, 'publish'>;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

function rethrowWorktreeErr(err: unknown): never {
  if (err instanceof WorktreeManagerError) {
    throw new DaemonServiceError(err.statusCode, err.code, err.message, {
      ...(err.details !== undefined ? { details: err.details } : {}),
      cause: err,
    });
  }
  throw err;
}

function getScopeLabel(scope: DiffScope, kind: Workspace['kind']): string {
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

function assertSafeRepoRelativePath(realRoot: string, rawRelPath: string): string {
  if (
    !rawRelPath ||
    rawRelPath.includes('\0') ||
    rawRelPath.startsWith('/') ||
    rawRelPath.startsWith('\\') ||
    /^[A-Za-z]:/.test(rawRelPath)
  ) {
    throw new DaemonServiceError(400, 'INVALID_PATH', `Invalid file path: ${JSON.stringify(rawRelPath)}`);
  }
  const normalized = normalizeAllowPath(rawRelPath);
  const segments = normalized.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.includes('..') || segments.includes('.')) {
    throw new DaemonServiceError(400, 'INVALID_PATH', `Invalid relative path: ${rawRelPath}`);
  }
  if (isGitMetadataPath(normalized)) {
    throw new DaemonServiceError(400, 'INVALID_PATH', `Refusing access to Git metadata path: ${normalized}`);
  }
  const fullPath = path.resolve(realRoot, ...segments);
  assertPathContained(realRoot, fullPath);

  // Reject any existing symlink along the path segments.
  let cur = realRoot;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    try {
      const lst = fs.lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new DaemonServiceError(400, 'SYMLINK_REJECTED', `Refusing symlink path: ${normalized}`);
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

function encodeBufferForUndo(buf: Buffer): { encoding: 'utf8' | 'base64'; content: string } {
  if (isBinaryBuffer(buf)) {
    return { encoding: 'base64', content: buf.toString('base64') };
  }
  return { encoding: 'utf8', content: buf.toString('utf8') };
}

function decodeUndoContent(encoding: 'utf8' | 'base64', content: string): Buffer {
  return Buffer.from(content, encoding);
}

function pruneEmptyParentDirs(fullFilePath: string, realRoot: string): void {
  let dir = path.dirname(fullFilePath);
  const normalizedRoot = path.resolve(realRoot);
  while (path.resolve(dir) !== normalizedRoot && path.resolve(dir).startsWith(normalizedRoot + path.sep)) {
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

function applyHunkPatchLines(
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

function selectLatestEffectiveTurnSnapshot(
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

function parseUndoPayload(raw: string | null): StoredUndoPayload | null {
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

export class DiffRevertService {
  private readonly statePaths: StatePaths;
  private readonly workspacesRepo: WorkspacesRepository;
  private readonly channelsRepo: ChannelsRepository | undefined;
  private readonly executionPlansRepo: ExecutionPlansRepository | undefined;
  private readonly subtasksRepo: SubtasksRepository | undefined;
  private readonly rosterAgentsRepo: RosterAgentsRepository | undefined;
  private readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  private readonly worktreeSnapshotsRepo: WorktreeSnapshotsRepository | undefined;
  private readonly diffMarksRepo: DiffReviewMarksRepository;
  private readonly worktreeManager: WorktreeManager;
  private readonly turnSnapshotService: TurnSnapshotService;
  private readonly folderSnapshotService: FolderSnapshotService;
  private readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  private readonly planDelivery: Pick<PlanService, 'mergePlan' | 'createPlanPr'> | undefined;
  private readonly isRunActiveForWorkspace: ((workspaceId: string) => boolean) | undefined;
  private readonly eventBus: Pick<EventBus, 'publish'> | undefined;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;
  private readonly idGenerator: () => string;

  constructor(options: DiffRevertServiceOptions) {
    this.statePaths = options.statePaths;
    this.workspacesRepo = options.workspacesRepo;
    this.channelsRepo = options.channelsRepo;
    this.executionPlansRepo = options.executionPlansRepo;
    this.subtasksRepo = options.subtasksRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.turnSnapshotsRepo = options.turnSnapshotsRepo;
    this.worktreeSnapshotsRepo = options.worktreeSnapshotsRepo;
    this.diffMarksRepo = options.diffMarksRepo;
    this.worktreeManager = options.worktreeManager;
    this.turnSnapshotService = options.turnSnapshotService;
    this.folderSnapshotService = options.folderSnapshotService;
    this.worktreeSnapshotService = options.worktreeSnapshotService;
    this.planDelivery = options.planDelivery;
    this.isRunActiveForWorkspace = options.isRunActiveForWorkspace;
    this.eventBus = options.eventBus;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? (() => `drm_${randomUUID()}`);
  }

  private requireWorkspace(workspaceId: string): Workspace {
    const parsed = EntityIdSchema.safeParse(workspaceId);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid workspace id "${String(workspaceId)}".`);
    }
    const ws = this.workspacesRepo.findById(parsed.data);
    if (ws === null) {
      throw new DaemonServiceError(404, 'WORKSPACE_NOT_FOUND', `Workspace "${parsed.data}" not found.`);
    }
    return ws;
  }

  private resolveTargetPlan(
    workspaceId: string,
    query: { readonly planId?: string; readonly channelId?: string },
  ): ExecutionPlan | null {
    if (this.executionPlansRepo === undefined) {
      return null;
    }
    if (query.planId !== undefined) {
      const plan = this.executionPlansRepo.findById(query.planId);
      if (plan !== null && plan.workspaceId === workspaceId) {
        return plan;
      }
      return null;
    }
    if (query.channelId !== undefined) {
      if (this.channelsRepo !== undefined) {
        const ch = this.channelsRepo.findById(query.channelId);
        if (ch !== null && ch.type === 'planner' && ch.activePlanId !== null) {
          const active = this.executionPlansRepo.findById(ch.activePlanId);
          if (
            active !== null &&
            active.workspaceId === workspaceId &&
            active.plannerChannelId === query.channelId &&
            isPlanNonTerminalActiveStatus(active.status)
          ) {
            return active;
          }
        }
      }
      const channelPlans = this.executionPlansRepo
        .listByChannel(query.channelId)
        .filter((p) => p.workspaceId === workspaceId);
      const activeChannelPlan = [...channelPlans]
        .reverse()
        .find((p) => isPlanNonTerminalActiveStatus(p.status));
      return activeChannelPlan ?? null;
    }
    const all = this.executionPlansRepo.listByWorkspace(workspaceId);
    const active = [...all].reverse().find((p) => isPlanNonTerminalActiveStatus(p.status));
    return active ?? null;
  }

  private isWorktreeIsolatedGitSnapshot(
    workspace: Workspace,
    snap: TurnFsSnapshot,
    meta: ReturnType<typeof parseTurnSnapshotMeta>,
  ): boolean {
    if (meta?.worktreeSnapshotId !== null && meta?.worktreeSnapshotId !== undefined) {
      return true;
    }
    if (meta?.planId !== null && meta?.planId !== undefined) {
      return true;
    }
    if (
      snap.channelId !== null &&
      this.resolveDirectWorktreeSnapshot(workspace, snap.channelId) !== null
    ) {
      return true;
    }
    if (meta !== null && workspace.repoPath !== null) {
      const canonical = (p: string): string => {
        try {
          return fs.realpathSync.native(p);
        } catch {
          return path.resolve(p);
        }
      };
      if (canonical(meta.targetDir) !== canonical(workspace.repoPath)) {
        return true;
      }
    }
    return false;
  }

  private resolveDirectWorktreeSnapshot(
    workspace: Workspace,
    channelId?: string,
  ): WorktreeSnapshot | null {
    if (this.worktreeSnapshotsRepo === undefined) {
      return null;
    }
    const active = this.worktreeSnapshotsRepo.listByWorkspace(workspace.id, { state: 'active' });
    if (channelId !== undefined) {
      const match = active.find(
        (s) => s.channelId === channelId && s.planId === null && fs.existsSync(s.worktreePath),
      );
      return match ?? null;
    }
    const anyDirect = active.find(
      (s) => s.channelId !== null && s.planId === null && fs.existsSync(s.worktreePath),
    );
    return anyDirect ?? null;
  }

  private async resolveGitHeadOrEmptyTree(targetDir: string): Promise<string> {
    const res = await this.worktreeManager.runGit(targetDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      'HEAD^{commit}',
    ]);
    if (res.ok && res.stdout.trim().length > 0) {
      return res.stdout.trim();
    }
    return EMPTY_GIT_TREE_OID;
  }

  private async resolveGitTreeOidFromRef(repoDir: string, refOrCommit: string): Promise<string | null> {
    const res = await this.worktreeManager.runGit(repoDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      '--end-of-options',
      `${refOrCommit}^{tree}`,
    ]);
    if (res.ok && res.stdout.trim().length > 0) {
      return res.stdout.trim();
    }
    return null;
  }

  private async gitTreeOidExists(repoDir: string, oid: string): Promise<boolean> {
    if (oid === EMPTY_GIT_TREE_OID) {
      return true;
    }
    return (await this.resolveGitTreeOidFromRef(repoDir, oid)) !== null;
  }

  private async resolveEffectiveSubtaskBaseCommit(
    worktreeDir: string,
    baseCommit: string,
    plan: ExecutionPlan,
  ): Promise<string> {
    const intTip = await this.worktreeManager.resolvePlanRefOrHead(
      worktreeDir,
      plan.integrationWorktreePath,
      [
        `refs/delegate/plans/${plan.id}/integration`,
        ...(plan.integrationBranch ? [`refs/heads/${plan.integrationBranch}`] : []),
      ],
    );
    if (intTip === null) {
      return baseCommit;
    }
    const headRes = await this.worktreeManager.runGit(worktreeDir, [
      'rev-parse',
      '--verify',
      '--quiet',
      'HEAD',
    ]);
    if (!headRes.ok || headRes.stdout.trim().length === 0) {
      return baseCommit;
    }
    const headSha = headRes.stdout.trim();
    const mergeBaseRes = await this.worktreeManager.runGit(worktreeDir, [
      'merge-base',
      intTip,
      headSha,
    ]);
    if (!mergeBaseRes.ok || mergeBaseRes.stdout.trim().length === 0) {
      return baseCommit;
    }
    const mergeBase = mergeBaseRes.stdout.trim();
    if (mergeBase === baseCommit || mergeBase === headSha) {
      return baseCommit;
    }
    const ancestorRes = await this.worktreeManager.runGit(worktreeDir, [
      'merge-base',
      '--is-ancestor',
      baseCommit,
      mergeBase,
    ]);
    return ancestorRes.ok ? mergeBase : baseCommit;
  }

  private async resolveDiffContext(
    workspace: Workspace,
    query: GetWorkspaceDiffQuery,
  ): Promise<DiffComputationContext> {
    const scopeLabel = getScopeLabel(query.scope, workspace.kind);
    const activePlan = this.resolveTargetPlan(workspace.id, query);
    const directWorktree = this.resolveDirectWorktreeSnapshot(workspace, query.channelId);

    if (workspace.kind === 'virtual' || workspace.repoPath === null) {
      return {
        kind: 'empty',
        targetPath: null,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    // 0. Explicit snapshotId override (restored / archived WorktreeSnapshot inspection)
    if (query.snapshotId !== undefined) {
      if (this.worktreeSnapshotsRepo === undefined) {
        throw new DaemonServiceError(404, 'SNAPSHOT_NOT_FOUND', 'WorktreeSnapshotsRepository is not configured.');
      }
      const snap = this.worktreeSnapshotsRepo.findById(query.snapshotId);
      if (snap === null || snap.workspaceId !== workspace.id) {
        throw new DaemonServiceError(
          404,
          'SNAPSHOT_NOT_FOUND',
          `WorktreeSnapshot "${query.snapshotId}" not found in workspace "${workspace.id}".`,
        );
      }
      const snapshotPlan =
        query.planId !== undefined
          ? activePlan
          : snap.planId !== null && this.executionPlansRepo !== undefined
            ? (() => {
                const p = this.executionPlansRepo.findById(snap.planId);
                return p !== null && p.workspaceId === workspace.id ? p : null;
              })()
            : null;
      const restoredCandidate = path.join(
        this.statePaths.worktreesDir,
        'restored',
        workspace.id,
        snap.id,
      );
      const liveDir = fs.existsSync(snap.worktreePath)
        ? snap.worktreePath
        : fs.existsSync(restoredCandidate)
          ? restoredCandidate
          : null;

      if (liveDir !== null) {
        return {
          kind: 'git_tree',
          targetPath: fs.realpathSync.native(liveDir),
          beforeTreeOid: snap.baseCommit,
          activePlan: snapshotPlan,
          directWorktree,
          snapshotId: snap.id,
          scopeLabel,
        };
      }

      const refToInspect = snap.snapshotRef ?? snap.headCommit;
      if (refToInspect !== null) {
        const afterTreeOid = await this.resolveGitTreeOidFromRef(workspace.repoPath, refToInspect);
        if (afterTreeOid !== null) {
          return {
            kind: 'git_ref_pair',
            targetPath: null,
            repoPath: workspace.repoPath,
            beforeTreeOid: snap.baseCommit,
            afterTreeOid,
            activePlan: snapshotPlan,
            directWorktree,
            snapshotId: snap.id,
            scopeLabel,
          };
        }
      }

      return {
        kind: 'empty',
        targetPath: null,
        activePlan: snapshotPlan,
        directWorktree,
        snapshotId: snap.id,
        scopeLabel,
      };
    }

    const activeTargetDir =
      directWorktree !== null && fs.existsSync(directWorktree.worktreePath)
        ? directWorktree.worktreePath
        : activePlan?.integrationWorktreePath !== null &&
            activePlan?.integrationWorktreePath !== undefined &&
            fs.existsSync(activePlan.integrationWorktreePath)
          ? activePlan.integrationWorktreePath
          : workspace.repoPath;

    // 0.5 Explicit runId turn-snapshot override (historical / committed turn inspection)
    if (query.runId !== undefined) {
      const targetRunId = query.runId;
      const matchesRun = (s: TurnFsSnapshot): boolean => {
        if (s.runId === targetRunId) {
          return true;
        }
        const meta = parseTurnSnapshotMeta(s);
        return meta?.driverRunId === targetRunId;
      };
      let matched = this.turnSnapshotsRepo
        .listByWorkspace(workspace.id, {
          ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
        })
        .filter((s) => s.rolledBackAt === null && matchesRun(s));
      if (matched.length === 0 && query.channelId !== undefined) {
        matched = this.turnSnapshotsRepo
          .listByWorkspace(workspace.id)
          .filter((s) => s.rolledBackAt === null && matchesRun(s));
      }

      const runScopeLabel = workspace.kind === 'folder' ? '该回合修订' : 'Turn Snapshot';
      if (workspace.kind === 'folder') {
        const latestFolder = selectLatestEffectiveTurnSnapshot(
          matched.filter((s) => s.kind === 'folder_snapshot'),
        );
        if (latestFolder === undefined) {
          return {
            kind: 'empty',
            targetPath: workspace.repoPath,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel: runScopeLabel,
          };
        }
        const meta = parseTurnSnapshotMeta(latestFolder);
        const targetDir =
          meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath;
        if (meta?.phase === 'after') {
          const beforeSnap = meta.beforeSnapshotId
            ? this.turnSnapshotsRepo.findById(meta.beforeSnapshotId)
            : null;
          return {
            kind: 'folder_snapshot',
            targetPath: targetDir,
            baselineSnapshot: beforeSnap ?? latestFolder,
            afterSnapshot: latestFolder,
            allowedPaths: parseTurnChangedFilesJson(latestFolder),
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel: runScopeLabel,
          };
        }
        return {
          kind: 'folder_snapshot',
          targetPath: targetDir,
          baselineSnapshot: latestFolder,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel: runScopeLabel,
        };
      }

      const latestGit = selectLatestEffectiveTurnSnapshot(
        matched.filter((s) => s.kind === 'git_tree' && s.treeOid !== null),
      );
      if (latestGit === undefined) {
        return {
          kind: 'empty',
          targetPath: activeTargetDir,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel: runScopeLabel,
        };
      }
      const meta = parseTurnSnapshotMeta(latestGit);
      const liveTargetDir =
        meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : null;
      const repoDir = liveTargetDir ?? workspace.repoPath;
      const beforeOid = meta?.beforeTreeOid ?? latestGit.treeOid!;
      if (meta?.phase === 'after' && meta.afterTreeOid) {
        const [beforeExists, afterExists] = await Promise.all([
          this.gitTreeOidExists(repoDir, beforeOid),
          this.gitTreeOidExists(repoDir, meta.afterTreeOid),
        ]);
        if (!beforeExists || !afterExists) {
          return {
            kind: 'empty',
            targetPath: liveTargetDir,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel: runScopeLabel,
          };
        }
        const recordedPaths = parseTurnChangedFilesJson(latestGit);
        const isIsolated = this.isWorktreeIsolatedGitSnapshot(workspace, latestGit, meta);
        const allowedPaths =
          isIsolated && recordedPaths.length === 0 ? null : recordedPaths;
        return {
          kind: 'git_ref_pair',
          targetPath: liveTargetDir,
          repoPath: repoDir,
          beforeTreeOid: beforeOid,
          afterTreeOid: meta.afterTreeOid,
          allowedPaths,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel: runScopeLabel,
        };
      }
      if (liveTargetDir !== null && (await this.gitTreeOidExists(liveTargetDir, beforeOid))) {
        return {
          kind: 'git_tree',
          targetPath: liveTargetDir,
          beforeTreeOid: beforeOid,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel: runScopeLabel,
        };
      }
      return {
        kind: 'empty',
        targetPath: liveTargetDir,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel: runScopeLabel,
      };
    }

    // 1. `last_turn`
    if (query.scope === 'last_turn') {
      const snaps = this.turnSnapshotsRepo
        .listByWorkspace(workspace.id, {
          ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
        })
        .filter((s) => s.rolledBackAt === null);

      if (workspace.kind === 'folder') {
        const latestFolder = selectLatestEffectiveTurnSnapshot(
          snaps.filter((s) => s.kind === 'folder_snapshot'),
        );
        if (latestFolder === undefined) {
          return {
            kind: 'empty',
            targetPath: workspace.repoPath,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
        const meta = parseTurnSnapshotMeta(latestFolder);
        const targetDir =
          meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath;
        if (meta?.phase === 'after') {
          const beforeSnap = meta.beforeSnapshotId
            ? this.turnSnapshotsRepo.findById(meta.beforeSnapshotId)
            : null;
          return {
            kind: 'folder_snapshot',
            targetPath: targetDir,
            baselineSnapshot: beforeSnap ?? latestFolder,
            afterSnapshot: latestFolder,
            allowedPaths: parseTurnChangedFilesJson(latestFolder),
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
        return {
          kind: 'folder_snapshot',
          targetPath: targetDir,
          baselineSnapshot: latestFolder,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }

      const latestGit = selectLatestEffectiveTurnSnapshot(
        snaps.filter((s) => s.kind === 'git_tree' && s.treeOid !== null),
      );
      if (latestGit !== undefined) {
        const meta = parseTurnSnapshotMeta(latestGit);
        const targetDir =
          meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : activeTargetDir;
        const isIsolatedWorktree = this.isWorktreeIsolatedGitSnapshot(workspace, latestGit, meta);
        if (!isIsolatedWorktree && meta?.phase === 'after' && meta.afterTreeOid) {
          return {
            kind: 'git_ref_pair',
            targetPath: targetDir,
            repoPath: targetDir,
            beforeTreeOid: meta.beforeTreeOid ?? latestGit.treeOid!,
            afterTreeOid: meta.afterTreeOid,
            allowedPaths: parseTurnChangedFilesJson(latestGit),
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
        return {
          kind: 'git_tree',
          targetPath: targetDir,
          beforeTreeOid: meta?.beforeTreeOid ?? latestGit.treeOid!,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }

      // Fallback when no turn snapshot exists yet: diff active targetDir against HEAD (or empty tree)
      const beforeTreeOid = await this.resolveGitHeadOrEmptyTree(activeTargetDir);
      return {
        kind: 'git_tree',
        targetPath: activeTargetDir,
        beforeTreeOid,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    // 2. `role:<CODE>`
    if (query.scope.startsWith('role:')) {
      const roleCode = query.scope.slice('role:'.length);

      // Try worktree subtask matching role monogram first when in git worktree plan
      if (
        workspace.kind === 'git' &&
        activePlan !== null &&
        this.subtasksRepo !== undefined &&
        this.rosterAgentsRepo !== undefined
      ) {
        const subtasks = this.subtasksRepo.listByPlan(activePlan.id);
        const matchingSubtask = [...subtasks].reverse().find((st) => {
          if (st.assigneeRosterId === null) {
            return false;
          }
          const agent = this.rosterAgentsRepo!.findById(st.assigneeRosterId);
          return agent?.monogram === roleCode;
        });

        if (
          matchingSubtask !== undefined &&
          matchingSubtask.baseCommit !== null &&
          matchingSubtask.subtaskWorktreePath !== null
        ) {
          if (fs.existsSync(matchingSubtask.subtaskWorktreePath)) {
            const effectiveBase = await this.resolveEffectiveSubtaskBaseCommit(
              matchingSubtask.subtaskWorktreePath,
              matchingSubtask.baseCommit,
              activePlan,
            );
            return {
              kind: 'git_tree',
              targetPath: matchingSubtask.subtaskWorktreePath,
              beforeTreeOid: effectiveBase,
              activePlan,
              directWorktree,
              snapshotId: null,
              scopeLabel,
            };
          }

          // Post-GC subtask diff via refs/delegate/plans/<planId>/subtasks/<subtaskId> or mergedCommit
          const candidateRefs = [
            ...(matchingSubtask.mergedCommit !== null ? [matchingSubtask.mergedCommit] : []),
            `refs/delegate/plans/${activePlan.id}/subtasks/${matchingSubtask.id}`,
            ...(matchingSubtask.subtaskBranch !== null
              ? [`refs/heads/${matchingSubtask.subtaskBranch}`]
              : []),
          ];
          const toRef = await this.worktreeManager.resolvePlanRefOrHead(
            workspace.repoPath,
            null,
            candidateRefs,
          );
          if (toRef !== null) {
            let fromRef = matchingSubtask.baseCommit;
            if (matchingSubtask.mergedCommit !== null) {
              const p1 = await this.worktreeManager.runGit(workspace.repoPath, [
                'rev-parse',
                '--verify',
                '--quiet',
                `${matchingSubtask.mergedCommit}^1`,
              ]);
              if (p1.ok && p1.stdout.trim().length > 0) {
                fromRef = p1.stdout.trim();
              }
            }
            return {
              kind: 'git_ref_pair',
              targetPath: null,
              repoPath: workspace.repoPath,
              beforeTreeOid: fromRef,
              afterTreeOid: toRef,
              activePlan,
              directWorktree,
              snapshotId: null,
              scopeLabel,
            };
          }
        }
      }

      // Fall back to latest TurnFsSnapshot matching roleCode
      const allSnaps = this.turnSnapshotsRepo
        .listByWorkspace(workspace.id, {
          ...(query.channelId !== undefined ? { channelId: query.channelId } : {}),
        })
        .filter((s) => s.rolledBackAt === null && s.roleCode === roleCode);
      const fallbackSnaps =
        allSnaps.length > 0
          ? allSnaps
          : this.turnSnapshotsRepo
              .listByWorkspace(workspace.id)
              .filter((s) => s.rolledBackAt === null && s.roleCode === roleCode);

      if (workspace.kind === 'folder') {
        const folderSnap = selectLatestEffectiveTurnSnapshot(
          fallbackSnaps.filter((s) => s.kind === 'folder_snapshot'),
        );
        if (folderSnap === undefined) {
          return {
            kind: 'empty',
            targetPath: workspace.repoPath,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
        const meta = parseTurnSnapshotMeta(folderSnap);
        const targetDir =
          meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath;
        if (meta?.phase === 'after') {
          const beforeSnap = meta.beforeSnapshotId
            ? this.turnSnapshotsRepo.findById(meta.beforeSnapshotId)
            : null;
          return {
            kind: 'folder_snapshot',
            targetPath: targetDir,
            baselineSnapshot: beforeSnap ?? folderSnap,
            afterSnapshot: folderSnap,
            allowedPaths: parseTurnChangedFilesJson(folderSnap),
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
        return {
          kind: 'folder_snapshot',
          targetPath: targetDir,
          baselineSnapshot: folderSnap,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }

      const gitSnap = selectLatestEffectiveTurnSnapshot(
        fallbackSnaps.filter((s) => s.kind === 'git_tree' && s.treeOid !== null),
      );
      if (gitSnap === undefined) {
        return {
          kind: 'empty',
          targetPath: activeTargetDir,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      const meta = parseTurnSnapshotMeta(gitSnap);
      const targetDir =
        meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : activeTargetDir;
      const isIsolatedWorktree = this.isWorktreeIsolatedGitSnapshot(workspace, gitSnap, meta);
      if (!isIsolatedWorktree && meta?.phase === 'after' && meta.afterTreeOid) {
        return {
          kind: 'git_ref_pair',
          targetPath: targetDir,
          repoPath: targetDir,
          beforeTreeOid: meta.beforeTreeOid ?? gitSnap.treeOid!,
          afterTreeOid: meta.afterTreeOid,
          allowedPaths: parseTurnChangedFilesJson(gitSnap),
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      return {
        kind: 'git_tree',
        targetPath: targetDir,
        beforeTreeOid: meta?.beforeTreeOid ?? gitSnap.treeOid!,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    // 3. `all_plan`
    if (query.scope === 'all_plan') {
      if (workspace.kind === 'folder') {
        const snapsDesc = this.turnSnapshotsRepo
          .listByWorkspace(workspace.id)
          .filter((s) => s.kind === 'folder_snapshot' && s.rolledBackAt === null);
        // Find latest confirmedBaseline (not merely initialBaseline unless no confirmed exists? Wait: initial import also has confirmedBaseline: true).
        const latestConfirmedIdx = snapsDesc.findIndex(
          (s) => parseTurnSnapshotMeta(s)?.confirmedBaseline === true,
        );
        const candidatesAfterConfirm =
          latestConfirmedIdx >= 0 ? snapsDesc.slice(0, latestConfirmedIdx) : snapsDesc;
        // Earliest unconfirmed snapshot created after last confirmation.
        const unconfirmed = candidatesAfterConfirm.filter((s) => {
          const m = parseTurnSnapshotMeta(s);
          return !m?.confirmedBaseline && !m?.isInitialBaseline;
        });
        const earliestUnconfirmed = unconfirmed.length > 0 ? unconfirmed[unconfirmed.length - 1]! : undefined;
        if (earliestUnconfirmed === undefined) {
          return {
            kind: 'empty',
            targetPath: workspace.repoPath,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
        const meta = parseTurnSnapshotMeta(earliestUnconfirmed);
        return {
          kind: 'folder_snapshot',
          targetPath: meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath,
          baselineSnapshot: earliestUnconfirmed,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }

      // Git worktree plan
      if (activePlan !== null && activePlan.baseRef !== null) {
        const beforeRef = activePlan.dirtySnapshotCommit ?? activePlan.baseRef;
        if (
          activePlan.integrationWorktreePath !== null &&
          fs.existsSync(activePlan.integrationWorktreePath)
        ) {
          return {
            kind: 'git_tree',
            targetPath: activePlan.integrationWorktreePath,
            beforeTreeOid: beforeRef,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
        const intHead = await this.worktreeManager.resolvePlanRefOrHead(workspace.repoPath, null, [
          `refs/delegate/plans/${activePlan.id}/integration`,
          ...(activePlan.integrationBranch ? [`refs/heads/${activePlan.integrationBranch}`] : []),
        ]);
        if (intHead !== null) {
          return {
            kind: 'git_ref_pair',
            targetPath: null,
            repoPath: workspace.repoPath,
            beforeTreeOid: beforeRef,
            afterTreeOid: intHead,
            activePlan,
            directWorktree,
            snapshotId: null,
            scopeLabel,
          };
        }
      }

      // Direct-channel Git worktree
      if (directWorktree !== null && fs.existsSync(directWorktree.worktreePath)) {
        return {
          kind: 'git_tree',
          targetPath: directWorktree.worktreePath,
          beforeTreeOid: directWorktree.baseCommit,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }

      // Local Git mode: earliest un-confirmed git_tree snapshot since last confirm, or HEAD
      const gitSnapsDesc = this.turnSnapshotsRepo
        .listByWorkspace(workspace.id)
        .filter((s) => s.kind === 'git_tree' && s.rolledBackAt === null && s.treeOid !== null);
      const latestConfirmedIdx = gitSnapsDesc.findIndex(
        (s) => parseTurnSnapshotMeta(s)?.confirmedBaseline === true,
      );
      const postConfirm = latestConfirmedIdx >= 0 ? gitSnapsDesc.slice(0, latestConfirmedIdx) : gitSnapsDesc;
      const earliest = postConfirm.length > 0 ? postConfirm[postConfirm.length - 1] : undefined;
      const beforeTreeOid =
        earliest?.treeOid ?? (await this.resolveGitHeadOrEmptyTree(activeTargetDir));

      return {
        kind: 'git_tree',
        targetPath: activeTargetDir,
        beforeTreeOid,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    // 4. `working_tree`
    if (workspace.kind === 'folder') {
      const snapsDesc = this.turnSnapshotsRepo
        .listByWorkspace(workspace.id)
        .filter((s) => s.kind === 'folder_snapshot' && s.rolledBackAt === null);
      const confirmedOrInitial = snapsDesc.find((s) => {
        const m = parseTurnSnapshotMeta(s);
        return m?.confirmedBaseline === true || m?.isInitialBaseline === true;
      });
      if (confirmedOrInitial === undefined) {
        return {
          kind: 'empty',
          targetPath: workspace.repoPath,
          activePlan,
          directWorktree,
          snapshotId: null,
          scopeLabel,
        };
      }
      const meta = parseTurnSnapshotMeta(confirmedOrInitial);
      return {
        kind: 'folder_snapshot',
        targetPath: meta !== null && fs.existsSync(meta.targetDir) ? meta.targetDir : workspace.repoPath,
        baselineSnapshot: confirmedOrInitial,
        activePlan,
        directWorktree,
        snapshotId: null,
        scopeLabel,
      };
    }

    const headOid = await this.resolveGitHeadOrEmptyTree(activeTargetDir);
    return {
      kind: 'git_tree',
      targetPath: activeTargetDir,
      beforeTreeOid: headOid,
      activePlan,
      directWorktree,
      snapshotId: null,
      scopeLabel,
    };
  }

  private collectAvailableRoleCodes(workspaceId: string, activePlan: ExecutionPlan | null): string[] {
    const codes = new Set<string>();
    if (
      activePlan !== null &&
      this.subtasksRepo !== undefined &&
      this.rosterAgentsRepo !== undefined
    ) {
      for (const st of this.subtasksRepo.listByPlan(activePlan.id)) {
        if (st.assigneeRosterId !== null) {
          const agent = this.rosterAgentsRepo.findById(st.assigneeRosterId);
          if (agent?.monogram) {
            codes.add(agent.monogram);
          }
        }
      }
    }
    for (const snap of this.turnSnapshotsRepo.listByWorkspace(workspaceId)) {
      if (snap.rolledBackAt === null && snap.roleCode !== null && snap.roleCode.trim().length > 0) {
        codes.add(snap.roleCode.trim());
      }
    }
    return [...codes].sort();
  }

  private mergeMarksAndReconstructReverted(
    workspaceId: string,
    scope: DiffScope,
    liveFiles: DiffFileEntry[],
  ): DiffFileEntry[] {
    const marks = this.diffMarksRepo.listByScope(workspaceId, scope);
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

    // Apply file-level marks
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

    // Apply hunk-level marks & reconstruct reverted hunks absent from live diff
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
        // File absent from live diff because all its hunks were reverted!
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

  private async computeRawScopedDiff(
    workspace: Workspace,
    query: GetWorkspaceDiffQuery,
  ): Promise<{
    readonly context: DiffComputationContext;
    readonly files: DiffFileEntry[];
    readonly truncated: boolean;
  }> {
    const context = await this.resolveDiffContext(workspace, query);
    if (context.kind === 'empty') {
      return { context, files: [], truncated: false };
    }
    if (context.kind === 'git_tree') {
      const res = await this.turnSnapshotService.computeGitDiff({
        targetDir: context.targetPath,
        beforeTreeOid: context.beforeTreeOid,
        statOnly: query.statOnly,
      });
      return { context, files: res.files, truncated: res.truncated };
    }
    if (context.kind === 'git_ref_pair') {
      const res = await this.turnSnapshotService.computeGitDiff({
        targetDir: context.repoPath,
        beforeTreeOid: context.beforeTreeOid,
        afterTreeOid: context.afterTreeOid,
        ...(context.allowedPaths !== undefined ? { allowedPaths: context.allowedPaths } : {}),
        liveDiskDir: context.targetPath,
        statOnly: query.statOnly,
      });
      return { context, files: res.files, truncated: res.truncated };
    }
    const res = this.folderSnapshotService.computeFolderDiff({
      baselineSnapshot: context.baselineSnapshot,
      ...(context.afterSnapshot !== undefined ? { afterSnapshot: context.afterSnapshot } : {}),
      ...(context.allowedPaths !== undefined ? { allowedPaths: context.allowedPaths } : {}),
      targetDir: context.targetPath,
      statOnly: query.statOnly,
    });
    return { context, files: res.files, truncated: res.truncated };
  }

  async getScopedDiff(workspaceId: string, rawQuery?: unknown): Promise<ScopedDiffResponse> {
    const ws = this.requireWorkspace(workspaceId);
    const parsedQuery = GetWorkspaceDiffQuerySchema.safeParse(rawQuery ?? {});
    if (!parsedQuery.success) {
      throw new DaemonServiceError(400, 'INVALID_QUERY', 'Invalid diff query.', {
        details: parsedQuery.error.issues,
      });
    }
    const query = parsedQuery.data;

    const { context, files: liveFiles, truncated } = await this.computeRawScopedDiff(ws, query);
    const mergedFiles = (
      query.runId !== undefined
        ? liveFiles
        : this.mergeMarksAndReconstructReverted(ws.id, query.scope, liveFiles)
    ).map((f) => ({
      ...f,
      diskSha256: computeLiveDiskSha256(context.targetPath, f.filePath),
    }));

    let totalAdditions = 0;
    let totalDeletions = 0;
    for (const f of mergedFiles) {
      if (f.fileDecision === 'reverted') {
        continue;
      }
      totalAdditions += f.additions;
      totalDeletions += f.deletions;
    }

    const availableRoleCodes = this.collectAvailableRoleCodes(ws.id, context.activePlan);
    const activeWritableRun = this.isRunActiveForWorkspace?.(ws.id) ?? false;

    let canApply = false;
    if (query.runId === undefined) {
      const isGitWorktreePlan =
        ws.kind === 'git' &&
        context.activePlan !== null &&
        context.activePlan.baseRef !== null &&
        (isPlanNonTerminalActiveStatus(context.activePlan.status) || query.planId !== undefined);
      if (isGitWorktreePlan && context.activePlan !== null) {
        canApply = context.activePlan.status === 'ready_to_merge';
      } else if (ws.kind !== 'virtual') {
        canApply = mergedFiles.length > 0 && !activeWritableRun;
      }
    }

    return ScopedDiffResponseSchema.parse({
      workspaceId: ws.id,
      workspaceKind: ws.kind,
      scope: query.scope,
      scopeLabel: context.scopeLabel,
      totalAdditions,
      totalDeletions,
      files: mergedFiles,
      generatedAt: this.now(),
      targetPath: context.targetPath,
      availableRoleCodes,
      activePlanId: context.activePlan?.id ?? null,
      planStatus: context.activePlan?.status ?? null,
      targetBranch: context.activePlan?.targetBranch ?? ws.defaultBranch ?? null,
      canApply,
      snapshotId: context.snapshotId,
      truncated,
    });
  }

  private assertFileNotRevertedAtFileLevel(
    workspaceId: string,
    diffScope: DiffScope,
    filePath: string,
    hunkKey: string,
  ): void {
    if (hunkKey === FILE_LEVEL_HUNK_KEY) {
      return;
    }
    const fileMark = this.diffMarksRepo.findByKey(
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

  private clearChildHunkMarks(workspaceId: string, diffScope: DiffScope, filePath: string): void {
    const marks = this.diffMarksRepo.listByScope(workspaceId, diffScope, { filePath });
    for (const m of marks) {
      if (m.hunkKey !== FILE_LEVEL_HUNK_KEY) {
        this.diffMarksRepo.delete(m.id);
      }
    }
  }

  async markDecision(workspaceId: string, rawBody: unknown): Promise<DiffDecisionResponse> {
    const ws = this.requireWorkspace(workspaceId);
    const { DiffDecisionRequestSchema } = await import('@agent-delegate/contracts');
    const parsed = DiffDecisionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid diff decision request.', {
        details: parsed.error.issues,
      });
    }
    const req = parsed.data;
    const normalizedPath = normalizeAllowPath(req.filePath);

    this.assertFileNotRevertedAtFileLevel(ws.id, req.diffScope, normalizedPath, req.hunkKey);

    let mark: DiffReviewMark | null = null;
    let cleared = false;

    if (req.hunkKey === FILE_LEVEL_HUNK_KEY) {
      this.clearChildHunkMarks(ws.id, req.diffScope, normalizedPath);
    }

    if (req.decision === null) {
      const existing = this.diffMarksRepo.findByKey(ws.id, req.diffScope, normalizedPath, req.hunkKey);
      if (existing !== null) {
        if (existing.decision === 'reverted') {
          throw new DaemonServiceError(
            409,
            'MARK_IS_REVERTED',
            `Cannot clear a 'reverted' mark via decision endpoint; use /diff/undo instead.`,
          );
        }
        cleared = this.diffMarksRepo.delete(existing.id);
      }
    } else {
      mark = this.diffMarksRepo.upsert({
        id: EntityIdSchema.parse(this.idGenerator()),
        workspaceId: ws.id,
        diffScope: req.diffScope,
        filePath: normalizedPath,
        hunkKey: req.hunkKey,
        decision: 'kept',
        undoPayloadJson: null,
        updatedAt: this.now(),
      });
    }

    const diff = await this.getScopedDiff(ws.id, {
      scope: req.diffScope,
      ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
      ...(req.planId !== undefined ? { planId: req.planId } : {}),
      ...(req.snapshotId !== undefined ? { snapshotId: req.snapshotId } : {}),
    });

    return DiffDecisionResponseSchema.parse({
      workspaceId: ws.id,
      mark,
      cleared,
      diff,
    });
  }

  private async readBaselineBytesForFile(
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
        return await this.turnSnapshotService.readBlobBuffer(
          context.targetPath!,
          context.beforeTreeOid,
          relPath,
        );
      } catch {
        return null;
      }
    }
    if (context.kind === 'folder_snapshot') {
      return this.folderSnapshotService.readBaselineFileBuffer(context.baselineSnapshot, relPath);
    }
    return null;
  }

  async revertDiff(workspaceId: string, rawBody: unknown): Promise<DiffRevertResponse> {
    const ws = this.requireWorkspace(workspaceId);
    const { DiffRevertRequestSchema } = await import('@agent-delegate/contracts');
    const parsed = DiffRevertRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid diff revert request.', {
        details: parsed.error.issues,
      });
    }
    const req = parsed.data;
    const normalizedPath = normalizeAllowPath(req.filePath);

    this.assertFileNotRevertedAtFileLevel(ws.id, req.diffScope, normalizedPath, req.hunkKey);

    const { context, files } = await this.computeRawScopedDiff(ws, {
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
        this.clearChildHunkMarks(ws.id, req.diffScope, normalizedPath);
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
          ...(encodedOld !== null ? { oldEncoding: encodedOld.encoding, oldContent: encodedOld.content } : { oldContent: null }),
        };

        const baselineOldBytes = await this.readBaselineBytesForFile(context, fileEntry.oldPath);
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
        // modified or deleted
        const baselineBytes = await this.readBaselineBytesForFile(context, normalizedPath);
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
        const baselineBytes = await this.readBaselineBytesForFile(context, normalizedPath);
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

    const mark = this.diffMarksRepo.upsert({
      id: EntityIdSchema.parse(this.idGenerator()),
      workspaceId: ws.id,
      diffScope: req.diffScope,
      filePath: normalizedPath,
      hunkKey: isFileLevel || fileEntry.isBinary ? FILE_LEVEL_HUNK_KEY : req.hunkKey,
      decision: 'reverted',
      undoPayloadJson: JSON.stringify(undoPayload),
      updatedAt: this.now(),
    });

    const diff = await this.getScopedDiff(ws.id, {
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

  async undoRevert(workspaceId: string, rawBody: unknown): Promise<DiffUndoResponse> {
    const ws = this.requireWorkspace(workspaceId);
    const { DiffUndoRequestSchema } = await import('@agent-delegate/contracts');
    const parsed = DiffUndoRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid diff undo request.', {
        details: parsed.error.issues,
      });
    }
    const req = parsed.data;
    const normalizedPath = normalizeAllowPath(req.filePath);

    this.assertFileNotRevertedAtFileLevel(ws.id, req.diffScope, normalizedPath, req.hunkKey);

    const mark = this.diffMarksRepo.findByKey(ws.id, req.diffScope, normalizedPath, req.hunkKey);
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

    const context = await this.resolveDiffContext(ws, {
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
        decodeUndoContent(payload.eolOnlyRestore.beforeEncoding, payload.eolOnlyRestore.beforeContent),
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

    this.diffMarksRepo.delete(mark.id);

    const diff = await this.getScopedDiff(ws.id, {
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

  private clearAllDiffMarksForWorkspace(workspaceId: string): void {
    const scopes = new Set<DiffScope>(['last_turn', 'all_plan', 'working_tree']);
    for (const snap of this.turnSnapshotsRepo.listByWorkspace(workspaceId)) {
      if (snap.roleCode !== null && snap.roleCode.trim().length > 0) {
        scopes.add(`role:${snap.roleCode.trim()}` as DiffScope);
      }
    }
    if (this.rosterAgentsRepo !== undefined) {
      for (const agent of this.rosterAgentsRepo.list()) {
        if (agent.monogram) {
          scopes.add(`role:${agent.monogram}` as DiffScope);
        }
      }
    }
    for (const scope of scopes) {
      this.diffMarksRepo.clearScope(workspaceId, scope);
    }
  }

  async applyWorkspaceChanges(
    workspaceId: string,
    rawBody?: unknown,
  ): Promise<WorkspaceApplyResponse> {
    const ws = this.requireWorkspace(workspaceId);
    const parsed = WorkspaceApplyRequestSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid workspace apply request.', {
        details: parsed.error.issues,
      });
    }
    const req: WorkspaceApplyRequest = parsed.data;

    if (ws.kind === 'virtual' || ws.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'NOT_GIT_BOUND',
        `Workspace "${ws.id}" has no bound directory on disk.`,
      );
    }

    if (this.isRunActiveForWorkspace?.(ws.id) === true) {
      throw new DaemonServiceError(
        409,
        'ACTIVE_RUN_IN_PROGRESS',
        `Workspace "${ws.id}" has an active writable run in progress; wait for completion before applying.`,
      );
    }

    // 1. Folder workspace -> archive_folder confirmed baseline
    if (ws.kind === 'folder') {
      const mode: WorkspaceApplyMode = req.mode ?? 'archive_folder';
      if (mode !== 'archive_folder') {
        throw new DaemonServiceError(
          400,
          'INVALID_APPLY_MODE',
          `Folder workspace only supports "archive_folder" apply mode (got "${mode}").`,
        );
      }
      const snapshot = this.folderSnapshotService.captureFolderSnapshot({
        workspaceId: ws.id,
        channelId: req.channelId ?? null,
        targetDir: ws.repoPath,
        confirmedBaseline: true,
      });
      this.clearAllDiffMarksForWorkspace(ws.id);
      const diff = await this.getScopedDiff(ws.id, {
        scope: 'working_tree',
        ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
      });
      return WorkspaceApplyResponseSchema.parse({
        workspaceId: ws.id,
        mode: 'archive_folder',
        applied: true,
        mergedCommit: null,
        targetBranch: null,
        prUrl: null,
        prNumber: null,
        cleanedWorktreePaths: [],
        snapshotId: snapshot.id,
        diff,
      });
    }

    // 2. Git workspace with active ExecutionPlan -> mergePlan or createPlanPr
    const targetPlan = this.resolveTargetPlan(ws.id, {
      ...(req.planId !== undefined ? { planId: req.planId } : {}),
      ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
    });
    const isGitWorktreePlan =
      targetPlan !== null &&
      targetPlan.baseRef !== null &&
      targetPlan.integrationBranch !== null &&
      (targetPlan.status === 'ready_to_merge' || req.planId !== undefined);

    if (isGitWorktreePlan && targetPlan !== null) {
      const mode: WorkspaceApplyMode = req.mode ?? 'merge_commit';
      if (mode === 'create_pr') {
        let prUrl: string | null = null;
        let prNumber: number | null = null;
        let targetBranch: string | null = req.baseBranch ?? targetPlan.targetBranch;
        let cleanedWorktreePaths: string[] = [];

        if (this.planDelivery !== undefined) {
          const res = await this.planDelivery.createPlanPr(targetPlan.id, {
            ...(req.prTitle !== undefined ? { title: req.prTitle } : {}),
            ...(req.prBody !== undefined ? { body: req.prBody } : {}),
            ...(req.baseBranch !== undefined ? { baseBranch: req.baseBranch } : {}),
            remote: req.remote,
            draft: req.draft,
            cleanupWorktrees: req.cleanupWorktrees,
          });
          prUrl = res.prUrl;
          prNumber = res.prNumber;
          targetBranch = res.baseBranch;
          if (req.cleanupWorktrees && targetPlan.integrationWorktreePath !== null) {
            cleanedWorktreePaths = [targetPlan.integrationWorktreePath];
          }
        } else {
          try {
            const prRes = await this.worktreeManager.createPullRequest({
              planId: targetPlan.id,
              repoPath: ws.repoPath,
              integrationBranch: targetPlan.integrationBranch!,
              baseBranch: req.baseBranch ?? targetPlan.targetBranch ?? ws.defaultBranch ?? 'main',
              title: req.prTitle ?? targetPlan.title,
              body: req.prBody ?? targetPlan.summary,
              remote: req.remote,
              draft: req.draft,
              cleanupWorktrees: req.cleanupWorktrees,
            });
            prUrl = prRes.prUrl;
            prNumber = prRes.prNumber;
            targetBranch = prRes.baseBranch;
            cleanedWorktreePaths = [...prRes.cleanedWorktreePaths];
          } catch (err) {
            rethrowWorktreeErr(err);
          }
        }

        if (req.cleanupWorktrees && this.worktreeSnapshotService !== undefined) {
          this.worktreeSnapshotService.markPlanWorktreesState(ws.id, targetPlan.id, 'merged');
        }
        this.clearAllDiffMarksForWorkspace(ws.id);
        const diff = await this.getScopedDiff(ws.id, {
          scope: 'working_tree',
          ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
        });
        return WorkspaceApplyResponseSchema.parse({
          workspaceId: ws.id,
          mode: 'create_pr',
          applied: true,
          mergedCommit: null,
          targetBranch,
          prUrl,
          prNumber,
          cleanedWorktreePaths,
          snapshotId: null,
          diff,
        });
      }

      if (mode !== 'merge_commit' && mode !== 'squash' && mode !== 'ff_only') {
        throw new DaemonServiceError(
          400,
          'INVALID_APPLY_MODE',
          `Active plan worktree does not support apply mode "${mode}".`,
        );
      }

      let mergedCommit: string;
      let targetBranch: string;
      let cleanedWorktreePaths: string[] = [];

      if (this.planDelivery !== undefined) {
        const res = await this.planDelivery.mergePlan(targetPlan.id, {
          strategy: mode,
          ...(req.commitMessage !== undefined ? { commitMessage: req.commitMessage } : {}),
          cleanupWorktrees: req.cleanupWorktrees,
        });
        mergedCommit = res.mergedCommit;
        targetBranch = res.targetBranch;
        cleanedWorktreePaths = [...res.cleanedWorktreePaths];
      } else {
        try {
          const res = await this.worktreeManager.mergeIntegrationToTarget({
            planId: targetPlan.id,
            repoPath: ws.repoPath,
            targetBranch: targetPlan.targetBranch ?? ws.defaultBranch ?? 'main',
            integrationBranch: targetPlan.integrationBranch!,
            integrationWorktreePath: targetPlan.integrationWorktreePath!,
            dirtySnapshotCommit: targetPlan.dirtySnapshotCommit,
            strategy: mode,
            ...(req.commitMessage !== undefined ? { commitMessage: req.commitMessage } : {}),
            cleanupWorktrees: req.cleanupWorktrees,
          });
          mergedCommit = res.mergedCommit;
          targetBranch = res.targetBranch;
          cleanedWorktreePaths = [...res.cleanedWorktreePaths];
        } catch (err) {
          rethrowWorktreeErr(err);
        }
      }

      if (req.cleanupWorktrees && this.worktreeSnapshotService !== undefined) {
        this.worktreeSnapshotService.markPlanWorktreesState(ws.id, targetPlan.id, 'merged');
      }
      this.clearAllDiffMarksForWorkspace(ws.id);
      const diff = await this.getScopedDiff(ws.id, { scope: 'working_tree' });
      return WorkspaceApplyResponseSchema.parse({
        workspaceId: ws.id,
        mode,
        applied: true,
        mergedCommit,
        targetBranch,
        prUrl: null,
        prNumber: null,
        cleanedWorktreePaths,
        snapshotId: null,
        diff,
      });
    }

    // 3. Direct-channel Git Worktree (`direct_<channelId>`)
    const directWorktree = this.resolveDirectWorktreeSnapshot(ws, req.channelId);
    if (
      directWorktree !== null &&
      directWorktree.channelId !== null &&
      fs.existsSync(directWorktree.worktreePath) &&
      req.mode !== 'commit_local'
    ) {
      const mode: WorkspaceApplyMode = req.mode ?? 'merge_commit';
      const targetBranch = req.baseBranch ?? ws.defaultBranch ?? 'main';

      if (mode === 'create_pr') {
        try {
          const prRes = await this.worktreeManager.createDirectChannelPr({
            workspaceId: ws.id,
            channelId: directWorktree.channelId,
            repoPath: ws.repoPath,
            worktreePath: directWorktree.worktreePath,
            baseBranch: targetBranch,
            title: req.prTitle ?? `chore: apply channel ${directWorktree.channelId}`,
            body: req.prBody ?? '',
            remote: req.remote,
            draft: req.draft,
            cleanupWorktrees: req.cleanupWorktrees,
          });
          if (req.cleanupWorktrees && this.worktreeSnapshotService !== undefined) {
            this.worktreeSnapshotService.markWorktreeStateByPath(
              ws.id,
              directWorktree.worktreePath,
              'merged',
            );
          }
          this.clearAllDiffMarksForWorkspace(ws.id);
          const diff = await this.getScopedDiff(ws.id, {
            scope: 'working_tree',
            ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
          });
          return WorkspaceApplyResponseSchema.parse({
            workspaceId: ws.id,
            mode: 'create_pr',
            applied: true,
            mergedCommit: null,
            targetBranch: prRes.baseBranch,
            prUrl: prRes.prUrl,
            prNumber: prRes.prNumber,
            cleanedWorktreePaths: [...prRes.cleanedWorktreePaths],
            snapshotId: directWorktree.id,
            diff,
          });
        } catch (err) {
          rethrowWorktreeErr(err);
        }
      }

      if (mode !== 'merge_commit' && mode !== 'squash' && mode !== 'ff_only') {
        throw new DaemonServiceError(
          400,
          'INVALID_APPLY_MODE',
          `Direct channel worktree does not support apply mode "${mode}".`,
        );
      }

      try {
        const mergeRes = await this.worktreeManager.mergeDirectChannelWorktree({
          workspaceId: ws.id,
          channelId: directWorktree.channelId,
          repoPath: ws.repoPath,
          targetBranch,
          worktreePath: directWorktree.worktreePath,
          baseCommit: directWorktree.baseCommit,
          strategy: mode,
          ...(req.commitMessage !== undefined ? { commitMessage: req.commitMessage } : {}),
          cleanupWorktrees: req.cleanupWorktrees,
        });
        if (req.cleanupWorktrees && this.worktreeSnapshotService !== undefined) {
          this.worktreeSnapshotService.markWorktreeStateByPath(
            ws.id,
            directWorktree.worktreePath,
            'merged',
            { headCommit: mergeRes.mergedCommit },
          );
        }
        this.clearAllDiffMarksForWorkspace(ws.id);
        const diff = await this.getScopedDiff(ws.id, {
          scope: 'working_tree',
          ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
        });
        return WorkspaceApplyResponseSchema.parse({
          workspaceId: ws.id,
          mode,
          applied: true,
          mergedCommit: mergeRes.mergedCommit,
          targetBranch: mergeRes.targetBranch,
          prUrl: null,
          prNumber: null,
          cleanedWorktreePaths: [...mergeRes.cleanedWorktreePaths],
          snapshotId: directWorktree.id,
          diff,
        });
      } catch (err) {
        rethrowWorktreeErr(err);
      }
    }

    // 4. Local Git (`commit_local`)
    const mode: WorkspaceApplyMode = req.mode ?? 'commit_local';
    if (mode !== 'commit_local') {
      throw new DaemonServiceError(
        400,
        'INVALID_APPLY_MODE',
        `Local Git workspace without active worktree requires "commit_local" apply mode (got "${mode}").`,
      );
    }

    const targetDir =
      directWorktree !== null && fs.existsSync(directWorktree.worktreePath)
        ? directWorktree.worktreePath
        : ws.repoPath;
    let mergedCommit: string | null = null;

    if (req.commitMessage !== undefined && req.commitMessage.trim().length > 0) {
      await this.worktreeManager.runGitOrThrow(targetDir, ['add', '-A']);
      const statusOut = await this.worktreeManager.runGitOrThrow(targetDir, [
        'status',
        '--porcelain=v1',
      ]);
      const headCheck = await this.worktreeManager.runGit(targetDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD',
      ]);
      if (statusOut.trim().length > 0 || !headCheck.ok) {
        await this.worktreeManager.runGitOrThrow(targetDir, [
          '-c',
          'user.name=agent-delegate',
          '-c',
          'user.email=agent-delegate@local',
          'commit',
          ...(headCheck.ok ? [] : ['--allow-empty']),
          '-m',
          req.commitMessage.trim(),
        ]);
      }
      mergedCommit = (
        await this.worktreeManager.runGitOrThrow(targetDir, ['rev-parse', '--verify', 'HEAD'])
      ).trim();
    } else {
      const headRes = await this.worktreeManager.runGit(targetDir, [
        'rev-parse',
        '--verify',
        '--quiet',
        'HEAD',
      ]);
      mergedCommit = headRes.ok ? headRes.stdout.trim() : null;
    }

    const confirmedSnap = await this.turnSnapshotService.captureGitSnapshot({
      workspaceId: ws.id,
      channelId: req.channelId ?? null,
      targetDir,
      confirmedBaseline: true,
    });
    this.clearAllDiffMarksForWorkspace(ws.id);
    const diff = await this.getScopedDiff(ws.id, {
      scope: 'working_tree',
      ...(req.channelId !== undefined ? { channelId: req.channelId } : {}),
    });

    return WorkspaceApplyResponseSchema.parse({
      workspaceId: ws.id,
      mode: 'commit_local',
      applied: true,
      mergedCommit,
      targetBranch: ws.defaultBranch ?? null,
      prUrl: null,
      prNumber: null,
      cleanedWorktreePaths: [],
      snapshotId: confirmedSnap.id,
      diff,
    });
  }

  async discardChannelWorktree(
    channelId: string,
    opts?: {
      readonly onBeforeDiscard?: (workspaceId: string, channelId: string) => Promise<void> | void;
    },
  ): Promise<DiscardChannelWorktreeResponse> {
    const validChannelId = EntityIdSchema.safeParse(channelId);
    if (!validChannelId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', `Invalid channel id "${channelId}".`, {
        details: validChannelId.error.issues,
      });
    }
    if (this.channelsRepo === undefined) {
      throw new DaemonServiceError(
        500,
        'CHANNELS_REPO_MISSING',
        'ChannelsRepository is not configured.',
      );
    }
    const channel = this.channelsRepo.findById(validChannelId.data);
    if (channel === null) {
      throw new DaemonServiceError(
        404,
        'CHANNEL_NOT_FOUND',
        `Channel "${validChannelId.data}" not found.`,
      );
    }
    if (channel.type !== 'planner' || channel.isolationMode !== 'worktree') {
      throw new DaemonServiceError(
        400,
        'INVALID_CHANNEL_MODE',
        `Channel "${channel.id}" is not a worktree channel.`,
      );
    }
    const ws = this.requireWorkspace(channel.workspaceId);
    if (ws.kind !== 'git' || ws.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'NOT_GIT_BOUND',
        `Workspace "${ws.id}" is not bound to a Git repository.`,
      );
    }
    if (this.isRunActiveForWorkspace?.(ws.id) === true) {
      throw new DaemonServiceError(
        409,
        'ACTIVE_RUN_IN_PROGRESS',
        `Workspace "${ws.id}" has an active run in progress; wait for completion before discarding worktree changes.`,
      );
    }
    const directWorktree = this.resolveDirectWorktreeSnapshot(ws, channel.id);
    if (directWorktree === null || !fs.existsSync(directWorktree.worktreePath)) {
      throw new DaemonServiceError(
        409,
        'WORKTREE_NOT_ON_DISK',
        `Channel "${channel.id}" does not have an active worktree on disk.`,
      );
    }

    if (opts?.onBeforeDiscard !== undefined) {
      await opts.onBeforeDiscard(ws.id, channel.id);
    }

    await this.worktreeManager.runGitOrThrow(directWorktree.worktreePath, [
      'reset',
      '--hard',
      directWorktree.baseCommit,
    ]);
    await this.worktreeManager.runGitOrThrow(directWorktree.worktreePath, ['clean', '-fd']);
    await this.worktreeManager.runGit(ws.repoPath, [
      'update-ref',
      `refs/delegate/channels/${channel.id}`,
      directWorktree.baseCommit,
    ]);

    if (this.worktreeSnapshotService !== undefined) {
      this.worktreeSnapshotService.registerOrTouchWorktreeSnapshot({
        workspaceId: ws.id,
        channelId: channel.id,
        worktreePath: directWorktree.worktreePath,
        baseCommit: directWorktree.baseCommit,
        headCommit: directWorktree.baseCommit,
        branchName: directWorktree.branchName,
        state: 'active',
      });
    }

    this.clearAllDiffMarksForWorkspace(ws.id);
    const diff = await this.getScopedDiff(ws.id, {
      scope: 'working_tree',
      channelId: channel.id,
    });

    return DiscardChannelWorktreeResponseSchema.parse({
      discarded: true,
      diff,
    });
  }
}
