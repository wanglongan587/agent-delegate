import type { DaemonServeConfigureContext, DaemonServeConfigureResult } from './daemon-serve-runtime.js';
import { CodexQuotaClient, DoctorService } from '../doctor/index.js';
import { ClaudeCodeDriver } from '../drivers/claude-code/index.js';
import { CodexDriver } from '../drivers/codex/index.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import type { DriverProcessSpawnInfo } from '../drivers/_shared/driver-process-info.js';
import { processLiveSecrets } from '../drivers/_shared/live-secret-registry.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import { OpenCodeDriver } from '../drivers/opencode/index.js';
import { PiDriver } from '../drivers/pi/index.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { createM3Routes } from '../server/m3-routes.js';
import { createM4Routes } from '../server/m4-routes.js';
import { createM5Routes } from '../server/m5-routes.js';
import {
  DeltaEnvelopeRunner,
  GroupRouter,
  GroupService,
  RequirementExtractor,
} from '../group/index.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import {
  PresetInitializer,
  RosterService,
  SkillService,
  WorkspaceService,
} from '../services/index.js';

/**
 * Runtime objects constructed by `configureM5Server`. Exposed so callers/tests can inspect or
 * dispose the M5 bundle independently of the HTTP server lifecycle.
 */
export interface M5RuntimeBundle {
  readonly registry: DriverRegistry;
  readonly permissionBroker: PermissionBroker;
  readonly mcpServer: McpPermissionServer;
  readonly mounter: SandboxMounter;
  readonly doctor: DoctorService;
  readonly quotaClient: CodexQuotaClient;
  readonly runs: DriverRunService;
  readonly workspaces: WorkspaceService;
  readonly roster: RosterService;
  readonly skills: SkillService;
  readonly presets: PresetInitializer;
  readonly groups: GroupService;
  readonly requirementExtractor: RequirementExtractor;
  /** Aborts active runs, closes MCP sessions, expires pending permissions. Idempotent. */
  dispose(): Promise<void>;
}

export interface ConfigureM5ServerContext extends DaemonServeConfigureContext {
  /** Environment snapshot used for driver probes, binary overrides, and child env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Lazy base URL (the server binds AFTER configureServer runs). */
  readonly baseUrlGetter: () => string;
  /** Optional home directory override for deterministic auth-file discovery in tests. */
  readonly userHomeDir?: string;
}

/**
 * Wires the M5 bundle into a starting daemon: registers the four drivers, builds ONE permission
 * broker + ONE multi-session MCP server + ONE sandbox mounter (shared by all drivers), the doctor
 * service, and the run service; registers the M5 routes on the server BEFORE it starts; and kicks
 * off the fire-and-forget startup doctor scan.
 *
 * Heavy module (imports the four drivers) — deliberately NOT exported from `cli/index.ts`.
 */
