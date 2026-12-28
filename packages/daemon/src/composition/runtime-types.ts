import type { DriverRunService } from '../application/runs/index.js';
import type { DaemonServeConfigureContext } from './daemon-serve-runtime.js';
import type {
  CodexQuotaClient,
  DoctorService,
  ModelProbeService,
} from '../application/doctor/index.js';
import type { DriverRegistry } from '../adapters/drivers/core/driver-registry.js';
import type { McpPermissionServer } from '../adapters/drivers/core/mcp-permission-server.js';
import type { PermissionBroker } from '../adapters/drivers/core/permission-broker.js';
import type { GroupRouterL2Config, GroupService } from '../application/rooms/index.js';
import type { SessionOverlay } from '../adapters/git-overlay/session-overlay.js';
import type {
  DagOrchestrator,
  DiffRevertService,
  FolderSnapshotService,
  PlanService,
  PrCommandRunner,
  TurnSnapshotService,
  WorktreeManager,
  WorktreeSnapshotService,
} from '../application/plans/index.js';
import type { SilentGitInitInput, SilentGitInitResult } from '../ports/workspace-vcs.js';
import type { RoutingGroupService, TaskTriageRouter } from '../application/routing/index.js';
import type {
  ChannelQueueService,
  PresetInitializer,
  RosterService,
  SkillService,
  WorkspaceFileService,
  WorkspaceService,
} from '../application/workspaces/index.js';

export interface M5RuntimeBundle {
  readonly registry: DriverRegistry;
  readonly permissionBroker: PermissionBroker;
  readonly mcpServer: McpPermissionServer;
  readonly mounter: SessionOverlay;
  readonly doctor: DoctorService;
  readonly modelProbe: ModelProbeService;
  readonly quotaClient: CodexQuotaClient;
  readonly runs: DriverRunService;
  readonly channelQueue: ChannelQueueService;
  readonly workspaces: WorkspaceService;
  readonly roster: RosterService;
  readonly skills: SkillService;
  readonly presets: PresetInitializer;
  readonly groups: GroupService;
  readonly worktreeManager: WorktreeManager;
  readonly worktreeSnapshots: WorktreeSnapshotService;
  readonly turnSnapshots: TurnSnapshotService;
  readonly folderSnapshots: FolderSnapshotService;
  readonly diffRevert: DiffRevertService;
  readonly workspaceFiles: WorkspaceFileService;
  readonly orchestrator: DagOrchestrator;
  readonly plans: PlanService;
  readonly routingGroups: RoutingGroupService;
  readonly taskTriageRouter: TaskTriageRouter;
  dispose(): Promise<void>;
}

export interface ConfigureM5ServerContext extends DaemonServeConfigureContext {
  readonly env?: NodeJS.ProcessEnv;
  readonly baseUrlGetter: () => string;
  readonly userHomeDir?: string;
  readonly prCommandRunner?: PrCommandRunner;
  readonly silentGitInitRunner?: (input: SilentGitInitInput) => Promise<SilentGitInitResult>;
  readonly wakeupDebounceMs?: number;
  readonly globalMaxParallel?: number;
  readonly l2Config?: GroupRouterL2Config;
  readonly webDistDir?: string;
}

export interface M5ConfigureServerOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly userHomeDir?: string;
  readonly prCommandRunner?: PrCommandRunner;
  readonly silentGitInitRunner?: (input: SilentGitInitInput) => Promise<SilentGitInitResult>;
  readonly wakeupDebounceMs?: number;
  readonly globalMaxParallel?: number;
  readonly l2Config?: GroupRouterL2Config;
  readonly webDistDir?: string;
}
