import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EntityIdSchema,
  type RestoreWorktreeSnapshotResponse,
  RestoreWorktreeSnapshotResponseSchema,
  type WorktreeSnapshot,
  type WorktreeSnapshotItem,
  type WorktreeSnapshotState,
  type WorkspaceWorktreesResponse,
  WorkspaceWorktreesResponseSchema,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import { assertPathContained, type StatePaths } from '../../config/index.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type {
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { WorktreeSnapshotsRepositoryPort as WorktreeSnapshotsRepository } from '../../ports/repositories.js';
import { DaemonServiceError } from '../workspaces/service-errors.js';
import type { WorktreeManager } from './worktree-manager.js';

export const DEFAULT_WORKTREE_MAX_SLOTS = 15;

export interface WorktreeSnapshotServiceOptions {
  readonly statePaths: StatePaths;
  readonly worktreeSnapshotsRepo: WorktreeSnapshotsRepository;
  readonly worktreeManager: WorktreeManager;
  readonly workspacesRepo?: WorkspacesRepository;
  readonly executionPlansRepo?: ExecutionPlansRepository;
  readonly subtasksRepo?: SubtasksRepository;
  readonly channelsRepo?: ChannelsRepository;
  readonly rosterAgentsRepo?: RosterAgentsRepository;
  readonly eventBus?: Pick<EventBus, 'publish'>;
  readonly isRunActiveForChannel?: (channelId: string) => boolean;
  readonly onBeforeArchiveWorktree?: (snapshot: WorktreeSnapshot) => Promise<void> | void;
  readonly isStoreOpen?: () => boolean;
  readonly now?: () => string;
  readonly idGenerator?: () => string;
}

export interface RegisterOrTouchWorktreeSnapshotInput {
  readonly workspaceId: string;
  readonly planId?: string | null;
  readonly channelId?: string | null;
  readonly worktreePath: string;
  readonly baseCommit: string;
  readonly headCommit?: string | null;
  readonly branchName?: string | null;
  readonly state?: WorktreeSnapshotState;
}

export interface SnapshotProtectionStatus {
  readonly protected: boolean;
  readonly protectedReason: 'running' | 'pinned' | null;
}

