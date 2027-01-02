import type {
  AdapterId,
  ClauseTraceMatrix,
  DeliberateDecision,
  DeliberateDecisionStatus,
  DiffReviewDecision,
  DiffReviewMark,
  DiffScope,
  EphemeralAgentSpec,
  ExecutionPlan,
  ExecutionPlanStatus,
  HunkDecision,
  HunkDecisionEntry,
  PrototypeTournament,
  RoutingRevisionSource,
  Subtask,
  SubtaskRun,
  SubtaskRunStatus,
  SubtaskStatus,
  TaskRoutingClassifierConfig,
  RoutingLibrary,
  TaskRoutingGroup,
  TaskRoutingGroupRevision,
  TaskRoutingRule,
  TurnFailureReason,
  TurnFsSnapshot,
  VerificationEvidenceBundle,
  WorktreeBaselineMode,
  WorktreeSnapshot,
  WorktreeSnapshotState,
} from '@agent-delegate/contracts';
import type {
  EventsLogRepositoryPort,
  PermissionRequestsRepositoryPort,
} from './repositories-core.js';
import type { RequirementCardsRepositoryPort } from './repositories-channels.js';

export interface CreateExecutionPlanInputPort {
  id: string;
  workspaceId: string;
  plannerChannelId: string;
  requirementCardId?: string | null;
  plannerAgentId: string;
  title: string;
  summary: string;
  status?: ExecutionPlanStatus;
  targetBranch?: string | null;
  baseRef?: string | null;
  baselineMode?: WorktreeBaselineMode | null;
  dirtySnapshotCommit?: string | null;
  integrationBranch?: string | null;
  integrationWorktreePath?: string | null;
  deliverySummary?: string | null;
  verificationNotes?: string | null;
  verificationEvidence?: VerificationEvidenceBundle | null;
  clauseTraceMatrix?: ClauseTraceMatrix | null;
  prUrl?: string | null;
  prNumber?: number | null;
  previousPlanId?: string | null;
  approvedAt?: string | null;
  mergedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}
export interface UpdateExecutionPlanInputPort {
  requirementCardId?: string | null;
  title?: string;
  summary?: string;
  status?: ExecutionPlanStatus;
  targetBranch?: string | null;
  baseRef?: string | null;
  baselineMode?: WorktreeBaselineMode | null;
  dirtySnapshotCommit?: string | null;
  integrationBranch?: string | null;
  integrationWorktreePath?: string | null;
  deliverySummary?: string | null;
  verificationNotes?: string | null;
  verificationEvidence?: VerificationEvidenceBundle | null;
  clauseTraceMatrix?: ClauseTraceMatrix | null;
  prUrl?: string | null;
  prNumber?: number | null;
  previousPlanId?: string | null;
  approvedAt?: string | null;
  mergedAt?: string | null;
  updatedAt?: string;
}
export interface ExecutionPlansRepositoryPort {
  create(input: CreateExecutionPlanInputPort): ExecutionPlan;
  findById(id: string): ExecutionPlan | null;
  listByWorkspace(workspaceId: string): ExecutionPlan[];
  listAll(): ExecutionPlan[];
  listByChannel(plannerChannelId: string): ExecutionPlan[];
  update(id: string, patch: UpdateExecutionPlanInputPort): ExecutionPlan | null;
  delete(id: string): boolean;
}
export interface CreateSubtaskInputPort {
  id: string;
  planId: string;
  title: string;
  prompt: string;
  dependsOn?: string[];
  assigneeRosterId?: string | null;
  ephemeralSpec?: EphemeralAgentSpec | null;
  allowPaths?: string[];
  readonlyPaths?: string[];
  clauseIds?: string[];
  verifyCommand?: string | null;
  optional?: boolean;
  status?: SubtaskStatus;
  baseCommit?: string | null;
  subtaskBranch?: string | null;
  subtaskWorktreePath?: string | null;
  cliSessionId?: string | null;
  sandboxPath?: string | null;
  latestSummary?: string | null;
  latestReviewFeedback?: string | null;
  mergedCommit?: string | null;
  createdAt?: string;
  updatedAt?: string;
}
export interface UpdateSubtaskInputPort {
  title?: string;
  prompt?: string;
  dependsOn?: string[];
  assigneeRosterId?: string | null;
  ephemeralSpec?: EphemeralAgentSpec | null;
  allowPaths?: string[];
  readonlyPaths?: string[];
  clauseIds?: string[];
  verifyCommand?: string | null;
  optional?: boolean;
  status?: SubtaskStatus;
  baseCommit?: string | null;
  subtaskBranch?: string | null;
  subtaskWorktreePath?: string | null;
  cliSessionId?: string | null;
  sandboxPath?: string | null;
  latestSummary?: string | null;
  latestReviewFeedback?: string | null;
  mergedCommit?: string | null;
  updatedAt?: string;
}
export interface SubtasksRepositoryPort {
  create(input: CreateSubtaskInputPort): Subtask;
  findById(id: string): Subtask | null;
  listByPlan(planId: string): Subtask[];
  update(id: string, patch: UpdateSubtaskInputPort): Subtask | null;
  delete(id: string): boolean;
}
export interface CreateSubtaskRunInputPort {
  id: string;
  subtaskId: string;
  processRunId?: string | null;
  attemptNumber: number;
  adapterId: AdapterId;
  cliSessionId?: string | null;
  status?: SubtaskRunStatus;
  summary?: string | null;
  verifyExitCode?: number | null;
  verifyOutputTail?: string | null;
  outOfScopePaths?: string[];
  reviewerFeedback?: string | null;
  failureReason?: TurnFailureReason | null;
  errorMessage?: string | null;
  startedAt?: string;
  finishedAt?: string | null;
}
export interface UpdateSubtaskRunInputPort {
  processRunId?: string | null;
  cliSessionId?: string | null;
  status?: SubtaskRunStatus;
  summary?: string | null;
  verifyExitCode?: number | null;
  verifyOutputTail?: string | null;
  outOfScopePaths?: string[];
  reviewerFeedback?: string | null;
  failureReason?: TurnFailureReason | null;
  errorMessage?: string | null;
  finishedAt?: string | null;
}
export interface SubtaskRunsRepositoryPort {
  create(input: CreateSubtaskRunInputPort): SubtaskRun;
  findById(id: string): SubtaskRun | null;
  listBySubtask(subtaskId: string): SubtaskRun[];
  listByProcessRunIds(processRunIds: readonly string[]): SubtaskRun[];
  update(id: string, patch: UpdateSubtaskRunInputPort): SubtaskRun | null;
  delete(id: string): boolean;
}

