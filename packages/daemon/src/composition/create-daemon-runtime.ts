import fs from 'node:fs';
import path from 'node:path';
import {
  type AdapterId,
  AdapterIdSchema,
  type DiffScope,
  type MessageChangedFileRef,
  type SafeSessionId,
  SafeSessionIdSchema,
} from '@agent-delegate/contracts';
import type { DaemonServeConfigureContext, DaemonServeConfigureResult } from '../cli/daemon-serve-runtime.js';
import { assertPathContained } from '../config/index.js';
import { CodexQuotaClient, DoctorService, ModelProbeService } from '../doctor/index.js';
import { AntigravityDriver } from '../drivers/antigravity/index.js';
import { ClaudeCodeDriver } from '../drivers/claude-code/index.js';
import { CodexDriver } from '../drivers/codex/index.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import type { DriverProcessSpawnInfo } from '../drivers/_shared/driver-process-info.js';
import { processLiveSecrets } from '../drivers/_shared/live-secret-registry.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import { OpenCodeDriver } from '../drivers/opencode/index.js';
import { PiDriver } from '../drivers/pi/index.js';
import { DriverRunService, INTERRUPTED_RUN_ERROR_MESSAGE } from '../application/runs/index.js';
import { createM3Routes } from '../server/workspaces-routes.js';
import { createM4Routes } from '../server/rooms-routes.js';
import { RequirementCardService } from '../group/requirement-card-service.js';
import { startMobileServer, type RunningMobileServer } from '../mobile/mobile-server.js';
import { createM5PlanRoutes } from '../server/plans-routes.js';
import { createRunsRoutes } from '../server/runs-routes.js';
import { createV4DiffRoutes } from '../server/diff-routes.js';
import { createV4FileRoutes } from '../server/files-routes.js';
import { createV4RoutingRoutes } from '../server/routing-routes.js';
import { createV4RuntimeRoutes } from '../server/runtime-routes.js';
import { registerStaticSpaRoutes } from '../server/static-spa.js';
import {
  DeltaEnvelopeRunner,
  GroupRouter,
  type GroupRouterL2Config,
  GroupService,
} from '../group/index.js';
import {
  buildChannelSessionIds,
  createPlannerMcpToolHandlers,
  DagOrchestrator,
  DiffRevertService,
  FolderSnapshotService,
  PlanService,
  type PrCommandRunner,
  TurnSnapshotService,
  WorktreeManager,
  WorktreeSnapshotService,
} from '../planner/index.js';
import type { SilentGitInitInput, SilentGitInitResult } from '../ports/workspace-vcs.js';
import { RoutingGroupService, TaskTriageRouter } from '../routing/index.js';
import { SessionOverlay } from '../overlay/session-overlay.js';
import {
  ChannelAttachmentService,
  ChannelQueueService,
  DaemonServiceError,
  PresetInitializer,
  RosterService,
  SkillService,
  WorkspaceFileService,
  WorkspaceService,
} from '../services/index.js';
import { resolveConfiguredAgentAvailability } from '../services/agent-availability.js';

/**
 * Runtime objects constructed by `configureM5Server`. Exposed so callers/tests can inspect or
 * dispose the M5 bundle independently of the HTTP server lifecycle.
 */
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
  /** Aborts active runs, orchestrator, groups, closes MCP sessions, expires pending permissions. Idempotent. */
  dispose(): Promise<void>;
}

export const ENV_L2_ENDPOINT_URL = 'AGENT_DELEGATE_L2_ENDPOINT_URL';
export const ENV_L2_API_KEY = 'AGENT_DELEGATE_L2_API_KEY';
export const ENV_L2_MODEL = 'AGENT_DELEGATE_L2_MODEL';
export const ENV_L2_TIMEOUT_MS = 'AGENT_DELEGATE_L2_TIMEOUT_MS';
export const ENV_L1_MODEL = 'AGENT_DELEGATE_L1_MODEL';
export const ENV_L1_TIMEOUT_MS = 'AGENT_DELEGATE_L1_TIMEOUT_MS';
export const ENV_EXTRACTION_TIMEOUT_MS = 'AGENT_DELEGATE_EXTRACTION_TIMEOUT_MS';

export interface ResolvedL1EnvConfig {
  readonly l1Model?: string;
  readonly l1TimeoutMs?: number;
  readonly extractionTimeoutMs?: number;
}