function safeRealpath(targetPath: string): string {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export class WorktreeSnapshotService {
  private readonly statePaths: StatePaths;
  private readonly worktreeSnapshotsRepo: WorktreeSnapshotsRepository;
  private readonly worktreeManager: WorktreeManager;
  private readonly workspacesRepo: WorkspacesRepository | undefined;
  private readonly executionPlansRepo: ExecutionPlansRepository | undefined;
  private readonly subtasksRepo: SubtasksRepository | undefined;
  private readonly channelsRepo: ChannelsRepository | undefined;
  private readonly rosterAgentsRepo: RosterAgentsRepository | undefined;
  private readonly eventBus: Pick<EventBus, 'publish'> | undefined;
  private readonly isRunActiveForChannel: ((channelId: string) => boolean) | undefined;
  private onBeforeArchiveWorktree:
    ((snapshot: WorktreeSnapshot) => Promise<void> | void) | undefined;
  private readonly isStoreOpen: () => boolean;
  private readonly now: () => string;
  private readonly idGenerator: () => string;
  private readonly workspaceLocks = new Map<string, Promise<void>>();

  constructor(options: WorktreeSnapshotServiceOptions) {
    this.statePaths = options.statePaths;
    this.worktreeSnapshotsRepo = options.worktreeSnapshotsRepo;
    this.worktreeManager = options.worktreeManager;
    this.workspacesRepo = options.workspacesRepo;
    this.executionPlansRepo = options.executionPlansRepo;
    this.subtasksRepo = options.subtasksRepo;
    this.channelsRepo = options.channelsRepo;
    this.rosterAgentsRepo = options.rosterAgentsRepo;
    this.eventBus = options.eventBus;
    this.isRunActiveForChannel = options.isRunActiveForChannel;
    this.onBeforeArchiveWorktree = options.onBeforeArchiveWorktree;
    this.isStoreOpen = options.isStoreOpen ?? (() => true);
    this.now = options.now ?? (() => new Date().toISOString());
    this.idGenerator = options.idGenerator ?? (() => `wts_${randomUUID()}`);
  }

  setOnBeforeArchiveWorktree(
    hook: ((snapshot: WorktreeSnapshot) => Promise<void> | void) | undefined,
  ): void {
    this.onBeforeArchiveWorktree = hook;
  }

  private async withWorkspaceLock<T>(workspaceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.workspaceLocks.get(workspaceId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => current);
    this.workspaceLocks.set(workspaceId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.workspaceLocks.get(workspaceId) === chained) {
        this.workspaceLocks.delete(workspaceId);
      }
    }
  }

  private safePublishSnapshotUpdated(
    workspaceId: string,
    activeCount: number,
    extra?: { readonly snapshotId?: string; readonly state?: WorktreeSnapshotState },
  ): void {
    if (this.eventBus === undefined || !this.isStoreOpen()) {
      return;
    }
    try {
      this.eventBus.publish({
        event_type: 'worktree.snapshot_updated',
        workspace_id: workspaceId,
        created_at: this.now(),
        payload: {
          workspaceId,
          activeCount,
          ...(extra?.snapshotId !== undefined ? { snapshotId: extra.snapshotId } : {}),
          ...(extra?.state !== undefined ? { state: extra.state } : {}),
        },
      });
    } catch {
      // Best-effort event publishing; never abort caller on closed bus.
    }
  }

  private findSnapshotByPath(workspaceId: string, worktreePath: string): WorktreeSnapshot | null {
    const resolved = path.resolve(worktreePath);
    const direct = this.worktreeSnapshotsRepo.findByWorktreePath(resolved);
    if (direct !== null && direct.workspaceId === workspaceId) {
      return direct;
    }
    const realTarget = safeRealpath(resolved);
    const all = this.worktreeSnapshotsRepo.listByWorkspace(workspaceId);
    for (const item of all) {
      if (safeRealpath(item.worktreePath) === realTarget) {
        return item;
      }
    }
    return null;
  }

  registerOrTouchWorktreeSnapshot(input: RegisterOrTouchWorktreeSnapshotInput): WorktreeSnapshot {
    const validWsId = EntityIdSchema.parse(input.workspaceId);
    const resolvedPath = path.resolve(input.worktreePath);
    const timestamp = this.now();
    const existing = this.findSnapshotByPath(validWsId, resolvedPath);
    const nextState: WorktreeSnapshotState = input.state ?? 'active';

    if (existing !== null) {
      const updated = this.worktreeSnapshotsRepo.update(existing.id, {
        state: nextState,
        lastUsedAt: timestamp,
        ...(input.headCommit !== undefined ? { headCommit: input.headCommit } : {}),
        ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      });
      if (updated !== null) {
        if (existing.state !== nextState && nextState === 'active') {
          this.safePublishSnapshotUpdated(
            validWsId,
            this.worktreeSnapshotsRepo.countActive(validWsId),
            {
              snapshotId: updated.id,
              state: updated.state,
            },
          );
        }
        return updated;
      }
    }

    const created = this.worktreeSnapshotsRepo.create({
      id: EntityIdSchema.parse(this.idGenerator()),
      workspaceId: validWsId,
      planId: input.planId ?? null,
      channelId: input.channelId ?? null,
      worktreePath: resolvedPath,
      baseCommit: input.baseCommit,
      headCommit: input.headCommit ?? null,
      snapshotRef: null,
      branchName: input.branchName ?? null,
      state: nextState,
      lastUsedAt: timestamp,
      createdAt: timestamp,
    });
    this.safePublishSnapshotUpdated(validWsId, this.worktreeSnapshotsRepo.countActive(validWsId), {
      snapshotId: created.id,
      state: created.state,
    });
    return created;
  }

  markWorktreeStateByPath(
    workspaceId: string,
    worktreePath: string,
    state: WorktreeSnapshotState,
    patch?: { readonly headCommit?: string | null; readonly snapshotRef?: string | null },
  ): WorktreeSnapshot | null {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const existing = this.findSnapshotByPath(validWsId, worktreePath);
    if (existing === null) {
      return null;
    }
    const updated = this.worktreeSnapshotsRepo.update(existing.id, {
      state,
      ...(patch?.headCommit !== undefined ? { headCommit: patch.headCommit } : {}),
      ...(patch?.snapshotRef !== undefined ? { snapshotRef: patch.snapshotRef } : {}),
      lastUsedAt: this.now(),
    });
    if (updated !== null) {
      this.safePublishSnapshotUpdated(
        validWsId,
        this.worktreeSnapshotsRepo.countActive(validWsId),
        {
          snapshotId: updated.id,
          state: updated.state,
        },
      );
    }
    return updated;
  }

  markPlanWorktreesState(
    workspaceId: string,
    planId: string,
    state: 'merged' | 'abandoned',
  ): number {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const validPlanId = EntityIdSchema.parse(planId);
    const items = this.worktreeSnapshotsRepo.listByWorkspace(validWsId, { planId: validPlanId });
    let count = 0;
    let lastUpdatedId: string | undefined;
    const timestamp = this.now();
    for (const item of items) {
      if (item.state === 'active') {
        this.worktreeSnapshotsRepo.update(item.id, { state, lastUsedAt: timestamp });
        lastUpdatedId = item.id;
        count += 1;
      }
    }
    if (count > 0) {
      this.safePublishSnapshotUpdated(
        validWsId,
        this.worktreeSnapshotsRepo.countActive(validWsId),
        {
          ...(lastUpdatedId !== undefined ? { snapshotId: lastUpdatedId } : {}),
          state,
        },
      );
    }
    return count;
  }

  isSnapshotProtected(snapshot: WorktreeSnapshot): SnapshotProtectionStatus {
    if (snapshot.planId !== null && this.executionPlansRepo !== undefined) {
      const plan = this.executionPlansRepo.findById(snapshot.planId);
      if (plan !== null) {
        if (
          plan.status === 'awaiting_approval' ||
          plan.status === 'running' ||
          plan.status === 'paused' ||
          plan.status === 'ready_to_merge'
        ) {
          return { protected: true, protectedReason: 'running' };
        }
        if (this.subtasksRepo !== undefined) {
          const subtasks = this.subtasksRepo.listByPlan(plan.id);
          if (subtasks.some((s) => s.status === 'running')) {
            return { protected: true, protectedReason: 'running' };
          }
        }
        if (this.channelsRepo !== undefined) {
          const plannerCh = this.channelsRepo.findById(plan.plannerChannelId);
          if (plannerCh?.pinned === true) {
            return { protected: true, protectedReason: 'pinned' };
          }
        }
      }
    }

    if (snapshot.channelId !== null) {
      if (this.isRunActiveForChannel?.(snapshot.channelId) === true) {
        return { protected: true, protectedReason: 'running' };
      }
      if (this.channelsRepo !== undefined) {
        const ch = this.channelsRepo.findById(snapshot.channelId);
        if (ch?.pinned === true) {
          return { protected: true, protectedReason: 'pinned' };
        }
      }
    }

    return { protected: false, protectedReason: null };
  }

  async enforceRollingRetentionLimit(
    workspaceId: string,
    maxSlots = DEFAULT_WORKTREE_MAX_SLOTS,
    options?: {
      readonly repoPath?: string | null;
      readonly protectedSnapshotIds?: ReadonlySet<string>;
    },
  ): Promise<{ readonly archivedSnapshotIds: readonly string[]; readonly activeCount: number }> {
    const validWsId = EntityIdSchema.parse(workspaceId);
    const effectiveMaxSlots = Math.max(1, maxSlots);

    return this.withWorkspaceLock(validWsId, async () => {
      const activeLru = this.worktreeSnapshotsRepo.listActiveLru(validWsId);
      let activeCount = activeLru.length;
      if (activeCount <= effectiveMaxSlots) {
        return { archivedSnapshotIds: [], activeCount };
      }

      const workspace = this.workspacesRepo?.findById(validWsId) ?? null;
      const repoPath = options?.repoPath ?? workspace?.repoPath ?? null;
      const archivedSnapshotIds: string[] = [];

      for (const snap of activeLru) {
        if (activeCount <= effectiveMaxSlots) {
          break;
        }
        if (options?.protectedSnapshotIds?.has(snap.id)) {
          continue;
        }
        const protection = this.isSnapshotProtected(snap);
        if (protection.protected) {
          continue;
        }

        let nextHeadCommit = snap.headCommit;
        let nextSnapshotRef = snap.snapshotRef;

        if (fs.existsSync(snap.worktreePath)) {
          await this.onBeforeArchiveWorktree?.(snap);
          if (repoPath !== null && fs.existsSync(repoPath)) {
            const archived = await this.worktreeManager.archiveWorktreeToSnapshotRef({
              repoPath,
              worktreePath: snap.worktreePath,
              snapshotId: snap.id,
              baseCommit: snap.baseCommit,
            });
            nextHeadCommit = archived.headCommit;
            nextSnapshotRef = archived.snapshotRef;
          } else {
            try {
              const resolved = path.resolve(snap.worktreePath);
              assertPathContained(this.statePaths.worktreesDir, resolved);
              fs.rmSync(resolved, { recursive: true, force: true });
            } catch {
              // Ignore best-effort cleanup when outside worktreesDir.
            }
          }
        }

        this.worktreeSnapshotsRepo.update(snap.id, {
          state: 'pruned',
          ...(nextHeadCommit !== null ? { headCommit: nextHeadCommit } : {}),
          ...(nextSnapshotRef !== null ? { snapshotRef: nextSnapshotRef } : {}),
        });
        archivedSnapshotIds.push(snap.id);
        activeCount -= 1;
      }

      const finalActiveCount = this.worktreeSnapshotsRepo.countActive(validWsId);
      if (archivedSnapshotIds.length > 0) {
        this.safePublishSnapshotUpdated(validWsId, finalActiveCount, {
          snapshotId: archivedSnapshotIds[archivedSnapshotIds.length - 1]!,
          state: 'pruned',
        });
      }
      return {
        archivedSnapshotIds,
        activeCount: finalActiveCount,
      };
    });
  }

  private resolveSnapshotRoleTag(snapshot: WorktreeSnapshot): string | null {
    if (snapshot.branchName !== null && snapshot.branchName.startsWith('subtask/')) {
      const parts = snapshot.branchName.split('/');
      const subtaskId = parts[2];
      if (subtaskId && this.subtasksRepo !== undefined) {
        const subtask = this.subtasksRepo.findById(subtaskId);
        if (subtask?.assigneeRosterId && this.rosterAgentsRepo !== undefined) {
          const agent = this.rosterAgentsRepo.findById(subtask.assigneeRosterId);
          if (agent?.monogram) {
            return agent.monogram;
          }
          if (agent?.displayName) {
            return agent.displayName;
          }
        }
        if (subtask !== null) {
          return subtask.id;
        }
      }
      return 'SUBTASK';
    }
    if (snapshot.planId !== null) {
      return 'PLAN';
    }
    if (snapshot.channelId !== null) {
      if (this.channelsRepo !== undefined && this.rosterAgentsRepo !== undefined) {
        const ch = this.channelsRepo.findById(snapshot.channelId);
        if (ch?.defaultRoleId) {
          const agent = this.rosterAgentsRepo.findById(ch.defaultRoleId);
          if (agent?.monogram) {
            return agent.monogram;
          }
        }
      }
      return 'DIRECT';
    }
    return null;
  }

  private async countChangedFilesBestEffort(worktreePath: string): Promise<number> {
    if (!fs.existsSync(worktreePath)) {
      return 0;
    }
    const statusRes = await this.worktreeManager.runGit(worktreePath, [
      'status',
      '--porcelain=v1',
      '-z',
      '-uall',
    ]);
    if (!statusRes.ok || statusRes.stdout.length === 0) {
      return 0;
    }
    const tokens = statusRes.stdout.split('\0');
    let count = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok || tok.length < 4) {
        continue;
      }
      count += 1;
      const x = tok[0];
      const y = tok[1];
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        i += 1;
      }
    }
    return count;
  }

  async listWorkspaceWorktrees(workspaceId: string): Promise<WorkspaceWorktreesResponse> {
    const validWsId = EntityIdSchema.safeParse(workspaceId);
    if (!validWsId.success) {
      throw new DaemonServiceError(
        400,
        'INVALID_ID',
        `Invalid workspace id "${String(workspaceId)}".`,
      );
    }
    const workspace = this.workspacesRepo?.findById(validWsId.data) ?? null;
    if (this.workspacesRepo !== undefined && workspace === null) {
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${validWsId.data}" not found.`,
      );
    }

    const snapshots = this.worktreeSnapshotsRepo.listByWorkspace(validWsId.data);
    const items: WorktreeSnapshotItem[] = [];
    for (const snap of snapshots) {
      const protection = this.isSnapshotProtected(snap);
      const changedFilesCount =
        snap.state === 'active' ? await this.countChangedFilesBestEffort(snap.worktreePath) : 0;
      items.push({
        ...snap,
        protected: protection.protected,
        protectedReason: protection.protectedReason,
        roleTag: this.resolveSnapshotRoleTag(snap),
        changedFilesCount,
      });
    }

    const activeCount = items.filter((s) => s.state === 'active').length;
    const protectedCount = items.filter((s) => s.state === 'active' && s.protected).length;
    const reclaimableCount = Math.max(0, activeCount - protectedCount);
    return WorkspaceWorktreesResponseSchema.parse({
      workspaceId: validWsId.data,
      maxSlots: DEFAULT_WORKTREE_MAX_SLOTS,
      activeCount,
      protectedCount,
      reclaimableCount,
      worktreeInclude: workspace?.worktreeInclude ?? [],
      snapshots: items,
    });
  }

  async restoreWorktreeSnapshot(
    workspaceId: string,
    snapshotId: string,
  ): Promise<RestoreWorktreeSnapshotResponse> {
    const validWsId = EntityIdSchema.safeParse(workspaceId);
    if (!validWsId.success) {
      throw new DaemonServiceError(
        400,
        'INVALID_ID',
        `Invalid workspace id "${String(workspaceId)}".`,
      );
    }
    const validSnapId = EntityIdSchema.safeParse(snapshotId);
    if (!validSnapId.success) {
      throw new DaemonServiceError(
        400,
        'INVALID_ID',
        `Invalid snapshot id "${String(snapshotId)}".`,
      );
    }

    const workspace = this.workspacesRepo?.findById(validWsId.data) ?? null;
    if (this.workspacesRepo !== undefined && workspace === null) {
      throw new DaemonServiceError(
        404,
        'WORKSPACE_NOT_FOUND',
        `Workspace "${validWsId.data}" not found.`,
      );
    }
    if (workspace === null || workspace.repoPath === null) {
      throw new DaemonServiceError(
        400,
        'NOT_GIT_BOUND',
        `Workspace "${validWsId.data}" is not bound to a Git repository.`,
      );
    }

    const snap = this.worktreeSnapshotsRepo.findById(validSnapId.data);
    if (snap === null || snap.workspaceId !== validWsId.data) {
      throw new DaemonServiceError(
        404,
        'SNAPSHOT_NOT_FOUND',
        `WorktreeSnapshot "${validSnapId.data}" not found in workspace "${validWsId.data}".`,
      );
    }

    const refToRestore = snap.snapshotRef ?? snap.headCommit ?? snap.baseCommit;
    if (!refToRestore || refToRestore.trim().length === 0) {
      throw new DaemonServiceError(
        409,
        'SNAPSHOT_NOT_RESTORABLE',
        `WorktreeSnapshot "${snap.id}" has no snapshotRef or commit to restore.`,
      );
    }

    const restoredDir = path.join(
      this.statePaths.worktreesDir,
      'restored',
      validWsId.data,
      validSnapId.data,
    );
    assertPathContained(this.statePaths.worktreesDir, restoredDir);

    const restored = await this.worktreeManager.restoreWorktreeFromSnapshotRef({
      repoPath: workspace.repoPath,
      snapshotRef: refToRestore,
      targetWorktreePath: restoredDir,
      worktreeInclude: workspace.worktreeInclude,
    });

    const timestamp = this.now();
    let updatedSnapshot: WorktreeSnapshot;
    if (path.resolve(snap.worktreePath) === path.resolve(restored.worktreePath)) {
      updatedSnapshot =
        this.worktreeSnapshotsRepo.update(snap.id, {
          state: 'active',
          headCommit: restored.headCommit,
          lastUsedAt: timestamp,
        }) ?? snap;
    } else {
      // Replace row preserving original id/createdAt/baseCommit/snapshotRef so worktreePath reflects restored path.
      this.worktreeSnapshotsRepo.delete(snap.id);
      updatedSnapshot = this.worktreeSnapshotsRepo.create({
        id: snap.id,
        workspaceId: snap.workspaceId,
        planId: snap.planId,
        channelId: snap.channelId,
        worktreePath: restored.worktreePath,
        baseCommit: snap.baseCommit,
        headCommit: restored.headCommit,
        snapshotRef: snap.snapshotRef,
        branchName: snap.branchName,
        state: 'active',
        lastUsedAt: timestamp,
        createdAt: snap.createdAt,
      });
    }

    const retention = await this.enforceRollingRetentionLimit(
      validWsId.data,
      DEFAULT_WORKTREE_MAX_SLOTS,
      {
        repoPath: workspace.repoPath,
        protectedSnapshotIds: new Set([validSnapId.data]),
      },
    );

    this.safePublishSnapshotUpdated(validWsId.data, retention.activeCount, {
      snapshotId: updatedSnapshot.id,
      state: updatedSnapshot.state,
    });

    return RestoreWorktreeSnapshotResponseSchema.parse({
      workspaceId: validWsId.data,
      snapshot: updatedSnapshot,
      worktreePath: restored.worktreePath,
      activeCount: retention.activeCount,
    });
  }
}