/**
 * M1（07-FINAL-DESIGN §7）：计划 hunk 级接受/拒绝决定。
 * 语义 = 合入时跳过；被拒 hunk 仍留在集成工作树。决定随计划级联删除。
 */
export interface PlanHunkDecisionsRepositoryPort {
  listByPlan(planId: string): HunkDecisionEntry[];
  upsert(
    planId: string,
    hunkKey: string,
    decision: HunkDecision,
    updatedAt: string,
    viaBulk?: boolean,
  ): HunkDecisionEntry;
  delete(planId: string, hunkKey: string): void;
  /** 是否存在经批量接受写入的已接受 hunk（复核 P2-1：服务端推导，刷新/重进不丢失）。 */
  hasBulkAccepted(planId: string): boolean;
}

export type TurnFsSnapshotKindPort = 'git_tree' | 'folder_snapshot';
export interface CreateTurnFsSnapshotInputPort {
  id: string;
  workspaceId: string;
  channelId?: string | null;
  runId?: string | null;
  roleCode?: string | null;
  kind?: TurnFsSnapshotKindPort;
  treeOid?: string | null;
  backupDir?: string | null;
  baselineManifestJson?: string;
  changedFilesJson?: string;
  rolledBackAt?: string | null;
  createdAt?: string;
}
export interface TurnFsSnapshotsRepositoryPort {
  create(input: CreateTurnFsSnapshotInputPort): TurnFsSnapshot;
  findById(id: string): TurnFsSnapshot | null;
  listByWorkspace(
    workspaceId: string,
    options?: {
      channelId?: string;
      runId?: string;
      limit?: number;
    },
  ): TurnFsSnapshot[];
  listByRun(runId: string): TurnFsSnapshot[];
  markRolledBack(id: string, rolledBackAt?: string): TurnFsSnapshot | null;
  delete(id: string): boolean;
}

export interface CreateWorktreeSnapshotInputPort {
  id: string;
  workspaceId: string;
  planId?: string | null;
  channelId?: string | null;
  worktreePath: string;
  baseCommit: string;
  headCommit?: string | null;
  snapshotRef?: string | null;
  branchName?: string | null;
  state?: WorktreeSnapshotState;
  lastUsedAt?: string;
  createdAt?: string;
}
export interface UpdateWorktreeSnapshotInputPort {
  headCommit?: string | null;
  snapshotRef?: string | null;
  branchName?: string | null;
  state?: WorktreeSnapshotState;
  lastUsedAt?: string;
}
export interface WorktreeSnapshotsRepositoryPort {
  create(input: CreateWorktreeSnapshotInputPort): WorktreeSnapshot;
  findById(id: string): WorktreeSnapshot | null;
  findByWorktreePath(worktreePath: string): WorktreeSnapshot | null;
  listByWorkspace(
    workspaceId: string,
    options?: {
      state?: WorktreeSnapshotState;
      planId?: string;
    },
  ): WorktreeSnapshot[];
  /**
   * Lists `active` worktree snapshots ordered oldest-used-first for 15-slot LRU eviction.
   */
  listActiveLru(workspaceId: string): WorktreeSnapshot[];
  countActive(workspaceId: string): number;
  touchLastUsed(id: string, lastUsedAt?: string): WorktreeSnapshot | null;
  update(id: string, patch: UpdateWorktreeSnapshotInputPort): WorktreeSnapshot | null;
  delete(id: string): boolean;
}

