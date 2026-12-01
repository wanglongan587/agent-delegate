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
  type PlannerChannel,
} from '@agent-delegate/shared';
import { EventBus } from '../bus/event-bus.js';
import { initializeStateRoot } from '../config/index.js';
import { SqliteStore } from '../db/sqlite-store.js';
import { CodexQuotaClient } from '../doctor/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { DriverRegistry } from '../drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../drivers/core/event-stream.js';
import { McpPermissionServer } from '../drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../drivers/core/permission-broker.js';
import type { AgentDriver, DriverTurnHandle, DriverTurnRequest, DriverTurnResult } from '../drivers/core/types.js';
import { SandboxMounter } from '../sandbox/sandbox-mounter.js';
import { DriverRunService } from '../server/driver-run-service.js';
import { DaemonServiceError } from '../services/service-errors.js';
import { BUILTIN_ROOM_TEMPLATES } from '../services/builtin-presets.js';
import { DeltaEnvelopeRunner, buildGroupSessionId } from './delta-envelope.js';
import { GroupRouter } from './group-router.js';
import { GroupService } from './group-service.js';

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

function setupHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-group-svc-'));
  const { paths: statePaths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
  const store = new SqliteStore({ dbPath: ':memory:' });
  const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
  const permissionBroker = new PermissionBroker({ repository: store.repos.permissionRequests });
  const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken });
  const mounter = new SandboxMounter({ statePaths, daemonToken, userHomeDir: tmp });
  const { driver, ctrl } = makeControllableDriver('claude-code');
  const registry = new DriverRegistry();
  registry.register(driver);

  const doctor = new DoctorService({
    registry,
    quotaClient: new CodexQuotaClient({ userHomeDir: tmp }),
    stateDir: statePaths.stateDir,
    supervisorBackend: 'process_group',
    sqliteWal: true,
    userHomeDir: tmp,
  });

  const driverRunService = new DriverRunService({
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
    roomAgentSessionsRepo: store.repos.roomAgentSessions,
    messagesRepo: store.repos.messages,
    driverRunService,
    statePaths,
    isStoreOpen: () => store.isOpen,
  });
  const router = new GroupRouter({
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

  return { tmp, store, eventBus, driverRunService, groupService, ctrl, cleanup };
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

      // Unknown workspace / unknown template
      assert.throws(
        () => groupService.createChannel('ws_missing', { title: 'Nope' }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 404 && e.code === 'WORKSPACE_NOT_FOUND',
      );
      assert.throws(
        () => groupService.createChannel(ws.id, { title: 'Bad Tpl', templateId: 'tpl_unknown' }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'UNKNOWN_TEMPLATE',
      );

      // Duplicate initial member -> 409, disabled -> 400, missing -> 404
      assert.throws(
        () =>
          groupService.createChannel(ws.id, {
            title: 'Dup',
            members: [{ rosterAgentId: ag1.id }, { rosterAgentId: ag1.id }],
          }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 409 && e.code === 'MEMBER_ALREADY_EXISTS',
      );
      assert.throws(
        () => groupService.createChannel(ws.id, { title: 'Off', members: [{ rosterAgentId: agDisabled.id }] }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'ROSTER_AGENT_DISABLED',
      );
      assert.throws(
        () => groupService.createChannel(ws.id, { title: 'Miss', members: [{ rosterAgentId: 'ag_none' }] }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 404 && e.code === 'ROSTER_AGENT_NOT_FOUND',
      );

      // Create GroupRoom from builtin template with initial member + custom maxAutoTurns override
      const debateTpl = BUILTIN_ROOM_TEMPLATES.find((t) => t.id === 'tpl_red_blue_debate')!;
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: 'Red-Blue Room',
        templateId: debateTpl.id,
        maxAutoTurns: 8,
        members: [{ rosterAgentId: ag1.id, roleInRoom: 'Blue Lead' }],
      }) as GroupRoom;
      GroupRoomSchema.parse(room);
      assert.equal(room.roomMode, 'debate');
      assert.equal(room.scenarioPrompt, debateTpl.scenarioPrompt);
      assert.equal(room.maxAutoTurns, 8);
      assert.equal(room.autoTurnsRemaining, 8);
      assert.equal(room.templateId, debateTpl.id);

      // Shrink maxAutoTurns -> clamps autoTurnsRemaining to <= new maxAutoTurns
      const shrunk = groupService.updateGroupRoom(room.id, { maxAutoTurns: 3 });
      assert.equal(shrunk.maxAutoTurns, 3);
      assert.equal(shrunk.autoTurnsRemaining, 3);

      // Create PlannerChannel & verify planner 400 guards
      assert.throws(
        () => groupService.createChannel(ws.id, { type: 'planner', title: 'Bad Planner', plannerAgentId: agDisabled.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'ROSTER_AGENT_DISABLED',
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
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );
      assert.throws(
        () => groupService.addMember(planner.id, { rosterAgentId: ag2.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );
      assert.throws(
        () => groupService.updateMember(planner.id, ag2.id, { roleInRoom: 'X' }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );
      await assert.rejects(
        () => groupService.removeMember(planner.id, ag2.id),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );

      // Member CRUD on group room
      assert.throws(
        () => groupService.addMember(room.id, { rosterAgentId: ag1.id }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 409 && e.code === 'MEMBER_ALREADY_EXISTS',
      );
      const added = groupService.addMember(room.id, { rosterAgentId: ag2.id, roleInRoom: 'Red Challenger' });
      assert.equal(added.roleInRoom, 'Red Challenger');
      const updatedMember = groupService.updateMember(room.id, ag2.id, { roleInRoom: 'Chief Challenger' });
      assert.equal(updatedMember.roleInRoom, 'Chief Challenger');
      assert.equal(groupService.listMembers(room.id).length, 2);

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

  it('Multi-turn @mention L0 routing, director cue (no direct reply), autoTurnsRemaining pause, continue, and mid-turn pause abort', async () => {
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
        maxAutoTurns: 2,
        members: [
          { rosterAgentId: alice.id, roleInRoom: 'Architect' },
          { rosterAgentId: bob.id, roleInRoom: 'Reviewer' },
        ],
      }) as GroupRoom;

      // Posting to planner stores user message with triggeredTurnLoop: false
      const plannerPost = await groupService.postMessage(planner.id, { content: 'Plan feature X' });
      assert.equal(plannerPost.triggeredTurnLoop, false);
      assert.equal(plannerPost.autoTurnsRemaining, null);

      // Director cue rejects planner, persists on group without triggering direct reply
      await assert.rejects(
        () => groupService.postDirectorInstruction(planner.id, { content: 'No cues here' }),
        (e: unknown) => e instanceof DaemonServiceError && e.statusCode === 400 && e.code === 'INVALID_CHANNEL_TYPE',
      );
      const dirRes = await groupService.postDirectorInstruction(room.id, {
        content: 'Scene shift: security audit deadline moved to tomorrow.',
      });
      assert.equal(dirRes.message.senderType, 'director');
      assert.equal(dirRes.triggeredTurnLoop, false);
      assert.equal(ctrl.turnsStarted.length, 0);

      // User @mentions Bob -> L0 routes turn 1 to Bob, turn 2 to Alice (fallback round-robin), then pauses at 0!
      const userPost = await groupService.postMessage(room.id, {
        content: 'Hey @Bob, please start the security review.',
      });
      assert.equal(userPost.triggeredTurnLoop, true);
      assert.deepEqual(userPost.mentionedAgentIds, [bob.id]);
      assert.equal(userPost.autoTurnsRemaining, 2);

      await waitUntil(() => {
        const ch = store.repos.channels.findById(room.id) as GroupRoom | null;
        return ch !== null && ch.isPausedForUser && ch.autoTurnsRemaining === 0;
      });
      await groupService.whenIdle();

      const msgs = groupService.listMessages(room.id);
      assert.equal(msgs.length, 4); // director + user + bob + alice
      assert.equal(msgs[2]!.senderAgentId, bob.id);
      assert.equal(msgs[3]!.senderAgentId, alice.id);

      // Continue 1 more turn (should resume, run Bob, and pause again)
      const contRes = await groupService.continueGroupRoom(room.id, { turns: 1 });
      assert.equal(contRes.triggeredTurnLoop, true);
      assert.equal(contRes.channel.autoTurnsRemaining, 1);

      await waitUntil(() => {
        const ch = store.repos.channels.findById(room.id) as GroupRoom | null;
        return ch !== null && ch.isPausedForUser && ch.autoTurnsRemaining === 0;
      });
      await groupService.whenIdle();
      assert.equal(groupService.listMessages(room.id).length, 5);

      // Mid-turn pause aborts in-flight driver run cleanly
      ctrl.setMode('manual');
      const startedBeforePause = store.repos.eventsLog
        .listAfterSeq(0)
        .filter(
          (e) =>
            e.event_type === 'group.turn_state' &&
            (e.payload as { state?: string }).state === 'started',
        ).length;
      await groupService.postMessage(room.id, { content: 'Start another turn so we can pause mid-flight.' });
      await waitUntil(
        () =>
          store.repos.eventsLog
            .listAfterSeq(0)
            .filter(
              (e) =>
                e.event_type === 'group.turn_state' &&
                (e.payload as { state?: string }).state === 'started',
            ).length > startedBeforePause,
      );

      const paused = await groupService.pauseGroupRoom(room.id);
      assert.equal(paused.channel.isPausedForUser, true);
      assert.equal(paused.abortedRunIds.length, 1);
      await groupService.whenIdle();

      // No message was persisted for the aborted turn
      assert.equal(groupService.listMessages(room.id).length, 6); // 5 + user msg
    } finally {
      await cleanup();
    }
  });

  it('Mid-turn director cue via GroupService is delivered to active speaker on next turn, and updateGroupRoom(isPausedForUser:true) aborts active run', async () => {
    const { store, groupService, ctrl, cleanup } = setupHarness();
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_mid_svc', name: 'Mid Svc WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_alice_mid',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const bob = store.repos.rosterAgents.create({
        id: 'ag_bob_mid',
        displayName: 'Bob',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: 'Mid Cue Svc Room',
        maxAutoTurns: 3,
        members: [
          { rosterAgentId: alice.id, roleInRoom: 'Architect' },
          { rosterAgentId: bob.id, roleInRoom: 'Reviewer' },
        ],
      }) as GroupRoom;

      ctrl.setMode('manual');
      await groupService.postMessage(room.id, {
        content: 'Hey @Alice start the review.',
      });
      await waitUntil(() => ctrl.turnsStarted.length === 1);

      // Post director cue while Alice's Turn 1 is in flight (triggeredTurnLoop: false)
      const cueRes = await groupService.postDirectorInstruction(room.id, {
        content: 'LIVE_MID_TURN_CUE_ALPHA',
      });
      assert.equal(cueRes.triggeredTurnLoop, false);

      // Finish Alice Turn 1, then Bob Turn 2, then Alice Turn 3
      ctrl.resolveNextTurn?.('Alice Turn 1 reply');
      await waitUntil(() => ctrl.turnsStarted.length === 2);
      ctrl.resolveNextTurn?.('Bob Turn 2 reply');
      await waitUntil(() => ctrl.turnsStarted.length === 3);
      ctrl.resolveNextTurn?.('Alice Turn 3 reply');

      await waitUntil(() => {
        const ch = store.repos.channels.findById(room.id) as GroupRoom | null;
        return ch !== null && ch.isPausedForUser && ch.autoTurnsRemaining === 0;
      });
      await groupService.whenIdle();

      const aliceTurn3Req = ctrl.turnsStarted[2]!;
      assert.equal(aliceTurn3Req.agentId, alice.id);
      assert.match(aliceTurn3Req.prompt, /\[🎬 Director\]: LIVE_MID_TURN_CUE_ALPHA/);
      assert.match(aliceTurn3Req.prompt, /\[Bob\]: Bob Turn 2 reply/);
      assert.doesNotMatch(aliceTurn3Req.prompt, /Alice Turn 1 reply/);

      // Also verify updateGroupRoom({ isPausedForUser: true }) aborts active run cleanly
      await groupService.continueGroupRoom(room.id, { turns: 1 });
      await waitUntil(() => ctrl.turnsStarted.length === 4);
      const patched = groupService.updateGroupRoom(room.id, { isPausedForUser: true });
      assert.equal(patched.isPausedForUser, true);
      await groupService.whenIdle();
      assert.equal(ctrl.turnsStarted.length, 4);
    } finally {
      await cleanup();
    }
  });

  it('AUD-P1-03: pauseGroupRoom concurrent with continueGroupRoom does not abort new turn or emit stale paused/idle events', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-group-p1-03-'));
    const { paths: statePaths, daemonToken } = initializeStateRoot(path.join(tmp, 'state'));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog, isStoreOpen: () => store.isOpen });
    const permissionBroker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker, daemonToken });
    const mounter = new SandboxMounter({ statePaths, daemonToken, userHomeDir: tmp });

    let releaseFirstAbort!: () => void;
    const firstAbortGate = new Promise<void>((r) => {
      releaseFirstAbort = r;
    });
    const turnAborted: boolean[] = [];
    const finishTurn: Array<(text: string) => void> = [];
    let turnNum = 0;

    const slowAbortDriver: AgentDriver = {
      adapterId: 'claude-code',
      capabilities: MOCK_CAPS,
      async probe() {
        return {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/bin/fake-claude',
          version: '1.0.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: MOCK_CAPS,
        };
      },
      startTurn(req): DriverTurnHandle {
        const myIdx = turnNum++;
        turnAborted[myIdx] = false;
        const queue: CanonicalAgentEvent[] = [];
        let wake: (() => void) | null = null;
        let closed = false;
        let settled = false;
        let resolveRes!: (r: DriverTurnResult) => void;
        const result = new Promise<DriverTurnResult>((r) => {
          resolveRes = r;
        });

        const close = () => {
          closed = true;
          wake?.();
        };
        const finish = (status: DriverTurnResult['status'], text = '') => {
          if (settled) return;
          settled = true;
          const ts = new Date().toISOString();
          if (status === 'completed') {
            queue.push(
              createCanonicalEvent({
                type: 'text_delta',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: ts,
                delta: text,
              }),
            );
            queue.push(
              createCanonicalEvent({
                type: 'turn_completed',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: ts,
                nativeSessionId: `nat_${myIdx}`,
              }),
            );
          } else {
            queue.push(
              createCanonicalEvent({
                type: 'turn_failed',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: ts,
                reason: 'aborted',
                message: 'aborted',
              }),
            );
          }
          close();
          resolveRes({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId: 'claude-code',
            status,
            nativeSessionId: status === 'completed' ? `nat_${myIdx}` : null,
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text,
            durationMs: 2,
            exitCode: status === 'completed' ? 0 : null,
            ...(status !== 'completed' ? { failureReason: 'aborted', errorMessage: 'aborted' } : {}),
          });
        };

        queueMicrotask(() => {
          queue.push(
            createCanonicalEvent({
              type: 'turn_started',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              adapterId: 'claude-code',
            }),
          );
          wake?.();
          finishTurn[myIdx] = (text: string) => finish('completed', text);
        });

        async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
          let i = 0;
          while (!closed || i < queue.length) {
            if (i < queue.length) {
              yield queue[i++]!;
            } else {
              await new Promise<void>((r) => {
                wake = r;
              });
            }
          }
        }

        return {
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId: 'claude-code',
          events: events(),
          result,
          async abort() {
            turnAborted[myIdx] = true;
            if (myIdx === 0) {
              await firstAbortGate;
            }
            finish('aborted');
          },
        };
      },
      async resolvePermission() {},
      async disposeSession() {},
    };

    const registry = new DriverRegistry();
    registry.register(slowAbortDriver);
    const doctor = new DoctorService({
      registry,
      quotaClient: new CodexQuotaClient({ userHomeDir: tmp }),
      stateDir: statePaths.stateDir,
      supervisorBackend: 'process_group',
      sqliteWal: true,
      userHomeDir: tmp,
    });
    const driverRunService = new DriverRunService({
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
      envelopeRunner: new DeltaEnvelopeRunner({
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        messagesRepo: store.repos.messages,
        driverRunService,
        statePaths,
        isStoreOpen: () => store.isOpen,
      }),
      router: new GroupRouter({ driverRunService, doctorService: doctor }),
      isStoreOpen: () => store.isOpen,
    });

    try {
      const ws = store.repos.workspaces.create({ id: 'ws_p103', name: 'PauseRace WS' });
      const alice = store.repos.rosterAgents.create({
        id: 'ag_alice_p103',
        displayName: 'Alice',
        adapterId: 'claude-code',
      });
      const room = groupService.createChannel(ws.id, {
        type: 'group',
        title: 'Pause Race Room',
        maxAutoTurns: 2,
        members: [{ rosterAgentId: alice.id }],
      }) as GroupRoom;

      await groupService.postMessage(room.id, { content: '@Alice turn 0' });
      await waitUntil(() => finishTurn[0] !== undefined);

      // Start pauseGroupRoom (suspends inside slowAbortDriver.abort() for turn 0)
      const pausePromise = groupService.pauseGroupRoom(room.id);
      await waitUntil(() => turnAborted[0] === true);

      // Concurrently resume via continueGroupRoom while pausePromise is still suspended!
      const contRes = await groupService.continueGroupRoom(room.id, { turns: 1 });
      assert.equal(contRes.channel.isPausedForUser, false);
      const seqAtResume = store.repos.eventsLog.listAfterSeq(0).slice(-1)[0]?.seq_id ?? 0;

      // Release turn 0's abort gate -> pausePromise resolves without polluting the new turn!
      releaseFirstAbort();
      const pauseRes = await pausePromise;
      assert.equal(pauseRes.abortedRunIds.length, 1);

      // New turn (turn 1) starts and is NOT aborted!
      await waitUntil(() => finishTurn[1] !== undefined);
      assert.equal(turnAborted[1], false);
      const eventsBetweenResumeAndTurn1 = store.repos.eventsLog.listAfterSeq(seqAtResume);
      assert.equal(
        eventsBetweenResumeAndTurn1.some((e) => e.event_type === 'group.paused_for_user'),
        false,
        'Superseded pauseGroupRoom must NOT emit stale group.paused_for_user after group.resumed',
      );
      assert.equal(
        eventsBetweenResumeAndTurn1.some(
          (e) =>
            e.event_type === 'group.turn_state' &&
            (e.payload as { state?: string }).state === 'idle',
        ),
        false,
        'Superseded pauseGroupRoom must NOT emit stale idle turn_state after group.resumed',
      );

      finishTurn[1]!('Alice resumed reply');
      await groupService.whenIdle();
      const msgs = groupService.listMessages(room.id);
      assert.ok(msgs.some((m) => m.senderType === 'agent' && m.content === 'Alice resumed reply'));
    } finally {
      groupService.abortAll();
      await driverRunService.disposeAll();
      await groupService.whenIdle();
      mcpServer.close();
      permissionBroker.disposeAll();
      eventBus.close();
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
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
        maxAutoTurns: 2,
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
      assert.match(fs.readFileSync(path.join(turn1Req.sandboxDir, 'system-prompt.md'), 'utf8'), /tdd/);

      ctrl.resolveNextTurn?.('Alice Turn 1 done');
      await waitUntil(() => ctrl.turnsStarted.length === 2);

      // Turn 2 (Bob, who permanently owns 'tdd') keeps 'tdd'
      const turn2Req = ctrl.turnsStarted[1]!;
      assert.equal(turn2Req.agentId, bob.id);
      assert.ok(turn2Req.sandboxDir !== undefined);
      assert.equal(fs.existsSync(path.join(turn2Req.sandboxDir, 'skills', 'tdd')), true);
      ctrl.resolveNextTurn?.('Bob Turn 2 done');

      await waitUntil(() => {
        const ch = store.repos.channels.findById(room.id) as GroupRoom | null;
        return ch !== null && ch.isPausedForUser;
      });
      await groupService.whenIdle();

      // New user message WITHOUT /tdd mentioning @Alice -> Alice Turn 3 MUST unmount 'tdd' while retaining 'domain-perm'!
      groupService.updateGroupRoom(room.id, { maxAutoTurns: 1 });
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
});
