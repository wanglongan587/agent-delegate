import { TaskRoutingReceiptSchema, type TaskRoutingGroup } from '@agent-delegate/contracts';
import { SqliteDelegationLedger } from '../../adapters/sqlite/repositories/delegation.js';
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
import {
  type AgentDriver,
  type DriverTurnHandle,
  type DriverTurnRequest,
  type DriverTurnResult,
  SteerFallbackError,
} from '../../adapters/drivers/core/types.js';
import { SessionOverlay } from '../../adapters/git-overlay/session-overlay.js';
import { DriverRunService } from '../runs/index.js';
import { ChannelQueueService } from '../workspaces/channel-queue-service.js';
import { DaemonServiceError } from '../../ports/service-errors.js';
import { isTier1ExecutionPlan } from '../../domain/plan/dag-reducer.js';
import { buildDirectSpecialistSessionId, buildPlannerSessionId } from './dag-orchestrator-types.js';
import { DagOrchestrator } from './dag-orchestrator.js';
import { createPlannerMcpToolHandlers } from '../../transport/mcp/planner-mcp-tools.js';
import { PlanService } from './plan-service.js';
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
  fs.writeFileSync(path.join(repoPath, 'README.md'), '# Repo\n', 'utf8');
  fs.mkdirSync(path.join(repoPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'src', 'app.ts'), 'export const app = 1;\n', 'utf8');
  gitSync(repoPath, ['add', '-A']);
  gitSync(repoPath, ['commit', '-m', 'init']);
  return repoPath;
}

async function waitUntil(pred: () => boolean, timeoutMs = 6000): Promise<void> {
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
  readonly pushEvent: (ev: CanonicalAgentEvent) => void;
  readonly finish: (
    res: Partial<DriverTurnResult> & { status: DriverTurnResult['status'] },
  ) => void;
}

