import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  GroupRoomSchema,
  type GroupRoom,
  MessageMetadataSchema,
  type PlannerChannel,
  type ReasoningEffort,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot, type StatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../runs/index.js';
import { ChannelAttachmentService } from '../workspaces/channel-attachment-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { buildDeltaTranscript, buildGroupSessionId } from '../../domain/room/room-turn-prompt.js';
import { DeltaEnvelopeRunner } from './delta-envelope.js';
import { GroupRouter } from './group-router.js';
import { GroupService } from './group-service.js';
import type { GroupServiceOptions } from './group-service-types.js';

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

interface ScriptedTurnController {
  readonly turnsStarted: DriverTurnRequest[];
  readonly disposedSessions: string[];
  resolveNextTurn?: (text: string) => void;
  setMode(mode: 'instant' | 'manual'): void;
}

function makeControllableDriver(adapterId: AdapterId = 'claude-code'): {
  driver: AgentDriver;
  ctrl: ScriptedTurnController;
} {
  let mode: 'instant' | 'manual' = 'instant';
  let seq = 0;
  const turnsStarted: DriverTurnRequest[] = [];
  const disposedSessions: string[] = [];

  const ctrl: ScriptedTurnController = {
    turnsStarted,
    disposedSessions,
    setMode(next) {
      mode = next;
    },
  };

  const driver: AgentDriver = {
    adapterId,
    capabilities: MOCK_CAPS,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: `/bin/fake-${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: MOCK_CAPS,
      };
    },
    startTurn(req): DriverTurnHandle {
      turnsStarted.push(req);
      seq += 1;
      const turnIdx = seq;
      const queue: CanonicalAgentEvent[] = [];
      let queueClosed = false;
      let notifyQueue: (() => void) | null = null;
      let settled = false;
      let resolveResult!: (r: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((resolve) => {
        resolveResult = resolve;
      });

      const pushEvent = (ev: CanonicalAgentEvent) => {
        queue.push(ev);
        if (notifyQueue !== null) {
          const wake = notifyQueue;
          notifyQueue = null;
          wake();
        }
      };
      const closeQueue = () => {
        queueClosed = true;
        if (notifyQueue !== null) {
          const wake = notifyQueue;
          notifyQueue = null;
          wake();
        }
      };

      const finishCompleted = (text: string) => {
        if (settled) return;
        settled = true;
        const ts = new Date().toISOString();
        const nativeId = `native_${req.sessionId}_${turnIdx}`;
        pushEvent(
          createCanonicalEvent({
            type: 'text_delta',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            delta: text,
          }),
        );
        pushEvent(
          createCanonicalEvent({
            type: 'turn_completed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            nativeSessionId: nativeId,
          }),
        );
        closeQueue();
        resolveResult({
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId,
          status: 'completed',
          nativeSessionId: nativeId,
          processRunId: req.runId,
          logPath: null,
          stderrPath: null,
          text,
          durationMs: 2,
          exitCode: 0,
        });
      };

      queueMicrotask(() => {
        if (settled) return;
        pushEvent(
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: new Date().toISOString(),
            adapterId,
          }),
        );
        if (mode === 'instant') {
          finishCompleted(`Reply #${turnIdx} from ${req.sessionId}`);
        } else {
          ctrl.resolveNextTurn = (text: string) => finishCompleted(text);
        }
      });

      async function* eventsIter(): AsyncIterableIterator<CanonicalAgentEvent> {
        while (true) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          if (queueClosed) {
            return;
          }
          await new Promise<void>((resolve) => {
            notifyQueue = resolve;
          });
        }
      }

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: eventsIter(),
        result,
        async abort() {
          if (settled) return;
          settled = true;
          pushEvent(
            createCanonicalEvent({
              type: 'turn_failed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              reason: 'aborted',
              message: 'Aborted by test',
            }),
          );
          closeQueue();
          resolveResult({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId,
            status: 'aborted',
            failureReason: 'aborted',
            nativeSessionId: null,
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text: '',
            durationMs: 2,
            exitCode: null,
            errorMessage: 'Aborted by test',
          });
        },
      };
    },
    async resolvePermission() {},
    async disposeSession(sessionId) {
      disposedSessions.push(sessionId);
    },
  };

  return { driver, ctrl };
}