export function configureM5Server(ctx: ConfigureM5ServerContext): M5RuntimeBundle {
  const env = ctx.env ?? process.env;
  const userHomeDir = ctx.userHomeDir;

  const permissionBroker = new PermissionBroker({ repository: ctx.store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken: ctx.daemonToken });
  const mounter = new SandboxMounter({
    statePaths: ctx.paths,
    daemonToken: ctx.daemonToken,
    ...(userHomeDir !== undefined ? { userHomeDir } : {}),
  });
  // Exact-value redaction for the unhandled-route-error stderr line (Wave 2 / B1). Evaluated at log
  // time, so only LIVE session MCP tokens and LIVE opencode serve passwords are listed. The daemon
  // token is always first. `DaemonServer` itself must not import `drivers/**`; this is the one
  // composition point where all three owners exist.
  ctx.server.setSecretSource(() => [
    ctx.daemonToken,
    ...mcpServer.listActiveSessionTokens(),
    ...processLiveSecrets.list(),
  ]);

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
      env,
      // The DriverRunService owns the session lifecycle across turns (keepCompletedSessions):
      // the driver must NOT revoke the MCP session after each turn, or allow_session grants die.
      keepMcpSessionAcrossTurns: true,
      onProcessSpawned,
      ...homeOpt,
    }),
  );
  registry.register(
    new CodexDriver({ supervisor: ctx.supervisor, mounter, broker: permissionBroker, env, onProcessSpawned, ...homeOpt }),
  );
  registry.register(
    new OpenCodeDriver({ supervisor: ctx.supervisor, mounter, broker: permissionBroker, env, onProcessSpawned, ...homeOpt }),
  );
  registry.register(new PiDriver({ supervisor: ctx.supervisor, mounter, broker: permissionBroker, env, onProcessSpawned, ...homeOpt }));

  const quotaClient = new CodexQuotaClient({ env, ...homeOpt });
  const doctor = new DoctorService({
    registry,
    quotaClient,
    stateDir: ctx.paths.stateDir,
    supervisorBackend: ctx.supervisor.detectBackend(),
    sqliteWal: ctx.store.sqliteWal,
    env,
    ...homeOpt,
  });
  const workspaces = new WorkspaceService({
    statePaths: ctx.paths,
    workspacesRepo: ctx.store.repos.workspaces,
    eventBus: ctx.eventBus,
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
    statePaths: ctx.paths,
    env,
    // Completed turns keep the session token + allow_session grants for follow-up turns with the
    // same sessionId; failed/aborted/timed_out turns always revoke. dispose() revokes everything.
    keepCompletedSessions: true,
    ...homeOpt,
  });
  runService = runs;

  const envelopeRunner = new DeltaEnvelopeRunner({
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    messagesRepo: ctx.store.repos.messages,
    driverRunService: runs,
    statePaths: ctx.paths,
    isStoreOpen: () => ctx.store.isOpen,
  });
  const groupRouter = new GroupRouter({
    driverRunService: runs,
    doctorService: doctor,
    statePaths: ctx.paths,
  });
  const requirementExtractor = new RequirementExtractor({
    store: ctx.store,
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    messagesRepo: ctx.store.repos.messages,
    requirementCardsRepo: ctx.store.repos.requirementCards,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    eventBus: ctx.eventBus,
    driverRunService: runs,
    doctorService: doctor,
  });
  const groups = new GroupService({
    withTransaction: ctx.store.withTransaction.bind(ctx.store),
    workspacesRepo: ctx.store.repos.workspaces,
    channelsRepo: ctx.store.repos.channels,
    channelMembersRepo: ctx.store.repos.channelMembers,
    messagesRepo: ctx.store.repos.messages,
    roomAgentSessionsRepo: ctx.store.repos.roomAgentSessions,
    rosterAgentsRepo: ctx.store.repos.rosterAgents,
    eventBus: ctx.eventBus,
    driverRunService: runs,
    envelopeRunner,
    router: groupRouter,
    isStoreOpen: () => ctx.store.isOpen,
  });

  for (const route of createM5Routes({ doctor, runs, mcpServer })) {
    ctx.server.registerRoute(route);
  }
  for (const route of createM3Routes({ workspaces, roster, skills, doctor, presets })) {
    ctx.server.registerRoute(route);
  }
  for (const route of createM4Routes({ groups, requirementExtractor })) {
    ctx.server.registerRoute(route);
  }

  // Fire-and-forget; never blocks `serve` and never spawns extra probes or emits boot events.
  let disposed = false;
  void doctor
    .startStartupScan()
    .then(
      (report) => (!disposed && ctx.store.isOpen ? presets.initializeOnStartup(report) : undefined),
      () => (!disposed && ctx.store.isOpen ? presets.initializeOnStartup(null) : undefined),
    )
    .catch(() => {
      // Non-fatal on startup; POST /api/presets/init can initialize on demand.
    });

  let disposePromise: Promise<void> | null = null;
  const dispose = (): Promise<void> => {
    if (disposePromise !== null) {
      return disposePromise;
    }
    disposed = true;
    disposePromise = (async () => {
      groups.abortAll();
      await runs.disposeAll();
      await groups.whenIdle();
      await presets.whenIdle();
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
    quotaClient,
    runs,
    workspaces,
    roster,
    skills,
    presets,
    groups,
    requirementExtractor,
    dispose,
  };
}

/**
 * Adapts `configureM5Server` to the `runDaemonServe({ configureServer })` contract: returns a
 * hook whose `{ dispose }` releases the bundle after `server.stop()` during shutdown.
 */
export function m5ConfigureServer(
  options: { readonly env?: NodeJS.ProcessEnv; readonly userHomeDir?: string } = {},
): (ctx: DaemonServeConfigureContext) => DaemonServeConfigureResult & { readonly bundle: M5RuntimeBundle } {
  return (ctx) => {
    const bundle = configureM5Server({
      ...ctx,
      env: options.env ?? process.env,
      baseUrlGetter: () => ctx.server.address?.baseUrl ?? '',
      ...(options.userHomeDir !== undefined ? { userHomeDir: options.userHomeDir } : {}),
    });
    return { dispose: () => bundle.dispose(), bundle };
  };
}
