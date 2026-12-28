import { memoryFilesAdapter } from '../../adapters/local-fs/memory-files.js';
import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import { defaultVerifyCommandRunner } from '../../adapters/git-overlay/verify-command-runner.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  type AdapterId,
  type CanonicalAgentEvent,
  DEFAULT_DRIVER_CAPABILITIES,
  type PlannerChannel,
} from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/event-bus.js';
import { initializeStateRoot } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { DriverRegistry } from '../../adapters/drivers/core/driver-registry.js';
import { createCanonicalEvent } from '../../adapters/drivers/core/event-stream.js';
import type { ActiveMcpSession } from '../../adapters/drivers/core/mcp-permission-server.js';
import { McpPermissionServer } from '../../adapters/drivers/core/mcp-permission-server.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import type {
  AgentDriver,
  DriverTurnHandle,
  DriverTurnRequest,
  DriverTurnResult,
} from '../../adapters/drivers/core/types.js';
import { GroupRouter } from '../rooms/group-router.js';
import { DeltaEnvelopeRunner } from '../rooms/delta-envelope.js';
import { GroupService } from '../rooms/group-service.js';
import { RoutingGroupService } from '../routing/routing-group-service.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../runs/index.js';
import { ChannelQueueService } from '../workspaces/channel-queue-service.js';
import { RosterService } from '../workspaces/roster-service.js';
import { buildPlannerSessionId } from './dag-orchestrator-types.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { PlanService } from './plan-service.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { TaskTriageRouter } from '../routing/task-triage-router.js';
import { WorktreeManager } from '../../adapters/git-overlay/worktree-manager.js';

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function gitSync(cwd: string, args: readonly string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function createGitRepo(parentDir: string, name = 'repo'): string {
  const repoPath = path.join(parentDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  gitSync(repoPath, ['init', '-b', 'main']);
  gitSync(repoPath, ['config', 'core.autocrlf', 'false']);
  gitSync(repoPath, ['config', 'user.name', 'Test User']);
  gitSync(repoPath, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Repo\nPort: 3000\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src', 'web'), { recursive: true });
  fs.mkdirSync(path.join(repoPath, 'src', 'server'), { recursive: true });
  fs.writeFileSync(
    path.join(repoPath, 'src', 'web', 'Button.tsx'),
    'export const Button = () => null;\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoPath, 'src', 'server', 'api.ts'),
    'export const api = () => 1;\n',
    'utf8',
  );
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

async function waitUntil(pred: () => boolean, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) {
      return;
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

interface TurnControl {
  readonly req: DriverTurnRequest;
  readonly finish: (
    res: Partial<DriverTurnResult> & { status: DriverTurnResult['status'] },
  ) => void;
}

function makeScriptedDriver(
  adapterId: AdapterId,
  handler: (ctrl: TurnControl) => void | Promise<void>,
): { readonly driver: AgentDriver; readonly started: DriverTurnRequest[] } {
  const started: DriverTurnRequest[] = [];
  const caps = DEFAULT_DRIVER_CAPABILITIES[adapterId];

  const driver: AgentDriver = {
    adapterId,
    capabilities: caps,
    async probe() {
      return {
        adapterId,
        installed: true,
        executablePath: `/bin/fake-${adapterId}`,
        version: '1.0.0',
        authStatus: 'authenticated',
        availableModels: [],
        capabilities: caps,
      };
    },
    startTurn(req): DriverTurnHandle {
      started.push(req);
      const queue: CanonicalAgentEvent[] = [];
      let closed = false;
      let wake: (() => void) | null = null;
      let settled = false;
      let resolveResult!: (r: DriverTurnResult) => void;
      const result = new Promise<DriverTurnResult>((resolve) => {
        resolveResult = resolve;
      });

      const pushEvent = (ev: CanonicalAgentEvent) => {
        if (closed) return;
        queue.push(ev);
        if (wake !== null) {
          const w = wake;
          wake = null;
          w();
        }
      };

      const finish = (
        partial: Partial<DriverTurnResult> & { status: DriverTurnResult['status'] },
      ) => {
        if (settled) return;
        settled = true;
        const ts = new Date().toISOString();
        const text = partial.text ?? '';
        if (partial.status === 'completed') {
          if (text.length > 0) {
            pushEvent(
              createCanonicalEvent({
                type: 'text_delta',
                runId: req.runId,
                sessionId: req.sessionId,
                timestamp: ts,
                delta: text,
              }),
            );
          }
          pushEvent(
            createCanonicalEvent({
              type: 'turn_completed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              nativeSessionId: partial.nativeSessionId ?? `nat_${req.runId}`,
            }),
          );
        } else {
          pushEvent(
            createCanonicalEvent({
              type: 'turn_failed',
              runId: req.runId,
              sessionId: req.sessionId,
              timestamp: ts,
              reason: partial.failureReason ?? 'error',
              message: partial.errorMessage ?? 'failed',
            }),
          );
        }
        closed = true;
        if (wake !== null) {
          const w = wake;
          wake = null;
          w();
        }
        resolveResult({
          runId: req.runId,
          sessionId: req.sessionId,
          adapterId,
          status: partial.status,
          text,
          nativeSessionId: partial.nativeSessionId ?? `nat_${req.runId}`,
          exitCode: partial.status === 'completed' ? 0 : 1,
          processRunId: null,
          logPath: '',
          stderrPath: '',
          durationMs: 5,
          ...(partial.errorMessage !== undefined ? { errorMessage: partial.errorMessage } : {}),
          ...(partial.failureReason !== undefined ? { failureReason: partial.failureReason } : {}),
        });
      };

      queueMicrotask(() => {
        void Promise.resolve(handler({ req, finish })).catch((err) => {
          finish({
            status: 'failed',
            errorMessage: err instanceof Error ? err.message : String(err),
          });
        });
      });

      const events: AsyncIterable<CanonicalAgentEvent> = {
        [Symbol.asyncIterator]() {
          return {
            async next() {
              while (queue.length === 0 && !closed) {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
              if (queue.length > 0) {
                return { value: queue.shift()!, done: false };
              }
              return { value: undefined as unknown as CanonicalAgentEvent, done: true };
            },
          };
        },
      };

      return {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events,
        result,
        async abort() {
          finish({ status: 'aborted', failureReason: 'aborted', errorMessage: 'aborted' });
        },
      };
    },
    async resolvePermission() {
      // no-op
    },
    async disposeSession() {
      // no-op
    },
  };

  return { driver, started };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup issues on Windows handles
    }
  }
});

describe('M3 Two-Stage Hybrid Delegation, @Mention Queue, ReadOnly Main Planner, Concurrent Tier-1, Maker-Checker & Antigravity Companion', () => {
  it('routes simple tasks directly to Pi, honors @mentions in messages & queue, locks Main Planner readOnly + concurrent Tier-1 subtasks, and runs clean Maker-Checker review', async () => {
    const root = createTempDir('ad-m3-two-stage-');
    const repoPath = createGitRepo(root);
    const { paths, daemonToken } = initializeStateRoot(root);
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({
      eventsLog: store.repos.eventsLog,
      isStoreOpen: () => store.isOpen,
    });
    const broker = new PermissionBroker({ repository: store.repos.permissionRequests });
    const mcpServer = new McpPermissionServer({ permissionBroker: broker, daemonToken });
    const mounter = new SessionOverlay({ statePaths: paths, daemonToken, userHomeDir: root });
    const registry = new DriverRegistry();

    const releaseFirstTurnGates: Array<() => void> = [];
    let holdNextPiTurn = false;
    let failNextCodexTurn = false;

    const piMock = makeScriptedDriver('pi', async (ctrl) => {
      if (holdNextPiTurn) {
        holdNextPiTurn = false;
        await new Promise<void>((resolve) => {
          releaseFirstTurnGates.push(resolve);
        });
      }
      ctrl.finish({ status: 'completed', text: `Pi completed: ${ctrl.req.prompt.slice(0, 40)}` });
    });

    const opencodeMock = makeScriptedDriver('opencode', (ctrl) => {
      if (ctrl.req.cwd && !ctrl.req.readOnly) {
        fs.writeFileSync(
          path.join(ctrl.req.cwd, 'src', 'web', 'Button.tsx'),
          'export const Button = () => "styled";\n',
          'utf8',
        );
      }
      ctrl.finish({ status: 'completed', text: 'Antigravity FE updated Button.tsx' });
    });

    const claudeMock = makeScriptedDriver('claude-code', (ctrl) => {
      if (ctrl.req.sessionId.startsWith('sub_')) {
        ctrl.finish({
          status: 'completed',
          text: `Subtask done for ${ctrl.req.allowPaths?.join(',')}`,
        });
        return;
      }
      ctrl.finish({ status: 'completed', text: 'Main Planner orchestrated cross-domain plan' });
    });

    const codexMock = makeScriptedDriver('codex', (ctrl) => {
      if (failNextCodexTurn) {
        failNextCodexTurn = false;
        ctrl.finish({
          status: 'failed',
          failureReason: 'error',
          errorMessage: 'Allow-paths verification failed: out-of-scope paths: .git/FETCH_HEAD',
        });
        return;
      }
      if (ctrl.req.sessionId.startsWith('ver_')) {
        ctrl.finish({ status: 'completed', text: '审核通过：未发现阻塞缺陷。' });
        return;
      }
      if (ctrl.req.sessionId.startsWith('sub_')) {
        ctrl.finish({
          status: 'completed',
          text: `Codex subtask done for ${ctrl.req.allowPaths?.join(',')}`,
        });
        return;
      }
      ctrl.finish({ status: 'completed', text: 'GPT CR read-only review complete.' });
    });

    registry.register(piMock.driver);
    registry.register(opencodeMock.driver);
    registry.register(claudeMock.driver);
    registry.register(codexMock.driver);

    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => 'http://127.0.0.1:4310',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      statePaths: paths,
      userHomeDir: root,
    });
    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const rosterService = new RosterService({
      localFs: nodeLocalFs,
      memoryFiles: memoryFilesAdapter,
      statePaths: paths,
      rosterRepo: store.repos.rosterAgents,
      skillsRepo: store.repos.skillsIndex,
      eventBus,
    });
    const channelQueue = new ChannelQueueService({
      eventBus,
      channelQueueRepo: store.repos.channelQueue,
      isStoreOpen: () => store.isOpen,
    });

    const handoffCalls: Array<{ cwd: string; roleDisplayName: string }> = [];
    let handoffAvailable = true;

    const orchestrator = new DagOrchestrator({
      localFs: nodeLocalFs,
      verifyCommandRunner: defaultVerifyCommandRunner,
      store,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      channelsRepo: store.repos.channels,
      messagesRepo: store.repos.messages,
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      executionPlansRepo: store.repos.executionPlans,
      subtasksRepo: store.repos.subtasks,
      subtaskRunsRepo: store.repos.subtaskRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
      onChannelTurnIdle: (channelId) => channelQueue.drainNextIfIdle(channelId),
      antigravityCompanionHandoff: async (input) => {
        handoffCalls.push({ cwd: input.cwd, roleDisplayName: input.roleDisplayName });
        if (handoffAvailable) {
          return {
            handedOff: true,
            binaryPath: '/fake/agentapi',
            method: 'agentapi',
            briefMarkdown: `# Brief for ${input.roleDisplayName}`,
            reason: '已通过本机 Antigravity companion 移交',
          };
        }
        return {
          handedOff: false,
          binaryPath: null,
          method: 'unavailable',
          briefMarkdown: '',
          reason: '未检测到本机 Antigravity IDE，自动回退至无头 CLI 执行',
        };
      },
    });

    const triageRouter = new TaskTriageRouter();
    const routingGroups = new RoutingGroupService({
      localFs: nodeLocalFs,
      routingGroupsRepo: store.repos.routingGroups,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      workspacesRepo: store.repos.workspaces,
      rosterService,
      triageRouter,
      eventBus,
      getDoctorReport: () => null,
      getDriversModels: async () => null,
      getRateLimitedRoleIds: () => orchestrator.getRateLimitedRoleIds(),
    });
    const planService = new PlanService({
      localFs: nodeLocalFs,
      store,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      channelsRepo: store.repos.channels,
      messagesRepo: store.repos.messages,
      executionPlansRepo: store.repos.executionPlans,
      subtasksRepo: store.repos.subtasks,
      subtaskRunsRepo: store.repos.subtaskRuns,
      eventBus,
      worktreeManager,
      orchestrator,
      routingGroups,
      triageRouter,
      getDoctorReport: () => null,
      getDriversModels: async () => null,
    });
    const mcpTools = createPlannerMcpToolHandlers({
      store,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      channelsRepo: store.repos.channels,
      messagesRepo: store.repos.messages,
      executionPlansRepo: store.repos.executionPlans,
      subtasksRepo: store.repos.subtasks,
      subtaskRunsRepo: store.repos.subtaskRuns,
      eventBus,
      worktreeManager,
      orchestrator,
      onPlanProposed: (planId) => planService.handlePlanProposed(planId),
    });

    const envelopeRunner = new DeltaEnvelopeRunner({
      localFs: nodeLocalFs,
      roomAgentSessionsRepo: store.repos.roomAgentSessions,
      messagesRepo: store.repos.messages,
      driverRunService: runs,
      statePaths: paths,
      isStoreOpen: () => store.isOpen,
    });
    const groupRouter = new GroupRouter({
      localFs: nodeLocalFs,
      driverRunService: runs,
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
      driverRunService: runs,
      envelopeRunner,
      router: groupRouter,
      worktreeManager,
      isStoreOpen: () => store.isOpen,
      hasActiveRoutingGroup: (wsId) => routingGroups.findPersistedActiveGroup(wsId) !== null,
      onPlannerMessage: (input) => planService.handlePlannerMessage(input),
    });
    channelQueue.configureHandlers({
      isChannelIdle: (channelId) =>
        !orchestrator.isChannelBusy(channelId) &&
        runs.getActiveRunsForChannel(channelId, { includeSubtasks: false }).length === 0,
      onDispatch: async (item) => {
        const posted = await groupService.postMessage(
          item.channelId,
          {
            content: item.content,
            ...(item.mentionedAgentIds !== undefined
              ? { mentionedAgentIds: [...item.mentionedAgentIds] }
              : {}),
          },
          {
            ...(item.roleId !== undefined ? { roleId: item.roleId } : {}),
            immediate: true,
          },
        );
        channelQueue.recordDispatchedMessage(item.queueItemId, posted.message.id);
      },
    });

    const routingEvents: Array<Record<string, unknown>> = [];
    const unsubscribe = eventBus.addListener((ev) => {
      if (ev.event_type === 'routing.decided') {
        routingEvents.push(ev.payload as Record<string, unknown>);
      }
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_m3',
        name: 'M3 Two Stage',
        kind: 'git',
        repoPath,
      });

      const mp = rosterService.createAgent({
        displayName: '主规划器',
        monogram: 'MP',
        canDelegate: true,
        adapterId: 'claude-code',
        model: 'claude-sonnet-4-5',
        reasoningEffort: 'xhigh',
        specialtySummary: '跨模块任务拆解与编排',
      });
      const cr = rosterService.createAgent({
        displayName: '方案与代码审核员',
        monogram: 'CR',
        canDelegate: false,
        permissionMode: 'readonly_review',
        adapterId: 'codex',
        model: 'gpt-6.3-astra',
        reasoningEffort: 'ultra',
        specialtySummary: '方案设计、方案审核与代码审核',
      });
      const fe = rosterService.createAgent({
        displayName: '前端页面开发',
        monogram: 'FE',
        canDelegate: false,
        permissionMode: 'workspace_write',
        executionTarget: 'headless_cli',
        adapterId: 'opencode',
        model: 'magpie/antigravity/gemini-2.5-pro',
        reasoningEffort: 'high',
        specialtySummary: '前端页面组件与交互开发',
      });
      const qk = rosterService.createAgent({
        displayName: '轻量快修助手',
        monogram: 'QK',
        canDelegate: false,
        permissionMode: 'workspace_write',
        adapterId: 'pi',
        model: 'magpie/blue/volcengine/deepseek-v4.1-flash',
        reasoningEffort: 'medium',
        specialtySummary: '简单开发与轻量快修',
      });

      routingGroups.upsertGroup({
        workspaceId: ws.id,
        name: '高低搭配动态路由组',
        note: 'GPT 审核 · Antigravity 前端 · Pi 简单快修 · MP 跨模块',
        mainPlannerRoleId: mp.id,
        fallbackPlannerRoleIds: [],
        candidateRolePoolIds: [cr.id, fe.id, qk.id],
        rules: [
          {
            id: 'r_review',
            enabled: true,
            priority: 10,
            name: '高难方案设计与代码审核',
            conditions: [
              { kind: 'difficulty', values: ['hard'] },
              { kind: 'category', values: ['solution_design', 'plan_review', 'code_review'] },
            ],
            targetRoleIds: [cr.id],
            effortOverride: 'xhigh',
            executionMode: 'direct_specialist',
            verifyReviewerRoleId: null,
          },
          {
            id: 'r_fe',
            enabled: true,
            priority: 20,
            name: '前端页面开发',
            conditions: [{ kind: 'category', values: ['frontend'] }],
            targetRoleIds: [fe.id],
            effortOverride: 'high',
            executionMode: 'direct_specialist',
            verifyReviewerRoleId: cr.id,
          },
          {
            id: 'r_simple',
            enabled: true,
            priority: 30,
            name: '简单任务与快修',
            conditions: [
              { kind: 'difficulty', values: ['simple'] },
              { kind: 'category', values: ['quick_edit', 'docs_ops'] },
            ],
            targetRoleIds: [qk.id],
            effortOverride: 'medium',
            executionMode: 'direct_specialist',
            verifyReviewerRoleId: null,
          },
          {
            id: 'r_cross',
            enabled: true,
            priority: 40,
            name: '跨前后端复杂任务',
            conditions: [{ kind: 'cross_domain', value: true }],
            targetRoleIds: [mp.id],
            effortOverride: 'xhigh',
            executionMode: 'planner_dag',
            verifyReviewerRoleId: null,
          },
        ],
      });

      const ch = store.repos.channels.create({
        id: 'ch_m3_auto',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Auto Routing Thread',
        plannerAgentId: mp.id,
        defaultRoleId: null,
      }) as PlannerChannel;

      // 1. Simple task -> direct to Pi specialist, ZERO Main Planner runs, routingReceipt persisted!
      await groupService.postMessage(ch.id, {
        content: '把 README 里的端口号示例改成 4310',
      });
      await waitUntil(() => piMock.started.length === 1 && !orchestrator.isChannelBusy(ch.id));
      assert.equal(
        claudeMock.started.length,
        0,
        'Main Planner must NOT be woken for simple Pi task',
      );
      assert.equal(piMock.started[0]?.readOnly, false);
      const msgsAfterSimple = store.repos.messages.listByChannel(ch.id);
      const piReply = msgsAfterSimple.find((m) => m.senderAgentId === qk.id);
      assert.ok(piReply !== undefined);
      assert.equal(piReply.metadata.routingReceipt?.selectedRoleId, qk.id);
      assert.equal(piReply.metadata.routingReceipt?.matchedRuleId, 'r_simple');
      assert.equal(routingEvents.length, 1);

      // 2. @Mention in direct message AND in queued message both route directly to mentioned CR reviewer (readOnly: true)
      holdNextPiTurn = true;
      await groupService.postMessage(ch.id, {
        content: '把注释里的 typo 改一下',
      });
      await waitUntil(() => piMock.started.length === 2 && releaseFirstTurnGates.length === 1);

      // Enqueue a @CR message while Pi turn is in flight (even if queue caller passes default roleId = mp.id!)
      channelQueue.enqueue({
        workspaceId: ws.id,
        channelId: ch.id,
        content: '@方案与代码审核员 帮我看一下接口边界',
        roleId: mp.id,
      });
      releaseFirstTurnGates.shift()!();
      await waitUntil(() => codexMock.started.length === 1 && !orchestrator.isChannelBusy(ch.id));
      assert.equal(
        codexMock.started[0]?.readOnly,
        true,
        'CR reviewer must be enforced readOnly: true',
      );
      assert.equal(claudeMock.started.length, 0, 'Queued @CR mention must bypass Main Planner');

      // 3. Frontend task -> FE runs R/W, then Maker-Checker automatically wakes CR in a brand-new clean ver_* read-only session!
      await groupService.postMessage(ch.id, {
        content: '重新设计按钮组件的样式和交互状态',
      });
      await waitUntil(
        () =>
          opencodeMock.started.length === 1 &&
          codexMock.started.length === 2 &&
          !orchestrator.isChannelBusy(ch.id),
      );
      const verifyReq = codexMock.started[1]!;
      assert.ok(
        verifyReq.sessionId.startsWith('ver_'),
        `Expected fresh ver_* sessionId, got ${verifyReq.sessionId}`,
      );
      assert.equal(verifyReq.readOnly, true);
      assert.equal(
        verifyReq.resumeNativeSessionId,
        undefined,
        'Maker-Checker must start with clean context',
      );
      const verifyMsg = store.repos.messages
        .listByChannel(ch.id)
        .find((m) => m.metadata.routingReceipt?.isVerificationTurn === true);
      assert.ok(
        verifyMsg !== undefined,
        'Expected Maker-Checker verification message with isVerificationTurn receipt',
      );
      assert.equal(verifyMsg.senderAgentId, cr.id);
      assert.equal(verifyMsg.metadata.routingReceipt?.readOnly, true);

      // 4. Cross-domain task -> Main Planner wakes with strict readOnly: true + specialists & routing rules injected
      await groupService.postMessage(ch.id, {
        content: '请完成跨模块前后端联调开发：修改前端页面组件并调整后端服务端 API',
      });
      await waitUntil(() => claudeMock.started.length === 1 && !orchestrator.isChannelBusy(ch.id));
      const plannerReq = claudeMock.started[0]!;
      assert.equal(
        plannerReq.readOnly,
        true,
        'Main Planner MUST be readOnly: true in orchestration mode',
      );
      assert.equal(plannerReq.allowWholeWorkspace, false);
      assert.match(plannerReq.prompt, /Available Team Specialists/);
      assert.match(plannerReq.prompt, /Active Task Routing Group/);
      assert.match(plannerReq.prompt, /STRICT READ-ONLY ORCHESTRATION MODE/);

      // 5. Concurrent non-overlapping Tier-1 delegate_subtask calls do NOT cancel each other; overlapping paths are rejected!
      const plannerSession: ActiveMcpSession = {
        sessionId: buildPlannerSessionId(ch.id, mp.id),
        runId: 'run_mcp_parallel',
        adapterId: 'claude-code',
        token: 'tok',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: mp.id,
        mcpSessionRole: 'planner',
        abortController: new AbortController(),
      };
      const t1Fe = await mcpTools.delegateSubtask!(
        {
          title: 'Parallel FE edit',
          prompt: 'Update src/web/Button.tsx',
          assigneeRosterId: fe.id,
          allowPaths: ['src/web/Button.tsx'],
          isolationPreference: 'local',
        },
        plannerSession,
      );
      const t1Be = await mcpTools.delegateSubtask!(
        {
          title: 'Parallel BE edit',
          prompt: 'Update src/server/api.ts',
          assigneeRosterId: qk.id,
          allowPaths: ['src/server/api.ts'],
          isolationPreference: 'local',
        },
        plannerSession,
      );
      assert.notEqual(t1Fe.delegationId, t1Be.delegationId);
      // Wait for both subtasks + planner wakeup auto-completion
      await waitUntil(() => {
        const p1 = store.repos.executionPlans.findById(t1Fe.delegationId);
        const p2 = store.repos.executionPlans.findById(t1Be.delegationId);
        return (
          p1 !== null &&
          p2 !== null &&
          p1.status !== 'cancelled' &&
          p2.status !== 'cancelled' &&
          (p1.status === 'merged' || p1.status === 'ready_to_merge') &&
          (p2.status === 'merged' || p2.status === 'ready_to_merge') &&
          !orchestrator.isChannelBusy(ch.id)
        );
      });

      // Verify overlapping allowPaths on concurrent Tier-1 delegation throws conflict error instead of silently killing!
      holdNextPiTurn = true;
      const t1Held = await mcpTools.delegateSubtask!(
        {
          title: 'Held edit on api.ts',
          prompt: 'Edit api.ts slowly',
          assigneeRosterId: qk.id,
          allowPaths: ['src/server/api.ts'],
          isolationPreference: 'local',
        },
        plannerSession,
      );
      await waitUntil(
        () => orchestrator.isSubtaskActive(t1Held.subtaskId) && releaseFirstTurnGates.length > 0,
      );
      await assert.rejects(
        () =>
          mcpTools.delegateSubtask!(
            {
              title: 'Overlapping api.ts edit',
              prompt: 'Overlap!',
              assigneeRosterId: fe.id,
              allowPaths: ['src/server/api.ts'],
              isolationPreference: 'local',
            },
            plannerSession,
          ),
        /allowPaths overlap/i,
      );
      releaseFirstTurnGates.shift()!();
      await waitUntil(() => !orchestrator.isChannelBusy(ch.id));

      // 6. Antigravity dual-mode companion handoff (available -> companion handoff; unavailable -> fallback to headless CLI)
      rosterService.updateAgent(fe.id, { executionTarget: 'antigravity_ide' });
      const opencodeCountBeforeCompanion = opencodeMock.started.length;
      handoffAvailable = true;
      await groupService.postMessage(ch.id, {
        content: '用前端页面布局优化导航栏样式',
      });
      await waitUntil(() => handoffCalls.length === 1 && !orchestrator.isChannelBusy(ch.id));
      assert.equal(
        opencodeMock.started.length,
        opencodeCountBeforeCompanion,
        'Companion handoff should not spawn headless CLI when IDE handoff succeeds',
      );
      const handoffMsg = store.repos.messages
        .listByChannel(ch.id)
        .find((m) => m.content.includes('Antigravity IDE 伴生窗口'));
      assert.ok(handoffMsg !== undefined);

      handoffAvailable = false;
      await groupService.postMessage(ch.id, {
        content: '继续微调前端弹窗布局样式',
      });
      await waitUntil(
        () =>
          handoffCalls.length === 2 &&
          opencodeMock.started.length === opencodeCountBeforeCompanion + 1 &&
          !orchestrator.isChannelBusy(ch.id),
      );
      const fallbackMsg = store.repos.messages
        .listByChannel(ch.id)
        .filter((m) => m.senderAgentId === fe.id)
        .pop();
      assert.match(
        fallbackMsg?.metadata.routingReceipt?.usedFallbackReason ?? '',
        /自动回退至无头 CLI/,
      );

      // 7. Auto-routed specialists ignore stale channel-level sessionAdapterOverride/sessionModelOverride
      store.repos.channels.update(ch.id, {
        sessionAdapterOverride: 'codex',
        sessionModelOverride: 'stale-channel-model',
      });
      const piCountBeforeOverrideTest = piMock.started.length;
      const codexCountBeforeOverrideTest = codexMock.started.length;
      await groupService.postMessage(ch.id, {
        content: '帮我把 README 里的端口号改成 5432',
      });
      await waitUntil(
        () =>
          piMock.started.length === piCountBeforeOverrideTest + 1 &&
          !orchestrator.isChannelBusy(ch.id),
      );
      assert.equal(
        codexMock.started.length,
        codexCountBeforeOverrideTest,
        'Stale channel sessionAdapterOverride must not hijack an auto-routed Pi specialist turn',
      );
      assert.equal(
        piMock.started[piMock.started.length - 1]!.model,
        'magpie/blue/volcengine/deepseek-v4.1-flash',
      );

      // 8. Cross-domain Main Planner turn MUST also ignore stale channel sessionAdapterOverride ('pi') & sessionModelOverride!
      store.repos.channels.update(ch.id, {
        sessionAdapterOverride: 'pi',
        sessionModelOverride: 'stale-pi-model',
        sessionEffortOverride: 'low',
      });
      const claudeCountBeforeCross = claudeMock.started.length;
      await groupService.postMessage(ch.id, {
        content: '请完成跨模块前后端联调开发：同时修改前端组件和后端 API',
      });
      await waitUntil(
        () =>
          claudeMock.started.length === claudeCountBeforeCross + 1 &&
          !orchestrator.isChannelBusy(ch.id),
      );
      const crossReq = claudeMock.started[claudeMock.started.length - 1]!;
      assert.equal(
        crossReq.readOnly,
        true,
        'Cross-domain Main Planner must stay readOnly even when stale sessionAdapterOverride is pi',
      );
      assert.equal(
        crossReq.model,
        'claude-sonnet-4-5',
        'Main Planner must ignore stale channel sessionModelOverride',
      );
      assert.equal(
        crossReq.reasoningEffort,
        'high',
        'Main Planner must use clamped rule effort (high for claude-code) and ignore stale channel sessionEffortOverride (low)',
      );

      // 9. Deleting/disabling stale channel.plannerAgentId does NOT block auto-routed messages when active TaskRoutingGroup exists
      const orphanPlanner = rosterService.createAgent({
        displayName: '旧规划器',
        monogram: 'OP',
        canDelegate: true,
        adapterId: 'codex',
      });
      const chOrphan = store.repos.channels.create({
        id: 'ch_m3_orphan',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Orphan Planner Thread',
        plannerAgentId: orphanPlanner.id,
        defaultRoleId: null,
      }) as PlannerChannel;
      rosterService.updateAgent(orphanPlanner.id, { enabled: false });
      const piCountBeforeOrphan = piMock.started.length;
      await groupService.postMessage(chOrphan.id, {
        content: '把 README 里的端口号改成 9000',
      });
      await waitUntil(
        () =>
          piMock.started.length === piCountBeforeOrphan + 1 &&
          !orchestrator.isChannelBusy(chOrphan.id),
      );

      // 10. Tier-2 propose_plan DAG + submit_final_delivery triggers clean Maker-Checker read-only review on integration worktree!
      routingGroups.upsertGroup({
        workspaceId: ws.id,
        name: '高低搭配动态路由组（开启跨模块自动审核）',
        note: 'cross-domain verify enabled',
        mainPlannerRoleId: mp.id,
        fallbackPlannerRoleIds: [],
        candidateRolePoolIds: [cr.id, fe.id, qk.id],
        rules: [
          {
            id: 'r_cross_verify',
            enabled: true,
            priority: 10,
            name: '跨前后端复杂任务（带独立审核）',
            conditions: [{ kind: 'cross_domain', value: true }],
            targetRoleIds: [mp.id],
            effortOverride: 'xhigh',
            executionMode: 'planner_dag',
            verifyReviewerRoleId: cr.id,
          },
        ],
      });
      const chTier2 = store.repos.channels.create({
        id: 'ch_m3_tier2',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Tier2 Maker-Checker Thread',
        plannerAgentId: mp.id,
        defaultRoleId: null,
      }) as PlannerChannel;
      const claudeCountBeforeTier2 = claudeMock.started.length;
      await groupService.postMessage(chTier2.id, {
        content: '请完成跨模块前后端联调开发：实现用户配置页并同步更新后端 API',
      });
      await waitUntil(
        () =>
          claudeMock.started.length === claudeCountBeforeTier2 + 1 &&
          !orchestrator.isChannelBusy(chTier2.id),
      );
      // Simulate a Tier-2 propose_plan reaching ready_to_merge and triggering planner delivery summary
      const tier2Plan = store.repos.executionPlans.create({
        id: 'plan_tier2_mc',
        workspaceId: ws.id,
        plannerChannelId: chTier2.id,
        plannerAgentId: mp.id,
        title: 'Cross-module Tier-2 DAG',
        summary: 'Cross-module FE + BE implementation plan',
        status: 'ready_to_merge',
        baseRef: 'main',
        targetBranch: 'main',
        integrationBranch: 'delegate/plan-tier2-mc',
        integrationWorktreePath: repoPath,
        deliverySummary: 'All FE + BE subtasks merged into integration worktree.',
      });
      store.repos.channels.update(chTier2.id, { activePlanId: tier2Plan.id });
      const codexCountBeforeTier2Verify = codexMock.started.length;
      orchestrator.enqueueWakeup({
        plannerChannelId: chTier2.id,
        planId: tier2Plan.id,
        trigger: 'subtask_finished',
        note: 'Tier-2 delivery submitted',
        immediate: true,
      });
      await waitUntil(
        () =>
          codexMock.started.length === codexCountBeforeTier2Verify + 1 &&
          !orchestrator.isChannelBusy(chTier2.id),
      );
      const tier2VerifyReq = codexMock.started[codexMock.started.length - 1]!;
      assert.ok(tier2VerifyReq.sessionId.startsWith('ver_'));
      assert.equal(tier2VerifyReq.readOnly, true);
      assert.equal(tier2VerifyReq.cwd, repoPath);
      assert.match(tier2VerifyReq.prompt, /ready_to_merge/);

      // 11. Subsequent non-orchestrated legacy user_message wakeup resets lastOrchestratorReadOnly
      const claudeCountBeforeLegacy = claudeMock.started.length;
      orchestrator.enqueueWakeup({
        plannerChannelId: chTier2.id,
        trigger: 'user_message',
        note: 'Legacy non-orchestrated planner turn',
        immediate: true,
      });
      await waitUntil(
        () =>
          claudeMock.started.length === claudeCountBeforeLegacy + 1 &&
          !orchestrator.isChannelBusy(chTier2.id),
      );
      const legacyReq = claudeMock.started[claudeMock.started.length - 1]!;
      assert.equal(
        legacyReq.readOnly,
        false,
        'Non-orchestrated user_message wakeup must reset stale lastOrchestratorReadOnly',
      );

      // 12. Explicit per-message adapterOverride/modelOverride/effortOverride in auto-routing mode
      // MUST be honored for that turn and marked with receipt.manualOverride === true.
      const codexCountBeforeManual = codexMock.started.length;
      await groupService.postMessage(ch.id, {
        content: '帮我把 README 里的端口号改成 7777',
        adapterOverride: 'codex',
        modelOverride: 'gpt-6.3-astra',
        effortOverride: 'xhigh',
      });
      await waitUntil(
        () =>
          codexMock.started.length === codexCountBeforeManual + 1 &&
          !orchestrator.isChannelBusy(ch.id),
      );
      const manualReq = codexMock.started[codexMock.started.length - 1]!;
      assert.equal(manualReq.model, 'gpt-6.3-astra');
      assert.equal(manualReq.reasoningEffort, 'xhigh');
      const chMsgsAfterManual = store.repos.messages.listByChannel(ch.id);
      const manualAgentMsg = [...chMsgsAfterManual].reverse().find((m) => m.senderType === 'agent');
      assert.equal(manualAgentMsg?.metadata.routingReceipt?.manualOverride, true);
      assert.equal(manualAgentMsg?.metadata.routingReceipt?.selectedAdapterId, 'codex');
      assert.equal(manualAgentMsg?.metadata.routingReceipt?.selectedModel, 'gpt-6.3-astra');
      assert.match(manualAgentMsg?.metadata.routingReceipt?.reason ?? '', /本轮按手选/);

      // 13. Failed direct specialist turn MUST persist metadata.routingReceipt on the system error message
      // so the UI keeps topology visibility on failures!
      failNextCodexTurn = true;
      const msgCountBeforeFail = store.repos.messages.listByChannel(ch.id).length;
      await groupService.postMessage(ch.id, {
        content: '帮我把 README 里的端口号改成 8888',
        adapterOverride: 'codex',
        modelOverride: 'gpt-6.3-astra',
      });
      await waitUntil(
        () =>
          store.repos.messages.listByChannel(ch.id).length >= msgCountBeforeFail + 2 &&
          !orchestrator.isChannelBusy(ch.id),
      );
      const chMsgsAfterFail = store.repos.messages.listByChannel(ch.id);
      const failSysMsg = [...chMsgsAfterFail].reverse().find((m) => m.senderType === 'system');
      assert.ok(failSysMsg, 'Failed specialist turn must persist a system failure message');
      assert.equal(failSysMsg?.metadata.routingReceipt?.selectedAdapterId, 'codex');
      assert.equal(failSysMsg?.metadata.routingReceipt?.selectedModel, 'gpt-6.3-astra');
      assert.equal(failSysMsg?.metadata.routingReceipt?.manualOverride, true);

      // 14. Overriding an `antigravity_ide` specialist (FE) with `adapterOverride: 'codex'` MUST reset
      // executionTarget to headless CLI and run Codex directly instead of handing off to Antigravity IDE!
      handoffAvailable = true;
      const handoffCountBeforeOverride = handoffCalls.length;
      const codexCountBeforeFeOverride = codexMock.started.length;
      await groupService.postMessage(ch.id, {
        content: '帮我调整前端页面设置面板的样式与按钮排版',
        adapterOverride: 'codex',
        modelOverride: 'gpt-6.3-astra',
      });
      await waitUntil(
        () =>
          codexMock.started.length === codexCountBeforeFeOverride + 1 &&
          !orchestrator.isChannelBusy(ch.id),
      );
      assert.equal(
        handoffCalls.length,
        handoffCountBeforeOverride,
        'Manual adapterOverride away from antigravity MUST NOT trigger Antigravity IDE companion handoff',
      );
      const feOverrideReq = codexMock.started[codexMock.started.length - 1]!;
      assert.equal(feOverrideReq.model, 'gpt-6.3-astra');
    } finally {
      unsubscribe();
      triageRouter.dispose();
      channelQueue.dispose();
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });
});