function makeScriptedDriver(
  adapterId: AdapterId,
  handler: (ctrl: TurnControl) => void | Promise<void>,
  opts?: {
    readonly steerMode?: 'native' | 'fallback_error' | 'none';
    readonly onSteer?: (req: DriverTurnRequest, prompt: string) => void;
  },
): { readonly driver: AgentDriver; readonly started: DriverTurnRequest[] } {
  const started: DriverTurnRequest[] = [];
  const caps = DEFAULT_DRIVER_CAPABILITIES[adapterId];
  const steerMode = opts?.steerMode ?? 'none';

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
              reason: partial.failureReason ?? (partial.status === 'aborted' ? 'aborted' : 'error'),
              message: partial.errorMessage ?? partial.status,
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
          nativeSessionId: partial.nativeSessionId ?? `nat_${req.runId}`,
          processRunId: partial.processRunId ?? null,
          logPath: null,
          stderrPath: null,
          text,
          durationMs: 1,
          exitCode: partial.status === 'completed' ? 0 : 1,
          ...(partial.failureReason !== undefined ? { failureReason: partial.failureReason } : {}),
          ...(partial.errorMessage !== undefined ? { errorMessage: partial.errorMessage } : {}),
        });
      };

      queueMicrotask(() => {
        pushEvent(
          createCanonicalEvent({
            type: 'turn_started',
            runId: req.runId,
            sessionId: req.sessionId,
            timestamp: new Date().toISOString(),
            adapterId,
          }),
        );
        void handler({ req, pushEvent, finish });
      });

      async function* events(): AsyncIterableIterator<CanonicalAgentEvent> {
        let idx = 0;
        while (!closed || idx < queue.length) {
          if (idx < queue.length) {
            yield queue[idx++]!;
          } else {
            await new Promise<void>((r) => {
              wake = r;
            });
          }
        }
      }

      const handle: DriverTurnHandle = {
        runId: req.runId,
        sessionId: req.sessionId,
        adapterId,
        events: events(),
        result,
        async abort() {
          finish({ status: 'aborted', failureReason: 'aborted', errorMessage: 'aborted' });
        },
        ...(steerMode !== 'none'
          ? {
              async steer(prompt: string) {
                if (steerMode === 'fallback_error') {
                  throw new SteerFallbackError('race fallback');
                }
                opts?.onSteer?.(req, prompt);
              },
            }
          : {}),
      };

      return handle;
    },
    async resolvePermission() {},
    async disposeSession() {},
  };

  return { driver, started };
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir !== undefined) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('M2-C1: DriverRunService, Specialist Direct Chat, Tier-1 delegate_subtask & Tier-2 local/autoApprove', () => {
  it('DriverRunService maps effort, filters suppressBusEvents/subtasks, handles SteerFallbackError, and aborts channel runs', async () => {
    const root = createTempDir('m2-drs-');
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

    const steeredPrompts: string[] = [];
    const heldCtrls = new Map<string, TurnControl>();

    const claude = makeScriptedDriver(
      'claude-code',
      (ctrl) => {
        heldCtrls.set(ctrl.req.runId, ctrl);
      },
      {
        steerMode: 'native',
        onSteer: (_req, p) => steeredPrompts.push(p),
      },
    );
    const codex = makeScriptedDriver(
      'codex',
      (ctrl) => {
        heldCtrls.set(ctrl.req.runId, ctrl);
      },
      { steerMode: 'fallback_error' },
    );
    const pi = makeScriptedDriver(
      'pi',
      (ctrl) => {
        heldCtrls.set(ctrl.req.runId, ctrl);
      },
      { steerMode: 'none' },
    );

    registry.register(claude.driver);
    registry.register(codex.driver);
    registry.register(pi.driver);

    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      statePaths: paths,
      env: process.env,
      userHomeDir: root,
    });

    try {
      // 1. Primary run with explicit effort + model
      const rPrimary = await runs.create({
        adapterId: 'claude-code',
        prompt: 'Primary turn',
        model: 'claude-sonnet-4-5',
        effort: 'high',
        channelId: 'ch_1',
        workspaceBound: false,
      });
      // 2. Internal L1 router run (suppressBusEvents: true) -> must be excluded!
      const rSuppressed = await runs.create(
        {
          adapterId: 'codex',
          prompt: 'L1 route',
          channelId: 'ch_1',
          workspaceBound: false,
          disableAllTools: true,
        },
        { suppressBusEvents: true },
      );
      // 3. Subtask run (subtaskId !== null) -> excluded when includeSubtasks=false, included when true
      const rSubtask = await runs.create(
        {
          adapterId: 'pi',
          prompt: 'Subtask turn',
          channelId: 'ch_1',
          workspaceBound: false,
        },
        { subtaskId: 'st_1', effort: 'xhigh' },
      );

      await waitUntil(() => heldCtrls.size === 3);

      assert.equal(claude.started[0]?.reasoningEffort, 'high');
      assert.equal(pi.started[0]?.reasoningEffort, 'xhigh');

      const primaryOnly = runs.getActiveRunsForChannel('ch_1');
      assert.equal(primaryOnly.length, 1);
      assert.equal(primaryOnly[0]?.runId, rPrimary.runId);
      assert.equal(primaryOnly[0]?.model, 'claude-sonnet-4-5');
      assert.equal(primaryOnly[0]?.reasoningEffort, 'high');

      const withSubtasks = runs.getActiveRunsForChannel('ch_1', { includeSubtasks: true });
      assert.deepEqual(
        withSubtasks.map((r) => r.runId).sort(),
        [rPrimary.runId, rSubtask.runId].sort(),
      );
      assert.equal(
        withSubtasks.some((r) => r.runId === rSuppressed.runId),
        false,
      );

      // Steer: native vs SteerFallbackError vs missing steer()
      const steerNative = await runs.steerRun(rPrimary.runId, 'Focus on tests');
      assert.deepEqual(steerNative, { mode: 'native' });
      assert.deepEqual(steeredPrompts, ['Focus on tests']);

      const steerFallback = await runs.steerRun(rSuppressed.runId, 'ignored');
      assert.deepEqual(steerFallback, { mode: 'unsupported' });

      const steerUnsupported = await runs.steerRun(rSubtask.runId, 'pi steer');
      assert.deepEqual(steerUnsupported, { mode: 'unsupported' });

      // abortChannelRuns with includeSubtasks=true aborts primary + subtask, leaving suppressed untouched
      const abortedIds = await runs.abortChannelRuns('ch_1', { includeSubtasks: true });
      assert.deepEqual([...abortedIds].sort(), [rPrimary.runId, rSubtask.runId].sort());
      assert.equal(runs.getActiveRunsForChannel('ch_1', { includeSubtasks: true }).length, 0);

      // Idempotent second call
      const abortedAgain = await runs.abortChannelRuns('ch_1', { includeSubtasks: true });
      assert.deepEqual(abortedAgain, []);

      heldCtrls.get(rSuppressed.runId)?.finish({ status: 'completed', text: 'ok' });
      await runs.waitForRun(rSuppressed.runId);
    } finally {
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  for (const handoff of [false, true, 'design', 'limited'] as const)
    it(
      handoff === 'limited'
        ? 'hands off a stopped rate-limited writer, tests the retained file and independently reviews exactly once'
        : handoff === 'design'
          ? 'requires a visible design and requests one text-only response after an empty completion'
          : handoff
            ? 'waits for the current writer and independent review before letting a new lead inspect the original task'
            : 'routes an independent rejection back to Pi and reviews the updated file in a fresh Codex turn',
      async () => {
        const root = createTempDir('delegate-flow-');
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

        const ws = store.repos.workspaces.create({
          id: 'ws',
          name: 'team',
          repoPath,
          defaultBranch: 'main',
        });
        const worker = store.repos.rosterAgents.create({
          id: 'worker',
          displayName: '开发',
          adapterId: 'pi',
          model: 'model-pi',
        });
        const reviewer = store.repos.rosterAgents.create({
          id: 'reviewer',
          displayName: '审核',
          adapterId: 'codex',
          model: 'model-codex',
          permissionMode: 'readonly_review',
        });
        const lead = store.repos.rosterAgents.create({
          id: 'lead',
          displayName: '主导',
          adapterId: 'codex',
          model: 'model-codex',
          canDelegate: true,
        });
        const ledger = new SqliteDelegationLedger(store);
        const backup = store.repos.rosterAgents.create({
          id: 'backup',
          displayName: '备选',
          adapterId: 'opencode',
          model: 'backup-model',
        });
        const group = {
          id: 'team',
          revision: 1,
          mainPlannerRoleId: lead.id,
          fallbackPlannerRoleIds: [],
          classifierConfig: {
            sources: [worker, reviewer, lead, backup].map((a) => ({
              roleId: a.id,
              adapterId: a.adapterId,
              model: a.model,
            })),
          },
          rules: [
            { id: 'team_execute', enabled: true, targetRoleIds: [worker.id, backup.id] },
            { id: 'team_test', enabled: true, targetRoleIds: [backup.id] },
            { id: 'team_review', enabled: true, targetRoleIds: [reviewer.id] },
          ],
        } as unknown as TaskRoutingGroup;
        const ch = store.repos.channels.create({
          id: 'thread',
          type: 'planner',
          title: '功能修改',
          workspaceId: ws.id,
          plannerAgentId: null,
          isolationMode: 'local',
        }) as PlannerChannel;
        const message = store.repos.messages.create({
          channelId: ch.id,
          senderType: 'user',
          senderAgentId: null,
          content: '实现按名称查找，保留空值处理',
          metadata: {},
        });
        const routingReceipt = TaskRoutingReceiptSchema.parse({
          routingGroupId: group.id,
          routingRevision: 1,
          taskMessageId: message.id,
          matchedRuleId: 'team_execute',
          requiresTests: handoff === 'limited',
          executionMode: 'direct_specialist',
          tier: 'L1',
          selectedRoleId: worker.id,
          selectedRoleName: worker.displayName,
          selectedAdapterId: worker.adapterId,
          selectedModel: worker.model,
          reviewState: 'pending',
          readOnly: false,
        });
        const order: string[] = [];
        let held: TurnControl | undefined;
        const pi = makeScriptedDriver('pi', (ctrl) => {
          order.push('pi');
          fs.writeFileSync(path.join(repoPath, 'src.ts'), order.length === 1 ? 'first' : 'second');
          if (handoff === 'limited') {
            store.repos.processRuns.create({
              id: 'proc',
              pid: 44663,
              backend: 'process_group',
              status: 'failed',
              command: ['pi'],
              cwd: repoPath,
              logPath: path.join(root, 'pi.log'),
              stderrPath: path.join(root, 'pi.err'),
            });
            ctrl.finish({ status: 'failed', failureReason: 'rate_limited', processRunId: 'proc' });
          } else if (handoff) held = ctrl;
          else ctrl.finish({ status: 'completed', text: '已实现查找' });
        });
        const codex = makeScriptedDriver('codex', (ctrl) => {
          if (handoff === 'design') {
            ctrl.finish({
              status: 'completed',
              text: ctrl.req.disableAllTools ? '边界方案 Cedar42' : '',
            });
            return;
          }
          const checking = ctrl.req.prompt.includes('Maker-Checker');
          order.push(checking ? 'review' : 'lead');
          ctrl.finish({
            status: 'completed',
            text: checking
              ? !handoff && order.length === 2
                ? 'src.ts 缺少空值判断\nREVIEW: CHANGES_REQUESTED'
                : '已核对改动\nREVIEW: APPROVED'
              : '确认交接',
          });
        });
        const other = makeScriptedDriver('opencode', (ctrl) => {
          const test = ctrl.req.prompt.includes('仅核对本任务已有修改');
          order.push(test ? 'test' : 'handoff');
          if (test) {
            const fields = {
              runId: ctrl.req.runId,
              sessionId: ctrl.req.sessionId,
              timestamp: new Date().toISOString(),
              toolCallId: 'tests',
              toolName: 'shell',
              category: 'bash' as const,
              rawPointer: { filePath: 'fake.log', byteOffset: 0, byteLength: 1 },
            };
            ctrl.pushEvent(
              createCanonicalEvent({
                ...fields,
                type: 'tool_call_started',
                input: { command: 'node --test' },
              }),
            );
            ctrl.pushEvent(
              createCanonicalEvent({
                ...fields,
                type: 'tool_call_finished',
                output: { exitCode: 0, stdout: '1 passed' },
                isError: false,
              }),
            );
          }
          ctrl.finish({ status: 'completed', text: test ? '验证完成' : '保留原文件' });
        });
        registry.register(other.driver);
        registry.register(pi.driver);
        registry.register(codex.driver);
        const worktreeManager = new WorktreeManager({ statePaths: paths });
        const runs = new DriverRunService({
          localFs: nodeLocalFs,
          registry,
          mounter,
          permissionBroker: broker,
          mcpServer,
          eventBus,
          getBaseUrl: () => '',
          daemonToken,
          workspacesRepo: store.repos.workspaces,
          rosterAgentsRepo: store.repos.rosterAgents,
          skillsIndexRepo: store.repos.skillsIndex,
          processRunsRepo: store.repos.processRuns,
          statePaths: paths,
          env: process.env,
          userHomeDir: root,
        });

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
          processRunsRepo: store.repos.processRuns,
          eventBus,
          driverRunService: runs,
          mounter,
          worktreeManager,
          statePaths: paths,
          wakeupDebounceMs: 10,
          isStoreOpen: () => store.isOpen,
          currentGroup: () => group,
          processAlive: () => false,
          ledger,
          getLastTurnChangedFiles: async () => [
            { path: 'src.ts', status: 'modified', added: 1, removed: 1 },
          ],
        });

        try {
          if (handoff === 'design') {
            orchestrator.enqueueDirectSpecialistTurn({
              channel: ch,
              agent: reviewer,
              message,
              readOnlyOverride: true,
              routingReceipt: {
                ...routingReceipt,
                selectedRoleId: reviewer.id,
                selectedRoleName: reviewer.displayName,
                selectedAdapterId: reviewer.adapterId,
                selectedModel: reviewer.model,
                matchedRuleId: 'team_design',
                category: 'solution_design',
                readOnly: true,
              },
            });
            await waitUntil(() => !orchestrator.isChannelBusy(ch.id), 15000);
            assert.equal(codex.started.length, 2);
            assert.ok(codex.started[1]?.disableAllTools);
            assert.ok(codex.started.every((r) => r.readOnly && r.prompt.includes(message.content)));
            assert.notEqual(codex.started[0]?.sessionId, codex.started[1]?.sessionId);
            assert.equal(
              store.repos.messages.listByChannel(ch.id).at(-1)?.content,
              '边界方案 Cedar42',
            );
            return;
          }
          orchestrator.enqueueDirectSpecialistTurn({
            channel: ch,
            agent: worker,
            message,
            routingReceipt,
            verifyReviewerAgent: reviewer,
          });
          if (handoff === 'limited') {
            await waitUntil(() => !orchestrator.isChannelBusy(ch.id), 15000);
            const history = store.repos.messages.listByChannel(ch.id);
            assert.deepEqual(
              order,
              ['pi', 'handoff', 'test', 'review'],
              history.map((m) => m.content).join('/'),
            );
            assert.equal(history.at(-1)?.metadata.routingReceipt?.reviewState, 'approved');
            assert.equal(history.at(-1)?.metadata.routingReceipt?.verification, 'passed');
            assert.equal(history[1]?.metadata.routingReceipt?.usedFallbackFromRoleId, worker.id);
            assert.equal(fs.readFileSync(path.join(repoPath, 'src.ts'), 'utf8'), 'first');
            assert.equal(codex.started[0]?.readOnly, true);
            assert.ok(!other.started[0]?.resumeNativeSessionId);
            assert.deepEqual(ledger.list(), []);
            return;
          }
          if (handoff) {
            await waitUntil(() => !!held);
            const pendingLead = orchestrator.prepareLead(ch, {
              plannerAgentId: lead.id,
              defaultRoleId: lead.id,
              handoff: 'after_step',
            });
            assert.equal(pendingLead?.roleId, lead.id);
            const updated = store.repos.channels.update(ch.id, { pendingLead }) as PlannerChannel;
            orchestrator.requestHandoff(updated);
            assert.equal(updated.plannerAgentId, null);
            assert.deepEqual(order, ['pi']);
            held!.finish({ status: 'completed', text: '已实现查找' });
          }
          await waitUntil(() => !orchestrator.isChannelBusy(ch.id), 15000);
          const history = store.repos.messages.listByChannel(ch.id);
          assert.deepEqual(
            order,
            handoff ? ['pi', 'review', 'lead'] : ['pi', 'review', 'pi', 'review'],
            history.map((m) => m.content).join(' / '),
          );
          assert.deepEqual(ledger.list(), []);
          assert.ok(pi.started.every((r) => r.prompt.includes('独立复核由系统另行派发')));
          assert.ok(codex.started.every((r) => r.readOnly && r.prompt.includes(message.content)));
          assert.notEqual(codex.started[0]?.sessionId, codex.started[1]?.sessionId);
          assert.equal(
            history.filter((m) => m.metadata.routingReceipt?.reviewState === 'approved').length,
            1,
          );
          if (handoff) {
            const current = store.repos.channels.findById(ch.id) as PlannerChannel;
            assert.equal(current.plannerAgentId, lead.id);
            assert.ok(!current.pendingLead);
            assert.match(codex.started[1]!.prompt, /src.ts/);
            assert.equal(history.at(-1)?.metadata.sourceTaskId, message.id);
            assert.equal(
              store.repos.messages.listDelegation(ch.id, { taskId: message.id }).at(-1)?.content,
              '确认交接',
            );
          } else {
            assert.deepEqual(pi.started[1]?.allowPaths, ['src.ts']);
            assert.match(pi.started[1]!.prompt, /缺少空值判断/);
            assert.equal(fs.readFileSync(path.join(repoPath, 'src.ts'), 'utf8'), 'second');
          }
        } finally {
          orchestrator.abortAll();
          await orchestrator.whenIdle();
          await runs.disposeAll();
          mcpServer.close();
          broker.disposeAll();
          await eventBus.close();
          store.close();
        }
      },
    );
  it('Specialist Direct Chat auto-title regression (canDelegate=false, incl. Pi): placeholder channel retitles with channel.updated, zero Planner Wakeup, executor MCP, direct worktree vs local, overrides, --resume, and ChannelQueueService drain', async () => {
    const root = createTempDir('m2-direct-');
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

    let holdFirstTurn = true;
    let firstCtrl: TurnControl | null = null;
    const mcpRolesObserved: string[] = [];

    const piDriver = makeScriptedDriver('pi', (ctrl) => {
      const sessionInfo = mcpServer.getSession(ctrl.req.sessionId);
      if (sessionInfo) {
        mcpRolesObserved.push(sessionInfo.mcpSessionRole);
      }
      if (holdFirstTurn && firstCtrl === null) {
        firstCtrl = ctrl;
        return;
      }
      ctrl.finish({
        status: 'completed',
        text: `Specialist reply: ${ctrl.req.prompt}`,
        nativeSessionId: `pi_nat_${ctrl.req.runId}`,
      });
    });
    registry.register(piDriver.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      processRunsRepo: store.repos.processRuns,
      statePaths: paths,
      env: process.env,
      userHomeDir: root,
    });

    let queueService!: ChannelQueueService;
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
      processRunsRepo: store.repos.processRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
      isStoreOpen: () => store.isOpen,
      onChannelTurnIdle: (channelId) => queueService.drainNextIfIdle(channelId),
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
    });

    queueService = new ChannelQueueService({
      eventBus,
      isChannelIdle: (channelId) => !orchestrator.isChannelBusy(channelId),
      onDispatch: async (item) => {
        const ch = store.repos.channels.findById(item.channelId);
        if (ch === null || ch.type !== 'planner') return;
        const msg = store.repos.messages.create({
          channelId: ch.id,
          senderType: 'user',
          senderAgentId: null,
          content: item.content,
          metadata: {},
        });
        await planService.handlePlannerMessage({
          channel: ch,
          message: msg,
          triggerTurnLoop: true,
          roleId: item.roleId,
          modelOverride: item.modelOverride,
          effortOverride: item.effortOverride,
        });
      },
      isStoreOpen: () => store.isOpen,
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_spec',
        name: 'Spec WS',
        repoPath,
        defaultBranch: 'main',
      });
      const piSpecialist = store.repos.rosterAgents.create({
        id: 'ag_pi_spec',
        displayName: 'Pi Specialist',
        adapterId: 'pi',
        canDelegate: false,
        model: 'pi-default',
        reasoningEffort: 'medium',
      });

      const ch = store.repos.channels.create({
        id: 'ch_spec_wt',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
        plannerAgentId: null,
        defaultRoleId: piSpecialist.id,
        isolationMode: 'worktree',
        sessionModelOverride: 'pi-pro',
        sessionEffortOverride: 'xhigh',
      }) as PlannerChannel;

      const userMsg1 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Inspect src/app.ts directly',
      });

      const handled = await planService.handlePlannerMessage({
        channel: ch,
        message: userMsg1,
        triggerTurnLoop: true,
      });
      assert.equal(handled, true);

      await waitUntil(() => firstCtrl !== null);
      assert.equal(orchestrator.isChannelBusy(ch.id), true);

      // Enqueue a follow-up message while turn 1 is in-flight
      queueService.enqueue({
        workspaceId: ws.id,
        channelId: ch.id,
        content: 'Follow-up after turn 1',
      });
      assert.equal(queueService.list(ch.id).length, 1);

      // Complete turn 1 -> triggers onChannelTurnIdle -> drains turn 2 automatically
      holdFirstTurn = false;
      firstCtrl!.finish({
        status: 'completed',
        text: 'Turn 1 complete',
        nativeSessionId: 'pi_nat_turn_1',
      });

      await waitUntil(() => store.repos.messages.listByChannel(ch.id).length === 4);
      await orchestrator.whenIdle();

      assert.equal(store.repos.channels.findById(ch.id)?.title, 'Inspect');
      assert.equal(
        eventBus
          .listEventsAfter(0)
          .events.filter((ev) => ev.event_type === 'channel.updated' && ev.channel_id === ch.id)
          .length,
        1,
      );
      const msgs = store.repos.messages.listByChannel(ch.id);
      assert.equal(msgs[1]?.senderAgentId, piSpecialist.id);
      assert.equal(msgs[1]?.content, 'Turn 1 complete');
      assert.equal(msgs[1]?.metadata.model, 'pi-pro');
      assert.equal(msgs[1]?.metadata.effort, 'xhigh');
      assert.equal(msgs[3]?.content, 'Specialist reply: Follow-up after turn 1');
      assert.equal(queueService.list(ch.id).length, 0);

      // Zero Planner Wakeup, zero ExecutionPlan, executor MCP role, direct worktree used
      assert.equal(store.repos.executionPlans.listByChannel(ch.id).length, 0);
      assert.deepEqual(mcpRolesObserved, ['executor', 'executor']);
      assert.equal(piDriver.started[0]?.prompt.includes('[Planner Wakeup]'), false);
      assert.equal(piDriver.started[0]?.model, 'pi-pro');
      assert.equal(piDriver.started[0]?.reasoningEffort, 'xhigh');
      assert.equal(
        piDriver.started[0]?.cwd,
        path.resolve(path.join(paths.worktreesDir, ws.id, `direct_${ch.id}`)),
      );
      assert.equal(fs.existsSync(piDriver.started[0]!.cwd!), true);
      // Turn 2 resumed native session from Turn 1
      assert.equal(piDriver.started[1]?.resumeNativeSessionId, 'pi_nat_turn_1');
      assert.equal(
        piDriver.started[0]?.sessionId,
        buildDirectSpecialistSessionId(ch.id, piSpecialist.id),
      );

      const sessionRow = store.repos.roomAgentSessions.find(ch.id, piSpecialist.id);
      assert.equal(sessionRow?.cliSessionId, 'pi_nat_' + piDriver.started[1]!.runId);

      // Channel deletion cleans up direct channel worktree cleanly
      await planService.handleBeforeDeletePlannerChannel(ch);
      assert.equal(fs.existsSync(piDriver.started[0]!.cwd!), false);
    } finally {
      queueService.dispose();
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('Per-channel engine override outranks a planner-incompatible roster binding for both planner and direct specialist turns, and planner auto-title retitles placeholder with channel.updated', async () => {
    const root = createTempDir('m2-engine-override-');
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

    const claudeDriver = makeScriptedDriver('claude-code', (ctrl) => {
      ctrl.finish({
        status: 'completed',
        text: 'claude reply',
        nativeSessionId: `claude_nat_${ctrl.req.runId}`,
      });
    });
    const piDriver = makeScriptedDriver('pi', (ctrl) => {
      ctrl.finish({
        status: 'completed',
        text: 'pi reply',
        nativeSessionId: `pi_nat_${ctrl.req.runId}`,
      });
    });
    registry.register(claudeDriver.driver);
    registry.register(piDriver.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      processRunsRepo: store.repos.processRuns,
      statePaths: paths,
      env: process.env,
      userHomeDir: root,
    });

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
      processRunsRepo: store.repos.processRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
      isStoreOpen: () => store.isOpen,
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
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_override',
        name: 'Override WS',
        repoPath,
        defaultBranch: 'main',
      });
      // Pi cannot host the Planner role (no MCP transport), so this roster binding is the
      // exact shape that used to force every planner channel into a Pi direct run.
      const piPlanner = store.repos.rosterAgents.create({
        id: 'ag_pi_planner',
        displayName: 'Main Planner',
        adapterId: 'pi',
        canDelegate: true,
        model: 'group/dynamic',
        reasoningEffort: 'medium',
      });
      const piSpecialist = store.repos.rosterAgents.create({
        id: 'ag_pi_specialist',
        displayName: 'Pi Specialist',
        adapterId: 'pi',
        canDelegate: false,
        model: 'magpie/auto/qwen4-max',
      });

      // 1) Planner channel: roster planner is Pi but the user selected Claude Code for this channel.
      const plannerCh = store.repos.channels.create({
        id: 'ch_override_planner',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
        plannerAgentId: piPlanner.id,
        defaultRoleId: null,
        isolationMode: 'local',
        sessionAdapterOverride: 'claude-code',
        sessionModelOverride: 'claude-sonnet-4-5',
        sessionEffortOverride: 'high',
      }) as PlannerChannel;

      const plannerMsg = store.repos.messages.create({
        channelId: plannerCh.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Summarize the repository architecture and how it runs.',
      });

      assert.equal(
        await planService.handlePlannerMessage({
          channel: plannerCh,
          message: plannerMsg,
          triggerTurnLoop: true,
        }),
        true,
      );
      await waitUntil(() => claudeDriver.started.length === 1);
      await planService.whenIdle();
      await orchestrator.whenIdle();

      const autoTitled = store.repos.channels.findById(plannerCh.id);
      assert.ok(autoTitled !== null);
      assert.notEqual(autoTitled!.title, '新对话');
      assert.ok(
        Array.from(autoTitled!.title).length >= 3 && Array.from(autoTitled!.title).length <= 8,
      );
      assert.equal(
        eventBus
          .listEventsAfter(0)
          .events.filter(
            (ev) => ev.event_type === 'channel.updated' && ev.channel_id === plannerCh.id,
          ).length,
        1,
      );
      assert.equal(
        piDriver.started.length,
        0,
        'Pi must not run once the channel engine override selects Claude Code',
      );
      assert.equal(claudeDriver.started[0]?.model, 'claude-sonnet-4-5');
      assert.equal(
        claudeDriver.started[0]?.sessionId,
        buildPlannerSessionId(plannerCh.id, piPlanner.id, 'claude-code'),
      );
      assert.equal(
        store.repos.executionPlans.listByChannel(plannerCh.id).length,
        0,
        'A planner-compatible override keeps the Planner path instead of degrading to a direct run',
      );

      // 2) Direct specialist channel: same override, non-delegating Pi specialist.
      const specialistCh = store.repos.channels.create({
        id: 'ch_override_specialist',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Override specialist thread',
        plannerAgentId: null,
        defaultRoleId: piSpecialist.id,
        isolationMode: 'local',
        sessionAdapterOverride: 'claude-code',
        sessionModelOverride: 'claude-sonnet-4-5',
      }) as PlannerChannel;

      const specialistMsg = store.repos.messages.create({
        channelId: specialistCh.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Inspect src/app.ts directly.',
      });

      assert.equal(
        await planService.handlePlannerMessage({
          channel: specialistCh,
          message: specialistMsg,
          triggerTurnLoop: true,
        }),
        true,
      );
      await waitUntil(() => claudeDriver.started.length === 2);
      await planService.whenIdle();
      await orchestrator.whenIdle();

      assert.equal(piDriver.started.length, 0);
      assert.equal(claudeDriver.started[1]?.model, 'claude-sonnet-4-5');
      // A different engine must never resume (or overwrite) the Pi native session.
      assert.notEqual(
        claudeDriver.started[1]?.sessionId,
        buildDirectSpecialistSessionId(specialistCh.id, piSpecialist.id),
      );
      assert.match(String(claudeDriver.started[1]?.sessionId), /claude-code/);

      const specialistMessages = store.repos.messages.listByChannel(specialistCh.id);
      assert.equal(
        specialistMessages.some((m) => m.content.includes('(pi) failed')),
        false,
      );
      assert.equal(specialistMessages.at(-1)?.metadata.adapterId, 'claude-code');
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('Tier-1 delegate_subtask (local & folder): enforces SessionOverlay allowPaths, returns empty diff cleanly, and auto-transitions to merged after planner summary', async () => {
    const root = createTempDir('m2-t1-local-');
    const folderPath = path.join(root, 'plain-docs');
    fs.mkdirSync(path.join(folderPath, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(folderPath, 'docs', 'spec.md'), '# Initial\n', 'utf8');
    fs.writeFileSync(path.join(folderPath, 'secret.txt'), 'do not touch\n', 'utf8');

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

    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      if (ctrl.req.sessionId.startsWith('sub_')) {
        if (ctrl.req.prompt.includes('OUT_OF_SCOPE')) {
          fs.writeFileSync(path.join(ctrl.req.cwd!, 'secret.txt'), 'tampered!\n', 'utf8');
        } else {
          fs.writeFileSync(path.join(ctrl.req.cwd!, 'docs', 'spec.md'), '# Updated\n', 'utf8');
        }
        ctrl.finish({ status: 'completed', text: 'Edited file' });
        return;
      }
      ctrl.finish({ status: 'completed', text: 'Planner synthesized local Tier-1 summary.' });
    });
    registry.register(claude.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      processRunsRepo: store.repos.processRuns,
      statePaths: paths,
      env: process.env,
      userHomeDir: root,
    });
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
      processRunsRepo: store.repos.processRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
      isStoreOpen: () => store.isOpen,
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
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_folder',
        name: 'Plain Folder',
        kind: 'folder',
        repoPath: folderPath,
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_orch',
        displayName: 'Orchestrator',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const writer = store.repos.rosterAgents.create({
        id: 'ag_writer',
        displayName: 'Doc Writer',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const ch = store.repos.channels.create({
        id: 'ch_folder',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Folder Thread',
        plannerAgentId: planner.id,
        defaultRoleId: planner.id,
      }) as PlannerChannel;

      const plannerSession: ActiveMcpSession = {
        sessionId: buildPlannerSessionId(ch.id, planner.id),
        runId: 'run_mcp_1',
        adapterId: 'claude-code',
        token: 'tok',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: planner.id,
        mcpSessionRole: 'planner',
        abortController: new AbortController(),
      };

      const originalTask = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Update spec doc',
      });
      plannerSession.taskMessageId = originalTask.id;
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Later independent assignment',
        metadata: {
          routingReceipt: TaskRoutingReceiptSchema.parse({
            selectedRoleId: planner.id,
            selectedRoleName: planner.displayName,
            selectedAdapterId: planner.adapterId,
            executionMode: 'planner_dag',
            tier: 'L1',
          }),
        },
      });
      // 1. Valid local Tier-1 delegation -> straight to 'running' (never awaiting_approval), completes & auto-merges
      const del1 = await mcpTools.delegateSubtask!(
        {
          title: 'Update spec doc',
          prompt: 'Update docs/spec.md',
          assigneeRosterId: writer.id,
          allowPaths: ['docs'],
          isolationPreference: 'worktree', // folder workspace forces 'local'
        },
        plannerSession,
      );
      assert.equal(
        store.repos.messages
          .listByChannel(ch.id)
          .find((m) => m.metadata.planId === del1.delegationId)?.metadata.sourceTaskId,
        originalTask.id,
      );
      assert.equal(del1.isolationUsed, 'local');
      const createdPlan1 = store.repos.executionPlans.findById(del1.delegationId)!;
      assert.equal(isTier1ExecutionPlan(createdPlan1), true);
      assert.equal(createdPlan1.status, 'running');
      assert.equal(createdPlan1.integrationWorktreePath, null);

      // getSubtaskDiff on local subtask returns clean empty diff instead of 409 WORKTREE_NOT_INITIALIZED
      const emptyDiff = await planService.getSubtaskDiff(del1.subtaskId);
      assert.equal(emptyDiff.baseRef, 'local');
      assert.equal(emptyDiff.headRef, 'local');
      assert.deepEqual(emptyDiff.files, []);

      // Wait for subtask completion + planner wakeup + deterministic Tier-1 transition to 'merged'
      await waitUntil(
        () => store.repos.executionPlans.findById(del1.delegationId)?.status === 'merged',
      );
      await orchestrator.whenIdle();

      assert.equal(store.repos.subtasks.findById(del1.subtaskId)?.status, 'merged');
      assert.equal(store.repos.channels.findById(ch.id)?.type === 'planner', true);
      assert.equal((store.repos.channels.findById(ch.id) as PlannerChannel).activePlanId, null);
      assert.equal(
        fs.readFileSync(path.join(folderPath, 'docs', 'spec.md'), 'utf8'),
        '# Updated\n',
      );

      // 2. Out-of-scope edit in local Tier-1 fails allowPaths via SessionOverlay
      const del2 = await mcpTools.delegateSubtask!(
        {
          title: 'Bad edit',
          prompt: 'OUT_OF_SCOPE edit',
          assigneeRosterId: writer.id,
          allowPaths: ['docs'],
          isolationPreference: 'local',
        },
        plannerSession,
      );
      await waitUntil(
        () => store.repos.executionPlans.findById(del2.delegationId)?.status === 'failed',
      );
      assert.equal(store.repos.subtasks.findById(del2.subtaskId)?.status, 'failed');
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('Tier-1 worktree auto-handles dirty baseline, escalates cleanly to Tier-2 propose_plan, auto-cancels on delete while keeping 409 for Tier-2, and supports autoApprovePlans + abortPlannerChannel', async () => {
    const root = createTempDir('m2-t1-wt-');
    const repoPath = createGitRepo(root);
    // Make repo dirty so we verify Tier-1 auto-selects dirty_snapshot AND Tier-2 autoApprovePlans catches 409 DIRTY_WORKING_TREE
    fs.writeFileSync(path.join(repoPath, 'dirty.txt'), 'uncommitted\n', 'utf8');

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

    const heldSubtaskCtrls = new Map<string, TurnControl>();
    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      if (ctrl.req.sessionId.startsWith('sub_')) {
        heldSubtaskCtrls.set(ctrl.req.sessionId, ctrl);
        return;
      }
      ctrl.finish({ status: 'completed', text: 'Planner response' });
    });
    registry.register(claude.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      processRunsRepo: store.repos.processRuns,
      statePaths: paths,
      env: process.env,
      userHomeDir: root,
    });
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
      processRunsRepo: store.repos.processRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
      isStoreOpen: () => store.isOpen,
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

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_wt_esc',
        name: 'Git WS',
        repoPath,
        defaultBranch: 'main',
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_orch2',
        displayName: 'Orchestrator',
        adapterId: 'claude-code',
        canDelegate: true,
      });
      const worker = store.repos.rosterAgents.create({
        id: 'ag_exec2',
        displayName: 'Worker',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const ch = store.repos.channels.create({
        id: 'ch_wt_esc',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Git Escalation Thread',
        plannerAgentId: planner.id,
        defaultRoleId: planner.id,
        autoApprovePlans: true,
      }) as PlannerChannel;

      const session: ActiveMcpSession = {
        sessionId: buildPlannerSessionId(ch.id, planner.id),
        runId: 'run_mcp_esc',
        adapterId: 'claude-code',
        token: 'tok',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: planner.id,
        mcpSessionRole: 'planner',
        abortController: new AbortController(),
      };

      // 1. Start Tier-1 worktree delegation on dirty repo -> auto-selects dirty_snapshot (no 409)
      const tier1Out = await mcpTools.delegateSubtask!(
        {
          title: 'Initial exploration',
          prompt: 'Explore code',
          assigneeRosterId: worker.id,
          allowPaths: [],
          isolationPreference: 'worktree',
        },
        session,
      );
      assert.equal(tier1Out.isolationUsed, 'worktree');
      const t1Plan = store.repos.executionPlans.findById(tier1Out.delegationId)!;
      assert.equal(t1Plan.status, 'running');
      assert.equal(t1Plan.baselineMode, 'dirty_snapshot');
      await waitUntil(() => orchestrator.isSubtaskActive(tier1Out.subtaskId));

      // 2. Escalate to Tier-2 propose_plan while Tier-1 is still running:
      //    - Unfinished Tier-1 plan auto-cancels & cleans up worktree cleanly
      //    - onPlanProposed runs autoApprovePlans -> catches 409 DIRTY_WORKING_TREE cleanly
      //    - propose_plan STILL succeeds returning status: 'awaiting_approval'!
      const tier2Out = await mcpTools.proposePlan(
        {
          title: 'Full Multi-Step Plan',
          summary: 'Tier-2 escalation',
          subtasks: [
            {
              id: 'st_t2_1',
              title: 'Implement feature',
              prompt: 'Edit src/app.ts',
              dependsOn: [],
              assigneeRosterId: worker.id,
              allowPaths: ['src/app.ts'],
              optional: false,
            },
          ],
        },
        session,
      );
      assert.equal(tier2Out.status, 'awaiting_approval');
      assert.equal(store.repos.executionPlans.findById(t1Plan.id)?.status, 'cancelled');
      assert.equal(fs.existsSync(t1Plan.integrationWorktreePath!), false);
      assert.equal(
        store.repos.executionPlans.findById(tier2Out.planId)?.status,
        'awaiting_approval',
      );

      // System notice was emitted for 409 DIRTY_WORKING_TREE
      const notices = store.repos.messages.listByChannel(ch.id);
      assert.ok(
        notices.some((m) => m.senderType === 'system' && m.content.includes('dirty_snapshot')),
      );

      // 3. Active Tier-2 plan MUST still block channel deletion with 409 CHANNEL_IN_USE
      await assert.rejects(
        () => planService.handleBeforeDeletePlannerChannel(ch),
        (err: unknown) =>
          err instanceof DaemonServiceError &&
          err.statusCode === 409 &&
          err.code === 'CHANNEL_IN_USE',
      );

      // Approve Tier-2 with dirty_snapshot -> starts subtask -> abortPlannerChannel aborts active Tier-2 subtask!
      await planService.approvePlan(tier2Out.planId, { baselineMode: 'dirty_snapshot' });
      let stRunId: string | undefined;
      await waitUntil(() => {
        const match = runs
          .getActiveRunsForChannel(ch.id, { includeSubtasks: true })
          .find((r) => r.subtaskId === 'st_t2_1');
        if (match !== undefined) {
          stRunId = match.runId;
          return true;
        }
        return false;
      });

      const abortedIds = await planService.abortPlannerChannel(ch.id);
      assert.ok(stRunId !== undefined && abortedIds.includes(stRunId));
      await orchestrator.whenIdle();
      assert.equal(orchestrator.isSubtaskActive('st_t2_1'), false);

      // Cancel Tier-2 plan, then start another Tier-1 plan and verify handleBeforeDeletePlannerChannel auto-cancels Tier-1 cleanly
      await planService.cancelPlan(tier2Out.planId, { cleanupWorktrees: true });
      const tier1DeleteOut = await mcpTools.delegateSubtask!(
        {
          title: 'Disposable Tier-1',
          prompt: 'Hold',
          assigneeRosterId: worker.id,
          allowPaths: [],
          isolationPreference: 'worktree',
        },
        session,
      );
      const t1DeletePlan = store.repos.executionPlans.findById(tier1DeleteOut.delegationId)!;
      await waitUntil(() => orchestrator.isSubtaskActive(tier1DeleteOut.subtaskId));

      await planService.handleBeforeDeletePlannerChannel(ch);
      assert.equal(store.repos.executionPlans.findById(t1DeletePlan.id)?.status, 'cancelled');
      assert.equal(fs.existsSync(t1DeletePlan.integrationWorktreePath!), false);
    } finally {
      planService.abortAll();
      await planService.whenIdle();
      await runs.disposeAll();
      mcpServer.close();
      broker.disposeAll();
      await eventBus.close();
      store.close();
    }
  });

  it('Tier-0 direct orchestrator reply & Tier-2 folder workspace full lifecycle (approve -> local subtask -> review -> delivery -> merge)', async () => {
    const root = createTempDir('m2-t0-t2-folder-');
    const folderPath = path.join(root, 'office-docs');
    fs.mkdirSync(path.join(folderPath, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(folderPath, 'reports', 'q1.md'), '# Q1\n', 'utf8');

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

    const claude = makeScriptedDriver('claude-code', (ctrl) => {
      if (ctrl.req.sessionId.startsWith('sub_')) {
        fs.writeFileSync(path.join(ctrl.req.cwd!, 'reports', 'q1.md'), '# Q1 Final\n', 'utf8');
        ctrl.finish({ status: 'completed', text: 'Updated reports/q1.md' });
        return;
      }
      ctrl.finish({ status: 'completed', text: 'Tier-0 inline answer' });
    });
    registry.register(claude.driver);

    const worktreeManager = new WorktreeManager({ statePaths: paths });
    const runs = new DriverRunService({
      localFs: nodeLocalFs,
      registry,
      mounter,
      permissionBroker: broker,
      mcpServer,
      eventBus,
      getBaseUrl: () => '',
      daemonToken,
      workspacesRepo: store.repos.workspaces,
      rosterAgentsRepo: store.repos.rosterAgents,
      skillsIndexRepo: store.repos.skillsIndex,
      processRunsRepo: store.repos.processRuns,
      statePaths: paths,
      env: process.env,
      userHomeDir: root,
    });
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
      processRunsRepo: store.repos.processRuns,
      eventBus,
      driverRunService: runs,
      mounter,
      worktreeManager,
      statePaths: paths,
      wakeupDebounceMs: 10,
      isStoreOpen: () => store.isOpen,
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
    });

    try {
      const ws = store.repos.workspaces.create({
        id: 'ws_office',
        name: 'Office Docs',
        kind: 'folder',
        repoPath: folderPath,
      });
      const planner = store.repos.rosterAgents.create({
        id: 'ag_pm',
        displayName: 'PM',
        adapterId: 'claude-code',
        canDelegate: true,
        model: 'claude-sonnet-4-5',
        reasoningEffort: 'medium',
      });
      const analyst = store.repos.rosterAgents.create({
        id: 'ag_analyst',
        displayName: 'Analyst',
        adapterId: 'claude-code',
        canDelegate: false,
      });
      const ch = store.repos.channels.create({
        id: 'ch_office',
        workspaceId: ws.id,
        type: 'planner',
        title: 'Office Thread',
        plannerAgentId: planner.id,
        defaultRoleId: planner.id,
        sessionModelOverride: 'claude-opus-4-1',
        sessionEffortOverride: 'high',
      }) as PlannerChannel;

      // 1. Tier-0 inline reply: zero ExecutionPlans created, overrides forwarded
      const msg1 = store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Summarize what is in reports/',
      });
      await planService.handlePlannerMessage({ channel: ch, message: msg1, triggerTurnLoop: true });
      await waitUntil(() => store.repos.messages.listByChannel(ch.id).length === 2);
      await orchestrator.whenIdle();

      assert.equal(store.repos.executionPlans.listByChannel(ch.id).length, 0);
      assert.equal(claude.started[0]?.model, 'claude-opus-4-1');
      assert.equal(claude.started[0]?.reasoningEffort, 'high');

      // 2. Tier-2 on folder workspace: propose_plan -> approvePlan (local) -> subtask -> review -> delivery -> mergePlan
      const session: ActiveMcpSession = {
        sessionId: buildPlannerSessionId(ch.id, planner.id),
        runId: 'run_mcp_office',
        adapterId: 'claude-code',
        token: 'tok',
        processRunId: null,
        workspaceId: ws.id,
        channelId: ch.id,
        subtaskId: null,
        agentId: planner.id,
        mcpSessionRole: 'planner',
        abortController: new AbortController(),
      };
      session.taskMessageId = msg1.id;
      store.repos.messages.create({
        channelId: ch.id,
        senderType: 'user',
        senderAgentId: null,
        content: 'Later unrelated report',
        metadata: {
          routingReceipt: TaskRoutingReceiptSchema.parse({
            selectedRoleId: planner.id,
            selectedRoleName: planner.displayName,
            selectedAdapterId: planner.adapterId,
            executionMode: 'planner_dag',
            tier: 'L1',
          }),
        },
      });
      const proposed = await mcpTools.proposePlan(
        {
          title: 'Q1 Report Plan',
          summary: 'Update Q1 report in folder workspace',
          subtasks: [
            {
              id: 'st_q1',
              title: 'Edit q1.md',
              prompt: 'Finalize reports/q1.md',
              dependsOn: [],
              assigneeRosterId: analyst.id,
              allowPaths: ['reports/q1.md'],
              optional: false,
            },
          ],
        },
        session,
      );
      assert.equal(
        store.repos.messages.listByChannel(ch.id).find((m) => m.metadata.planId === proposed.planId)
          ?.metadata.sourceTaskId,
        msg1.id,
      );
      const approveRes = await planService.approvePlan(proposed.planId);
      assert.equal(approveRes.plan.status, 'running');
      assert.equal(approveRes.plan.integrationWorktreePath, null);

      await waitUntil(() => store.repos.subtasks.findById('st_q1')?.status === 'awaiting_review');
      const reviewRes = await mcpTools.reviewSubtask(
        { subtaskId: 'st_q1', verdict: 'accept_and_merge', feedback: 'Looks good' },
        session,
      );
      assert.equal(reviewRes.outcome, 'merged');
      assert.equal(reviewRes.subtaskStatus, 'merged');

      const deliveryRes = await mcpTools.submitFinalDelivery(
        { summary: 'Q1 finalized', verificationNotes: 'Verified locally' },
        session,
      );
      assert.equal(deliveryRes.status, 'ready_to_merge');

      const mergeRes = await planService.mergePlan(proposed.planId);
      assert.equal(mergeRes.plan.status, 'merged');
      assert.equal(
        fs.readFileSync(path.join(folderPath, 'reports', 'q1.md'), 'utf8'),
        '# Q1 Final\n',
      );
    } finally {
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