function setupHarness(
  onPlannerMessage?: GroupServiceOptions['onPlannerMessage'],
  extraOptionsOrFactory:
    | Partial<GroupServiceOptions>
    | ((ctx: {
        readonly statePaths: StatePaths;
        readonly store: SqliteStore;
      }) => Partial<GroupServiceOptions>) = {},
) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-group-svc-'));
  const { paths: statePaths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const extraOptions =
    typeof extraOptionsOrFactory === 'function'
      ? extraOptionsOrFactory({ statePaths, store })
      : extraOptionsOrFactory;
  const eventBus = new EventBus({
    eventsLog: store.repos.eventsLog,
    isStoreOpen: () => store.isOpen,
  });
  const permissionBroker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken });
  const mounter = new SessionOverlay({ statePaths, daemonToken, userHomeDir: tmp });
  const { driver, ctrl } = makeControllableDriver('claude-code');
  const registry = new DriverRegistry();
  registry.register(driver);

  const doctor = new DoctorService({
    probeRunner: defaultCommandProbeRunner,
    registry,
    quotaClient: new CodexQuotaClient({ userHomeDir: tmp }),
    stateDir: statePaths.stateDir,
    supervisorBackend: 'process_group',
    sqliteWal: true,
    userHomeDir: tmp,
  });

  const driverRunService = new DriverRunService({
    localFs: nodeLocalFs,
    registry,
    mounter,
    permissionBroker,
    mcpServer,
    eventBus,
    getBaseUrl: () => 'http://127.0.0.1:0',
    daemonToken,
    workspacesRepo: store.repos.workspaces,
    rosterAgentsRepo: store.repos.rosterAgents,
    skillsIndexRepo: store.repos.skillsIndex,
    statePaths,
    userHomeDir: tmp,
    keepCompletedSessions: true,
  });

  const envelopeRunner = new DeltaEnvelopeRunner({
    localFs: nodeLocalFs,
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    messagesRepo: store.repos.messages,
    driverRunService,
    statePaths,
    isStoreOpen: () => store.isOpen,
  });
  const router = new GroupRouter({
    localFs: nodeLocalFs,
    driverRunService,
    doctorService: doctor,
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
    ...(onPlannerMessage !== undefined ? { onPlannerMessage } : {}),
    ...extraOptions,
  });

  const cleanup = async () => {
    groupService.abortAll();
    await driverRunService.disposeAll();
    await groupService.whenIdle();
    mcpServer.close();
    permissionBroker.disposeAll();
    eventBus.close();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  return { tmp, store, eventBus, driverRunService, groupService, envelopeRunner, ctrl, cleanup };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe('W2-M4 GroupService unit & integration suite', { timeout: 60_000 }, () => {
  it('keeps legacy planner history and starts turns only after an MCP-capable agent is assigned', async () => {
    const wakeups: string[] = [];
    const { store, groupService, cleanup } = setupHarness(({ message, triggerTurnLoop }) => {
      if (triggerTurnLoop) {
        wakeups.push(message.content);
      }
      return triggerTurnLoop;
    });
    try {
      const workspace = store.repos.workspaces.create({ id: 'ws_planner', name: 'Planner' });
      store.repos.rosterAgents.create({
        id: 'ag_pi',
        displayName: 'Pi',
        adapterId: 'pi',
      });
      const codex = store.repos.rosterAgents.create({
        id: 'ag_codex',
        displayName: 'Codex',
        adapterId: 'codex',
      });
      const channel = groupService.createChannel(workspace.id, {
        type: 'planner',
        title: 'Planner',
      });

      await groupService.postMessage(channel.id, { content: 'History', triggerTurnLoop: false });
      await assert.rejects(groupService.postMessage(channel.id, { content: 'Missing planner' }), {
        code: 'PLANNER_AGENT_REQUIRED',
      });
      assert.deepEqual(
        groupService.listMessages(channel.id).map((message) => message.content),
        ['History'],
      );

      groupService.updateChannel(channel.id, { plannerAgentId: codex.id });
      const result = await groupService.postMessage(channel.id, { content: 'Start planning' });
      assert.equal(result.triggeredTurnLoop, true);
      assert.deepEqual(wakeups, ['Start planning']);
    } finally {
      await cleanup();
    }
  });

  it('Channel & Member CRUD: template defaults, maxAutoTurns clamp, planner 400 guards, 409 duplicate, session disposal', async () => {
    const { store, groupService, ctrl, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_1', name: 'Workspace 1' });
      const ag1 = store.repos.rosterAgents.create({
        id: 'ag_1',
        displayName: 'Architect',
        adapterId: 'claude-code',
      });
      const ag2 = store.repos.rosterAgents.create({
        id: 'ag_2',
        displayName: 'Reviewer',
        adapterId: 'claude-code',
      });
      const agDisabled = store.repos.rosterAgents.create({
        id: 'ag_off',
        displayName: 'Offline Bot',
        adapterId: 'claude-code',
        enabled: false,
      });

      // Unknown workspace
      assert.throws(
        () => groupService.createChannel('ws_missing', { title: 'Nope' }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 404 &&
          e.code === 'WORKSPACE_NOT_FOUND',
      );

      // Duplicate initial member -> 409, disabled -> 400, missing -> 404
      assert.throws(
        () =>
          groupService.createChannel(ws.id, {
            title: 'Dup',
            members: [{ rosterAgentId: ag1.id }, { rosterAgentId: ag1.id }],
          }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 409 &&
          e.code === 'MEMBER_ALREADY_EXISTS',
      );
      assert.throws(
        () =>
          groupService.createChannel(ws.id, {
            title: 'Off',
            members: [{ rosterAgentId: agDisabled.id }],
          }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 400 &&
          e.code === 'ROSTER_AGENT_DISABLED',
      );
      assert.throws(
        () =>
          groupService.createChannel(ws.id, {
            title: 'Miss',
            members: [{ rosterAgentId: 'ag_none' }],
          }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 404 &&
          e.code === 'ROSTER_AGENT_NOT_FOUND',
      );

      // Create OpenMaus GroupRoom with initial member + updateGroupRoom
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: 'Red-Blue Room',
        defaultResponderMode: 'member',
        defaultResponderMemberId: ag1.id,
        members: [{ rosterAgentId: ag1.id, roleInRoom: 'Blue Lead' }],
      }) as GroupRoom;
      GroupRoomSchema.parse(room);
      assert.equal(room.defaultResponderMode, 'member');
      assert.equal(room.defaultResponderMemberId, ag1.id);

      const updatedAuto = groupService.updateGroupRoom(room.id, {
        defaultResponderMode: 'auto',
        defaultResponderMemberId: null,
      });
      assert.equal(updatedAuto.defaultResponderMode, 'auto');
      assert.equal(updatedAuto.defaultResponderMemberId, null);

      // Create PlannerChannel & verify planner 400 guards
      assert.throws(
        () =>
          groupService.createChannel(ws.id, {
            type: 'planner',
            title: 'Bad Planner',
            plannerAgentId: agDisabled.id,
          }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 400 &&
          e.code === 'ROSTER_AGENT_DISABLED',
      );
      const planner = groupService.createChannel(ws.id, {
        type: 'planner',
        title: '# Main Planner',
        plannerAgentId: ag1.id,
      }) as PlannerChannel;
      assert.equal(planner.type, 'planner');

      assert.equal(groupService.listChannels(ws.id).length, 2);
      assert.equal(groupService.listChannels(ws.id, { type: 'planner' }).length, 1);

      const plannerDetail = groupService.getChannelDetail(planner.id);
      assert.deepEqual(plannerDetail.members, []);
      assert.deepEqual(plannerDetail.sessions, []);

      assert.throws(
        () => groupService.updateGroupRoom(planner.id, { title: 'Nope' }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 400 &&
          e.code === 'INVALID_CHANNEL_TYPE',
      );
      assert.throws(
        () => groupService.addMember(planner.id, { rosterAgentId: ag2.id }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 400 &&
          e.code === 'INVALID_CHANNEL_TYPE',
      );
      assert.throws(
        () => groupService.updateMember(planner.id, ag2.id, { roleInRoom: 'X' }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 400 &&
          e.code === 'INVALID_CHANNEL_TYPE',
      );
      await assert.rejects(
        () => groupService.removeMember(planner.id, ag2.id),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 400 &&
          e.code === 'INVALID_CHANNEL_TYPE',
      );

      // Member CRUD on group room
      assert.throws(
        () => groupService.addMember(room.id, { rosterAgentId: ag1.id }),
        (e: unknown) =>
          e instanceof DaemonServiceError &&
          e.statusCode === 409 &&
          e.code === 'MEMBER_ALREADY_EXISTS',
      );
      const added = groupService.addMember(room.id, {
        rosterAgentId: ag2.id,
        roleInRoom: 'Red Challenger',
      });
      assert.equal(added.roleInRoom, 'Red Challenger');
      const updatedMember = groupService.updateMember(room.id, ag2.id, {
        roleInRoom: 'Chief Challenger',
      });
      assert.equal(updatedMember.roleInRoom, 'Chief Challenger');
      assert.equal(groupService.listMembers(room.id).length, 2);

      // Channel pinning & v4 channel field persistence for both planner threads and group rooms
      const pinnedPlanner = groupService.updateChannel(planner.id, {
        pinned: true,
        isolationMode: 'local',
        sessionEffortOverride: 'high',
        autoApprovePlans: true,
      }) as PlannerChannel;
      assert.equal(pinnedPlanner.pinned, true);
      assert.equal(pinnedPlanner.isolationMode, 'local');
      assert.equal(pinnedPlanner.sessionEffortOverride, 'high');
      assert.equal(pinnedPlanner.autoApprovePlans, true);
      assert.equal((store.repos.channels.findById(planner.id) as PlannerChannel).pinned, true);

      const unpinnedPlanner = groupService.updateChannel(planner.id, {
        pinned: false,
      }) as PlannerChannel;
      assert.equal(unpinnedPlanner.pinned, false);

      const pinnedRoom = groupService.updateChannel(room.id, {
        pinned: true,
        defaultRoleId: ag1.id,
      }) as GroupRoom;
      assert.equal(pinnedRoom.pinned, true);
      assert.equal(pinnedRoom.defaultRoleId, ag1.id);
      assert.equal((store.repos.channels.findById(room.id) as GroupRoom).pinned, true);

      const unpinnedRoom = groupService.updateChannel(room.id, { pinned: false }) as GroupRoom;
      assert.equal(unpinnedRoom.pinned, false);

      // Seed a room_agent_sessions row for ag2 to confirm removeMember deletes it & disposes session
      store.repos.roomAgentSessions.upsert({
        channelId: room.id,
        rosterAgentId: ag2.id,
        cliSessionId: 'cli_sess_ag2',
        lastSeenMsgId: 0,
      });
      const removed = await groupService.removeMember(room.id, ag2.id);
      assert.equal(removed.removed, true);
      assert.equal(store.repos.roomAgentSessions.find(room.id, ag2.id), null);
      assert.ok(ctrl.disposedSessions.includes(buildGroupSessionId(room.id, ag2.id)));

      // Delete channel emits channel.deleted and disposes remaining member sessions
      const deleted = await groupService.deleteChannel(room.id);
      assert.deepEqual(deleted, { id: room.id, deleted: true });
      assert.ok(ctrl.disposedSessions.includes(buildGroupSessionId(room.id, ag1.id)));

      const eventTypes = store.repos.eventsLog.listAfterSeq(0).map((e) => e.event_type);
      assert.ok(eventTypes.includes('channel.created'));
      assert.ok(eventTypes.includes('channel.updated'));
      assert.ok(eventTypes.includes('channel.member_added'));
      assert.ok(eventTypes.includes('channel.member_updated'));
      assert.ok(eventTypes.includes('channel.member_removed'));
      assert.ok(eventTypes.includes('channel.deleted'));
    } finally {
      await cleanup();
    }
  });

  it('Single-turn @mention OpenMaus routing and mid-turn abortChannelTurn', async () => {
    const { store, groupService, ctrl, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_chat', name: 'Chat WS' });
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
      const planner = store.repos.channels.create({
        id: 'ch_planner',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Planner',
      }) as PlannerChannel;

      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: 'Design Discussion',
        members: [
          { rosterAgentId: alice.id, roleInRoom: 'Architect' },
          { rosterAgentId: bob.id, roleInRoom: 'Reviewer' },
        ],
      }) as GroupRoom;

      // Posting to planner stores user message with triggeredTurnLoop: false
      const plannerPost = await groupService.postMessage(planner.id, { content: 'Plan feature X' });
      assert.equal(plannerPost.triggeredTurnLoop, false);

      // User @mentions Bob -> L0 routes single reply to Bob
      const userPost = await groupService.postMessage(room.id, {
        content: 'Hey @Bob, please start the security review.',
      });
      assert.equal(userPost.triggeredTurnLoop, true);
      assert.deepEqual(userPost.mentionedAgentIds, [bob.id]);

      await groupService.whenIdle();

      const msgs = groupService.listMessages(room.id);
      assert.equal(msgs.length, 2); // user + bob
      assert.equal(msgs[1]!.senderAgentId, bob.id);

      // Mid-turn abortChannelTurn aborts in-flight driver run cleanly
      ctrl.setMode('manual');
      const startedBeforeAbort = store.repos.eventsLog
        .listAfterSeq(0)
        .filter(
          (e) =>
            e.event_type === 'group.turn_state' &&
            (e.payload as { state?: string }).state === 'started',
        ).length;
      await groupService.postMessage(room.id, {
        content: '@Alice Start another turn so we can abort mid-flight.',
      });
      await waitUntil(
        () =>
          store.repos.eventsLog
            .listAfterSeq(0)
            .filter(
              (e) =>
                e.event_type === 'group.turn_state' &&
                (e.payload as { state?: string }).state === 'started',
            ).length > startedBeforeAbort,
      );

      const aborted = await groupService.abortChannelTurn(room.id);
      assert.equal(aborted.abortedRunIds.length, 1);
      await groupService.whenIdle();

      // No message was persisted for the aborted turn
      assert.equal(groupService.listMessages(room.id).length, 3); // 2 + user msg
    } finally {
      await cleanup();
    }
  });

  it('AUD-P1-16: parses /skill tokens, mounts transient skill on Turn 1 sandbox & system-prompt.md, and unmounts on Turn 2 while keeping permanent agent skills', async () => {
    const { tmp, store, groupService, ctrl, cleanup } = setupHarness();
    try {
      const skillDirTdd = path.join(tmp, 'state', 'skills', 'tdd');
      fs.mkdirSync(skillDirTdd, { recursive: true });
      const tddMd = path.join(skillDirTdd, 'SKILL.md');
      fs.writeFileSync(tddMd, '# TDD Skill\nAlways write tests first.\n', 'utf8');
      const skillTdd = store.repos.skillsIndex.create({
        id: 'sk_tdd',
        name: 'tdd',
        skillMdPath: tddMd,
        source: 'builtin',
      });

      const skillDirPerm = path.join(tmp, 'state', 'skills', 'domain-perm');
      fs.mkdirSync(skillDirPerm, { recursive: true });
      const permMd = path.join(skillDirPerm, 'SKILL.md');
      fs.writeFileSync(permMd, '# Permanent Skill\n', 'utf8');
      const skillPerm = store.repos.skillsIndex.create({
        id: 'sk_perm',
        name: 'domain-perm',
        skillMdPath: permMd,
        source: 'builtin',
      });

      const ws = store.repos.workspaces.create({ id: 'ws_sk', name: 'Skill WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_alice_sk',
        displayName: 'Alice',
        adapterId: 'claude-code',
        skillIds: [skillPerm.id],
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_bob_sk',
        displayName: 'Bob',
        adapterId: 'claude-code',
        skillIds: [skillTdd.id],
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: 'Skill Room',
        members: [{ rosterAgentId: alice.id }, { rosterAgentId: bob.id }],
      }) as GroupRoom;

      ctrl.setMode('manual');
      const postRes = await groupService.postMessage(room.id, {
        content: 'Please run /tdd @Alice (not src/tdd or http://host/tdd)',
      });
      assert.deepEqual(postRes.mentionedSkillIds, [skillTdd.id]);
      assert.deepEqual(postRes.message.metadata.mentionedSkillIds, [skillTdd.id]);

      // Turn 1 (Alice): transient skill 'tdd' + permanent 'domain-perm' mounted in sandbox & system-prompt.md
      await waitUntil(() => ctrl.turnsStarted.length === 1);
      const turn1Req = ctrl.turnsStarted[0]!;
      assert.equal(turn1Req.agentId, alice.id);
      assert.ok(turn1Req.sandboxDir !== undefined);
      assert.equal(fs.existsSync(path.join(turn1Req.sandboxDir, 'skills', 'tdd')), true);
      assert.equal(fs.existsSync(path.join(turn1Req.sandboxDir, 'skills', 'domain-perm')), true);
      assert.match(
        fs.readFileSync(path.join(turn1Req.sandboxDir, 'system-prompt.md'), 'utf8'),
        /tdd/,
      );

      ctrl.resolveNextTurn?.('Alice Turn 1 done @Bob');
      await waitUntil(() => ctrl.turnsStarted.length === 2);

      // Turn 2 (Bob, who permanently owns 'tdd') keeps 'tdd'
      const turn2Req = ctrl.turnsStarted[1]!;
      assert.equal(turn2Req.agentId, bob.id);
      assert.ok(turn2Req.sandboxDir !== undefined);
      assert.equal(fs.existsSync(path.join(turn2Req.sandboxDir, 'skills', 'tdd')), true);
      ctrl.resolveNextTurn?.('Bob Turn 2 done');

      await groupService.whenIdle();

      // New user message WITHOUT /tdd mentioning @Alice -> Alice Turn 3 MUST unmount 'tdd' while retaining 'domain-perm'!
      const post2 = await groupService.postMessage(room.id, {
        content: '@Alice follow up without skill',
      });
      assert.equal(post2.mentionedSkillIds, undefined);
      await waitUntil(() => ctrl.turnsStarted.length === 3);
      const turn3Req = ctrl.turnsStarted[2]!;
      assert.equal(turn3Req.agentId, alice.id);
      assert.ok(turn3Req.sandboxDir !== undefined);
      assert.equal(fs.existsSync(path.join(turn3Req.sandboxDir, 'skills', 'tdd')), false);
      assert.equal(fs.existsSync(path.join(turn3Req.sandboxDir, 'skills', 'domain-perm')), true);
      assert.doesNotMatch(
        fs.readFileSync(path.join(turn3Req.sandboxDir, 'system-prompt.md'), 'utf8'),
        /TDD Skill/,
      );
      ctrl.resolveNextTurn?.('Alice Turn 3 done');
      await groupService.whenIdle();
    } finally {
      await cleanup();
    }
  });

  it('M2-C2: supports strict two-field specialist routing (defaultRoleId + per-turn overrides) while preserving INVALID_PLANNER_AGENT', async () => {
    const plannerCalls: Array<{
      channelId: string;
      content: string;
      roleId?: string | null;
      modelOverride?: string | null;
      effortOverride?: ReasoningEffort | null;
      immediate?: boolean;
    }> = [];
    const { store, groupService, cleanup } = setupHarness((input) => {
      if (input.triggerTurnLoop) {
        plannerCalls.push({
          channelId: input.channel.id,
          content: input.message.content,
          roleId: input.roleId,
          modelOverride: input.modelOverride,
          effortOverride: input.effortOverride,
          immediate: input.immediate,
        });
      }
      return input.triggerTurnLoop;
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_two_field', name: 'TwoField WS' });
      const piSpecialist = store.repos.rosterAgents.create({
        id: 'ag_pi_spec',
        displayName: 'Pi Specialist',
        adapterId: 'pi',
        canDelegate: false,
      });
      const claudeSpecialist = store.repos.rosterAgents.create({
        id: 'ag_claude_spec',
        displayName: 'Claude Specialist',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const builtinSpecialist = store.repos.rosterAgents.create({
        id: 'preset_backend_executor',
        displayName: 'Backend Executor',
        adapterId: 'claude-code',
        canDelegate: false,
        isBuiltinPreset: true,
      });

      // defaultRoleId succeeds with built-in non-delegating specialist
      const builtinRoleChannel = groupService.createChannel(ws.id, {
        type: 'planner',
        title: 'Builtin Role Channel',
        defaultRoleId: builtinSpecialist.id,
      });
      assert.equal(builtinRoleChannel.defaultRoleId, builtinSpecialist.id);

      // defaultRoleId binds a Pi specialist cleanly on a planner channel!
      const specialistChannel = groupService.createChannel(ws.id, {
        type: 'planner',
        title: 'Direct Pi Thread',
        plannerAgentId: null,
        defaultRoleId: piSpecialist.id,
      }) as PlannerChannel;
      assert.equal(specialistChannel.plannerAgentId, null);
      assert.equal(specialistChannel.defaultRoleId, piSpecialist.id);

      const post1 = await groupService.postMessage(
        specialistChannel.id,
        { content: 'Analyze this locally' },
        { modelOverride: 'deepseek/deepseek-chat', effortOverride: 'high', immediate: true },
      );
      assert.equal(post1.triggeredTurnLoop, true);
      assert.equal(plannerCalls.length, 1);
      assert.equal(plannerCalls[0]?.modelOverride, 'deepseek/deepseek-chat');
      assert.equal(plannerCalls[0]?.effortOverride, 'high');
      assert.equal(plannerCalls[0]?.immediate, true);

      // Per-turn roleId override works even when defaultRoleId & plannerAgentId are null
      const blankChannel = groupService.createChannel(ws.id, {
        type: 'planner',
        title: 'Blank Thread',
        plannerAgentId: null,
        defaultRoleId: null,
      }) as PlannerChannel;
      await assert.rejects(
        groupService.postMessage(blankChannel.id, { content: 'Should require role' }),
        { code: 'PLANNER_AGENT_REQUIRED' },
      );

      const post2 = await groupService.postMessage(
        blankChannel.id,
        { content: 'Override role for turn' },
        { roleId: claudeSpecialist.id },
      );
      assert.equal(post2.triggeredTurnLoop, true);
      assert.equal(plannerCalls.length, 2);
      assert.equal(plannerCalls[1]?.roleId, claudeSpecialist.id);
    } finally {
      await cleanup();
    }
  });

  it('AD-22 & AD-31 (A01): persists mentionedAgentIds on planner messages and skips disabled skills in mention parsing', async () => {
    const { tmp, store, eventBus, groupService, cleanup } = setupHarness();
    const emittedUserMessages: Array<{ metadata: Record<string, unknown> }> = [];
    const unsub = eventBus.addListener((env) => {
      if (env.event_type === 'message.created') {
        const msg = (
          env.payload as { message: { senderType: string; metadata: Record<string, unknown> } }
        ).message;
        if (msg.senderType === 'user') {
          emittedUserMessages.push(msg);
        }
      }
    });

    try {
      const ws = store.repos.workspaces.create({ id: 'ws_ad22', name: 'AD22 WS' });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_ad22_pln',
        displayName: 'QA Planner',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const fakeAlpha = store.repos.rosterAgents.create({
        id: 'ag_ad22_alpha',
        displayName: 'QA Fake Alpha',
        adapterId: 'claude-code',
      });
      const disabledAgent = store.repos.rosterAgents.create({
        id: 'ag_ad22_disabled',
        displayName: 'QA Disabled',
        adapterId: 'claude-code',
        enabled: false,
      });

      const enabledSkillDir = path.join(tmp, 'state', 'skills', 'active-skill');
      fs.mkdirSync(enabledSkillDir, { recursive: true });
      fs.writeFileSync(path.join(enabledSkillDir, 'SKILL.md'), '# Active Skill\n', 'utf8');
      const activeSkill = store.repos.skillsIndex.create({
        id: 'sk_active',
        name: 'active-skill',
        skillMdPath: path.join(enabledSkillDir, 'SKILL.md'),
        source: 'user',
        enabled: true,
      });

      const disabledSkillDir = path.join(tmp, 'state', 'skills', 'muted-skill');
      fs.mkdirSync(disabledSkillDir, { recursive: true });
      fs.writeFileSync(path.join(disabledSkillDir, 'SKILL.md'), '# Muted Skill\n', 'utf8');
      const mutedSkill = store.repos.skillsIndex.create({
        id: 'sk_muted',
        name: 'muted-skill',
        skillMdPath: path.join(disabledSkillDir, 'SKILL.md'),
        source: 'user',
        enabled: false,
      });

      const plannerChannel = groupService.createChannel(ws.id, {
        type: 'planner',
        title: 'QA Mention Planner',
        plannerAgentId: planner.id,
      }) as PlannerChannel;

      // 1. Explicit mentionedAgentIds + inline @QA Fake Alpha + /active-skill + /muted-skill
      const res1 = await groupService.postMessage(plannerChannel.id, {
        content: '@QA Fake Alpha hello /active-skill /muted-skill',
        senderType: 'user',
        mentionedAgentIds: [fakeAlpha.id, disabledAgent.id],
        mentionedSkillIds: [mutedSkill.id],
        triggerTurnLoop: false,
      });

      assert.deepEqual(res1.mentionedAgentIds, [fakeAlpha.id]);
      assert.deepEqual(res1.mentionedSkillIds, [activeSkill.id]);
      assert.deepEqual(res1.message.metadata.mentionedAgentIds, [fakeAlpha.id]);
      assert.deepEqual(res1.message.metadata.mentionedSkillIds, [activeSkill.id]);

      // Verify persisted row in SQLite and emitted message.created event both carry mentionedAgentIds
      const persisted = groupService
        .listMessages(plannerChannel.id)
        .find((m) => m.id === res1.message.id);
      assert.deepEqual(persisted?.metadata.mentionedAgentIds, [fakeAlpha.id]);
      assert.deepEqual(persisted?.metadata.mentionedSkillIds, [activeSkill.id]);
      assert.deepEqual(emittedUserMessages[0]?.metadata['mentionedAgentIds'], [fakeAlpha.id]);

      // 2. Inline-only @QA Planner mention (without explicit mentionedAgentIds) is also persisted
      const res2 = await groupService.postMessage(plannerChannel.id, {
        content: 'Hey @QA Planner please review',
        triggerTurnLoop: false,
      });
      assert.deepEqual(res2.mentionedAgentIds, [planner.id]);
      assert.deepEqual(res2.message.metadata.mentionedAgentIds, [planner.id]);
    } finally {
      unsub();
      await cleanup();
    }
  });

  it('buildDeltaTranscript filters toolOnlyTurn and GroupService.listMessages trims timeline outputPreview to 1 KiB across all branches unless includeTimelineOutput=true', () => {
    const { store, groupService, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_trim', name: 'Trim WS' });
      const ag = store.repos.rosterAgents.create({
        id: 'ag_trim',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: 'Trim Room',
        members: [{ rosterAgentId: ag.id }],
      }) as GroupRoom;

      const longPreview = 'LINE_OUTPUT_'.repeat(300); // > 3.6 KiB
      const m1 = store.repos.messages.create({
        channelId: room.id,
        senderType: 'agent',
        senderAgentId: ag.id,
        content: '已完成 1 项工具操作。',
        metadata: {
          toolOnlyTurn: true,
          timeline: [
            {
              kind: 'tool_call',
              toolCallId: 'tc_trim_1',
              toolName: 'Bash',
              category: 'bash',
              summary: 'cat big.log',
              command: 'cat big.log',
              outputPreview: longPreview,
              isError: false,
            },
          ],
        },
      });
      const m2 = store.repos.messages.create({
        channelId: room.id,
        senderType: 'agent',
        senderAgentId: ag.id,
        content: 'Normal summary',
        metadata: {
          timeline: [{ kind: 'text', text: 'Normal summary' }],
        },
      });

      // buildDeltaTranscript replaces toolOnlyTurn synthetic content with neutral marker
      const transcript = buildDeltaTranscript([m1, m2], new Map([[ag.id, 'Alice']]));
      assert.ok(transcript.includes('[Alice]: （本轮仅执行了工具操作，无自然语言输出）'));
      assert.equal(transcript.includes('已完成 1 项工具操作。'), false);
      assert.ok(transcript.includes('[Alice]: Normal summary'));

      // All 4 GroupService.listMessages paths trim to <= 1024 bytes by default
      const pathsToCheck = [
        groupService.listMessages(room.id), // rawQuery === undefined
        groupService.listMessages(room.id, { afterId: 0 }), // afterId
        groupService.listMessages(room.id, { limit: 10 }), // limit
        groupService.listMessages(room.id, {}), // fallback listByChannel
      ];
      for (const msgs of pathsToCheck) {
        const tlItem = msgs[0]?.metadata.timeline?.[0];
        assert.equal(tlItem?.kind, 'tool_call');
        if (tlItem?.kind === 'tool_call') {
          assert.ok(Buffer.byteLength(tlItem.outputPreview ?? '', 'utf8') <= 1024);
          assert.equal(tlItem.outputTruncated, true);
        }
      }

      // includeTimelineOutput: true preserves full 8 KiB outputPreview
      const fullMsgs = groupService.listMessages(room.id, {
        afterId: 0,
        includeTimelineOutput: 'true',
      });
      const fullItem = fullMsgs[0]?.metadata.timeline?.[0];
      assert.equal(fullItem?.kind, 'tool_call');
      if (fullItem?.kind === 'tool_call') {
        assert.equal(fullItem.outputPreview, longPreview);
        assert.equal(fullItem.outputTruncated, undefined);
      }
    } finally {
      void cleanup();
    }
  });

  it('DeltaEnvelopeRunner persists tool-only turns with TOOL_ONLY_TURN_CONTENT, timeline, changedFiles, and uses fields: content_only', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-delta-toolonly-'));
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const { paths: statePaths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const permissionBroker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken });
    const mounter = new SessionOverlay({ statePaths, daemonToken, userHomeDir: tmp });
    const registry = new DriverRegistry();

    const toolOnlyDriver: AgentDriver = {
      adapterId: 'claude-code',
      capabilities: MOCK_CAPS,
      async probe() {
        return {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/bin/fake',
          version: '1.0.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: MOCK_CAPS,
        };
      },
      startTurn(req): DriverTurnHandle {
        const ts = new Date().toISOString();
        const events: CanonicalAgentEvent[] = [
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            adapterId: 'claude-code',
          }),
          createCanonicalEvent({
            type: 'tool_call_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            toolCallId: 'tc_toolonly_1',
            toolName: 'Edit',
            category: 'edit',
            input: {},
            rawPointer: { filePath: '/tmp/l.jsonl', byteOffset: 0, byteLength: 1 },
          }),
          createCanonicalEvent({
            type: 'tool_call_updated',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            toolCallId: 'tc_toolonly_1',
            toolName: 'Edit',
            category: 'edit',
            input: { file_path: path.join(repoDir, 'src', 'hello.ts') },
          }),
          createCanonicalEvent({
            type: 'tool_call_finished',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            toolCallId: 'tc_toolonly_1',
            toolName: 'Edit',
            category: 'edit',
            output: 'edited',
            isError: false,
            rawPointer: { filePath: '/tmp/l.jsonl', byteOffset: 1, byteLength: 1 },
          }),
          createCanonicalEvent({
            type: 'turn_completed',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: ts,
            nativeSessionId: 'native_toolonly_1',
            durationMs: 320.4,
          }),
        ];
        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          events: (async function* () {
            for (const ev of events) yield ev;
          })(),
          result: Promise.resolve({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status: 'completed',
            nativeSessionId: 'native_toolonly_1',
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text: '',
            durationMs: 320.4,
            exitCode: 0,
          }),
          abort: async () => {},
        };
      },
      async resolvePermission() {},
      async disposeSession() {},
    };
    registry.register(toolOnlyDriver);

    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:0',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      statePaths,
      userHomeDir: tmp,
    });

    const listAfterCalls: Array<{ fields?: string }> = [];
    const origListAfterId = store.repos.messages.listAfterId.bind(store.repos.messages);
    store.repos.messages.listAfterId = ((channelId, afterMsgId, limit, options) => {
      listAfterCalls.push({ ...(options?.fields ? { fields: options.fields } : {}) });
      return origListAfterId(channelId, afterMsgId, limit, options);
    }) as typeof store.repos.messages.listAfterId;

    const runner = new DeltaEnvelopeRunner({
      localFs: nodeLocalFs,
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService: runs,
      statePaths,
      getLastTurnChangedFiles: ({ roleCode }) => [
        {
          path: 'src/hello.ts',
          status: 'modified',
          added: 2,
          removed: 1,
          ...(roleCode ? { roleCode } : {}),
        },
      ],
    });

    try {
      const wsGit = store.repos.workspaces.create({
        id: 'ws_delta_git',
        name: 'Git WS',
        kind: 'git',
        repoPath: repoDir,
      });
      const wsVirtual = store.repos.workspaces.create({
        id: 'ws_delta_virt',
        name: 'Virtual WS',
        kind: 'virtual',
      });
      const agent = store.repos.rosterAgents.create({
        id: 'ag_delta_be',
        displayName: 'Backend',
        adapterId: 'claude-code',
        monogram: 'BE',
      });
      const roomGit = store.repos.channels.create({
        id: 'ch_delta_git',
        workspaceId: wsGit.id,
        type: 'group',
        title: 'Git Room',
      }) as GroupRoom;
      const roomVirt = store.repos.channels.create({
        id: 'ch_delta_virt',
        workspaceId: wsVirtual.id,
        type: 'group',
        title: 'Virtual Room',
      }) as GroupRoom;

      store.repos.messages.create({
        channelId: roomGit.id,
        senderType: 'user',
        content: 'Run edit',
      });
      const resGit = await runner.runTurn({
        room: roomGit,
        workspace: wsGit,
        agent,
        roleInRoom: 'Engineer',
        participants: [{ agent, roleInRoom: 'Engineer' }],
        agentNamesById: new Map([[agent.id, 'Backend']]),
      });

      assert.equal(resGit.status, 'completed');
      assert.ok(resGit.message !== null);
      assert.equal(resGit.message.content, '已完成 1 项工具操作。');
      assert.equal(resGit.message.metadata.toolOnlyTurn, true);
      assert.equal(resGit.message.metadata.durationMs, 320);
      assert.equal(resGit.message.metadata.timeline?.length, 1);
      assert.deepEqual(resGit.message.metadata.changedFiles, [
        { path: 'src/hello.ts', status: 'modified', added: 2, removed: 1, roleCode: 'BE' },
      ]);
      assert.ok(listAfterCalls.length >= 1);
      assert.ok(listAfterCalls.every((c) => c.fields === 'content_only'));

      // Virtual workspace skips changedFiles
      store.repos.messages.create({
        channelId: roomVirt.id,
        senderType: 'user',
        content: 'Run virtual',
      });
      const resVirt = await runner.runTurn({
        room: roomVirt,
        workspace: wsVirtual,
        agent,
        roleInRoom: null,
        participants: [{ agent, roleInRoom: null }],
        agentNamesById: new Map([[agent.id, 'Backend']]),
      });
      assert.equal(resVirt.status, 'completed');
      assert.equal(resVirt.message?.metadata.changedFiles, undefined);
      assert.equal(resVirt.message?.metadata.toolOnlyTurn, true);
    } finally {
      await runs.disposeAll();
      mcpServer.close();
      await eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('auto-generates a 3-8 char channel title after the first group reply and never overwrites a custom title', async () => {
    const { store, eventBus, groupService, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_title_group', name: 'Title Group' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_title_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_title_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '群聊',
        members: [
          { rosterAgentId: alice.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
        ],
      }) as GroupRoom;

      await groupService.postMessage(room.id, {
        content: '@Alice 请帮我检查一下登录流程为什么失败并修复',
      });
      await waitUntil(() =>
        store.repos.messages.listByChannel(room.id).some((m) => m.senderType === 'agent'),
      );
      await groupService.whenIdle();
      const updated = store.repos.channels.findById(room.id);
      assert.equal(updated?.title, '检查一下登录流程');
      const channelUpdates = eventBus
        .listEventsAfter(0)
        .events.filter((ev) => ev.event_type === 'channel.updated' && ev.channel_id === room.id);
      assert.equal(channelUpdates.length, 1);

      // Second reply keeps the generated title unchanged.
      await groupService.postMessage(room.id, { content: '@Alice 再解释一下原因' });
      await waitUntil(
        () =>
          store.repos.messages.listByChannel(room.id).filter((m) => m.senderType === 'agent')
            .length >= 2,
      );
      await groupService.whenIdle();
      assert.equal(store.repos.channels.findById(room.id)?.title, '检查一下登录流程');
      const channelUpdatesAfter = eventBus
        .listEventsAfter(0)
        .events.filter((ev) => ev.event_type === 'channel.updated' && ev.channel_id === room.id);
      assert.equal(channelUpdatesAfter.length, 1);
    } finally {
      await cleanup();
    }
  });

  it('explicitly degrades when the original Lead is unavailable and routes to the first available member', async () => {
    const { store, eventBus, groupService, cleanup } = setupHarness(undefined, {
      resolveAgentAvailability: (agent) =>
        agent.id === 'ag_gov_lead'
          ? { available: false, reason: 'quota_blocked' }
          : { available: true },
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_lead', name: 'Lead WS' });
      const lead = store.repos.rosterAgents.create({
        id: 'ag_gov_lead',
        displayName: 'Alice Lead',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_bob',
        displayName: 'Bob Backup',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '治理房间',
        members: [
          { rosterAgentId: lead.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
        ],
      }) as GroupRoom;

      await groupService.postMessage(room.id, { content: '没有点名的普通消息' });
      await waitUntil(() =>
        store.repos.messages.listByChannel(room.id).some((m) => m.senderType === 'agent'),
      );
      await groupService.whenIdle();

      const events = eventBus.listEventsAfter(0).events;
      const started = events.filter(
        (ev) =>
          ev.event_type === 'group.turn_state' &&
          (ev.payload as Record<string, unknown>)['state'] === 'started',
      );
      assert.equal(started.length, 1);
      const startedPayload = started[0]!.payload as Record<string, unknown>;
      assert.equal(startedPayload['speakerId'], bob.id);
      assert.equal(startedPayload['reasonCode'], 'lead_unavailable');
      const notice = store.repos.messages
        .listByChannel(room.id)
        .find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /Lead/);
      assert.match(notice!.content, /Alice Lead/);
      assert.match(notice!.content, /Bob Backup/);
      assert.match(notice!.content, /暂不可发言/);
    } finally {
      await cleanup();
    }
  });

  it('skips an unavailable @mentioned member with an explicit notice and falls back to available routing', async () => {
    const { store, eventBus, groupService, cleanup } = setupHarness(undefined, {
      resolveAgentAvailability: (agent) =>
        agent.id === 'ag_gov_skip_bob'
          ? { available: false, reason: 'unauthenticated' }
          : { available: true },
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_skip', name: 'Skip WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_skip_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_skip_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '跳过房间',
        members: [
          { rosterAgentId: alice.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
        ],
      }) as GroupRoom;

      await groupService.postMessage(room.id, { content: '@Bob 请回答这个问题' });
      await waitUntil(() =>
        store.repos.messages.listByChannel(room.id).some((m) => m.senderType === 'agent'),
      );
      await groupService.whenIdle();

      const messages = store.repos.messages.listByChannel(room.id);
      const notice = messages.find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /跳过/);
      assert.match(notice!.content, /Bob/);
      const agentReply = messages.find((m) => m.senderType === 'agent');
      assert.equal(agentReply?.senderAgentId, alice.id);
      const started = eventBus
        .listEventsAfter(0)
        .events.filter(
          (ev) =>
            ev.event_type === 'group.turn_state' &&
            (ev.payload as Record<string, unknown>)['state'] === 'started',
        );
      assert.equal((started[0]!.payload as Record<string, unknown>)['speakerId'], alice.id);
    } finally {
      await cleanup();
    }
  });

  it('keeps the user message and posts an explicit notice when no group member can speak', async () => {
    const { store, groupService, cleanup } = setupHarness(undefined, {
      resolveAgentAvailability: () => ({ available: false, reason: 'disabled' }),
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_none', name: 'None WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_none_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_none_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '无人房间',
        members: [
          { rosterAgentId: alice.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
        ],
      }) as GroupRoom;

      const posted = await groupService.postMessage(room.id, { content: '有人能回复吗' });
      assert.equal(posted.triggeredTurnLoop, false);
      await groupService.whenIdle();
      const messages = store.repos.messages.listByChannel(room.id);
      assert.equal(messages[0]?.senderType, 'user');
      assert.equal(messages[0]?.content, '有人能回复吗');
      const notice = messages.find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /暂无成员可以发言/);
      assert.match(notice!.content, /Alice/);
      assert.equal(
        messages.some((m) => m.senderType === 'agent'),
        false,
      );
    } finally {
      await cleanup();
    }
  });

  it('names the actual mentioned speaker in the Lead-degradation notice instead of claiming a different acting Lead', async () => {
    const { store, eventBus, groupService, cleanup } = setupHarness(undefined, {
      resolveAgentAvailability: (agent) =>
        agent.id === 'ag_gov_named_lead'
          ? { available: false, reason: 'quota_blocked' }
          : { available: true },
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_named', name: 'Named WS' });
      const lead = store.repos.rosterAgents.create({
        id: 'ag_gov_named_lead',
        displayName: 'Alice Lead',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_named_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const carol = store.repos.rosterAgents.create({
        id: 'ag_gov_named_carol',
        displayName: 'Carol',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '点名治理房间',
        members: [
          { rosterAgentId: lead.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
          { rosterAgentId: carol.id, roleInRoom: null },
        ],
      }) as GroupRoom;

      await groupService.postMessage(room.id, { content: '@Carol 请评审这个方案' });
      await waitUntil(() =>
        store.repos.messages.listByChannel(room.id).some((m) => m.senderType === 'agent'),
      );
      await groupService.whenIdle();

      const messages = store.repos.messages.listByChannel(room.id);
      const notice = messages.find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /Alice Lead/);
      assert.match(notice!.content, /Carol/);
      assert.doesNotMatch(notice!.content, /Bob/);
      assert.equal(messages.find((m) => m.senderType === 'agent')?.senderAgentId, carol.id);
      const started = eventBus
        .listEventsAfter(0)
        .events.filter(
          (ev) =>
            ev.event_type === 'group.turn_state' &&
            (ev.payload as Record<string, unknown>)['state'] === 'started',
        );
      assert.equal((started[0]!.payload as Record<string, unknown>)['speakerId'], carol.id);
      assert.equal((started[0]!.payload as Record<string, unknown>)['reasonCode'], 'agent_mention');
    } finally {
      await cleanup();
    }
  });

  it('skips an unavailable queued speaker mid-turn without dropping later available queued speakers', async () => {
    const { store, eventBus, groupService, ctrl, cleanup } = setupHarness();
    try {
      ctrl.setMode('manual');
      const ws = store.repos.workspaces.create({ id: 'ws_gov_queue', name: 'Queue WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_q_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_q_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const carol = store.repos.rosterAgents.create({
        id: 'ag_gov_q_carol',
        displayName: 'Carol',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '队列治理房间',
        members: [
          { rosterAgentId: alice.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
          { rosterAgentId: carol.id, roleInRoom: null },
        ],
      }) as GroupRoom;

      await groupService.postMessage(room.id, { content: '@Alice @Bob @Carol 请依次评审' });
      await waitUntil(() => ctrl.turnsStarted.length === 1);
      assert.equal(ctrl.turnsStarted[0]?.sessionId.includes(alice.id), true);

      // Bob is disabled while Alice is still speaking; Carol remains queued and available.
      store.repos.rosterAgents.update(bob.id, { enabled: false });
      ctrl.resolveNextTurn?.('Alice reply');
      await waitUntil(() => ctrl.turnsStarted.length === 2);
      assert.equal(ctrl.turnsStarted[1]?.sessionId.includes(carol.id), true);
      ctrl.resolveNextTurn?.('Carol reply');
      await waitUntil(
        () =>
          store.repos.messages.listByChannel(room.id).filter((m) => m.senderType === 'agent')
            .length >= 2,
      );
      await groupService.whenIdle();

      const messages = store.repos.messages.listByChannel(room.id);
      const notices = messages.filter((m) => m.senderType === 'system');
      assert.ok(
        notices.some(
          (m) =>
            m.content.includes('Bob') &&
            m.content.includes('已停用') &&
            m.content.includes('已跳过'),
        ),
      );
      assert.deepEqual(
        messages.filter((m) => m.senderType === 'agent').map((m) => m.senderAgentId),
        [alice.id, carol.id],
      );
      const started = eventBus
        .listEventsAfter(0)
        .events.filter(
          (ev) =>
            ev.event_type === 'group.turn_state' &&
            (ev.payload as Record<string, unknown>)['state'] === 'started',
        );
      assert.deepEqual(
        started.map((ev) => (ev.payload as Record<string, unknown>)['speakerId']),
        [alice.id, carol.id],
      );
    } finally {
      await cleanup();
    }
  });

  it('posts a skip notice for an @mention of a disabled member and routes to an available member', async () => {
    const { store, groupService, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_gov_dis_mention',
        name: 'Disabled Mention WS',
      });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_dm_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_dm_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '停用点名房间',
        members: [
          { rosterAgentId: alice.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
        ],
      }) as GroupRoom;
      store.repos.rosterAgents.update(bob.id, { enabled: false });

      await groupService.postMessage(room.id, { content: '@Bob 请评审' });
      await waitUntil(() =>
        store.repos.messages.listByChannel(room.id).some((m) => m.senderType === 'agent'),
      );
      await groupService.whenIdle();
      const messages = store.repos.messages.listByChannel(room.id);
      const notice = messages.find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /Bob/);
      assert.match(notice!.content, /已停用/);
      assert.match(notice!.content, /跳过/);
      assert.equal(messages.find((m) => m.senderType === 'agent')?.senderAgentId, alice.id);
    } finally {
      await cleanup();
    }
  });

  it('emits the Lead-degradation notice exactly once for a multi-speaker mentioned queue', async () => {
    const { store, groupService, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_once', name: 'Once WS' });
      const lead = store.repos.rosterAgents.create({
        id: 'ag_gov_once_lead',
        displayName: 'Lead Off',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_once_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const carol = store.repos.rosterAgents.create({
        id: 'ag_gov_once_carol',
        displayName: 'Carol',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '一次降级房间',
        members: [
          { rosterAgentId: lead.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
          { rosterAgentId: carol.id, roleInRoom: null },
        ],
      }) as GroupRoom;
      store.repos.rosterAgents.update(lead.id, { enabled: false });

      await groupService.postMessage(room.id, { content: '@Bob @Carol 看一下' });
      await waitUntil(
        () =>
          store.repos.messages.listByChannel(room.id).filter((m) => m.senderType === 'agent')
            .length >= 2,
      );
      await groupService.whenIdle();
      const messages = store.repos.messages.listByChannel(room.id);
      const leadNotices = messages.filter(
        (m) => m.senderType === 'system' && m.content.includes('Lead「Lead Off」当前暂不可发言'),
      );
      assert.equal(leadNotices.length, 1);
      assert.match(leadNotices[0]!.content, /本次由「Bob」发言/);
      assert.doesNotMatch(leadNotices[0]!.content, /Carol/);
    } finally {
      await cleanup();
    }
  });

  it('emits a skip notice when a teammate relays an @mention to an unavailable or disabled member', async () => {
    const { store, groupService, ctrl, cleanup } = setupHarness();
    try {
      ctrl.setMode('manual');
      const ws = store.repos.workspaces.create({ id: 'ws_gov_relay', name: 'Relay WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_relay_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_gov_relay_bob',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '接力治理房间',
        members: [
          { rosterAgentId: alice.id, roleInRoom: null },
          { rosterAgentId: bob.id, roleInRoom: null },
        ],
      }) as GroupRoom;
      store.repos.rosterAgents.update(bob.id, { enabled: false });

      await groupService.postMessage(room.id, { content: '@Alice 先说' });
      await waitUntil(() => ctrl.turnsStarted.length === 1);
      ctrl.resolveNextTurn?.('@Bob 请继续');
      await groupService.whenIdle();

      assert.equal(ctrl.turnsStarted.length, 1);
      const messages = store.repos.messages.listByChannel(room.id);
      const notice = messages.find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /Bob/);
      assert.match(notice!.content, /已停用/);
      assert.match(notice!.content, /跳过/);
      assert.equal(messages.filter((m) => m.senderType === 'agent').length, 1);
    } finally {
      await cleanup();
    }
  });

  it('treats a throwing availability resolver conservatively so the user message still persists and the turn runs', async () => {
    const { store, groupService, cleanup } = setupHarness(undefined, {
      resolveAgentAvailability: () => {
        throw new Error('cached report corrupted');
      },
    });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_throw', name: 'Throw WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_throw_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '探针异常房间',
        members: [{ rosterAgentId: alice.id, roleInRoom: null }],
      }) as GroupRoom;
      const posted = await groupService.postMessage(room.id, { content: '你好' });
      assert.equal(posted.triggeredTurnLoop, true);
      await waitUntil(() =>
        store.repos.messages.listByChannel(room.id).some((m) => m.senderType === 'agent'),
      );
      await groupService.whenIdle();
      assert.equal(store.repos.messages.listByChannel(room.id)[0]?.content, '你好');
      assert.equal(
        store.repos.messages.listByChannel(room.id).some((m) => m.senderType === 'agent'),
        true,
      );
    } finally {
      await cleanup();
    }
  });

  it('persists schema-valid failureReason metadata on failed group turns (rate_limited and error fallback)', async () => {
    const { store, groupService, envelopeRunner, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_failmeta', name: 'FailMeta WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_failmeta_alice',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '失败元数据房间',
        members: [{ rosterAgentId: alice.id, roleInRoom: null }],
      }) as GroupRoom;
      let mode: 'rate' | 'null' = 'rate';
      envelopeRunner.runTurn = async (input) => {
        const sessionId = buildGroupSessionId(input.room.id, input.agent.id);
        const nowIso = new Date().toISOString();
        return {
          status: 'failed',
          runId: 'run_fail_meta_1',
          sessionId,
          adapterId: input.agent.adapterId,
          message: null,
          inspectedFiles: [],
          recoveredFromStaleSession: false,
          completion:
            mode === 'rate'
              ? {
                  runId: 'run_fail_meta_1',
                  sessionId,
                  adapterId: input.agent.adapterId,
                  status: 'failed',
                  nativeSessionId: null,
                  processRunId: null,
                  logPath: null,
                  stderrPath: null,
                  text: '',
                  failureReason: 'rate_limited',
                  error: 'quota exceeded',
                  events: [],
                  startedAt: nowIso,
                  finishedAt: nowIso,
                }
              : null,
          error: mode === 'rate' ? 'quota exceeded' : 'driver crashed before start',
        };
      };

      await groupService.postMessage(room.id, { content: '第一次失败' });
      await groupService.whenIdle();
      const first = store.repos.messages
        .listByChannel(room.id)
        .find((m) => m.senderType === 'system');
      assert.ok(first !== undefined);
      const firstMeta = MessageMetadataSchema.parse(first!.metadata);
      assert.equal(firstMeta.failureReason, 'rate_limited');

      mode = 'null';
      await groupService.postMessage(room.id, { content: '第二次失败' });
      await groupService.whenIdle();
      const systemMessages = store.repos.messages
        .listByChannel(room.id)
        .filter((m) => m.senderType === 'system');
      assert.equal(systemMessages.length, 2);
      const secondMeta = MessageMetadataSchema.parse(systemMessages[1]!.metadata);
      assert.equal(secondMeta.failureReason, 'error');
    } finally {
      await cleanup();
    }
  });

  it('posts an explicit notice for a group room with zero members', async () => {
    const { store, groupService, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_empty', name: 'Empty WS' });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '空房间',
        members: [],
      }) as GroupRoom;
      const posted = await groupService.postMessage(room.id, { content: '有人吗' });
      assert.equal(posted.triggeredTurnLoop, false);
      await groupService.whenIdle();
      const messages = store.repos.messages.listByChannel(room.id);
      assert.equal(messages[0]?.senderType, 'user');
      const notice = messages.find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /暂无成员可以发言/);
      assert.match(notice!.content, /还没有成员/);
    } finally {
      await cleanup();
    }
  });

  it('posts an explicit notice when every group member is disabled (zero enabled participants)', async () => {
    const { store, groupService, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_gov_disabled', name: 'Disabled WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_gov_disabled_alice',
        displayName: 'Alice Disabled',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: '全停用房间',
        members: [{ rosterAgentId: alice.id, roleInRoom: null }],
      }) as GroupRoom;
      store.repos.rosterAgents.update(alice.id, { enabled: false });

      const posted = await groupService.postMessage(room.id, { content: '还有人吗' });
      assert.equal(posted.triggeredTurnLoop, false);
      await groupService.whenIdle();
      const messages = store.repos.messages.listByChannel(room.id);
      assert.equal(messages[0]?.senderType, 'user');
      const notice = messages.find((m) => m.senderType === 'system');
      assert.ok(notice !== undefined);
      assert.match(notice!.content, /暂无成员可以发言/);
      assert.match(notice!.content, /Alice Disabled/);
      assert.match(notice!.content, /已停用/);
      assert.equal(
        messages.some((m) => m.senderType === 'agent'),
        false,
      );
    } finally {
      await cleanup();
    }
  });

  it('validateMessageAttachments accepts own-channel image ids and rejects cross-channel, unknown, invalid, and oversized lists without posting', async () => {
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    let attachments!: ChannelAttachmentService;
    const { store, groupService, cleanup } = setupHarness(
      undefined,
      ({ statePaths, store: harnessStore }) => {
        attachments = new ChannelAttachmentService({
          localFs: nodeLocalFs,
          statePaths,
          channelsRepo: harnessStore.repos.channels,
        });
        return { channelAttachments: attachments };
      },
    );
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_attach_validate', name: 'Attach WS' });
      const channelA = groupService.createChannel(ws.id, { type: 'planner', title: 'A' });
      const channelB = groupService.createChannel(ws.id, { type: 'planner', title: 'B' });
      const saved = attachments.saveAttachment(channelA.id, {
        name: 'shot.png',
        mimeType: 'image/png',
        dataBase64: tinyPng.toString('base64'),
      });

      assert.doesNotThrow(() => groupService.validateMessageAttachments(channelA.id, [saved.id]));
      assert.doesNotThrow(() => groupService.validateMessageAttachments(channelB.id, undefined));
      assert.doesNotThrow(() => groupService.validateMessageAttachments(channelB.id, []));

      assert.throws(
        () => groupService.validateMessageAttachments(channelB.id, [saved.id]),
        (err: unknown) => {
          assert.ok(err instanceof DaemonServiceError);
          assert.equal(err.statusCode, 404);
          assert.equal(err.code, 'ATTACHMENT_NOT_FOUND');
          assert.equal(err.message.includes(channelA.id), false);
          assert.equal(err.message.includes(channelB.id), true);
          return true;
        },
      );
      assert.throws(
        () =>
          groupService.validateMessageAttachments(channelB.id, [
            'att_00000000-0000-4000-8000-000000000000',
          ]),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 404 &&
          err.code === 'ATTACHMENT_NOT_FOUND',
      );
      assert.throws(
        () => groupService.validateMessageAttachments(channelB.id, ['bad id']),
        (err: unknown) =>
          err instanceof DaemonServiceError && err.statusCode === 400 && err.code === 'INVALID_ID',
      );
      assert.throws(
        () =>
          groupService.validateMessageAttachments(
            channelA.id,
            Array.from({ length: 9 }, () => saved.id),
          ),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 400 &&
          err.code === 'TOO_MANY_ATTACHMENTS',
      );
      assert.equal(store.repos.messages.listByChannel(channelB.id).length, 0);
    } finally {
      await cleanup();
    }
  });
});
