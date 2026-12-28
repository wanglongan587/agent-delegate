import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
import { HARNESS_DIR } from '@agent-delegate/test-kit';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AdapterDoctorStatus,
  type AdapterId,
  ADAPTER_IDS,
  type DoctorReport,
  DoctorReportSchema,
  type GroupRoom,
  type Message,
  type RosterAgent,
  type Workspace,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { ClaudeCodeDriver } from '../../adapters/drivers/claude-code/claude-code-driver.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type { AgentDriver } from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../runs/index.js';
import { PresetInitializer } from '../workspaces/preset-initializer.js';
import { RosterService } from '../workspaces/roster-service.js';
import { SkillService } from '../../adapters/local-fs/skill-service.js';
import { ProcessSupervisor } from '../../adapters/supervisor/process-supervisor.js';
import { buildGroupSessionId } from '../../domain/room/room-turn-prompt.js';
import { DeltaEnvelopeRunner } from './delta-envelope.js';
import {
  buildL1RouterSessionId,
  resolveL1RouterModel,
} from '../../domain/room/openmaus-routing-policy.js';
import { GroupRouter } from './group-router.js';
import { GroupService } from './group-service.js';

const FAKE_CLAUDE_BIN = path.join(HARNESS_DIR, 'fake-claude');

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

interface ProcessRunRow {
  readonly id: string;
  readonly pid: number;
  readonly args: readonly string[];
}

