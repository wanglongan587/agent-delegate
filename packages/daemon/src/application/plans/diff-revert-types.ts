import type {
  DiffFileEntry,
  DiffHunk,
  ExecutionPlan,
  ScopedDiffResponse,
  TurnFsSnapshot,
  WorktreeSnapshot,
} from '@agent-delegate/contracts';
import type { EventBusFullPort as EventBus } from '../../ports/runtime.js';
import type { StatePaths } from '../../config/index.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type { DiffReviewMarksRepositoryPort as DiffReviewMarksRepository } from '../../ports/repositories.js';
import type {
  ExecutionPlansRepositoryPort as ExecutionPlansRepository,
  SubtasksRepositoryPort as SubtasksRepository,
} from '../../ports/repositories.js';
import type { RosterAgentsRepositoryPort as RosterAgentsRepository } from '../../ports/repositories.js';
import type { TurnFsSnapshotsRepositoryPort as TurnFsSnapshotsRepository } from '../../ports/repositories.js';
import type { WorkspacesRepositoryPort as WorkspacesRepository } from '../../ports/repositories.js';
import type { WorktreeSnapshotsRepositoryPort as WorktreeSnapshotsRepository } from '../../ports/repositories.js';
import type { FolderSnapshotService } from './folder-snapshot-service.js';
import type { PlanService } from './plan-service.js';
import type { TurnSnapshotService } from './turn-snapshot-service.js';
import type { WorktreeManager } from './worktree-manager.js';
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

export interface HunkUndoPayload {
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

export type StoredUndoPayload = FileUndoPayload | HunkUndoPayload;

export type DiffComputationContext =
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

export interface DiffRevertDeps {
  readonly statePaths: StatePaths;
  readonly workspacesRepo: WorkspacesRepository;
  readonly channelsRepo: ChannelsRepository | undefined;
  readonly executionPlansRepo: ExecutionPlansRepository | undefined;
  readonly subtasksRepo: SubtasksRepository | undefined;
  readonly rosterAgentsRepo: RosterAgentsRepository | undefined;
  readonly turnSnapshotsRepo: TurnFsSnapshotsRepository;
  readonly worktreeSnapshotsRepo: WorktreeSnapshotsRepository | undefined;
  readonly diffMarksRepo: DiffReviewMarksRepository;
  readonly worktreeManager: WorktreeManager;
  readonly turnSnapshotService: TurnSnapshotService;
  readonly folderSnapshotService: FolderSnapshotService;
  readonly worktreeSnapshotService: WorktreeSnapshotService | undefined;
  readonly planDelivery: Pick<PlanService, 'mergePlan' | 'createPlanPr'> | undefined;
  readonly isRunActiveForWorkspace: ((workspaceId: string) => boolean) | undefined;
  readonly eventBus: Pick<EventBus, 'publish'> | undefined;
  readonly isStoreOpen: () => boolean;
  readonly now: () => string;
  readonly idGenerator: () => string;
  readonly getScopedDiff: (workspaceId: string, rawQuery?: unknown) => Promise<ScopedDiffResponse>;
}