function parseBoundedEnvTimeout(env: NodeJS.ProcessEnv, name: string, min: number, max: number): number | undefined {
  const raw = env[name]?.trim() ?? '';
  if (raw.length === 0) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

export function resolveL1ConfigFromEnv(env: NodeJS.ProcessEnv): ResolvedL1EnvConfig {
  const rawModel = env[ENV_L1_MODEL]?.trim() ?? '';
  const l1TimeoutMs = parseBoundedEnvTimeout(env, ENV_L1_TIMEOUT_MS, 1000, 180_000);
  const extractionTimeoutMs = parseBoundedEnvTimeout(env, ENV_EXTRACTION_TIMEOUT_MS, 1000, 300_000);
  return {
    ...(rawModel.length > 0 ? { l1Model: rawModel } : {}),
    ...(l1TimeoutMs !== undefined ? { l1TimeoutMs } : {}),
    ...(extractionTimeoutMs !== undefined ? { extractionTimeoutMs } : {}),
  };
}

export function resolveL2ConfigFromEnv(env: NodeJS.ProcessEnv): GroupRouterL2Config | undefined {
  const rawEndpoint = env[ENV_L2_ENDPOINT_URL]?.trim() ?? '';
  const rawModel = env[ENV_L2_MODEL]?.trim() ?? '';
  const rawApiKey = env[ENV_L2_API_KEY]?.trim() ?? '';
  const rawTimeout = env[ENV_L2_TIMEOUT_MS]?.trim() ?? '';

  if (rawEndpoint.length === 0 && rawModel.length === 0) {
    return undefined;
  }
  if (rawEndpoint.length === 0) {
    throw new Error(`${ENV_L2_ENDPOINT_URL} is required when ${ENV_L2_MODEL} is set.`);
  }
  if (rawModel.length === 0) {
    throw new Error(`${ENV_L2_MODEL} is required when ${ENV_L2_ENDPOINT_URL} is set.`);
  }
  if (/[\s\0]/.test(rawEndpoint)) {
    throw new Error(`${ENV_L2_ENDPOINT_URL} must be a valid http/https URL without whitespace.`);
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawEndpoint);
  } catch {
    throw new Error(`${ENV_L2_ENDPOINT_URL} is not a valid URL.`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`${ENV_L2_ENDPOINT_URL} must use http: or https: protocol.`);
  }

  let timeoutMs: number | undefined;
  if (rawTimeout.length > 0) {
    if (!/^\d+$/.test(rawTimeout)) {
      throw new Error(`${ENV_L2_TIMEOUT_MS} must be an integer between 100 and 120000.`);
    }
    const parsedTimeout = Number(rawTimeout);
    if (!Number.isSafeInteger(parsedTimeout) || parsedTimeout < 100 || parsedTimeout > 120_000) {
      throw new Error(`${ENV_L2_TIMEOUT_MS} must be an integer between 100 and 120000.`);
    }
    timeoutMs = parsedTimeout;
  }

  return {
    endpointUrl: rawEndpoint,
    model: rawModel,
    ...(rawApiKey.length > 0 ? { apiKey: rawApiKey } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function buildDriverEnvWithoutL2Secrets(
  env: NodeJS.ProcessEnv,
  l2Config: GroupRouterL2Config | undefined,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  const secretValue = l2Config?.apiKey;
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') {
      continue;
    }
    if (key.toUpperCase() === ENV_L2_API_KEY) {
      continue;
    }
    if (secretValue !== undefined && secretValue.length > 0 && value === secretValue) {
      continue;
    }
    clean[key] = value;
  }
  return clean;
}

function collectL2Secrets(
  env: NodeJS.ProcessEnv,
  l2Config: GroupRouterL2Config | undefined,
): string[] {
  const out: string[] = [];
  const rawEnvKey = env[ENV_L2_API_KEY]?.trim();
  if (rawEnvKey) {
    out.push(rawEnvKey);
  }
  if (l2Config?.apiKey && l2Config.apiKey.trim().length > 0) {
    out.push(l2Config.apiKey.trim());
  }
  if (l2Config?.headers !== undefined) {
    for (const [name, value] of Object.entries(l2Config.headers)) {
      const lower = name.toLowerCase();
      if (lower === 'authorization' || lower === 'x-api-key' || lower.includes('key') || lower.includes('token')) {
        const trimmed = value.trim();
        if (trimmed.length > 0) {
          out.push(trimmed);
          const strippedBearer = trimmed.replace(/^Bearer\s+/i, '').trim();
          if (strippedBearer.length > 0) {
            out.push(strippedBearer);
          }
        }
      }
    }
  }
  return out;
}

export interface ConfigureM5ServerContext extends DaemonServeConfigureContext {
  /** Environment snapshot used for driver probes, binary overrides, and child env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Lazy base URL (the server binds AFTER configureServer runs). */
  readonly baseUrlGetter: () => string;
  /** Optional home directory override for deterministic auth-file discovery in tests. */
  readonly userHomeDir?: string;
  /** Optional PR command runner override for deterministic `create-pr` tests. */
  readonly prCommandRunner?: PrCommandRunner;
  /** Optional silent git init runner override for deterministic tests. */
  readonly silentGitInitRunner?: (input: SilentGitInitInput) => Promise<SilentGitInitResult>;
  /** Optional planner wakeup debounce window (ms). */
  readonly wakeupDebounceMs?: number;
  /** Optional global max parallel subtask concurrency cap. */
  readonly globalMaxParallel?: number;
  /** Optional Group L2 LLM routing configuration. */
  readonly l2Config?: GroupRouterL2Config;
  /** Optional built SPA client directory (`dist/client`) for single-port static hosting. */
  readonly webDistDir?: string;
}

/**
 * Wires the M5 bundle into a starting daemon: registers the four drivers, builds ONE permission
 * broker + ONE multi-session MCP server + ONE sandbox mounter (shared by all drivers), the doctor
 * service, and the run service; registers the M5 routes on the server BEFORE it starts; and kicks
 * off the fire-and-forget startup doctor scan.
 *
 * Heavy module (imports the four drivers) — deliberately NOT exported from `cli/index.ts`.
 */
export interface InterruptedChannelRunsReconciliationResult {
  readonly reconciledProcessRunIds: readonly string[];
  readonly reconciledRunIds: readonly string[];
  readonly reconciledAgentTurnRunIds: readonly string[];
  readonly reconciledGroupChannelIds: readonly string[];
}

/**
 * Reconciles any leftover non-terminal `process_runs` and orphaned non-terminal `run.*` /
 * `agent.turn_started` / `group.turn_state` events from a prior daemon instance on startup
 * before accepting HTTP/WS traffic (`AD-04`). Idempotent: repeated calls perform zero writes.
 * The persisted terminal `run.*` events written here (plus the linked `process_runs` row) are what
 * `DriverRunService` reads to keep an interrupted run queryable via `GET /api/driver-runs/:id`
 * after a restart.
 */
export function reconcileInterruptedChannelRunsOnStartup(input: {
  readonly store: DaemonServeConfigureContext['store'];
  readonly eventBus: DaemonServeConfigureContext['eventBus'];
  readonly now?: () => string;
}): InterruptedChannelRunsReconciliationResult {
  if (!input.store.isOpen) {
    return {
      reconciledProcessRunIds: [],
      reconciledRunIds: [],
      reconciledAgentTurnRunIds: [],
      reconciledGroupChannelIds: [],
    };
  }

  const now = input.now?.() ?? new Date().toISOString();
  const reconciledProcessRunIds: string[] = [];

  for (const row of input.store.repos.processRuns.listNonTerminal()) {
    const newStatus = row.stopRequested ? 'stopped' : 'failed';
    const updated = input.store.repos.processRuns.markFinished(row.id, {
      status: newStatus,
      finishedAt: now,
    });
    if (updated !== null) {
      reconciledProcessRunIds.push(row.id);
    }
  }

  interface OpenRunInfo {
    readonly runId: string;
    readonly sessionId: string;
    readonly adapterId: AdapterId;
    readonly workspaceId: string | null;
    readonly channelId: string | null;
  }
  interface OpenAgentTurnInfo {
    readonly runId: string;
    readonly sessionId: SafeSessionId;
    readonly workspaceId: string | null;
    readonly channelId: string | null;
  }
  interface OpenGroupTurnInfo {
    readonly channelId: string;
    readonly workspaceId: string | null;
    readonly runId: string | null;
    readonly rosterAgentId: string | null;
    readonly sessionId: string | null;
    readonly adapterId: AdapterId | null;
  }

  const openRuns = new Map<string, OpenRunInfo>();
  const openAgentTurns = new Map<string, OpenAgentTurnInfo>();
  const openGroupTurns = new Map<string, OpenGroupTurnInfo>();

  let cursor = 0;
  for (;;) {
    const page = input.store.repos.eventsLog.listAfterSeq(cursor, { limit: 1000 });
    if (page.length === 0) {
      break;
    }
    for (const ev of page) {
      cursor = ev.seq_id;
      const payload =
        typeof ev.payload === 'object' && ev.payload !== null && !Array.isArray(ev.payload)
          ? (ev.payload as Record<string, unknown>)
          : null;
      if (payload === null) {
        continue;
      }

      if (
        ev.event_type === 'run.starting' ||
        ev.event_type === 'run.running' ||
        ev.event_type === 'run.awaiting_permission'
      ) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null;
        const parsedAdapter = AdapterIdSchema.safeParse(payload['adapterId']);
        if (runId && sessionId && parsedAdapter.success) {
          openRuns.set(runId, {
            runId,
            sessionId,
            adapterId: parsedAdapter.data,
            workspaceId: ev.workspace_id,
            channelId: ev.channel_id,
          });
        }
      } else if (
        ev.event_type === 'run.completed' ||
        ev.event_type === 'run.failed' ||
        ev.event_type === 'run.aborted' ||
        ev.event_type === 'run.timed_out'
      ) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        if (runId) {
          openRuns.delete(runId);
        }
      } else if (ev.event_type === 'agent.turn_started') {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        const parsedSession = SafeSessionIdSchema.safeParse(payload['sessionId']);
        if (runId && parsedSession.success) {
          openAgentTurns.set(runId, {
            runId,
            sessionId: parsedSession.data,
            workspaceId: ev.workspace_id,
            channelId: ev.channel_id,
          });
        }
      } else if (
        ev.event_type === 'agent.turn_completed' ||
        ev.event_type === 'agent.turn_failed'
      ) {
        const runId = typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id;
        if (runId) {
          openAgentTurns.delete(runId);
        }
      } else if (ev.event_type === 'group.turn_state') {
        const channelId =
          typeof payload['channelId'] === 'string' ? payload['channelId'] : ev.channel_id;
        const state = payload['state'];
        if (!channelId) {
          continue;
        }
        if (state === 'started') {
          const parsedAdapter = AdapterIdSchema.safeParse(payload['adapterId']);
          openGroupTurns.set(channelId, {
            channelId,
            workspaceId: ev.workspace_id,
            runId: typeof payload['runId'] === 'string' ? payload['runId'] : ev.run_id,
            rosterAgentId:
              typeof payload['rosterAgentId'] === 'string' ? payload['rosterAgentId'] : null,
            sessionId: typeof payload['sessionId'] === 'string' ? payload['sessionId'] : null,
            adapterId: parsedAdapter.success ? parsedAdapter.data : null,
          });
        } else if (state === 'completed' || state === 'failed' || state === 'idle') {
          openGroupTurns.delete(channelId);
        }
      }
    }
    if (page.length < 1000) {
      break;
    }
  }

  const reconciledRunIds: string[] = [];
  for (const entry of openRuns.values()) {
    const linkedProcess =
      input.store.repos.processRuns.findById(entry.runId) ??
      input.store.repos.processRuns.findById(`${entry.runId}_appsrv`) ??
      input.store.repos.processRuns.findById(`${entry.runId}_serve`) ??
      input.store.repos.processRuns.findById(`${entry.runId}_acp`);
    const terminalStatus = linkedProcess?.status === 'stopped' ? 'aborted' : 'failed';
    input.eventBus.publish({
      event_type: `run.${terminalStatus}`,
      run_id: entry.runId,
      workspace_id: entry.workspaceId ?? undefined,
      channel_id: entry.channelId ?? undefined,
      created_at: now,
      payload: {
        runId: entry.runId,
        sessionId: entry.sessionId,
        adapterId: entry.adapterId,
        status: terminalStatus,
        error: INTERRUPTED_RUN_ERROR_MESSAGE,
      },
    });
    reconciledRunIds.push(entry.runId);
  }

  const reconciledAgentTurnRunIds: string[] = [];
  for (const entry of openAgentTurns.values()) {
    input.eventBus.publishCanonicalAgentEvent(
      {
        type: 'turn_failed',
        runId: entry.runId,
        sessionId: entry.sessionId,
        timestamp: now,
        reason: 'error',
        message: INTERRUPTED_RUN_ERROR_MESSAGE,
      },
      {
        workspace_id: entry.workspaceId ?? undefined,
        channel_id: entry.channelId ?? undefined,
      },
    );
    reconciledAgentTurnRunIds.push(entry.runId);
  }

  const reconciledGroupChannelIds: string[] = [];
  for (const entry of openGroupTurns.values()) {
    const channel = input.store.repos.channels.findById(entry.channelId);
    if (channel === null || channel.type !== 'group') {
      continue;
    }
    input.eventBus.publish({
      event_type: 'group.turn_state',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      ...(entry.runId !== null ? { run_id: entry.runId } : {}),
      created_at: now,
      payload: {
        channelId: channel.id,
        state: 'failed',
        ...(entry.rosterAgentId !== null ? { rosterAgentId: entry.rosterAgentId } : {}),
        ...(entry.runId !== null ? { runId: entry.runId } : {}),
        ...(entry.sessionId !== null ? { sessionId: entry.sessionId } : {}),
        ...(entry.adapterId !== null ? { adapterId: entry.adapterId } : {}),
        error: INTERRUPTED_RUN_ERROR_MESSAGE,
        failureReason: 'error',
      },
    });
    input.eventBus.publish({
      event_type: 'group.turn_state',
      workspace_id: channel.workspaceId,
      channel_id: channel.id,
      created_at: now,
      payload: {
        channelId: channel.id,
        state: 'idle',
      },
    });
    reconciledGroupChannelIds.push(channel.id);
  }

  return {
    reconciledProcessRunIds,
    reconciledRunIds,
    reconciledAgentTurnRunIds,
    reconciledGroupChannelIds,
  };
}