function listSpawnedProcessRuns(store: SqliteStore): ProcessRunRow[] {
  const rows = store.queryAll<{ id: string; pid: number; command_json: string }>(
    'SELECT id, pid, command_json FROM process_runs ORDER BY rowid ASC',
  );
  return rows.map((r) => ({
    id: r.id,
    pid: r.pid,
    args: JSON.parse(r.command_json) as string[],
  }));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function makeRoom(id: string, overrides?: Partial<GroupRoom>): GroupRoom {
  const now = '2026-12-01T12:00:00.000Z';
  return {
    id,
    workspaceId: 'ws_p2',
    type: 'group',
    title: `Room ${id}`,
    pinned: false,
    isolationMode: 'local',
    defaultResponderMode: 'auto',
    defaultResponderMemberId: null,
    defaultRoleId: null,
    sessionAdapterOverride: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeAgent(
  id: string,
  displayName: string,
  model: string | null = 'claude-sonnet-4-5',
): RosterAgent {
  const now = '2026-12-01T12:00:00.000Z';
  return {
    id,
    displayName,
    avatar: null,
    monogram: null,
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: `${displayName} specialist`,
    adapterId: 'claude-code',
    model,
    reasoningEffort: null,
    personaPrompt: `You are ${displayName}.`,
    memoPath: null,
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    isBuiltinPreset: false,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  };
}

function makeStubDoctorDriver(
  adapterId: AdapterId,
  status: Partial<AdapterDoctorStatus> & { installed: boolean },
): AgentDriver {
  return {
    adapterId,
    capabilities: MOCK_CAPS,
    async probe() {
      return {
        adapterId,
        installed: status.installed,
        executablePath: status.installed ? `/usr/bin/${adapterId}` : null,
        version: status.installed ? (status.version ?? '1.0.0') : null,
        authStatus: status.authStatus ?? (status.installed ? 'authenticated' : 'unknown'),
        availableModels: status.availableModels ?? [],
        capabilities: MOCK_CAPS,
        ...(status.error !== undefined
          ? { error: status.error }
          : !status.installed
            ? { error: `${adapterId}: ENOENT` }
            : {}),
      };
    },
    startTurn() {
      throw new Error('stub driver startTurn unused');
    },
    async resolvePermission() {},
    async disposeSession() {},
  };
}

describe(
  'Phase 2: GroupRoom Warm L1 Router, Director Wakeup, Extraction Mode, Thinking & Doctor/Presets',
  { timeout: 60_000 },
  () => {
    it('reuses a single warm L1 OS process across turns per room with fast model, isolates rooms, recycles after maxWarmL1Turns, and reaps on disposeRoom', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p2-l1-warm-'));
      const { paths, daemonToken } = initializeStateRoot(tmp);
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
      });
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '',
        HOME: tmp,
        AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
      };

      const registry = new DriverRegistry();
      registry.register(
        new ClaudeCodeDriver({
          supervisor,
          mounter,
          mcpServer,
          broker,
          userHomeDir: tmp,
          env: baseEnv,
          keepMcpSessionAcrossTurns: true,
          persistentSessionPool: true,
        }),
      );

      const driverRunService = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus,
        getBaseUrl: () => 'http://127.0.0.1:45299',
        daemonToken,
        statePaths: paths,
        userHomeDir: tmp,
        env: baseEnv,
        keepCompletedSessions: true,
      });

      const doctorRegistry = new DriverRegistry();
      doctorRegistry.register(
        makeStubDoctorDriver('claude-code', {
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5', 'claude-haiku-4-5'],
        }),
      );
      const doctorService = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry: doctorRegistry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
      });
      await doctorService.scan();

      try {
        // Verify fast model selection prefers haiku over member's heavy sonnet model
        const fastClaudeModel = resolveL1RouterModel({
          adapterId: 'claude-code',
          doctorReport: doctorService.getCachedReport(),
          memberFallbackModel: 'claude-sonnet-4-5',
        });
        assert.equal(fastClaudeModel, 'claude-haiku-4-5');

        // Lazy on boot: 0 spawns upon construction
        const router = new GroupRouter({
          localFs: nodeLocalFs,
          driverRunService,
          doctorService,
          statePaths: paths,
          maxWarmL1Turns: 3,
        });
        assert.equal(
          listSpawnedProcessRuns(store).length,
          0,
          'GroupRouter must not spawn at construction',
        );
        assert.notEqual(
          buildL1RouterSessionId('room_alpha', 'claude-code'),
          buildL1RouterSessionId('room_beta', 'claude-code'),
        );

        // Warmup room_alpha -> spawns 1 warm Claude process with fast haiku model
        const warmed = await router.warmupRoom('room_alpha');
        assert.equal(warmed, true);
        const spawnsAfterWarmup = listSpawnedProcessRuns(store);
        assert.equal(spawnsAfterWarmup.length, 1);
        const alphaPid = spawnsAfterWarmup[0]!.pid;
        assert.ok(
          alphaPid > 0 && isPidAlive(alphaPid),
          'warm L1 process must remain alive after warmup',
        );
        const alphaArgs = spawnsAfterWarmup[0]!.args;
        const modelFlagIdx = alphaArgs.indexOf('--model');
        assert.ok(modelFlagIdx >= 0, `expected --model flag in args: ${JSON.stringify(alphaArgs)}`);
        assert.equal(alphaArgs[modelFlagIdx + 1], 'claude-haiku-4-5');

        const agA = makeAgent('ag_a', 'Alice', 'claude-sonnet-4-5');
        const agB = makeAgent('ag_b', 'Bob', 'claude-sonnet-4-5');
        const msg1: Message = {
          id: 1,
          channelId: 'room_alpha',
          senderType: 'user',
          senderAgentId: null,
          content: '[scenario:group-route] Discuss caching strategy',
          metadata: {},
          createdAt: '2026-12-01T12:00:01.000Z',
        };

        // Turn 1 & Turn 2 on room_alpha must reuse the EXACT SAME warm OS PID (zero new spawns!)
        const r1 = await router.route({
          room: makeRoom('room_alpha'),
          enabledMembers: [agA, agB],
          recentMessages: [msg1],
          latestMessage: msg1,
        });
        assert.equal(r1.tier, 'L1');
        assert.equal(r1.adapterId, 'claude-code');
        assert.equal(typeof r1.latencyMs, 'number');
        assert.equal(
          listSpawnedProcessRuns(store).length,
          1,
          'Turn 1 must reuse warmed L1 process',
        );

        const r2 = await router.route({
          room: makeRoom('room_alpha'),
          enabledMembers: [agA, agB],
          recentMessages: [msg1],
          latestMessage: msg1,
        });
        assert.equal(r2.tier, 'L1');
        assert.equal(
          listSpawnedProcessRuns(store).length,
          1,
          'Turn 2 must reuse the same warm L1 process',
        );

        // Room isolation: routing room_beta spawns its own isolated warm L1 process
        const betaMsg: Message = { ...msg1, id: 2, channelId: 'room_beta' };
        const rBeta = await router.route({
          room: makeRoom('room_beta'),
          enabledMembers: [agA, agB],
          recentMessages: [betaMsg],
          latestMessage: betaMsg,
        });
        assert.equal(rBeta.tier, 'L1');
        const spawnsAfterBeta = listSpawnedProcessRuns(store);
        assert.equal(spawnsAfterBeta.length, 2, 'room_beta must use an isolated warm L1 process');
        const betaPid = spawnsAfterBeta[1]!.pid;
        assert.notEqual(betaPid, alphaPid);

        // Sliding window recycle: room_alpha reached maxWarmL1Turns=3 (warmup + r1 + r2) -> next turn recycles cleanly
        const r3 = await router.route({
          room: makeRoom('room_alpha'),
          enabledMembers: [agA, agB],
          recentMessages: [msg1],
          latestMessage: msg1,
        });
        assert.equal(r3.tier, 'L1');
        const spawnsAfterRecycle = listSpawnedProcessRuns(store);
        assert.equal(
          spawnsAfterRecycle.length,
          3,
          'room_alpha should recycle warm process after maxWarmL1Turns',
        );
        const recycledAlphaPid = spawnsAfterRecycle[2]!.pid;
        assert.notEqual(recycledAlphaPid, alphaPid);

        // disposeRoom immediately reaps each room's warm L1 process
        await router.disposeRoom('room_alpha');
        await router.disposeRoom('room_beta');
        await waitUntil(() => !isPidAlive(recycledAlphaPid) && !isPidAlive(betaPid), 5_000);
        assert.equal(isPidAlive(recycledAlphaPid), false);
        assert.equal(isPidAlive(betaPid), false);
        assert.equal(
          store.repos.eventsLog.listAfterSeq(0).length,
          0,
          'L1 routing must never pollute events_log',
        );

        router.abortAll();
        await router.whenIdle();
      } finally {
        await driverRunService.disposeAll();
        await supervisor.shutdownAll();
        mcpServer.close();
        await eventBus.close();
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('wakes safety-valve-paused GroupRoom on director triggerTurnLoop, persists thinking metadata, and reports extractionMode', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p2-group-ux-'));
      const { paths, daemonToken } = initializeStateRoot(tmp);
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });
      const supervisor = new ProcessSupervisor({
        statePaths: paths,
        processRunsRepo: store.repos.processRuns,
        eventsRepo: store.repos.eventsLog,
        env: { ...process.env, AGENT_DELEGATE_SUPERVISOR_BACKEND: 'process_group' },
      });
      const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
      const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
      const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: tmp });

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env['PATH'] ?? '',
        HOME: tmp,
        AGENT_DELEGATE_CLAUDE_BIN: FAKE_CLAUDE_BIN,
      };

      const registry = new DriverRegistry();
      registry.register(
        new ClaudeCodeDriver({
          supervisor,
          mounter,
          mcpServer,
          broker,
          userHomeDir: tmp,
          env: baseEnv,
          keepMcpSessionAcrossTurns: true,
          persistentSessionPool: true,
        }),
      );

      const driverRunService = new DriverRunService({
        localFs: nodeLocalFs,
        registry,
        mounter,
        permissionBroker: broker,
        mcpServer,
        eventBus,
        getBaseUrl: () => 'http://127.0.0.1:45298',
        daemonToken,
        workspacesRepo: store.repos.workspaces,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        statePaths: paths,
        userHomeDir: tmp,
        env: baseEnv,
        keepCompletedSessions: true,
      });

      const doctorRegistry = new DriverRegistry();
      doctorRegistry.register(
        makeStubDoctorDriver('claude-code', {
          installed: true,
          authStatus: 'authenticated',
          availableModels: ['claude-haiku-4-5'],
        }),
      );
      const doctorService = new DoctorService({
        probeRunner: defaultCommandProbeRunner,
        registry: doctorRegistry,
        quotaClient: new CodexQuotaClient({ env: {} }),
        stateDir: tmp,
        supervisorBackend: 'process_group',
        sqliteWal: true,
      });
      await doctorService.scan();

      const envelopeRunner = new DeltaEnvelopeRunner({
        localFs: nodeLocalFs,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        messagesRepo: store.repos.messages,
        driverRunService,
        statePaths: paths,
        isStoreOpen: () => store.isOpen,
      });
      const router = new GroupRouter({
        localFs: nodeLocalFs,
        driverRunService,
        doctorService,
        statePaths: paths,
      });
      const groupService = new GroupService({
        withTransaction: store.withTransaction.bind(store),
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        channelMembersRepo: store.repos.channelMembers,
        messagesRepo: store.repos.messages,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        eventBus,
        driverRunService,
        envelopeRunner,
        router,
        isStoreOpen: () => store.isOpen,
      });

      try {
        const ws: Workspace = store.repos.workspaces.create({ id: 'ws_ux', name: 'UX Space' });
        const alice = store.repos.rosterAgents.create({
          id: 'ag_alice',
          displayName: 'Alice',
          adapterId: 'claude-code',
        });
        const bob = store.repos.rosterAgents.create({
          id: 'ag_bob',
          displayName: 'Bob',
          adapterId: 'claude-code',
        });

        const room = groupService.createChannel(ws.id, {
          type: 'group',
          title: 'Design Sync',
          members: [
            { rosterAgentId: alice.id, roleInRoom: 'Architect' },
            { rosterAgentId: bob.id, roleInRoom: 'Reviewer' },
          ],
        }) as GroupRoom;

        // Turn 1 via @Alice persists thinking_delta text in metadata.thinking
        await groupService.postMessage(room.id, {
          content: '@Alice please review the caching plan.',
        });
        await groupService.whenIdle();

        // Verify Alice's message persisted thinking_delta text in metadata.thinking
        const msgsAfterTurn1 = store.repos.messages.listByChannel(room.id);
        const aliceReply = msgsAfterTurn1.find(
          (m) => m.senderType === 'agent' && m.senderAgentId === alice.id,
        );
        assert.ok(aliceReply !== undefined, 'Alice must have replied');
        assert.equal(typeof aliceReply.metadata.thinking, 'string');
        assert.ok(
          aliceReply.metadata.thinking!.length > 0,
          'Agent thinking_delta must be persisted in metadata.thinking',
        );

        // Second message routes cleanly via OpenMaus
        await groupService.postMessage(room.id, {
          content: '@Bob New constraint: budget cut by 50%, please review.',
        });
        await waitUntil(() => {
          const msgs = store.repos.messages.listByChannel(room.id);
          return msgs.filter((m) => m.senderType === 'agent').length >= 2;
        });
        await groupService.whenIdle();

        const events = eventBus.listEventsAfter(0).events;
        const routingEvents = events.filter((e) => e.event_type === 'group.routing_decision');
        assert.ok(routingEvents.length >= 2);
        for (const re of routingEvents) {
          const payload = re.payload as Record<string, unknown>;
          assert.equal(typeof payload['latencyMs'], 'number');
        }

        groupService.abortAll();
        await groupService.whenIdle();
      } finally {
        await driverRunService.disposeAll();
        await supervisor.shutdownAll();
        mcpServer.close();
        await eventBus.close();
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('reports Doctor ok=true with 1/4 healthy adapter, rebinds disabled builtin presets preserving user edits, and notifies live WS subscribers on startup seeding', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p2-doctor-presets-'));
      const { paths } = initializeStateRoot(tmp);
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({
        eventsLog: store.repos.eventsLog,
        isStoreOpen: () => store.isOpen,
      });

      try {
        // 1 of 4 adapters installed -> Doctor ok=true, readyAdapterCount=1, totalAdapterCount=4
        const oneReadyRegistry = new DriverRegistry();
        oneReadyRegistry.register(
          makeStubDoctorDriver('claude-code', {
            installed: true,
            authStatus: 'authenticated',
            availableModels: ['claude-sonnet-4-5'],
          }),
        );
        for (const id of ADAPTER_IDS) {
          if (id !== 'claude-code') {
            oneReadyRegistry.register(makeStubDoctorDriver(id, { installed: false }));
          }
        }
        const doctor = new DoctorService({
          probeRunner: defaultCommandProbeRunner,
          registry: oneReadyRegistry,
          quotaClient: new CodexQuotaClient({ env: {} }),
          stateDir: tmp,
          supervisorBackend: 'process_group',
          sqliteWal: true,
        });
        const oneReadyReport: DoctorReport = await doctor.scan();
        DoctorReportSchema.parse(oneReadyReport);
        assert.equal(oneReadyReport.ok, true);
        assert.equal(oneReadyReport.readyAdapterCount, 1);
        assert.equal(oneReadyReport.totalAdapterCount, 5);

        const skillService = new SkillService({
          statePaths: paths,
          skillsRepo: store.repos.skillsIndex,
          rosterRepo: store.repos.rosterAgents,
          withTransaction: store.withTransaction.bind(store),
          eventBus,
          userHomeDir: tmp,
        });
        const rosterService = new RosterService({
          localFs: nodeLocalFs,
          memoryFiles: memoryFilesAdapter,
          statePaths: paths,
          rosterRepo: store.repos.rosterAgents,
          skillsRepo: store.repos.skillsIndex,
          eventBus,
        });
        const presets = new PresetInitializer({
          localFs: nodeLocalFs,
          statePaths: paths,
          skillsRepo: store.repos.skillsIndex,
          rosterRepo: store.repos.rosterAgents,
          skillService,
          rosterService,
          eventBus,
          isStoreOpen: () => store.isOpen,
        });

        // Cold startup with 0 adapters -> seeds disabled builtin presets, 0 events_log rows (0 WS subscribers)
        const zeroReport: DoctorReport = {
          ...oneReadyReport,
          ok: false,
          readyAdapterCount: 0,
          adapters: oneReadyReport.adapters.map((a) => ({
            ...a,
            installed: false,
            executablePath: null,
            version: null,
            authStatus: 'unknown',
            availableModels: [],
            error: `${a.adapterId}: ENOENT`,
          })),
        };
        const bootRes = await presets.initializeOnStartup(zeroReport);
        assert.equal(bootRes.initialized, true);
        assert.equal(bootRes.createdAgentIds.length, 7);
        assert.equal(
          bootRes.agents.every((a) => a.enabled === false),
          true,
        );
        assert.equal(
          eventBus.getLatestSeqId(),
          0,
          'Cold boot without live WS subscribers must write 0 events',
        );

        // User customizes a disabled builtin preset displayName
        rosterService.updateAgent(
          'preset_main_planner',
          { displayName: 'My Custom Planner' },
          { emitEvents: false },
        );

        // Without rebindDisabledPresets -> disabled presets remain untouched
        const noRebind = await presets.initialize(oneReadyReport, {
          emitEvents: false,
          rebindDisabledPresets: false,
        });
        assert.deepEqual(noRebind.updatedAgentIds, []);
        assert.equal(rosterService.getAgent('preset_main_planner').enabled, false);

        // With rebindDisabledPresets: true -> rebinds disabled builtin presets to claude-code and enables them while preserving user edits!
        const rebound = await presets.initialize(oneReadyReport, {
          emitEvents: true,
          rebindDisabledPresets: true,
        });
        assert.equal(rebound.initialized, true);
        assert.equal(rebound.updatedAgentIds.length, 7);
        const plannerAfter = rosterService.getAgent('preset_main_planner');
        assert.equal(plannerAfter.enabled, true);
        assert.equal(plannerAfter.adapterId, 'claude-code');
        assert.equal(plannerAfter.model, 'claude-sonnet-4-5');
        assert.equal(
          plannerAfter.displayName,
          'My Custom Planner',
          'User custom displayName must be preserved',
        );

        // Verify trackStartupPromise + waitForStartup coordinates concurrent cold-boot readers
        // with ZERO events_log pollution even while a live WS subscriber is connected!
        const tmpLive = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-p2-live-presets-'));
        const { paths: livePaths } = initializeStateRoot(tmpLive);
        const liveStore = new SqliteStore({ dbPath: ':memory:' });
        const liveBus = new EventBus({
          eventsLog: liveStore.repos.eventsLog,
          isStoreOpen: () => liveStore.isOpen,
        });
        try {
          const sub = liveBus.attachSubscriber({
            readyState: 1,
            bufferedAmount: 0,
            send() {},
            close() {},
          });
          const liveSkills = new SkillService({
            statePaths: livePaths,
            skillsRepo: liveStore.repos.skillsIndex,
            rosterRepo: liveStore.repos.rosterAgents,
            withTransaction: liveStore.withTransaction.bind(liveStore),
            eventBus: liveBus,
            userHomeDir: tmpLive,
          });
          const liveRoster = new RosterService({
            localFs: nodeLocalFs,
            memoryFiles: memoryFilesAdapter,
            statePaths: livePaths,
            rosterRepo: liveStore.repos.rosterAgents,
            skillsRepo: liveStore.repos.skillsIndex,
            eventBus: liveBus,
          });
          const livePresets = new PresetInitializer({
            localFs: nodeLocalFs,
            statePaths: livePaths,
            skillsRepo: liveStore.repos.skillsIndex,
            rosterRepo: liveStore.repos.rosterAgents,
            skillService: liveSkills,
            rosterService: liveRoster,
            eventBus: liveBus,
            isStoreOpen: () => liveStore.isOpen,
          });
          const delayedStartup = new Promise<void>((resolve) => {
            setTimeout(() => {
              void livePresets.initializeOnStartup(oneReadyReport).then(() => resolve());
            }, 40);
          });
          livePresets.trackStartupPromise(delayedStartup);
          assert.equal(liveRoster.listAgents().length, 0);
          await livePresets.waitForStartup(2000);
          assert.equal(
            liveRoster.listAgents().length,
            7,
            'waitForStartup must resolve after startup presets are seeded',
          );
          assert.equal(
            liveBus.getLatestSeqId(),
            0,
            'Startup seeding must emit 0 events_log rows even with connected WS clients',
          );
          sub.detach();
        } finally {
          await liveBus.close();
          liveStore.close();
          fs.rmSync(tmpLive, { recursive: true, force: true });
        }
      } finally {
        await eventBus.close();
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('DeltaEnvelopeRunner honors room sessionAdapterOverride and does not leak prior agent model across adapters', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-delta-cross-model-'));
      const { paths } = initializeStateRoot(tmp);
      const store = new SqliteStore({ dbPath: ':memory:' });
      try {
        const ws = store.repos.workspaces.create({
          id: 'ws_cross',
          name: 'Cross Engine WS',
          kind: 'virtual',
          repoPath: null,
        });
        const claudeAgent = store.repos.rosterAgents.create({
          id: 'ag_claude_cross',
          displayName: 'Main Planner',
          adapterId: 'claude-code',
          model: 'MiniMax-M4',
          reasoningEffort: 'medium',
          enabled: true,
        });
        const room = store.repos.channels.create({
          id: 'ch_cross_room',
          workspaceId: ws.id,
          type: 'group',
          title: 'Cross Room',
          sessionAdapterOverride: 'codex',
          sessionModelOverride: 'gpt-6.3-astra',
          sessionEffortOverride: 'high',
        });
        store.repos.messages.create({
          channelId: room.id,
          senderType: 'user',
          content: 'Please weigh in.',
        });

        const capturedRequests: Array<{ adapterId?: string; model?: string; effort?: string }> = [];
        const stubRunService = {
          create: async (req: { adapterId?: string; model?: string; effort?: string }) => {
            capturedRequests.push({
              adapterId: req.adapterId,
              model: req.model,
              effort: req.effort,
            });
            return { runId: `run_cross_${capturedRequests.length}` };
          },
          waitForRun: async () => ({
            runId: `run_cross_${capturedRequests.length}`,
            sessionId: 'sess_cross_1',
            adapterId: 'codex' as const,
            status: 'completed' as const,
            text: 'Acknowledged.',
            events: [],
            nativeSessionId: null,
            inspectedFiles: [],
            toolCalls: [],
            thinking: '',
            timeline: [],
            usage: null,
            error: null,
            failureReason: null,
            durationMs: 5,
          }),
          abort: async () => {},
        } as unknown as DriverRunService;

        const runner = new DeltaEnvelopeRunner({
          localFs: nodeLocalFs,
          statePaths: paths,
          messagesRepo: store.repos.messages,
          roomAgentSessionsRepo: store.repos.roomAgentSessions,
          driverRunService: stubRunService,
        });

        await runner.runTurn({
          room: room as GroupRoom,
          workspace: ws as Workspace,
          agent: claudeAgent as RosterAgent,
          roleInRoom: 'member',
          participants: [{ agent: claudeAgent as RosterAgent, roleInRoom: 'member' }],
          agentNamesById: new Map([[claudeAgent.id, claudeAgent.displayName]]),
        });

        assert.equal(capturedRequests.length, 1);
        assert.equal(capturedRequests[0]?.adapterId, 'codex');
        assert.equal(capturedRequests[0]?.model, 'gpt-6.3-astra');
        assert.equal(capturedRequests[0]?.effort, 'high');

        // Also verify that when sessionAdapterOverride is set with null sessionModelOverride,
        // the claude-code agent's model ("MiniMax-M4") is NOT leaked into codex.
        const roomNoModelOverride = {
          ...room,
          sessionModelOverride: null,
          sessionEffortOverride: null,
        } as GroupRoom;
        store.repos.messages.create({
          channelId: room.id,
          senderType: 'user',
          content: 'Second turn.',
        });
        await runner.runTurn({
          room: roomNoModelOverride,
          workspace: ws as Workspace,
          agent: claudeAgent as RosterAgent,
          roleInRoom: 'member',
          participants: [{ agent: claudeAgent as RosterAgent, roleInRoom: 'member' }],
          agentNamesById: new Map([[claudeAgent.id, claudeAgent.displayName]]),
        });

        assert.equal(capturedRequests.length, 2);
        assert.equal(capturedRequests[1]?.adapterId, 'codex');
        assert.equal(capturedRequests[1]?.model, undefined);
        assert.equal(capturedRequests[1]?.effort, undefined);
      } finally {
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('mid-room sessionAdapterOverride switch clears prior native CLI session, feeds full transcript on Attempt 1, and publishes effectiveAdapterId', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-group-midswitch-'));
      const { paths } = initializeStateRoot(tmp);
      const store = new SqliteStore({ dbPath: ':memory:' });
      const eventBus = new EventBus({ eventsLog: store.repos.eventsLog });
      try {
        const ws = store.repos.workspaces.create({
          id: 'ws_midswitch',
          name: 'Midswitch WS',
          kind: 'virtual',
          repoPath: null,
        });
        const agent = store.repos.rosterAgents.create({
          id: 'ag_midswitch',
          displayName: 'Lead',
          adapterId: 'claude-code',
          model: 'MiniMax-M4',
          reasoningEffort: 'medium',
          enabled: true,
        });

        const capturedRuns: Array<{
          sessionId: string;
          adapterId?: string;
          resumeNativeSessionId?: string;
          prompt: string;
        }> = [];
        const disposedSessions: string[] = [];

        const stubRunService = {
          create: async (req: {
            sessionId: string;
            adapterId?: string;
            resumeNativeSessionId?: string;
            prompt: string;
          }) => {
            capturedRuns.push({
              sessionId: req.sessionId,
              adapterId: req.adapterId,
              resumeNativeSessionId: req.resumeNativeSessionId,
              prompt: req.prompt,
            });
            return { runId: `run_mid_${capturedRuns.length}` };
          },
          waitForRun: async (runId: string) => {
            const idx = capturedRuns.length;
            const req = capturedRuns[idx - 1]!;
            return {
              runId,
              sessionId: req.sessionId,
              adapterId: (req.adapterId ?? 'claude-code') as AdapterId,
              status: 'completed' as const,
              text: idx === 1 ? 'Remembered ALPHA-77.' : 'The codeword is ALPHA-77.',
              events: [],
              nativeSessionId: idx === 1 ? 'claude-native-uuid-1' : 'opencode-native-ses-2',
              inspectedFiles: [],
              toolCalls: [],
              thinking: '',
              timeline: [],
              usage: null,
              error: null,
              failureReason: null,
              durationMs: 5,
            };
          },
          abort: async () => {},
          disposeSession: async (sessionId: string) => {
            disposedSessions.push(sessionId);
          },
        } as unknown as DriverRunService;

        const runner = new DeltaEnvelopeRunner({
          localFs: nodeLocalFs,
          statePaths: paths,
          messagesRepo: store.repos.messages,
          roomAgentSessionsRepo: store.repos.roomAgentSessions,
          driverRunService: stubRunService,
        });
        const router = {
          route: async () => ({
            selectedAgentId: agent.id,
            source: 'lead_fallback' as const,
            reasonCode: 'lead_fallback' as const,
            reason: 'Lead fallback',
          }),
          disposeRoom: async () => {},
          whenIdle: async () => {},
        } as unknown as GroupRouter;

        const groupService = new GroupService({
          workspacesRepo: store.repos.workspaces,
          channelsRepo: store.repos.channels,
          channelMembersRepo: store.repos.channelMembers,
          messagesRepo: store.repos.messages,
          roomAgentSessionsRepo: store.repos.roomAgentSessions,
          rosterAgentsRepo: store.repos.rosterAgents,
          eventBus,
          driverRunService: stubRunService,
          envelopeRunner: runner,
          router,
        });

        const room = groupService.createChannel(ws.id, {
          type: 'group',
          title: 'Switch Room',
          members: [{ rosterAgentId: agent.id }],
        }) as GroupRoom;

        // Turn 1 on default adapter (claude-code)
        await groupService.postMessage(room.id, { content: '@Lead remember codeword ALPHA-77.' });
        await groupService.whenIdle();
        assert.equal(capturedRuns.length, 1);
        assert.equal(capturedRuns[0]?.adapterId, 'claude-code');
        assert.equal(capturedRuns[0]?.sessionId, buildGroupSessionId(room.id, agent.id));
        assert.equal(
          store.repos.roomAgentSessions.find(room.id, agent.id)?.cliSessionId,
          'claude-native-uuid-1',
        );

        // Switch room adapter override to opencode mid-room
        groupService.updateGroupRoom(room.id, { sessionAdapterOverride: 'opencode' });
        const clearedSess = store.repos.roomAgentSessions.find(room.id, agent.id);
        assert.equal(clearedSess?.cliSessionId, null, 'switching adapter must clear cliSessionId');
        assert.equal(clearedSess?.lastSeenMsgId, 0, 'switching adapter must reset lastSeenMsgId');
        assert.ok(
          disposedSessions.includes(buildGroupSessionId(room.id, agent.id)),
          'switching adapter must dispose previous pooled session',
        );

        // Turn 2 on opencode must NOT send claude's UUID and must include full Turn 1 history
        await groupService.postMessage(room.id, { content: '@Lead what was the codeword?' });
        await groupService.whenIdle();
        assert.equal(capturedRuns.length, 2, 'must succeed on Attempt 1 without stale retry');
        assert.equal(capturedRuns[1]?.adapterId, 'opencode');
        assert.equal(
          capturedRuns[1]?.sessionId,
          buildGroupSessionId(room.id, agent.id, 'opencode'),
        );
        assert.equal(
          capturedRuns[1]?.resumeNativeSessionId,
          undefined,
          'foreign claude-code native session id must never be sent to opencode',
        );
        assert.match(
          capturedRuns[1]?.prompt ?? '',
          /ALPHA-77/,
          'new engine must receive full prior room transcript on first turn after switch',
        );

        const startedStates = store.repos.eventsLog
          .listAfterSeq(0)
          .filter(
            (e) =>
              e.event_type === 'group.turn_state' &&
              (e.payload as { state?: string }).state === 'started',
          );
        assert.equal(startedStates.length, 2);
        assert.equal((startedStates[1]?.payload as { adapterId?: string }).adapterId, 'opencode');
        assert.equal(
          (startedStates[1]?.payload as { sessionId?: string }).sessionId,
          buildGroupSessionId(room.id, agent.id, 'opencode'),
        );
      } finally {
        store.close();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  },
);