export interface UpsertDiffReviewMarkInputPort {
  id: string;
  workspaceId: string;
  diffScope: DiffScope;
  filePath: string;
  hunkKey: string;
  decision: DiffReviewDecision;
  undoPayloadJson?: string | null;
  updatedAt?: string;
}
export interface DiffReviewMarksRepositoryPort {
  upsert(input: UpsertDiffReviewMarkInputPort): DiffReviewMark;
  findById(id: string): DiffReviewMark | null;
  findByKey(
    workspaceId: string,
    diffScope: DiffScope,
    filePath: string,
    hunkKey: string,
  ): DiffReviewMark | null;
  listByScope(
    workspaceId: string,
    diffScope: DiffScope,
    options?: {
      filePath?: string;
      decision?: DiffReviewDecision;
    },
  ): DiffReviewMark[];
  clearScope(workspaceId: string, diffScope: DiffScope): number;
  delete(id: string): boolean;
}

export interface SaveTaskRoutingGroupInputPort {
  readonly create?: boolean;
  readonly expectedRevision?: number;
  readonly expectedVersion?: number;
  readonly id?: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly note?: string;
  readonly mainPlannerRoleId: string;
  readonly fallbackPlannerRoleIds?: readonly string[];
  readonly classifierConfig?: TaskRoutingClassifierConfig;
  readonly candidateRolePoolIds?: readonly string[];
  readonly rules?: readonly TaskRoutingRule[];
  readonly revisionSource?: RoutingRevisionSource;
  readonly revisionSummary?: string;
  readonly updatedAt?: string;
}
export interface TaskRoutingGroupsRepositoryPort {
  readonly tasks: import('./task-bindings.js').TaskBindingsPort;
  atomic<T>(fn: () => T): T;
  library(workspaceId: string | null): RoutingLibrary;
  select(workspaceId: string | null, groupId: string | null): void;
  override(
    workspaceId: string,
    ruleId: string,
    sources: TaskRoutingClassifierConfig['sources'] | null,
  ): void;
  forTask(workspaceId: string, taskId?: number): TaskRoutingGroup | null;
  findById(id: string): TaskRoutingGroup | null;
  findGlobal(): TaskRoutingGroup | null;
  findByWorkspace(workspaceId: string): TaskRoutingGroup | null;
  findActive(workspaceId?: string | null): {
    readonly group: TaskRoutingGroup | null;
    readonly inheritedFromGlobal: boolean;
  };
  save(input: SaveTaskRoutingGroupInputPort): {
    readonly group: TaskRoutingGroup;
    readonly revisionRecord: TaskRoutingGroupRevision;
  };
  listRevisions(routingGroupId: string, limit?: number): TaskRoutingGroupRevision[];
  findRevision(routingGroupId: string, revision: number): TaskRoutingGroupRevision | null;
}

export type UpsertDeliberateDecisionInputPort = Partial<
  Omit<
    DeliberateDecision,
    'workspaceId' | 'decisionKey' | 'title' | 'rejectedAlternatives' | 'sourceMessageIds'
  >
> & {
  readonly workspaceId: string;
  readonly decisionKey: string;
  readonly title: string;
  readonly rejectedAlternatives?: readonly string[];
  readonly sourceMessageIds?: readonly number[];
};

export interface DeliberateDecisionsRepositoryPort {
  upsert(input: UpsertDeliberateDecisionInputPort): DeliberateDecision;
  listByWorkspace(
    wsId: string,
    opts?: { readonly status?: DeliberateDecisionStatus },
  ): DeliberateDecision[];
}

export type CreatePrototypeTournamentInputPort = Partial<
  Pick<
    PrototypeTournament,
    'planId' | 'status' | 'candidates' | 'winnerCandidateId' | 'createdAt' | 'updatedAt'
  >
> &
  Pick<PrototypeTournament, 'id' | 'workspaceId' | 'channelId' | 'title' | 'prompt' | 'baseRef'>;
export type UpdatePrototypeTournamentInputPort = Partial<
  Pick<PrototypeTournament, 'status' | 'candidates' | 'winnerCandidateId' | 'updatedAt'>
>;
export interface PrototypeTournamentsRepositoryPort {
  create(input: CreatePrototypeTournamentInputPort): PrototypeTournament;
  findById(id: string): PrototypeTournament | null;
  listByWorkspace(workspaceId: string): PrototypeTournament[];
  update(id: string, patch: UpdatePrototypeTournamentInputPort): PrototypeTournament | null;
}

export interface SqliteTransactionStorePort {
  readonly isOpen: boolean;
  withTransaction<T>(fn: () => T): T;
  readonly repos?: {
    readonly planHunkDecisions?: PlanHunkDecisionsRepositoryPort;
    readonly eventsLog?: EventsLogRepositoryPort;
    readonly permissionRequests?: PermissionRequestsRepositoryPort;
    readonly requirementCards?: RequirementCardsRepositoryPort;
    readonly deliberateDecisions?: DeliberateDecisionsRepositoryPort;
    readonly prototypeTournaments?: PrototypeTournamentsRepositoryPort;
  };
}
