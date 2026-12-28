import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { defaultCommandProbeRunner } from '../../adapters/host-probe/command-probe-runner.js';
// M5 ⑤ 契约测试（红→绿）：导演指令写侧（07 §7「导演指令：POST messages 接受 senderType:'director'」）。
// 断言：
//   1) 接受 senderType:'director' → 落库 senderType='director'、信封标场外（metadata.offstage）；
//   2) **不触发回合**（无 routing_decision / turn_state / agent 消息）；
//   3) 后续真实回合仍能看到这条场外指令（信封里以场外身份出现）；
//   4) user 消息行为不变；agent / system 写侧继续拒绝。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  type GroupRoom,
  type PlannerChannel,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { CodexQuotaClient } from '../../adapters/host-probe/codex-quota-client.js';
import { DoctorService } from '../doctor/doctor-service.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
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
import { DeltaEnvelopeRunner } from './delta-envelope.js';
import { GroupRouter } from './group-router.js';
import { GroupService } from './group-service.js';

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeInstantDriver(adapterId: AdapterId, prompts: string[]): AgentDriver {
  return {
    adapterId,
    capabilities: MOCK_CAPS,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: `/bin/fake-${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated' as const,
        availableModels: [],
        capabilities: MOCK_CAPS,
      };
    },
    startTurn(req: DriverTurnRequest): DriverTurnHandle {
      prompts.push(req.prompt ?? '');
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let notify: (() => void) | null = null;
      const nativeId = `native_${req.sessionId}`;
      const text = 'ok';
      const result = new Promise<DriverTurnResult>((resolve) => {
        queueMicrotask(() => {
          queue.push(
            createCanonicalEvent({
              type: 'turn_started',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              adapterId,
            }),
            createCanonicalEvent({
              type: 'text_delta',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              delta: text,
            }),
            createCanonicalEvent({
              type: 'turn_completed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: new Date().toISOString(),
              adapterId,
              nativeSessionId: nativeId,
            }),
          );
          closed = true;
          if (notify !== null) {
            const wake = notify;
            notify = null;
            wake();
          }
          resolve({
            runId: req.runId,
            sessionId: req.sessionId,
            adapterId,
            status: 'completed',
            nativeSessionId: nativeId,
            processRunId: req.runId,
            logPath: null,
            stderrPath: null,
            text,
            durationMs: 1,
            exitCode: 0,
          });
        });
      });

      async function* eventsIter(): AsyncIterableIterator<CanonicalAgentEvent> {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          if (closed) return;
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        }
      }

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: eventsIter(),
        result,
        async abort() {},
      };
    },
    async resolvePermission() {},
    async disposeSession() {},
  };
}

function setupHarness() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m5-director-'));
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
  const prompts: string[] = [];
  registry.register(makeInstantDriver('claude-code', prompts));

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
  const plannerWakeups: string[] = [];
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
    onPlannerMessage: (input) => {
      plannerWakeups.push(input.message.id === undefined ? 'unknown' : String(input.message.id));
      return true;
    },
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

  return { store, groupService, prompts, plannerWakeups, cleanup };
}

function listEvents(
  store: SqliteStore,
): Array<{ event_type: string; payload: Record<string, unknown> }> {
  return store.repos.eventsLog
    .listAfterSeq(0)
    .map((e) => ({ event_type: e.event_type, payload: e.payload as Record<string, unknown> }));
}

async function seedRoom(harness: ReturnType<typeof setupHarness>): Promise<{
  room: GroupRoom;
  plannerChannel: PlannerChannel;
}> {
  const { store, groupService } = harness;
  const ws = store.repos.workspaces.create({ id: 'ws_room', name: 'Room WS' });
  const alice = store.repos.rosterAgents.create({
    id: 'ag_alice',
    displayName: 'Alice',
    adapterId: 'claude-code',
  });
  store.repos.rosterAgents.create({ id: 'ag_bob', displayName: 'Bob', adapterId: 'claude-code' });
  const room = groupService.createChannel(ws.id, {
    type: 'group',
    title: '架构红蓝评审',
    members: [
      { rosterAgentId: alice.id, roleInRoom: null },
      { rosterAgentId: 'ag_bob', roleInRoom: null },
    ],
  }) as GroupRoom;
  const plannerChannel = groupService.createChannel(ws.id, {
    type: 'planner',
    title: '规划',
    plannerAgentId: alice.id,
  }) as PlannerChannel;
  return { room, plannerChannel };
}

describe('M5 ⑤ 导演指令写侧（07 §7）', { timeout: 60_000 }, () => {
  it('圆桌：director 落库 + 信封标场外 + 不触发回合；后续真实回合仍能看到它', async () => {
    const harness = setupHarness();
    try {
      const { room } = await seedRoom(harness);

      const res = await harness.groupService.postMessage(room.id, {
        content: '把注意力放到安全边界上。',
        senderType: 'director',
      });
      await harness.groupService.whenIdle();

      assert.equal(res.message.senderType, 'director');
      assert.equal(res.message.senderAgentId, null);
      assert.equal(res.triggeredTurnLoop, false, '导演指令不得触发回合');
      assert.equal(res.message.metadata.offstage, true, '信封必须标场外');
      assert.deepEqual(res.mentionedAgentIds, []);

      const events = listEvents(harness.store);
      assert.equal(
        events.filter((e) => e.event_type === 'group.routing_decision').length,
        0,
        '场外指令不得进入路由推导',
      );
      assert.equal(
        events.filter((e) => e.event_type === 'group.turn_state').length,
        0,
        '场外指令不得开启回合',
      );
      const messages = harness.store.repos.messages.listByChannel(room.id);
      assert.equal(messages.length, 1, '只有导演指令一条消息，没有 agent 回复');
      assert.equal(messages[0]!.senderType, 'director');

      // 后续真实回合仍然能看到这条场外指令（信封里以场外身份出现）。
      await harness.groupService.postMessage(room.id, { content: '@Alice 你怎么看？' });
      await harness.groupService.whenIdle();
      assert.ok(harness.prompts.length >= 1, 'user 消息必须触发回合');
      assert.ok(
        harness.prompts.some((p) => p.includes('把注意力放到安全边界上')),
        '场外指令必须出现在后续回合的信封里',
      );
      assert.equal(
        listEvents(harness.store).filter((e) => e.event_type === 'group.routing_decision').length,
        1,
        '只有 user 消息触发的那一次路由',
      );
    } finally {
      await harness.cleanup();
    }
  });

  it('规划频道：director 不唤醒规划者；user 行为不变', async () => {
    const harness = setupHarness();
    try {
      const { plannerChannel } = await seedRoom(harness);

      const director = await harness.groupService.postMessage(plannerChannel.id, {
        content: '场外备注：先别动数据库。',
        senderType: 'director',
      });
      assert.equal(director.triggeredTurnLoop, false);
      assert.equal(director.message.senderType, 'director');
      assert.equal(director.message.metadata.offstage, true);
      assert.deepEqual(harness.plannerWakeups, [], '场外指令不得唤醒规划者');

      const user = await harness.groupService.postMessage(plannerChannel.id, {
        content: '出一份执行计划',
      });
      assert.equal(user.triggeredTurnLoop, true);
      assert.equal(user.message.senderType, 'user');
      assert.equal(user.message.metadata.offstage, undefined);
      assert.equal(harness.plannerWakeups.length, 1);
    } finally {
      await harness.cleanup();
    }
  });

  it('agent / system 写侧继续拒绝（只有 user 与 director）', async () => {
    const harness = setupHarness();
    try {
      const { room } = await seedRoom(harness);
      for (const senderType of ['agent', 'system'] as const) {
        await assert.rejects(
          async () => {
            await harness.groupService.postMessage(room.id, { content: 'x', senderType });
          },
          (err: unknown) => {
            assert.equal((err as { code?: string }).code, 'INVALID_BODY');
            return true;
          },
        );
      }
    } finally {
      await harness.cleanup();
    }
  });
});