export function configureM5Server(ctx: ConfigureM5ServerContext): M5RuntimeBundle {
  const env = ctx.env ?? process.env;
  const userHomeDir = ctx.userHomeDir;
  let disposed = false;
  const l2Config = ctx.l2Config ?? resolveL2ConfigFromEnv(env);
  const driverEnv = buildDriverEnvWithoutL2Secrets(env, l2Config);
  const l2Secrets = collectL2Secrets(env, l2Config);

  const permissionBroker = new PermissionBroker({ repository: ctx.store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken: ctx.daemonToken });
  const mounter = new SessionOverlay({
    statePaths: ctx.paths,
    daemonToken: ctx.daemonToken,
    ...(userHomeDir !== undefined ? { userHomeDir } : {}),
  });
  // Exact-value redaction for the unhandled-route-error stderr line (Wave 2 / B1). Evaluated at log
  // time, so only LIVE session MCP tokens and LIVE opencode serve passwords are listed. The daemon
  // token is always first. `DaemonServer` itself must not import `drivers/**`; this is the one
  // composition point where all three owners exist.
  const getSecrets = (): readonly (string | undefined)[] => [
    ctx.daemonToken,
    ...mcpServer.listActiveSessionTokens(),
    ...processLiveSecrets.list(),
    ...l2Secrets,
  ];
  ctx.server.setSecretSource(getSecrets);

  const registry = new DriverRegistry();
  const homeOpt = userHomeDir !== undefined ? { userHomeDir } : {};
  // Live process identity: each driver reports every managed spawn through its constructor-level
  // listener; the run service attributes the report to the ACTIVE run owning that exact process
  // id (verbatim Map lookup — unknown ids such as doctor quota probes are ignored). Declared
  // before the drivers, bound after `runs` exists; no spawn can happen before `serve` starts.
  let runService: DriverRunService | null = null;
  const onProcessSpawned = (info: DriverProcessSpawnInfo): void => {
    runService?.handleProcessSpawned(info);
  };
  registry.register(
    new ClaudeCodeDriver({
      supervisor: ctx.supervisor,
      mounter,
      mcpServer,
      broker: permissionBroker,
      env: driverEnv,
      // The DriverRunService owns the session lifecycle across turns (keepCompletedSessions):
      // the driver must NOT revoke the MCP session after each turn, or allow_session grants die.
      keepMcpSessionAcrossTurns: true,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );
  registry.register(
    new CodexDriver({
      supervisor: ctx.supervisor,
      mounter,
      broker: permissionBroker,
      env: driverEnv,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );
  registry.register(
    new OpenCodeDriver({
      supervisor: ctx.supervisor,
      mounter,
      broker: permissionBroker,
      env: driverEnv,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );
  registry.register(new PiDriver({ supervisor: ctx.supervisor, mounter, broker: permissionBroker, env: driverEnv, persistentSessionPool: true, onProcessSpawned, assetDir: path.join(ctx.paths.stateDir, 'driver-assets', 'pi'), ...homeOpt }));
  registry.register(
    new AntigravityDriver({
      supervisor: ctx.supervisor,
      mounter,
      broker: permissionBroker,
      env: driverEnv,
      persistentSessionPool: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );

  const quotaClient = new CodexQuotaClient({ env: driverEnv, ...homeOpt });
  const doctor = new DoctorService({
    registry,
    quotaClient,
    stateDir: ctx.paths.stateDir,
    supervisorBackend: ctx.supervisor.detectBackend(),
    sqliteWal: ctx.store.sqliteWal,
    env: driverEnv,
    ...homeOpt,
  });
  const modelProbe = new ModelProbeService({
    registry,
    doctorService: doctor,
    quotaClient,
    env: driverEnv,
    ...homeOpt,
  });
  const skills = new SkillService({
    statePaths: ctx.paths,
    skillsRepo: ctx.store.repos.skillsIndex,
    rosterRepo: ctx.store.repos.rosterAgents,
    withTransaction: ctx.store.withTransaction.bind(ctx.store),
    eventBus: ctx.eventBus,
    ...homeOpt,
  });
  const roster = new RosterService({
    statePaths: ctx.paths,
    rosterRepo: ctx.store.repos.rosterAgents,
    skillsRepo: ctx.store.repos.skillsIndex,
    eventBus: ctx.eventBus,
    getDoctorReport: () => doctor.getCachedReport(),
  });
  const presets = new PresetInitializer({
    statePaths: ctx.paths,
    skillsRepo: ctx.store.repos.skillsIndex,
    rosterRepo: ctx.store.repos.rosterAgents,
    skillService: skills,
    rosterService: roster,
    eventBus: ctx.eventBus,
    isStoreOpen: () => ctx.store.isOpen,
  });

  const worktreeManager = new WorktreeManager({
    statePaths: ctx.paths,
    ...(ctx.prCommandRunner !== undefined ? { prCommandRunner: ctx.prCommandRunner } : {}),
  });
  const turnSnapshots = new TurnSnapshotService({
    statePaths: ctx.paths,
    turnSnapshotsRepo: ctx.store.repos.turnSnapshots,
    worktreeManager,
  });
  const folderSnapshots = new FolderSnapshotService({
    statePaths: ctx.paths,
    turnSnapshotsRepo: ctx.store.repos.turnSnapshots,
  });

  const runs = new DriverRunService({
    registry,
    mounter,
    permissionBroker,
    mcpServer,
    eventBus: ctx.eventBus,
    getBaseUrl: ctx.baseUrlGetter,
    daemonToken: ctx.daemonToken,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    processRunsRepo: ctx.store.repos.processRuns,
    eventsLogRepo: ctx.store.repos.eventsLog,
    statePaths: ctx.paths,
    env: driverEnv,
    // Completed turns keep the session token + allow_session grants for follow-up turns with the
    // same sessionId; failed/aborted/timed_out turns always revoke. dispose() revokes everything.
    keepCompletedSessions: true,
    ...(ctx.globalMaxParallel !== undefined ? { globalMaxParallel: ctx.globalMaxParallel } : {}),
    onBeforeWritableTurn: async (turnCtx) => {
      if (!ctx.store.isOpen) {
        return;
      }
      try {
        if (turnCtx.workspaceKind === 'folder') {
          folderSnapshots.captureFolderSnapshot({
            workspaceId: turnCtx.workspaceId,
            channelId: turnCtx.channelId,
            runId: null,
            roleCode: turnCtx.roleCode,
            targetDir: turnCtx.targetDir,
            driverRunId: turnCtx.runId,
          });
        } else if (turnCtx.workspaceKind === 'git') {
          await turnSnapshots.captureGitSnapshot({
            workspaceId: turnCtx.workspaceId,
            channelId: turnCtx.channelId,
            runId: null,
            roleCode: turnCtx.roleCode,
            targetDir: turnCtx.targetDir,
            driverRunId: turnCtx.runId,
            worktreeSnapshotId: turnCtx.worktreeSnapshotId,
            planId: turnCtx.planId,
            subtaskId: turnCtx.subtaskId,
          });
        }
      } catch (err) {
        // Best-effort pre-turn snapshot capture; never abort user conversation on dirty/exotic repos.
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`agent-delegate-daemon: pre-turn snapshot skipped (${turnCtx.targetDir}): ${msg}\n`);
      }
    },
    onAfterWritableTurn: async (turnCtx) => {
      if (!ctx.store.isOpen) {
        return;
      }
      if (turnCtx.workspaceKind === 'folder') {
        folderSnapshots.captureFolderPostTurnSnapshot({
          workspaceId: turnCtx.workspaceId,
          channelId: turnCtx.channelId,
          runId: null,
          roleCode: turnCtx.roleCode,
          targetDir: turnCtx.targetDir,
          driverRunId: turnCtx.runId,
          changedFiles: turnCtx.changedPaths,
        });
      } else if (turnCtx.workspaceKind === 'git') {
        await turnSnapshots.captureGitPostTurnSnapshot({
          workspaceId: turnCtx.workspaceId,
          channelId: turnCtx.channelId,
          runId: null,
          roleCode: turnCtx.roleCode,
          targetDir: turnCtx.targetDir,
          driverRunId: turnCtx.runId,
          changedFiles: turnCtx.changedPaths,
          worktreeSnapshotId: turnCtx.worktreeSnapshotId,
          planId: turnCtx.planId,
          subtaskId: turnCtx.subtaskId,
        });
      }
    },
    ...homeOpt,
  });
  runService = runs;

  const channelQueue = new ChannelQueueService({
    eventBus: ctx.eventBus,
    channelQueueRepo: ctx.store.repos.channelQueue,
    deferDrainUntilListen: true,
    getLatestMessageId: (channelId) => {
      if (!ctx.store.isOpen) {
        return null;
      }
      const recent = ctx.store.repos.messages.listRecent(channelId, 1);
      return recent.length > 0 ? recent[recent.length - 1]!.id : null;
    },
    isStoreOpen: () => ctx.store.isOpen,
  });
  let orchestratorRef: DagOrchestrator | null = null;
  const worktreeSnapshots = new WorktreeSnapshotService({
    statePaths: ctx.paths,
    worktreeSnapshotsRepo: ctx.store.repos.worktreeSnapshots,
    worktreeManager,
    workspacesRepo: ctx.store.repos.workspaces,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    channelsRepo: ctx.store.repos.channels,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    eventBus: ctx.eventBus,
    isRunActiveForChannel: (channelId) =>
      runs.getActiveRunsForChannel(channelId, { includeSubtasks: true }).length > 0 ||
      (orchestratorRef?.isChannelBusy(channelId) ?? false),
    isStoreOpen: () => ctx.store.isOpen,
  });
  const channelAttachments = new ChannelAttachmentService({
    statePaths: ctx.paths,
    channelsRepo: ctx.store.repos.channels,
  });
  const orchestrator = new DagOrchestrator({
    store: ctx.store,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    subtaskRunsRepo: ctx.store.repos.subtaskRuns,
    processRunsRepo: ctx.store.repos.processRuns,
    eventBus: ctx.eventBus,
    driverRunService: runs,
    mounter,
    channelAttachments,
    worktreeManager,
    worktreeSnapshotService: worktreeSnapshots,
    doctorService: doctor,
    quotaClient,
    statePaths: ctx.paths,
    ...(ctx.globalMaxParallel !== undefined ? { globalMaxParallel: ctx.globalMaxParallel } : {}),
    ...(ctx.wakeupDebounceMs !== undefined ? { wakeupDebounceMs: ctx.wakeupDebounceMs } : {}),
    isStoreOpen: () => ctx.store.isOpen,
    onChannelTurnIdle: (channelId) => channelQueue.drainNextIfIdle(channelId),
  });
  orchestratorRef = orchestrator;
  const disposeIdleWorktreeSessions = async (opts: {
    readonly workspaceId?: string | null;
    readonly channelId?: string | null;
    readonly planId?: string | null;
    readonly targetPath?: string | null;
  }): Promise<void> => {
    if (opts.targetPath) {
      await runs.disposeSessionsUnderPath(opts.targetPath);
    }
    const channelsToDispose =
      opts.channelId !== undefined && opts.channelId !== null
        ? [ctx.store.repos.channels.findById(opts.channelId)].filter((c) => c !== null)
        : opts.workspaceId !== undefined && opts.workspaceId !== null
          ? ctx.store.repos.channels.listByWorkspace(opts.workspaceId)
          : [];
    for (const ch of channelsToDispose) {
      if (ch.type !== 'planner') {
        continue;
      }
      if (
        runs.getActiveRunsForChannel(ch.id, { includeSubtasks: true }).length > 0 ||
        orchestrator.isChannelBusy(ch.id)
      ) {
        continue;
      }
      const agentIds = new Set<string>(
        ctx.store.repos.roomAgentSessions.listByChannel(ch.id).map((s) => s.rosterAgentId),
      );
      if (ch.plannerAgentId !== null) {
        agentIds.add(ch.plannerAgentId);
      }
      if (ch.defaultRoleId !== null) {
        agentIds.add(ch.defaultRoleId);
      }
      for (const agentId of agentIds) {
        for (const sessionId of buildChannelSessionIds(ch.id, agentId)) {
          await runs.disposeSession(sessionId);
        }
      }
    }
    if (opts.planId !== undefined && opts.planId !== null) {
      for (const st of ctx.store.repos.subtasks.listByPlan(opts.planId)) {
        await orchestrator.disposeSubtaskSession(st);
      }
    }
  };
  worktreeSnapshots.setOnBeforeArchiveWorktree(async (snapshot) => {
    if (!ctx.store.isOpen) {
      return;
    }
    if (
      snapshot.channelId !== null &&
      (runs.getActiveRunsForChannel(snapshot.channelId, { includeSubtasks: true }).length > 0 ||
        orchestrator.isChannelBusy(snapshot.channelId))
    ) {
      return;
    }
    await disposeIdleWorktreeSessions({
      channelId: snapshot.channelId,
      planId: snapshot.planId,
      targetPath: snapshot.worktreePath,
    });
  });
  const taskTriageRouter = new TaskTriageRouter({
    ...(l2Config !== undefined
      ? {
          l2Config: {
            endpointUrl: l2Config.endpointUrl,
            model: l2Config.model,
            ...(l2Config.apiKey !== undefined ? { apiKey: l2Config.apiKey } : {}),
            ...(l2Config.timeoutMs !== undefined ? { timeoutMs: l2Config.timeoutMs } : {}),
          },
        }
      : {}),
  });
  const routingGroups = new RoutingGroupService({
    routingGroupsRepo: ctx.store.repos.routingGroups,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterService: roster,
    triageRouter: taskTriageRouter,
    eventBus: ctx.eventBus,
    getDoctorReport: () => doctor.getCachedReport(),
    getDriversModels: (workspacePath) =>
      modelProbe
        .getModels({
          refresh: false,
          ...(workspacePath !== undefined ? { workspacePath } : {}),
        })
        .catch(() => null),
    getRateLimitedRoleIds: () => orchestrator.getRateLimitedRoleIds(),
    ...(l2Config !== undefined
      ? {
          l2Config: {
            endpointUrl: l2Config.endpointUrl,
            model: l2Config.model,
            ...(l2Config.apiKey !== undefined ? { apiKey: l2Config.apiKey } : {}),
            ...(l2Config.timeoutMs !== undefined ? { timeoutMs: l2Config.timeoutMs } : {}),
          },
        }
      : {}),
    ...(userHomeDir !== undefined ? { userHomeDir } : {}),
    env: driverEnv,
  });
  const plans = new PlanService({
    store: ctx.store,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    subtaskRunsRepo: ctx.store.repos.subtaskRuns,
    eventBus: ctx.eventBus,
    worktreeManager,
    worktreeSnapshotService: worktreeSnapshots,
    orchestrator,
    routingGroups,
    triageRouter: taskTriageRouter,
    getDoctorReport: () => doctor.getCachedReport(),
    getDriversModels: (workspacePath) =>
      modelProbe
        .getModels({
          refresh: false,
          ...(workspacePath !== undefined ? { workspacePath } : {}),
        })
        .catch(() => null),
  });
  const diffRevert = new DiffRevertService({
    statePaths: ctx.paths,
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    turnSnapshotsRepo: ctx.store.repos.turnSnapshots,
    worktreeSnapshotsRepo: ctx.store.repos.worktreeSnapshots,
    diffMarksRepo: ctx.store.repos.diffMarks,
    worktreeManager,
    turnSnapshotService: turnSnapshots,
    folderSnapshotService: folderSnapshots,
    worktreeSnapshotService: worktreeSnapshots,
    planDelivery: plans,
    isRunActiveForWorkspace: (workspaceId) => runs.isRunActiveForWorkspace(workspaceId),
    eventBus: ctx.eventBus,
    isStoreOpen: () => ctx.store.isOpen,
  });
  const workspaceFiles = new WorkspaceFileService({
    statePaths: ctx.paths,
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    subtaskRunsRepo: ctx.store.repos.subtaskRuns,
    worktreeSnapshotsRepo: ctx.store.repos.worktreeSnapshots,
    worktreeManager,
    diffRevert,
    getActiveReferencedPaths: (input) => runs.getActiveReferencedPaths(input),
    ...(ctx.userHomeDir !== undefined ? { userHomeDir: ctx.userHomeDir } : {}),
  });
  const getLastTurnChangedFiles = async ({
    workspaceId,
    channelId,
    runId,
    roleCode,
  }: {
    readonly workspaceId: string;
    readonly channelId: string;
    readonly runId: string;
    readonly roleCode: string | null;
  }): Promise<readonly MessageChangedFileRef[]> => {
    const diff = await diffRevert.getScopedDiff(workspaceId, {
      scope: 'last_turn',
      channelId,
      ...(runId ? { runId } : {}),
      statOnly: true,
    });
    return diff.files.map(
      (f): MessageChangedFileRef => ({
        path: f.filePath,
        status:
          f.status === 'renamed'
            ? 'modified'
            : f.status === 'untracked'
              ? 'added'
              : f.status,
        added: f.additions,
        removed: f.deletions,
        ...(roleCode ? { roleCode } : {}),
      }),
    );
  };
  orchestrator.setGetLastTurnChangedFiles(getLastTurnChangedFiles);
  const unsubscribeWorktreeCleaned = ctx.eventBus.addListener((envelope) => {
    if (!ctx.store.isOpen || envelope.event_type !== 'worktree.cleaned') {
      return;
    }
    const payload = envelope.payload as {
      readonly subtaskId?: string | null;
      readonly worktreePath?: string | null;
    } | null;
    if (!payload || !payload.subtaskId || !payload.worktreePath || !envelope.workspace_id) {
      return;
    }
    try {
      const existing = ctx.store.repos.worktreeSnapshots.findByWorktreePath(
        path.resolve(payload.worktreePath),
      );
      if (existing !== null && existing.state === 'active') {
        const subtask = ctx.store.repos.subtasks.findById(payload.subtaskId);
        const nextState = subtask?.status === 'merged' ? 'merged' : 'abandoned';
        worktreeSnapshots.markWorktreeStateByPath(
          envelope.workspace_id,
          payload.worktreePath,
          nextState,
        );
      }
    } catch {
      // Best-effort snapshot reconciliation.
    }
  });
  const plannerToolHandlers = createPlannerMcpToolHandlers({
    store: ctx.store,
    workspacesRepo: ctx.store.repos.workspaces,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    subtaskRunsRepo: ctx.store.repos.subtaskRuns,
    eventBus: ctx.eventBus,
    worktreeManager,
    orchestrator,
    doctorService: doctor,
    onPlanProposed: (planId) => plans.handlePlanProposed(planId),
  });
  mcpServer.setPlannerToolHandlers(plannerToolHandlers);

  const envelopeRunner = new DeltaEnvelopeRunner({
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    messagesRepo: ctx.store.repos.messages,
    driverRunService: runs,
    statePaths: ctx.paths,
    channelAttachments,
    isStoreOpen: () => ctx.store.isOpen,
    getLastTurnChangedFiles,
  });
  const l1EnvConfig = resolveL1ConfigFromEnv(env);
  const groupRouter = new GroupRouter({
    driverRunService: runs,
    doctorService: doctor,
    statePaths: ctx.paths,
    ...(l2Config !== undefined ? { l2Config } : {}),
    ...(l1EnvConfig.l1Model !== undefined ? { l1Model: l1EnvConfig.l1Model } : {}),
    ...(l1EnvConfig.l1TimeoutMs !== undefined ? { l1TimeoutMs: l1EnvConfig.l1TimeoutMs } : {}),
  });
  const groups = new GroupService({
    withTransaction: ctx.store.withTransaction.bind(ctx.store),
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    channelMembersRepo: ctx.store.repos.channelMembers,
    messagesRepo: ctx.store.repos.messages,
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    skillsIndexRepo: ctx.store.repos.skillsIndex,
    eventBus: ctx.eventBus,
    driverRunService: runs,
    envelopeRunner,
    router: groupRouter,
    worktreeManager,
    worktreeSnapshotService: worktreeSnapshots,
    channelAttachments,
    onEnsureDirectChannelWorktree: (ch) => plans.ensureDirectChannelWorktreeForChannel(ch),
    isStoreOpen: () => ctx.store.isOpen,
    isPlannerCompatibleAdapter: (adapterId) => orchestrator.isPlannerCompatibleAdapter(adapterId),
    hasActiveRoutingGroup: (workspaceId) =>
      routingGroups.findPersistedActiveGroup(workspaceId) !== null,
    onPlannerMessage: (input) => plans.handlePlannerMessage(input),
    onBeforeDeletePlannerChannel: (channel) => plans.handleBeforeDeletePlannerChannel(channel),
    onBeforeDeleteChannel: (channel) => {
      channelQueue.clear(channel.id, channel.workspaceId);
    },
    onChannelTurnIdle: (channelId) => channelQueue.drainNextIfIdle(channelId),
    resolveAgentAvailability: (agent) =>
      resolveConfiguredAgentAvailability(doctor.getCachedReport(), agent),
  });
  channelQueue.configureHandlers({
    isChannelIdle: (channelId) =>
      !orchestrator.isChannelBusy(channelId) &&
      !groups.isChannelBusy(channelId) &&
      runs.getActiveRunsForChannel(channelId, { includeSubtasks: false }).length === 0,
    onDispatch: async (item) => {
      const ch = ctx.store.repos.channels.findById(item.channelId);
      if (ch === null) {
        throw new DaemonServiceError(
          404,
          'CHANNEL_NOT_FOUND',
          `Channel "${item.channelId}" not found while dispatching queued turn "${item.queueItemId}".`,
        );
      }
      const posted = await groups.postMessage(
        item.channelId,
        {
          content: item.content,
          ...(item.mentionedAgentIds !== undefined
            ? { mentionedAgentIds: [...item.mentionedAgentIds] }
            : {}),
          ...(item.mentionedSkillIds !== undefined
            ? { mentionedSkillIds: [...item.mentionedSkillIds] }
            : {}),
          ...(item.attachmentIds !== undefined
            ? { attachmentIds: [...item.attachmentIds] }
            : {}),
        },
        {
          ...(item.roleId !== undefined ? { roleId: item.roleId } : {}),
          ...(item.modelOverride !== undefined ? { modelOverride: item.modelOverride } : {}),
          ...(item.effortOverride !== undefined ? { effortOverride: item.effortOverride } : {}),
          immediate: true,
        },
      );
      channelQueue.recordDispatchedMessage(item.queueItemId, posted.message.id);
    },
  });
  // Pre-traffic run & queue recovery: reconcile interrupted process_runs / channel runs and
  // interrupted 'dispatching' rows idempotently before accepting HTTP/WS traffic.
  reconcileInterruptedChannelRunsOnStartup({
    store: ctx.store,
    eventBus: ctx.eventBus,
  });
  channelQueue.reconcileStartup({
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    eventBus: ctx.eventBus,
  });
  const workspaces = new WorkspaceService({
    statePaths: ctx.paths,
    workspacesRepo: ctx.store.repos.workspaces,
    eventBus: ctx.eventBus,
    executionPlansRepo: ctx.store.repos.executionPlans,
    subtasksRepo: ctx.store.repos.subtasks,
    worktreeManager,
    ...(ctx.silentGitInitRunner !== undefined
      ? { silentGitInitRunner: ctx.silentGitInitRunner }
      : {}),
    onFolderWorkspaceCreated: (workspace) => {
      if (!ctx.store.isOpen || workspace.kind !== 'folder' || workspace.repoPath === null) {
        return;
      }
      folderSnapshots.captureFolderSnapshot({
        workspaceId: workspace.id,
        targetDir: workspace.repoPath,
        isInitialBaseline: true,
        confirmedBaseline: true,
      });
    },
    onBeforeSilentGitInit: (workspace) => {
      if (runs.isRunActiveForWorkspace(workspace.id)) {
        throw new DaemonServiceError(
          409,
          'ACTIVE_RUN_IN_PROGRESS',
          `Workspace "${workspace.id}" has an active writable run in progress; wait for completion before initializing Git.`,
        );
      }
    },
    onAfterSilentGitInit: (workspace) => {
      if (!ctx.store.isOpen) {
        return;
      }
      const scopes = new Set<DiffScope>(['last_turn', 'all_plan', 'working_tree']);
      for (const agent of ctx.store.repos.rosterAgents.list()) {
        if (agent.monogram) {
          scopes.add(`role:${agent.monogram}` as DiffScope);
        }
      }
      const folderSnaps = ctx.store.repos.turnSnapshots
        .listByWorkspace(workspace.id)
        .filter((s) => s.kind === 'folder_snapshot');
      for (const snap of folderSnaps) {
        if (snap.roleCode !== null && snap.roleCode.trim().length > 0) {
          scopes.add(`role:${snap.roleCode.trim()}` as DiffScope);
        }
        ctx.store.repos.turnSnapshots.delete(snap.id);
        if (snap.backupDir !== null) {
          try {
            const resolved = path.resolve(snap.backupDir);
            assertPathContained(ctx.paths.folderSnapshotsDir, resolved);
            fs.rmSync(resolved, { recursive: true, force: true });
          } catch {
            // Best-effort backup directory removal.
          }
        }
      }
      for (const scope of scopes) {
        ctx.store.repos.diffMarks.clearScope(workspace.id, scope);
      }
    },
    onBeforeDeleteWorkspace: async (workspace) => {
      const channels = ctx.store.repos.channels.listByWorkspace(workspace.id);
      for (const ch of channels) {
        channelQueue.clear(ch.id, workspace.id);
        if (ch.type === 'group') {
          await groups.abortAndDisposeChannel(ch.id);
        } else {
          await orchestrator.abortPlannerChannel(ch.id, { includeSubtasks: true });
          await orchestrator.disposePlannerChannelSessions(ch.id);
          await worktreeManager
            .removeDirectChannelWorktree({ channelId: ch.id, workspace })
            .catch(() => {
              // Best-effort cleanup for direct channel worktree.
            });
        }
      }
      for (const plan of ctx.store.repos.executionPlans.listByWorkspace(workspace.id)) {
        for (const st of ctx.store.repos.subtasks.listByPlan(plan.id)) {
          await orchestrator.disposeSubtaskSession(st);
        }
      }
    },
  });

  let startupRebindPromise: Promise<unknown> = Promise.resolve();

  for (const route of createRunsRoutes({
    doctor,
    runs,
    mcpServer,
    quotaClient,
    getLatestSeqId: () => ctx.eventBus.getLatestSeqId(),
    getActivePlanRunsCount: () => orchestrator.getActiveRunSummary().activeTotalRuns,
    eventsLogRepo: ctx.store.repos.eventsLog,
    messagesRepo: ctx.store.repos.messages,
    processRunsRepo: ctx.store.repos.processRuns,
    secretSource: getSecrets,
    onDoctorReportReady: async () => {
      await startupRebindPromise;
    },
  })) {
    ctx.server.registerRoute(route);
  }
  for (const route of createM3Routes({
    workspaces,
    roster,
    skills,
    doctor,
    presets,
  })) {
    ctx.server.registerRoute(route);
  }
  const requirementCards = new RequirementCardService({
    requirementCardsRepo: ctx.store.repos.requirementCards,
    channelsRepo: ctx.store.repos.channels,
    channelMembersRepo: ctx.store.repos.channelMembers,
    messagesRepo: ctx.store.repos.messages,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    groups,
    driverRunService: runs,
    doctorService: doctor,
    ...(l1EnvConfig.extractionTimeoutMs !== undefined
      ? { extractionTimeoutMs: l1EnvConfig.extractionTimeoutMs }
      : {}),
    ...(l1EnvConfig.l1Model !== undefined
      ? { extractionModel: l1EnvConfig.l1Model }
      : {}),
    isStoreOpen: () => ctx.store.isOpen,
  });
  for (const route of createM4Routes({ groups, requirementCards, channelAttachments })) {
    ctx.server.registerRoute(route);
  }
  for (const route of createM5PlanRoutes({ plans })) {
    ctx.server.registerAuthenticatedRoute(route.method, route.path, route.handler);
  }
  for (const route of createV4RuntimeRoutes({
    modelProbe,
    driverRunService: runs,
    channelQueue,
    groups,
    dagOrchestrator: orchestrator,
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    eventBus: ctx.eventBus,
    isStoreOpen: () => ctx.store.isOpen,
  })) {
    ctx.server.registerRoute(route);
  }
  for (const route of createV4DiffRoutes({
    diffRevert,
    workspaces,
    worktreeSnapshots,
    onBeforeApplyCleanup: async (workspaceId, body) => {
      if (runs.isRunActiveForWorkspace(workspaceId)) {
        return;
      }
      const workspacePlans = ctx.store.repos.executionPlans.listByWorkspace(workspaceId);
      const channelPlans =
        body.channelId !== undefined
          ? workspacePlans.filter((p) => p.plannerChannelId === body.channelId)
          : [];
      const planId =
        body.planId ??
        channelPlans.find(
          (p) => p.status === 'ready_to_merge' || p.status === 'running' || p.status === 'awaiting_approval',
        )?.id ??
        channelPlans[0]?.id ??
        workspacePlans.find((p) => p.status === 'ready_to_merge')?.id ??
        null;
      let targetPath: string | null = null;
      if (body.channelId !== undefined) {
        const directSnapshot = ctx.store.repos.worktreeSnapshots
          .listByWorkspace(workspaceId, { state: 'active' })
          .find((s) => s.channelId === body.channelId);
        if (directSnapshot !== undefined) {
          targetPath = directSnapshot.worktreePath;
        } else {
          const wsWorktreesDir = path.join(ctx.paths.worktreesDir, workspaceId);
          const candidatePath = path.join(wsWorktreesDir, `direct_${body.channelId}`);
          assertPathContained(wsWorktreesDir, candidatePath);
          targetPath = candidatePath;
        }
      }
      await disposeIdleWorktreeSessions({
        workspaceId,
        channelId: body.channelId ?? null,
        planId,
        targetPath,
      });
    },
  })) {
    ctx.server.registerRoute(route);
  }
  for (const route of createV4FileRoutes({ workspaceFiles })) {
    ctx.server.registerRoute(route);
  }
  for (const route of createV4RoutingRoutes({ routingGroups })) {
    ctx.server.registerRoute(route);
  }

  const effectiveWebDistDir = ctx.webDistDir ?? ctx.server.webDistDir;
  registerStaticSpaRoutes(ctx.server, {
    env,
    ...(effectiveWebDistDir !== undefined ? { webDistDir: effectiveWebDistDir } : {}),
  });

  // Seed deterministic builtin skills and initial presets immediately (<10ms)
  // so cold-boot GET /api/roster-agents never blocks on slow CLI probes,
  // then rebind newly seeded presets once startup doctor scanning completes (0 boot events).
  const initialSeedPromise = (
    !disposed && ctx.store.isOpen ? presets.initializeOnStartup(null) : Promise.resolve(undefined)
  ).catch(() => {
    // Non-fatal on startup; POST /api/presets/init can initialize on demand.
    return undefined;
  });
  presets.trackStartupPromise(initialSeedPromise);

  const startupScanPromise = doctor.startStartupScan();
  startupRebindPromise = Promise.all([initialSeedPromise, startupScanPromise])
    .then(([seedResult, report]) => {
      if (disposed || !ctx.store.isOpen) {
        return;
      }
      return presets.rebindDisabledPresets(report, {
        targetAgentIds: seedResult?.createdAgentIds ?? [],
        emitEvents: false,
      });
    })
    .catch(() => {
      // Non-fatal on startup; POST /api/presets/init can initialize on demand.
    });

  let disposePromise: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (disposePromise !== null) {
      return disposePromise;
    }
    disposed = true;
    unsubscribeWorktreeCleaned();
    disposePromise = (async () => {
      taskTriageRouter.dispose();
      await Promise.allSettled([doctor.dispose(), modelProbe.dispose()]);
      channelQueue.pauseForShutdown();
      channelQueue.dispose();
      groups.abortAll();
      orchestrator.abortAll();
      // runs.disposeAll() aborts and finalizes every active run (including one-shot extraction
      // runs), whose finally block then disposes its session; calling requirementCards.abortAll()
      // here as well would issue a second concurrent handle.abort() on the same run.
      await runs.disposeAll();
      await Promise.allSettled([groups.whenIdle(), orchestrator.whenIdle(), presets.whenIdle()]);
      mcpServer.close();
      permissionBroker.disposeAll();
    })();
    return disposePromise;
  };

  return {
    registry,
    permissionBroker,
    mcpServer,
    mounter,
    doctor,
    modelProbe,
    quotaClient,
    runs,
    channelQueue,
    workspaces,
    roster,
    skills,
    presets,
    groups,
    worktreeManager,
    worktreeSnapshots,
    turnSnapshots,
    folderSnapshots,
    diffRevert,
    workspaceFiles,
    orchestrator,
    plans,
    routingGroups,
    taskTriageRouter,
    dispose,
  };
}

/**
 * Adapts `configureM5Server` to the `runDaemonServe({ configureServer })` contract: returns a
 * hook whose `{ dispose }` releases the bundle after `server.stop()` during shutdown.
 */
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

/**
 * Adapts `configureM5Server` to the `runDaemonServe({ configureServer })` contract: returns a
 * hook whose `{ dispose }` releases the bundle after `server.stop()` during shutdown.
 */
export function m5ConfigureServer(
  options: M5ConfigureServerOptions = {},
): (ctx: DaemonServeConfigureContext) => DaemonServeConfigureResult & { readonly bundle: M5RuntimeBundle } {
  return (ctx) => {
    const bundle = configureM5Server({
      ...ctx,
      env: options.env ?? process.env,
      baseUrlGetter: () => ctx.server.address?.baseUrl ?? '',
      ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
      ...(options.prCommandRunner !== undefined ? { prCommandRunner: options.prCommandRunner } : {}),
      ...(options.silentGitInitRunner !== undefined
        ? { silentGitInitRunner: options.silentGitInitRunner }
        : {}),
      ...(options.wakeupDebounceMs !== undefined ? { wakeupDebounceMs: options.wakeupDebounceMs } : {}),
      ...(options.globalMaxParallel !== undefined ? { globalMaxParallel: options.globalMaxParallel } : {}),
      ...(options.l2Config !== undefined ? { l2Config: options.l2Config } : {}),
      ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    });
    // M5 ⑦（07 §9）：移动端最小面——**默认不启**；AGENT_DELEGATE_MOBILE=1 才起独立 HTTPS listener。
    let mobile: RunningMobileServer | null = null;
    const env = options.env ?? process.env;
    return {
      onAfterStart: async () => {
        await bundle.channelQueue.startDrainAfterListen();
        if (env['AGENT_DELEGATE_MOBILE'] === '1') {
          mobile = await startMobileSurface({ bundle, env, daemonToken: ctx.daemonToken });
        }
      },
      prepareShutdown: () => bundle.channelQueue.pauseForShutdown(),
      dispose: async () => {
        if (mobile !== null) {
          const running = mobile;
          mobile = null;
          await running.close();
        }
        await bundle.dispose();
      },
      bundle,
    };
  };
}


/**
 * M5 ⑦：起移动端最小面（独立 HTTPS listener）。只在显式开启时调用。
 * 业务动作全部走**同一套 service**（权限解析 / 计划批准），不复制语义。
 */
async function startMobileSurface(input: {
  readonly bundle: M5RuntimeBundle;
  readonly env: NodeJS.ProcessEnv;
  readonly daemonToken: string;
}): Promise<RunningMobileServer> {
  const host = input.env['AGENT_DELEGATE_MOBILE_HOST']?.trim() || '0.0.0.0';
  const port = Number.parseInt(input.env['AGENT_DELEGATE_MOBILE_PORT'] ?? '', 10);
  const server = await startMobileServer({
    host,
    port: Number.isFinite(port) ? port : 0,
    daemonToken: input.daemonToken,
    services: {
      listPending: () => {
        const permissions = input.bundle.runs
          .listPermissions({ status: 'pending' })
          .map((r) => ({
            requestId: r.requestId,
            toolName: r.toolName,
            category: r.category,
            description: r.description,
            targetPaths: r.targetPaths ?? [],
            command: r.command ?? null,
            createdAt: r.createdAt,
          }));
        const plans = input.bundle.plans
          .listPlans()
          .filter((p) => p.status === 'awaiting_approval')
          .map((p) => ({
            planId: p.id,
            title: p.title,
            summary: p.summary,
            subtaskCount: input.bundle.plans.getPlan(p.id).subtasks.length,
            createdAt: p.createdAt,
          }));
        return { permissions, plans };
      },
      resolvePermission: (requestId, decision) => {
        const result = input.bundle.runs.resolvePermission(requestId, decision);
        if (result.status === 'not_found') {
          throw new Error('PERMISSION_NOT_FOUND');
        }
        if (result.status === 'already_resolved') {
          throw new Error('ALREADY_RESOLVED');
        }
      },
      approvePlan: async (planId) => {
        await input.bundle.plans.approvePlan(planId, {});
      },
    },
    onStarted: (info) => {
      // 配对码只在终端输出（不写日志文件 / 不进 API）。
      process.stderr.write(
        `[mobile] ${info.origin}\n[mobile] 配对码：${info.pairingCode}（5 分钟内有效，一次性）\n[mobile] 证书指纹 SHA-256：${info.fingerprintSha256}\n`,
      );
    },
  });
  return server;
}
