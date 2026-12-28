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
  type Channel,
  type GroupRoom,
  type PlannerChannel,
  type RequirementCard,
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
import { createM4Routes, HttpRequestError } from '../../transport/http/index.js';
import { DriverRunService } from '../runs/index.js';
import { DeltaEnvelopeRunner } from './delta-envelope.js';
import { GroupRouter } from './group-router.js';
import { GroupService } from './group-service.js';
import { RequirementCardService } from './requirement-card-service.js';

/**
 * M3 契约测试（daemon 侧）：C2-A 路由理由 + C4-A 需求卡。
 * 依据：07-FINAL-DESIGN §7「路由理由」「需求卡」；M3-WORKNOTES §4 C2/C4。
 */

const MOCK_CAPS = {
  interactiveApproval: true,
  mcpStreamableHttp: true,
  mcpStdio: true,
  persistentProcess: true,
} as const;

function makeInstantDriver(adapterId: AdapterId, replyText: () => string): AgentDriver {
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
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let notify: (() => void) | null = null;
      const nativeId = `native_${req.sessionId}`;
      const text = replyText();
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
          if (closed) {
            return;
          }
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

function setupHarness(replyText: () => string = () => 'ok') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ad-m3-room-'));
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
  registry.register(makeInstantDriver('claude-code', replyText));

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
  });

  const requirementCards = new RequirementCardService({
    requirementCardsRepo: store.repos.requirementCards,
    channelsRepo: store.repos.channels,
    channelMembersRepo: store.repos.channelMembers,
    messagesRepo: store.repos.messages,
    rosterAgentsRepo: store.repos.rosterAgents,
    groups: groupService,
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

  return { store, eventBus, groupService, requirementCards, cleanup };
}

interface EventRow {
  readonly event_type: string;
  readonly payload: Record<string, unknown>;
}

function listEvents(store: SqliteStore): EventRow[] {
  return store.repos.eventsLog
    .listAfterSeq(0)
    .map((e) => ({ event_type: e.event_type, payload: e.payload as Record<string, unknown> }));
}

function routingDecisions(store: SqliteStore): Array<Record<string, unknown>> {
  return listEvents(store)
    .filter((e) => e.event_type === 'group.routing_decision')
    .map((e) => e.payload);
}

function turnStates(store: SqliteStore, state: string): Array<Record<string, unknown>> {
  return listEvents(store)
    .filter((e) => e.event_type === 'group.turn_state' && e.payload['state'] === state)
    .map((e) => e.payload);
}

async function seedRoom(
  harness: ReturnType<typeof setupHarness>,
  options: { readonly members?: readonly string[] } = {},
): Promise<{ ws: { id: string }; room: GroupRoom; alice: { id: string }; bob: { id: string } }> {
  const { store, groupService } = harness;
  const ws = store.repos.workspaces.create({ id: 'ws_room', name: 'Room WS' });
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
  const memberIds = options.members ?? [alice.id, bob.id];
  const room = groupService.createChannel(ws.id, {
    type: 'group',
    title: '架构红蓝评审',
    members: memberIds.map((id) => ({ rosterAgentId: id, roleInRoom: null })),
  }) as GroupRoom;
  return { ws, room, alice, bob };
}

describe('M3 C2-A · 路由理由与发言者契约（daemon）', { timeout: 60_000 }, () => {
  it('@点名：routing_decision 带 reasonCode=agent_mention；turn_state started 带 speakerId + reasonCode + reason', async () => {
    const harness = setupHarness();
    try {
      const { room, bob } = await seedRoom(harness);
      await harness.groupService.postMessage(room.id, { content: '@Bob 先说' });
      await harness.groupService.whenIdle();

      const decisions = routingDecisions(harness.store);
      assert.equal(decisions.length, 1);
      const decision = decisions[0]!['decision'] as Record<string, unknown>;
      assert.equal(decision['reasonCode'], 'agent_mention');
      assert.equal(typeof decision['reason'], 'string');
      assert.deepEqual(decision['nextSpeakerIds'], [bob.id]);

      const started = turnStates(harness.store, 'started');
      assert.equal(started.length, 1);
      assert.equal(started[0]!['speakerId'], bob.id);
      assert.equal(started[0]!['rosterAgentId'], bob.id);
      assert.equal(started[0]!['reasonCode'], 'agent_mention');
      assert.equal(typeof started[0]!['reason'], 'string');
      assert.ok((started[0]!['reason'] as string).length > 0);
    } finally {
      await harness.cleanup();
    }
  });

  it('@所有人：reasonCode=everyone_mention', async () => {
    const harness = setupHarness();
    try {
      const { room } = await seedRoom(harness);
      await harness.groupService.postMessage(room.id, { content: '@所有人 请看' });
      await harness.groupService.whenIdle();

      const decisions = routingDecisions(harness.store);
      assert.equal(decisions.length, 1);
      assert.equal(
        (decisions[0]!['decision'] as Record<string, unknown>)['reasonCode'],
        'everyone_mention',
      );
      assert.equal(turnStates(harness.store, 'started').length, 2);
    } finally {
      await harness.cleanup();
    }
  });

  it('默认回复策略指定成员：reasonCode=default_responder；成员不可用时 default_responder_unavailable', async () => {
    const harness = setupHarness();
    try {
      const { room, bob } = await seedRoom(harness);
      harness.groupService.updateChannel(room.id, {
        defaultResponderMode: 'member',
        defaultResponderMemberId: bob.id,
      });
      await harness.groupService.postMessage(room.id, { content: '没有点名' });
      await harness.groupService.whenIdle();
      const first = routingDecisions(harness.store);
      assert.equal(
        (first[0]!['decision'] as Record<string, unknown>)['reasonCode'],
        'default_responder',
      );
      assert.equal(turnStates(harness.store, 'started')[0]!['speakerId'], bob.id);

      // 指定成员被停用 → 回退 Lead，理由如实标注
      harness.store.repos.rosterAgents.update(bob.id, { enabled: false });
      await harness.groupService.postMessage(room.id, { content: '还是没有点名' });
      await harness.groupService.whenIdle();
      const all = routingDecisions(harness.store);
      const second = all[all.length - 1]!['decision'] as Record<string, unknown>;
      assert.equal(second['reasonCode'], 'default_responder_unavailable');
      assert.equal(second['isLeadFallback'], true);
    } finally {
      await harness.cleanup();
    }
  });

  it('发言里 @点名 → 接力回合 reasonCode=relay_mention', async () => {
    const harness = setupHarness(() => '@Bob 你怎么看');
    try {
      const { room, alice, bob } = await seedRoom(harness);
      await harness.groupService.postMessage(room.id, { content: '@Alice 先说' });
      await harness.groupService.whenIdle();

      const started = turnStates(harness.store, 'started');
      assert.equal(started.length, 2);
      assert.equal(started[0]!['speakerId'], alice.id);
      assert.equal(started[0]!['reasonCode'], 'agent_mention');
      assert.equal(started[1]!['speakerId'], bob.id);
      assert.equal(started[1]!['reasonCode'], 'relay_mention');
      assert.equal(typeof started[1]!['reason'], 'string');
    } finally {
      await harness.cleanup();
    }
  });
});

describe('M3 C4-A · 需求卡服务（daemon）', { timeout: 60_000 }, () => {
  it('V10 迁移为 requirement_cards 增加 unresolved_json 列', async () => {
    const harness = setupHarness();
    try {
      const columns = harness.store
        .queryAll<Record<string, unknown>>('PRAGMA table_info(requirement_cards)')
        .map((row) => String(row['name']));
      assert.ok(columns.includes('unresolved_json'), `columns=${columns.join(',')}`);
    } finally {
      await harness.cleanup();
    }
  });

  it('从圆桌真实派生：背景=首条用户发言、未决=未回应点名、相关路径=消息 metadata；已敲定/排除范围如实为空', async () => {
    const harness = setupHarness(() => '我同意抽函数');
    try {
      const { room, alice, bob } = await seedRoom(harness);
      await harness.groupService.postMessage(room.id, {
        content: '@Bob 路径穿越那条谁来校验？',
      });
      await harness.groupService.whenIdle();

      // 给 Bob 的发言补上真实 metadata（由真实回合产生的消息再叠加 inspectedFiles 供派生使用）
      const messages = harness.groupService.listMessages(room.id);
      assert.equal(messages.length, 2);
      harness.store.repos.messages.create({
        channelId: room.id,
        senderType: 'agent',
        senderAgentId: bob.id,
        content: '我看一下 parser',
        metadata: {
          inspectedFiles: ['src/engine/parser.ts'],
          changedFiles: [
            { path: 'src/engine/render.ts', status: 'modified', added: 1, removed: 0 },
          ],
        },
        createdAt: new Date().toISOString(),
      });

      // 第二条用户消息点名 Alice，且不触发回合（triggerTurnLoop: false）→ Alice 此后没有发言 → 未决
      await harness.groupService.postMessage(room.id, {
        content: '@Alice 这条你怎么看？',
        triggerTurnLoop: false,
      });
      await harness.groupService.whenIdle();

      const card: RequirementCard = harness.requirementCards.createFromRoom(room.id, {});
      assert.equal(card.title, '架构红蓝评审');
      assert.equal(card.backgroundGoal, '@Bob 路径穿越那条谁来校验？');
      assert.deepEqual(card.agreedDecisions, []);
      assert.deepEqual(card.excludedScope, []);
      assert.deepEqual(card.relatedCodePaths, ['src/engine/parser.ts', 'src/engine/render.ts']);
      assert.equal(card.status, 'draft');
      assert.equal(card.sourceGroupRoomId, room.id);
      assert.equal(card.targetPlannerChannelId, null);
      assert.ok(card.sourceMessageIds.length >= 1);

      // 未决 = 被点名且此后未发言：只有 Alice（Bob 被点名后已发言）
      assert.equal(card.unresolved.length, 1);
      assert.match(card.unresolved[0]!, /Alice/);
      assert.ok(
        !card.unresolved.some((entry) => entry.includes('Bob')),
        card.unresolved.join(' | '),
      );
      assert.ok(alice.id.length > 0);
    } finally {
      await harness.cleanup();
    }
  });

  it('空圆桌 / 非群聊频道被拒绝（不编造卡片）', async () => {
    const harness = setupHarness();
    try {
      const { ws, room } = await seedRoom(harness);
      assert.throws(() => harness.requirementCards.createFromRoom(room.id, {}), {
        code: 'ROOM_HAS_NO_MESSAGES',
      });

      const planner = harness.groupService.createChannel(ws.id, {
        type: 'planner',
        title: '规划',
      }) as PlannerChannel;
      assert.throws(() => harness.requirementCards.createFromRoom(planner.id, {}), {
        code: 'NOT_A_GROUP_ROOM',
      });
    } finally {
      await harness.cleanup();
    }
  });

  it('转交：新建干净规划频道（只有这张卡）+ 状态 handed_off + 可按 target 查回；重复转交 409', async () => {
    const harness = setupHarness();
    try {
      const { room, alice } = await seedRoom(harness);
      await harness.groupService.postMessage(room.id, { content: '@Alice 你怎么看' });
      await harness.groupService.whenIdle();
      const card = harness.requirementCards.createFromRoom(room.id, {});

      const handoff = await harness.requirementCards.handoff(card.id);
      assert.equal(handoff.card.status, 'handed_off');
      assert.equal(handoff.card.targetPlannerChannelId, handoff.channel.id);
      assert.equal(handoff.channel.type, 'planner');
      assert.equal(handoff.channel.workspaceId, room.workspaceId);
      assert.equal(handoff.message.metadata.requirementCardId, card.id);

      // 新频道只有一条消息（就是这张卡）
      const newMessages = harness.groupService.listMessages(handoff.channel.id);
      assert.equal(newMessages.length, 1);
      assert.equal(newMessages[0]!.id, handoff.message.id);
      assert.match(newMessages[0]!.content, /未决/);
      assert.match(newMessages[0]!.content, /相关路径/);

      // 圆桌侧仍可按 source 查到（已转交态）；新频道按 target 查到同一张卡
      const bySource = harness.requirementCards.listByChannel(room.id, 'source');
      assert.equal(bySource.length, 1);
      assert.equal(bySource[0]!.status, 'handed_off');
      const byTarget = harness.requirementCards.listByChannel(handoff.channel.id, 'target');
      assert.equal(byTarget.length, 1);
      assert.equal(byTarget[0]!.id, card.id);

      await assert.rejects(() => harness.requirementCards.handoff(card.id), {
        code: 'REQUIREMENT_CARD_ALREADY_HANDED_OFF',
      });
      await assert.rejects(() => harness.requirementCards.handoff('card_missing'), {
        code: 'REQUIREMENT_CARD_NOT_FOUND',
      });
      assert.ok(alice.id.length > 0);
    } finally {
      await harness.cleanup();
    }
  });
});

describe('M3 C4-A · 需求卡路由（createM4Routes）', { timeout: 60_000 }, () => {
  function makeCtx(input: {
    readonly method: string;
    readonly path: string;
    readonly params: Record<string, string>;
    readonly query?: string;
    readonly body?: unknown;
  }) {
    const sent: Array<{ status: number; payload: unknown }> = [];
    const ctx = {
      req: {} as never,
      res: {} as never,
      method: input.method,
      pathname: input.path,
      searchParams: new URLSearchParams(input.query ?? ''),
      params: input.params,
      securityPolicy: {} as never,
      async readJsonBody<T>(): Promise<T> {
        return input.body as T;
      },
      sendJson(status: number, payload: unknown) {
        sent.push({ status, payload });
      },
      sendError(status: number, code: string, message: string): never {
        throw new HttpRequestError(status, code, message);
      },
    };
    return { ctx, sent };
  }

  function findRoute(routes: ReturnType<typeof createM4Routes>, method: string, routePath: string) {
    const route = routes.find((r) => r.path === routePath && r.method === method);
    assert.ok(route !== undefined, `route ${method} ${routePath} not registered`);
    return route;
  }

  it('POST/GET/POST(handoff) 三条路由存在且 DTO 形状正确；非法 role 400', async () => {
    const harness = setupHarness();
    try {
      const { room } = await seedRoom(harness);
      await harness.groupService.postMessage(room.id, { content: '@Alice 你怎么看' });
      await harness.groupService.whenIdle();

      const routes = createM4Routes({
        groups: harness.groupService,
        requirementCards: harness.requirementCards,
      });

      const create = makeCtx({
        method: 'POST',
        path: '/api/channels/ch_room/requirement-cards',
        params: { id: room.id },
        body: {},
      });
      await findRoute(routes, 'POST', '/api/channels/:id/requirement-cards').handler(create.ctx);
      assert.equal(create.sent.length, 1);
      assert.equal(create.sent[0]!.status, 201);
      const created = create.sent[0]!.payload as { card: RequirementCard };
      assert.equal(created.card.status, 'draft');

      const list = makeCtx({
        method: 'GET',
        path: '/api/channels/ch_room/requirement-cards',
        params: { id: room.id },
        query: 'role=source',
      });
      await findRoute(routes, 'GET', '/api/channels/:id/requirement-cards').handler(list.ctx);
      assert.equal(list.sent[0]!.status, 200);
      assert.equal((list.sent[0]!.payload as { cards: RequirementCard[] }).cards.length, 1);

      const badRole = makeCtx({
        method: 'GET',
        path: '/api/channels/ch_room/requirement-cards',
        params: { id: room.id },
        query: 'role=other',
      });
      await assert.rejects(
        async () => {
          await findRoute(routes, 'GET', '/api/channels/:id/requirement-cards').handler(
            badRole.ctx,
          );
        },
        { code: 'INVALID_QUERY' },
      );

      const handoff = makeCtx({
        method: 'POST',
        path: '/api/requirement-cards/card_x/handoff',
        params: { id: created.card.id },
        body: {},
      });
      await findRoute(routes, 'POST', '/api/requirement-cards/:id/handoff').handler(handoff.ctx);
      assert.equal(handoff.sent[0]!.status, 200);
      const handed = handoff.sent[0]!.payload as {
        card: RequirementCard;
        channel: Channel;
        message: { metadata: { requirementCardId?: string } };
      };
      assert.equal(handed.card.status, 'handed_off');
      assert.equal(handed.channel.type, 'planner');
      assert.equal(handed.message.metadata.requirementCardId, created.card.id);
    } finally {
      await harness.cleanup();
    }
  });
});
