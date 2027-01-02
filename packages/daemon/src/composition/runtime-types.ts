import type { DriverRunService } from '../application/runs/index.js';
import type { DaemonServeConfigureContext } from './daemon-serve-runtime.js';
import type { CodexQuotaClient } from '../adapters/host-probe/codex-quota-client.js';
import type { ModelProbeService } from '../adapters/host-probe/model-probe-service.js';
import type { DoctorService } from '../application/doctor/index.js';
import type { DriverRegistry } from '../adapters/drivers/core/driver-registry.js';
import type { McpPermissionServer } from '../adapters/drivers/core/mcp-permission-server.js';
import type { PermissionBroker } from '../adapters/drivers/core/permission-broker.js';
import type { GroupRouterL2Config, GroupService } from '../application/rooms/index.js';
import type { SessionOverlay } from '../adapters/git-overlay/session-overlay.js';
import type { DiffRevertService } from '../adapters/git-overlay/diff-revert-service.js';
import type { FolderSnapshotService } from '../adapters/git-overlay/folder-snapshot-service.js';
import type { TurnSnapshotService } from '../adapters/git-overlay/turn-snapshot-service.js';
import type { WorktreeManager } from '../adapters/git-overlay/worktree-manager.js';
import type { WorktreeSnapshotService } from '../adapters/git-overlay/worktree-snapshot-service.js';
import type { PrCommandRunner } from '../ports/worktree.js';
import type { DagOrchestrator, PlanService } from '../application/plans/index.js';
import type { SilentGitInitInput, SilentGitInitResult } from '../ports/workspace-vcs.js';
import type { RoutingGroupService, TaskTriageRouter } from '../application/routing/index.js';
import type { SkillService } from '../adapters/local-fs/skill-service.js';
import type { WorkspaceFileService } from '../adapters/local-fs/workspace-file-service.js';
import type {
  ChannelQueueService,
  PresetInitializer,
  RosterService,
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
  readonly getMobileGatewayStatus?: () =>
    import('@agent-delegate/contracts').MobileGatewayStatus | null;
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
  readonly getMobileGatewayStatus?: () =>
    import('@agent-delegate/contracts').MobileGatewayStatus | null;
}
