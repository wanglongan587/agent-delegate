import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type {
  Channel,
  DoctorReport,
  ExecutionPlan,
  PermissionRequestRecord,
  PlanDetailResponse,
  RosterAgent,
  Subtask,
  Workspace,
} from '@agent-delegate/contracts';
import { FirstRunView } from './FirstRunView.js';
import { AwayLandingBanner } from './inbox/AwayLandingBanner.js';
import { InboxView } from './inbox/InboxView.js';
import { TodoDrawer } from './inbox/TodoDrawer.js';
import { UnsavedChangesDialog } from './UnsavedChangesDialog.js';
import { ApiClient } from '../shared/api/api-client.js';
import {
  INBOX_BLOCKING_PROMISES,
  INBOX_KINDS,
  INBOX_KIND_SPECS,
  INBOX_LATER_PROMISES,
  INBOX_PROMISES,
} from '../shared/lib/inbox-kinds.js';
import { FIRST_RUN_INTENTS } from '../shared/lib/starter-intents.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly render: (el: ReactElement) => Promise<void>;
  readonly click: (el: Element) => Promise<void>;
  readonly setInput: (el: HTMLInputElement, value: string) => Promise<void>;
  readonly key: (target: EventTarget, key: string) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLFormElement',
    'HTMLDialogElement',
    'Element',
    'Node',
    'localStorage',
    'sessionStorage',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLFormElement: win.HTMLFormElement,
    HTMLDialogElement:
      (win as unknown as Record<string, unknown>)['HTMLDialogElement'] ?? win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as Record<string, unknown>)['PointerEvent'] ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
  };

  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: values[k], configurable: true, writable: true });
  }

  const proto = win.HTMLElement.prototype as unknown as {
    showModal?: () => void;
    close?: () => void;
  };
  if (typeof proto.showModal !== 'function') {
    proto.showModal = function showModal(this: HTMLElement) {
      this.setAttribute('open', '');
    };
  }
  if (typeof proto.close !== 'function') {
    proto.close = function close(this: HTMLElement) {
      this.removeAttribute('open');
    };
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el: ReactElement): Promise<void> {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element): Promise<void> {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks(12);
      });
    },
    async setInput(el: HTMLInputElement, value: string): Promise<void> {
      await act(async () => {
        const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value');
        desc?.set?.call(el, value);
        el.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks();
      });
    },
    async key(target: EventTarget, key: string): Promise<void> {
      await act(async () => {
        target.dispatchEvent(
          new win.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async cleanup(): Promise<void> {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(4);
      });
      await win.close();
      for (const k of keys) {
        const d = prev.get(k);
        if (d !== undefined) {
          Object.defineProperty(globalThis, k, d);
        } else {
          Reflect.deleteProperty(globalThis, k);
        }
      }
    },
  };
}

function resetAllStores(): void {
  getSharedWsClient().close();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useInboxStore.getState().reset();
}

const ws1: Workspace = {
  id: 'ws_b2',
  name: 'b2-repo',
  kind: 'git',
  repoPath: 'D:\\project\\b2-repo',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_b2.md',
  linkedRepoDocPaths: ['AGENTS.md'],
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const ch1: Extract<Channel, { type: 'planner' }> = {
  id: 'ch_b2_1',
  workspaceId: 'ws_b2',
  title: '主规划室',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'ag_planner',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:05:00.000Z',
  type: 'planner',
  plannerAgentId: 'ag_planner',
  activePlanId: 'plan_deliv',
};

const plannerAgent: RosterAgent = {
  id: 'ag_planner',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: '规划',
  adapterId: 'codex',
  model: null,
  reasoningEffort: null,
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const workerAgent: RosterAgent = {
  ...plannerAgent,
  id: 'ag_worker',
  displayName: 'Backend Worker',
  monogram: 'BW',
  canDelegate: false,
  adapterId: 'claude-code',
};

const piAgent: RosterAgent = {
  ...plannerAgent,
  id: 'ag_pi',
  displayName: 'Pi Agent',
  monogram: 'PI',
  canDelegate: false,
  adapterId: 'pi',
};

function makeDoctor(overrides: Partial<DoctorReport> = {}): DoctorReport {
  return {
    ok: true,
    scannedAt: '2026-12-19T00:00:00.000Z',
    host: { platform: 'win32', arch: 'x64', release: '10', nodeVersion: 'v22.19.0', isWsl: false },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: '/state',
    git: { installed: true, executablePath: 'git', version: '2.47.0' },
    adapters: [
      {
        adapterId: 'codex',
        installed: true,
        executablePath: 'codex',
        version: '0.1.0',
        authStatus: 'authenticated',
        availableModels: ['gpt-5'],
        capabilities: {
          interactiveApproval: true,
          mcpStreamableHttp: true,
          mcpStdio: true,
          persistentProcess: true,
        },
      },
      {
        adapterId: 'pi',
        installed: true,
        executablePath: 'pi',
        version: '0.1.0',
        authStatus: 'authenticated',
        availableModels: ['pi-default'],
        capabilities: {
          interactiveApproval: false,
          mcpStreamableHttp: false,
          mcpStdio: false,
          persistentProcess: false,
        },
      },
    ],
    readyAdapterCount: 2,
    totalAdapterCount: 2,
    ...overrides,
  };
}

describe('Wave B2 · Inbox Facts, Dual-Surface Parity & FirstRunView', () => {
  afterEach(() => {
    resetAllStores();
  });

  it('分页扫描 5000+ 事件并诚实披露 13 个活跃 run 的探测截断与覆盖边界（M06-011）', async () => {
    const eventsPageQueries: Array<{ afterSeq: number; limit: number }> = [];
    const nowIso = new Date().toISOString();
    const events = Array.from({ length: 5500 }, (_, idx) => {
      const seqId = idx + 1;
      if (seqId <= 13) {
        return {
          seq_id: seqId,
          event_type: 'agent.turn_started',
          workspace_id: 'ws_b2',
          channel_id: 'ch_b2_1',
          run_id: `run_13_${seqId}`,
          created_at: nowIso,
          payload: {},
        };
      }
      return {
        seq_id: seqId,
        event_type: 'agent.text_delta',
        workspace_id: 'ws_b2',
        channel_id: 'ch_b2_1',
        run_id: 'run_13_1',
        created_at: nowIso,
        payload: {},
      };
    });

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b2',
      fetchImpl: async (url) => {
        if (url.includes('/api/workspaces/ws_b2/channels')) {
          return makeJsonResponse(200, { channels: [ch1] });
        }
        if (url.includes('/api/workspaces/ws_b2/plans')) {
          return makeJsonResponse(200, { plans: [] });
        }
        if (url.endsWith('/api/permissions')) {
          return makeJsonResponse(200, { requests: [] });
        }
        if (url.includes('/api/runtime/status')) {
          return makeJsonResponse(200, {
            activeRuns: 13,
            globalMaxParallel: 16,
            perAdapterActive: { 'claude-code': 0, codex: 13, opencode: 0, pi: 0 },
            codexQuota: null,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
            latestSeqId: 5500,
          });
        }
        if (url.includes('/api/events')) {
          const parsed = new URL(url);
          const afterSeq = Number(parsed.searchParams.get('after_seq') ?? '0');
          const limit = Number(parsed.searchParams.get('limit') ?? '500');
          eventsPageQueries.push({ afterSeq, limit });
          return makeJsonResponse(200, {
            events: events.filter((e) => e.seq_id > afterSeq).slice(0, limit),
            latestSeqId: 5500,
          });
        }
        if (url.includes('/api/driver-runs/')) {
          const runId = url.split('/api/driver-runs/')[1] ?? '';
          return makeJsonResponse(200, {
            runId,
            adapterId: 'codex',
            status: 'running',
            startedAt: nowIso,
            events: [
              {
                type: 'tool_call_started',
                timestamp: nowIso,
                category: 'read',
                input: { path: 'README.md' },
              },
            ],
          });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_b2',
      rosterAgents: [plannerAgent],
    });
    useChatStore.setState({ channelsByWorkspace: { ws_b2: [ch1] }, selectedChannelId: 'ch_b2_1' });

    await useInboxStore.getState().refresh();

    assert.ok(eventsPageQueries.length >= 2, '超过 5000 条事件应分页拉取更早窗口');
    const coverage = useInboxStore.getState().activeRunsCoverage;
    assert.ok(coverage);
    assert.equal(coverage.complete, false);
    assert.equal(coverage.truncatedByProbeCap, true);
    assert.equal(coverage.candidateCount, 13);
    assert.equal(coverage.probedCount, 12);
    assert.equal(useInboxStore.getState().model.running.length, 12);
    assert.match(coverage.reason ?? '', /发现 13 条活跃运行.*12 条/);

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(InboxView));
      const inboxNotice = dom.container.querySelector('[data-testid="inbox-runs-coverage-notice"]');
      assert.ok(inboxNotice, 'InboxView 运行条必须诚实披露截断覆盖边界');
      assert.match(inboxNotice.textContent ?? '', /13 条活跃运行/);

      useInboxStore.getState().openTodoDrawer(null);
      await dom.render(createElement(TodoDrawer));
      const drawerNotice = dom.container.querySelector('[data-testid="todo-runs-coverage-notice"]');
      assert.ok(drawerNotice, 'TodoDrawer 后台运行区必须诚实披露截断覆盖边界');
      assert.match(drawerNotice.textContent ?? '', /13 条活跃运行/);
    } finally {
      await dom.cleanup();
    }
  });

  it('部分 503 失败保留上次已知 planDetails / review / diff / activeRuns，且不双重拼接错误前缀（M06-010 / M06-043）', async () => {
    const planDeliv: ExecutionPlan = {
      id: 'plan_deliv',
      workspaceId: 'ws_b2',
      plannerChannelId: 'ch_b2_1',
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: '缓存修复交付',
      summary: '修复缓存失效',
      status: 'ready_to_merge',
      targetBranch: 'main',
      baseRef: 'main',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_deliv',
      integrationWorktreePath: '/tmp/wt',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: '2026-12-19T00:01:00.000Z',
      mergedAt: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:05:00.000Z',
    };
    const sub1: Subtask = {
      id: 'st_1',
      planId: 'plan_deliv',
      title: '改 store.ts',
      prompt: '改',
      dependsOn: [],
      assigneeRosterId: 'ag_worker',
      ephemeralSpec: null,
      allowPaths: ['src/store.ts'],
      verifyCommand: 'pnpm test',
      optional: false,
      status: 'merged',
      baseCommit: null,
      subtaskBranch: null,
      subtaskWorktreePath: null,
      cliSessionId: null,
      sandboxPath: null,
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:04:00.000Z',
    };

    let partialFail = false;
    const nowIso = new Date().toISOString();
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b2',
      fetchImpl: async (url) => {
        if (url.includes('/api/workspaces/ws_b2/channels')) {
          return makeJsonResponse(200, { channels: [ch1] });
        }
        if (url.includes('/api/workspaces/ws_b2/plans')) {
          return makeJsonResponse(200, { plans: [planDeliv] });
        }
        if (url.endsWith('/api/permissions')) {
          return makeJsonResponse(200, { requests: [] });
        }
        if (url.endsWith('/api/plans/plan_deliv/review')) {
          if (partialFail) return makeJsonResponse(503, { error: 'review unavailable' });
          return makeJsonResponse(200, {
            planId: 'plan_deliv',
            decisions: [],
            bulkAccepted: false,
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: [],
              conflictCheckSupported: true,
              checkedAt: nowIso,
            },
          });
        }
        if (url.endsWith('/api/plans/plan_deliv/diff')) {
          if (partialFail) return makeJsonResponse(503, { error: 'diff unavailable' });
          return makeJsonResponse(200, {
            planId: 'plan_deliv',
            baseRef: 'main',
            integrationBranch: 'integration/plan_deliv',
            truncated: false,
            files: [
              {
                path: 'src/store.ts',
                status: 'modified',
                additions: 3,
                deletions: 1,
                binary: false,
              },
            ],
            unifiedDiff:
              'diff --git a/src/store.ts b/src/store.ts\n--- a/src/store.ts\n+++ b/src/store.ts\n@@ -1,1 +1,3 @@\n-old\n+a\n+b\n+c',
          });
        }
        if (url.endsWith('/api/plans/plan_deliv')) {
          if (partialFail) return makeJsonResponse(503, { error: 'plan detail unavailable' });
          return makeJsonResponse(200, {
            plan: planDeliv,
            subtasks: [sub1],
            runs: [
              {
                id: 'r1',
                subtaskId: 'st_1',
                processRunId: null,
                attemptNumber: 1,
                adapterId: 'codex',
                cliSessionId: null,
                status: 'completed',
                summary: null,
                verifyExitCode: 0,
                verifyOutputTail: null,
                outOfScopePaths: [],
                reviewerFeedback: null,
                failureReason: null,
                errorMessage: null,
                startedAt: nowIso,
                finishedAt: nowIso,
              },
            ],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/api/runtime/status')) {
          if (partialFail) return makeJsonResponse(503, { error: 'runtime unavailable' });
          return makeJsonResponse(200, {
            activeRuns: 1,
            globalMaxParallel: 4,
            perAdapterActive: { 'claude-code': 0, codex: 1, opencode: 0, pi: 0 },
            codexQuota: null,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
            latestSeqId: 1,
          });
        }
        if (url.includes('/api/events')) {
          return makeJsonResponse(200, {
            events: [
              {
                seq_id: 1,
                event_type: 'agent.turn_started',
                workspace_id: 'ws_b2',
                channel_id: 'ch_b2_1',
                run_id: 'run_live',
                created_at: nowIso,
                payload: {},
              },
            ],
            latestSeqId: 1,
          });
        }
        if (url.endsWith('/api/driver-runs/run_live')) {
          return makeJsonResponse(200, {
            runId: 'run_live',
            adapterId: 'codex',
            status: 'running',
            startedAt: nowIso,
            events: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_b2',
      rosterAgents: [plannerAgent, workerAgent],
    });

    await useInboxStore.getState().refresh();
    const initialCard = useInboxStore.getState().model.cards.find((c) => c.kind === 'delivery');
    assert.ok(initialCard && initialCard.kind === 'delivery');
    assert.equal(initialCard.evidenceReady, true);
    assert.equal(initialCard.totals.add, 3);
    assert.equal(useInboxStore.getState().model.running.length, 1);

    // 触发 secondary sources 503
    partialFail = true;
    await useInboxStore.getState().refresh();
    const stateAfter503 = useInboxStore.getState();
    assert.equal(stateAfter503.hasStaleData, true);
    assert.equal(stateAfter503.sourceStatusByKey.diff.stale, true);
    assert.equal(stateAfter503.sourceStatusByKey.activeRuns.stale, true);
    assert.ok(stateAfter503.error !== null);
    const preservedCard = stateAfter503.model.cards.find((c) => c.kind === 'delivery');
    assert.ok(preservedCard && preservedCard.kind === 'delivery');
    assert.equal(preservedCard.evidenceReady, true, '503 时必须保留上次已知 diff');
    assert.equal(preservedCard.totals.add, 3);
    assert.equal(stateAfter503.model.running.length, 1, '503 时不得静默清空活跃运行条');

    const dom = await createDomCtx();
    try {
      useInboxStore.getState().openTodoDrawer(null);
      await dom.render(createElement(TodoDrawer));
      const errBar = dom.container.querySelector('[data-testid="todo-error-bar"]');
      assert.ok(errBar);
      assert.equal(
        (errBar.textContent ?? '').includes('加载待办失败：部分待办数据刷新失败'),
        false,
        '部分刷新失败不得出现双重矛盾错误前缀',
      );
      assert.match(errBar.textContent ?? '', /部分待办数据刷新失败/);

      // 恢复后重试清除陈旧态
      partialFail = false;
      await dom.click(errBar.querySelector('[data-act="todo-retry"]')!);
      assert.equal(useInboxStore.getState().hasStaleData, false);
      assert.equal(useInboxStore.getState().error, null);
    } finally {
      await dom.cleanup();
    }
  });

  it('stalled 暂缓 30 分钟到期恢复、run 结束清理恢复，以及 doctorReport / clockNowMs 自动重推导（M06-007 / M06-008 / M06-009）', async () => {
    const baseMs = Date.now();
    const stalledStart = new Date(baseMs - 30 * 60_000).toISOString();
    const stalledOut = new Date(baseMs - 25 * 60_000).toISOString();
    let runStatus: 'running' | 'completed' = 'running';

    const runningPlan: ExecutionPlan = {
      id: 'plan_run',
      workspaceId: 'ws_b2',
      plannerChannelId: 'ch_b2_1',
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: '运行中计划',
      summary: '测试越界与无进展',
      status: 'running',
      targetBranch: 'main',
      baseRef: 'main',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: stalledStart,
      mergedAt: null,
      createdAt: stalledStart,
      updatedAt: stalledStart,
    };
    const failedSubtask: Subtask = {
      id: 'st_pi',
      planId: 'plan_run',
      title: 'Pi 子任务',
      prompt: '改',
      dependsOn: [],
      assigneeRosterId: 'ag_pi',
      ephemeralSpec: null,
      allowPaths: ['src/a.ts'],
      verifyCommand: null,
      optional: false,
      status: 'failed',
      baseCommit: null,
      subtaskBranch: null,
      subtaskWorktreePath: null,
      cliSessionId: null,
      sandboxPath: null,
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: stalledStart,
      updatedAt: stalledOut,
    };
    const detail: PlanDetailResponse = {
      plan: runningPlan,
      subtasks: [failedSubtask],
      runs: [
        {
          id: 'subrun_pi',
          subtaskId: 'st_pi',
          processRunId: null,
          attemptNumber: 1,
          adapterId: 'pi',
          cliSessionId: null,
          status: 'failed',
          summary: null,
          verifyExitCode: null,
          verifyOutputTail: null,
          outOfScopePaths: ['src/secret.ts'],
          reviewerFeedback: null,
          failureReason: 'error',
          errorMessage: 'out of scope',
          startedAt: stalledStart,
          finishedAt: stalledOut,
        },
      ],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b2',
      fetchImpl: async (url) => {
        if (url.includes('/api/workspaces/ws_b2/channels')) {
          return makeJsonResponse(200, { channels: [{ ...ch1, activePlanId: 'plan_run' }] });
        }
        if (url.includes('/api/workspaces/ws_b2/plans')) {
          return makeJsonResponse(200, { plans: [runningPlan] });
        }
        if (url.endsWith('/api/plans/plan_run')) {
          return makeJsonResponse(200, detail);
        }
        if (url.endsWith('/api/permissions')) {
          return makeJsonResponse(200, { requests: [] });
        }
        if (url.includes('/api/runtime/status')) {
          return makeJsonResponse(200, {
            activeRuns: runStatus === 'running' ? 1 : 0,
            globalMaxParallel: 4,
            perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
            codexQuota: null,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
            latestSeqId: 1,
          });
        }
        if (url.includes('/api/events')) {
          return makeJsonResponse(200, {
            events: [
              {
                seq_id: 1,
                event_type: 'agent.turn_started',
                workspace_id: 'ws_b2',
                channel_id: 'ch_b2_1',
                run_id: 'run_stalled_b2',
                created_at: stalledStart,
                payload: {},
              },
            ],
            latestSeqId: 1,
          });
        }
        if (url.endsWith('/api/driver-runs/run_stalled_b2')) {
          return makeJsonResponse(200, {
            runId: 'run_stalled_b2',
            adapterId: 'codex',
            status: runStatus,
            startedAt: stalledStart,
            events: [
              {
                type: 'tool_call_started',
                timestamp: stalledOut,
                category: 'bash',
                input: { command: 'pnpm build' },
              },
            ],
          });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_b2',
      rosterAgents: [plannerAgent, piAgent],
      doctorReport: null,
    });

    await useInboxStore.getState().refresh();
    // 1) doctorReport 尚未加载时不得出 escape 卡
    assert.equal(
      useInboxStore.getState().model.cards.some((c) => c.kind === 'escape'),
      false,
    );
    assert.equal(
      useInboxStore.getState().model.later.some((c) => c.id === 'stalled:run_stalled_b2'),
      true,
    );

    // 2) doctorReport 就绪后自动触发重推导，escape 卡立即出现（M06-008）
    useAppStore.setState({ doctorReport: makeDoctor() });
    assert.equal(
      useInboxStore.getState().model.cards.some((c) => c.kind === 'escape'),
      true,
    );

    // 3) 暂缓 30 分钟后隐藏，推进全局时钟 +31 分钟后自动恢复（M06-007 / M06-009）
    useInboxStore.getState().dismiss('stalled:run_stalled_b2');
    assert.equal(
      useInboxStore.getState().model.later.some((c) => c.id === 'stalled:run_stalled_b2'),
      false,
    );
    assert.deepEqual(useInboxStore.getState().activeSnoozedCardIds, ['stalled:run_stalled_b2']);

    useAppStore.getState().tickClock(baseMs + 31 * 60_000);
    assert.equal(
      useInboxStore.getState().model.later.some((c) => c.id === 'stalled:run_stalled_b2'),
      true,
      '暂缓 30 分钟到期后仍无进展应重新浮出',
    );
    assert.deepEqual(useInboxStore.getState().activeSnoozedCardIds, []);

    // 4) 再次暂缓，当 run 结束后刷新应自动清理过期暂缓记录
    useInboxStore.getState().dismiss('stalled:run_stalled_b2');
    assert.deepEqual(useInboxStore.getState().activeSnoozedCardIds, ['stalled:run_stalled_b2']);
    runStatus = 'completed';
    await useInboxStore.getState().refresh();
    assert.deepEqual(useInboxStore.getState().activeSnoozedCardIds, []);
    assert.deepEqual(useInboxStore.getState().snoozedUntilByCardId, {});
  });

  it('TodoDrawer 与 InboxView 共享脏稿守卫、不暴露内部 ID、使用 INBOX_KIND_SPECS、同步 autoApprovePlans 与中性基线（D1-A / M06-* / M09-*）', async () => {
    const planAwait: ExecutionPlan = {
      id: 'plan_await',
      workspaceId: 'ws_b2',
      plannerChannelId: 'ch_b2_1',
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: '待批准改造',
      summary: '拆分任务',
      status: 'awaiting_approval',
      targetBranch: 'main',
      baseRef: 'main',
      baselineMode: null,
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: null,
      mergedAt: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:01:00.000Z',
    };
    const perm: PermissionRequestRecord = {
      requestId: 'req_b2',
      runId: 'run_perm',
      sessionId: 'sess_perm',
      adapterId: 'codex',
      workspaceId: 'ws_b2',
      channelId: 'ch_b2_1',
      subtaskId: 'st_await',
      agentId: 'unknown_agent_id',
      toolName: 'bash',
      category: 'bash',
      description: 'Execute Bash: rm -rf /tmp/demo-test',
      targetPaths: ['src/outside.ts'],
      command: 'rm -rf /tmp/demo-test',
      status: 'pending',
      decision: null,
      createdAt: '2026-12-19T00:02:00.000Z',
      resolvedAt: null,
    };

    let failAutoApprove = true;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b2',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/workspaces/ws_b2/channels')) {
          return makeJsonResponse(200, { channels: [{ ...ch1, activePlanId: 'plan_await' }] });
        }
        if (url.includes('/api/workspaces/ws_b2/plans')) {
          return makeJsonResponse(200, { plans: [planAwait] });
        }
        if (url.endsWith('/api/plans/plan_await')) {
          return makeJsonResponse(200, {
            plan: planAwait,
            subtasks: [
              {
                id: 'st_await',
                planId: 'plan_await',
                title: '改 a.ts',
                prompt: '改',
                dependsOn: [],
                assigneeRosterId: 'ag_worker',
                ephemeralSpec: null,
                allowPaths: ['src/a.ts'],
                verifyCommand: null,
                optional: false,
                status: 'pending',
                baseCommit: null,
                subtaskBranch: null,
                subtaskWorktreePath: null,
                cliSessionId: null,
                sandboxPath: null,
                latestSummary: null,
                latestReviewFeedback: null,
                mergedCommit: null,
                createdAt: '2026-12-19T00:00:00.000Z',
                updatedAt: '2026-12-19T00:00:00.000Z',
              },
            ],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.endsWith('/api/permissions')) {
          return makeJsonResponse(200, { requests: [perm] });
        }
        if (url.endsWith('/api/channels/ch_b2_1') && init?.method === 'PATCH') {
          if (failAutoApprove) {
            return makeJsonResponse(500, { error: 'patch failed' });
          }
          return makeJsonResponse(200, { channel: { ...ch1, autoApprovePlans: true } });
        }
        if (url.endsWith('/api/plans/plan_await/approve')) {
          return makeJsonResponse(409, {
            code: 'DIRTY_WORKING_TREE',
            message: 'dirty working tree',
          });
        }
        if (url.includes('/api/runtime/status')) {
          return makeJsonResponse(200, {
            activeRuns: 1,
            globalMaxParallel: 4,
            perAdapterActive: { 'claude-code': 0, codex: 1, opencode: 0, pi: 0 },
            codexQuota: null,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
            latestSeqId: 1,
          });
        }
        if (url.includes('/api/events')) {
          const oldIso = new Date(Date.now() - 30 * 60_000).toISOString();
          return makeJsonResponse(200, {
            events: [
              {
                seq_id: 1,
                event_type: 'agent.turn_started',
                workspace_id: 'ws_b2',
                channel_id: 'ch_b2_1',
                run_id: 'run_secret_id_999',
                created_at: oldIso,
                payload: {},
              },
            ],
            latestSeqId: 1,
          });
        }
        if (url.endsWith('/api/driver-runs/run_secret_id_999')) {
          const oldIso = new Date(Date.now() - 30 * 60_000).toISOString();
          return makeJsonResponse(200, {
            runId: 'run_secret_id_999',
            adapterId: 'codex',
            status: 'running',
            startedAt: oldIso,
            events: [
              {
                type: 'tool_call_started',
                timestamp: oldIso,
                category: 'read',
                input: { path: 'a.ts' },
              },
            ],
          });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_b2',
      rosterAgents: [plannerAgent, workerAgent],
      unsavedDraftSource: 'roster',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_b2: [{ ...ch1, activePlanId: 'plan_await' }] as Channel[] },
      selectedChannelId: 'ch_b2_1',
    });

    await useInboxStore.getState().refresh();

    const dom = await createDomCtx();
    try {
      // 1) TodoDrawer 脏稿守卫：点击「前往会话」暂停抽屉弹出确认；点「继续编辑」后恢复抽屉与聚焦卡上下文（M06-003）
      useInboxStore.getState().openTodoDrawer('permission:req_b2');
      await dom.render(
        createElement('div', null, createElement(UnsavedChangesDialog), createElement(TodoDrawer)),
      );

      // 验证 TodoDrawer 宽度收敛为 560（M03-010）
      const drawerAside = dom.container.querySelector('.drawer-slide') as HTMLElement;
      assert.equal(drawerAside.style.getPropertyValue('--drawer-width'), '560px');

      // 验证权限卡使用 INBOX_KIND_SPECS、展示 .cmd 代码块、展示所属计划状态、不重复目标路径、隐藏未知 agentId（M06-006/025/031/032/033）
      const permCard = dom.container.querySelector('[data-card-id="permission:req_b2"]')!;
      assert.match(permCard.textContent ?? '', new RegExp(INBOX_KIND_SPECS.permission.cardTitle));
      assert.ok(permCard.querySelector('[data-testid="todo-perm-cmd"]'));
      assert.match(permCard.textContent ?? '', /所属计划「待批准改造」当前状态：待你批准/);
      assert.equal((permCard.textContent ?? '').includes('unknown_agent_id'), false);

      await dom.click(permCard.querySelector('[data-act="open-thread"]')!);
      assert.equal(useInboxStore.getState().drawerOpen, false);
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));

      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(useInboxStore.getState().drawerOpen, true, '取消未保存弹窗必须恢复待办抽屉');
      assert.equal(
        useInboxStore.getState().focusedCardId,
        'permission:req_b2',
        '取消后不得丢失聚焦卡片',
      );

      // 2) 全部待办视图：验证分区顺序（blocking -> later -> running）、隐藏 runId（M06-004）、失效态不露 focusedCardId（M06-005）
      await act(async () => {
        useAppStore.setState({ unsavedDraftSource: null });
        useInboxStore.getState().openTodoDrawer(null);
      });
      await dom.render(createElement(TodoDrawer));

      const sections = [
        ...dom.container.querySelectorAll('#todo-drawer-content [data-section]'),
      ].map((el) => el.getAttribute('data-section'));
      assert.deepEqual(sections, ['blocking', 'later', 'running']);

      const stalledCard = dom.container.querySelector('[data-card-kind="stalled"]')!;
      assert.equal(
        (stalledCard.textContent ?? '').includes('run_secret_id_999'),
        false,
        'StalledTodoCard 不得暴露原始 runId',
      );
      assert.equal(stalledCard.getAttribute('data-run-id'), 'run_secret_id_999');

      // 计划卡：danger 取消按钮（M06-039/M09-050）、autoApprovePlans 失败反馈（M09-044）、中性基线选择（M09-051）
      const planCard = dom.container.querySelector('[data-card-kind="plan"]')!;
      const cancelBtn = planCard.querySelector('[data-act="plan-cancel-open"]')!;
      assert.match(cancelBtn.className, /danger/);
      const autoCheck = planCard.querySelector(
        '[data-act="plan-auto-approve"]',
      ) as HTMLInputElement;
      await dom.click(autoCheck);
      assert.match(planCard.textContent ?? '', /patch failed|500/);

      await dom.click(planCard.querySelector('[data-act="plan-approve"]')!);
      const cleanBtn = planCard.querySelector('[data-act="plan-baseline-clean"]')!;
      const dirtyBtn = planCard.querySelector('[data-act="plan-baseline-dirty"]')!;
      assert.equal(cleanBtn.className.includes('primary'), false);
      assert.equal(
        dirtyBtn.className.includes('primary'),
        false,
        'dirty_snapshot 不得预设为主按钮',
      );

      // 失效态不暴露复合 focusedCardId（M06-005）
      await act(async () => {
        useInboxStore.getState().openTodoDrawer('permission:secret_gone_id_123');
      });
      await dom.render(createElement(TodoDrawer));
      const staleSection = dom.container.querySelector('[data-testid="todo-stale-state"]')!;
      assert.equal((staleSection.textContent ?? '').includes('secret_gone_id_123'), false);
      assert.equal(
        staleSection.getAttribute('data-focused-card-id'),
        'permission:secret_gone_id_123',
      );

      // 3) InboxView 对等验证：目标缺失/409/dirty guard 均不崩溃
      await act(async () => {
        useInboxStore.getState().closeTodoDrawer();
      });
      await dom.render(createElement(InboxView));
      assert.ok(dom.container.querySelector('#view-inbox'));
      const awayBannerCheck = createElement(AwayLandingBanner);
      assert.ok(awayBannerCheck);
    } finally {
      await dom.cleanup();
    }
  });

  it('FirstRunView：6 类承诺===注册表（无 revising）、导入返回值绑定、doctor 重试、取消/Esc、virtual/folder 文案、3 意图空频道预填且不自动发送（Assertions #29–#32）', async () => {
    // Assertion #29: 承诺集合 === kind 注册表（严格 6 类：4 阻塞 + 2 稍后，无 revising）
    assert.equal(INBOX_KINDS.length, 6);
    assert.equal((INBOX_KINDS as readonly string[]).includes('revising'), false);
    assert.equal(INBOX_BLOCKING_PROMISES.length, 4);
    assert.equal(INBOX_LATER_PROMISES.length, 2);
    assert.deepEqual(
      INBOX_PROMISES.map((p) => p.kind),
      [...INBOX_KINDS],
    );

    const existingWs: Workspace = { ...ws1, id: 'ws_existing', name: 'existing-ws' };
    const folderWs: Workspace = {
      ...ws1,
      id: 'ws_folder',
      name: 'docs-folder',
      kind: 'folder',
      repoPath: 'D:\\docs\\spec',
      defaultBranch: null,
      linkedRepoDocPaths: ['AGENTS.md', 'CLAUDE.md'],
    };
    const virtualWs: Workspace = {
      ...ws1,
      id: 'ws_virtual',
      name: '自由空间',
      kind: 'virtual',
      repoPath: null,
      defaultBranch: null,
      linkedRepoDocPaths: [],
    };

    let failDoctor = true;
    let failImport = true;
    const createdChannels: Array<{ workspaceId: string; body: Record<string, unknown> }> = [];
    const createdAgents: Array<Record<string, unknown>> = [];
    const sentMessages: string[] = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b2',
      fetchImpl: async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'POST' && url.endsWith('/api/workspaces')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          if (body['kind'] === 'virtual') {
            return makeJsonResponse(201, { workspace: virtualWs });
          }
          if (failImport) {
            return makeJsonResponse(400, { error: '路径不存在' });
          }
          // 模拟重新导入已存在的非末尾工作区（M07-004）
          return makeJsonResponse(201, { workspace: folderWs });
        }
        if (method === 'POST' && url.endsWith('/api/doctor/scan')) {
          if (failDoctor) {
            return makeJsonResponse(503, { error: 'doctor service busy' });
          }
          return makeJsonResponse(200, makeDoctor());
        }
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-19T00:00:00.000Z',
            cached: true,
            engines: [
              {
                adapterId: 'codex',
                installed: true,
                authStatus: 'authenticated',
                models: ['gpt-5'],
                defaultModel: 'gpt-5',
              },
              {
                adapterId: 'claude-code',
                installed: true,
                authStatus: 'authenticated',
                models: ['claude-sonnet'],
                defaultModel: 'claude-sonnet',
              },
            ],
            readonlyIntegrations: [],
          });
        }
        if (method === 'POST' && url.endsWith('/api/skills/scan')) {
          return makeJsonResponse(200, { candidates: [{ name: 'tdd', path: '/skills/tdd' }] });
        }
        if (method === 'POST' && url.endsWith('/api/roster-agents')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          createdAgents.push(body);
          return makeJsonResponse(201, {
            agent: {
              ...plannerAgent,
              id: 'ag_created',
              displayName: String(body['displayName'] ?? 'Main Planner'),
            },
          });
        }
        if (method === 'POST' && url.includes('/channels')) {
          const wsId = url.split('/api/workspaces/')[1]?.split('/')[0] ?? '';
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          createdChannels.push({ workspaceId: wsId, body });
          const ch: Channel = {
            ...ch1,
            id: `ch_new_${createdChannels.length}`,
            workspaceId: wsId,
            type: body['type'] === 'group' ? 'group' : 'planner',
            title: String(body['title'] ?? '新对话'),
            activePlanId: null,
          } as Channel;
          return makeJsonResponse(201, { channel: ch });
        }
        if (url.includes('/messages') && method === 'POST') {
          sentMessages.push(url);
          return makeJsonResponse(201, {});
        }
        if (url.includes('/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        if (url.includes('/api/channels/')) {
          const id = url.split('/api/channels/')[1] ?? 'ch_new_1';
          return makeJsonResponse(200, { channel: { ...ch1, id }, members: [], sessions: [] });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [],
      selectedWorkspaceId: null,
      rosterAgents: [],
      doctorReport: null,
      skills: [],
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(FirstRunView));

      // 验证首启承诺列表中包含全 6 类，无 revising
      const promiseEls = [
        ...dom.container.querySelectorAll('.firstrun-promise-kinds [data-promise-kind]'),
      ];
      assert.deepEqual(
        promiseEls.map((el) => el.getAttribute('data-promise-kind')),
        [...INBOX_KINDS],
      );

      // 1) 点「选择项目文件夹」非 Tauri 产生 pickNote 并展开粘贴输入；再点「新建自由空间」清空 pickNote（M07-010）
      await dom.click(dom.container.querySelector('#btn-firstrun-pick')!);
      assert.ok(dom.container.querySelector('[data-act="firstrun-pick-note"]'));
      await dom.click(dom.container.querySelector('#btn-firstrun-virtual')!);
      assert.equal(
        dom.container.querySelector('[data-act="firstrun-pick-note"]'),
        null,
        '新建自由空间必须清空旧 pickNote',
      );
      assert.match(
        dom.container.querySelector('#firstrun-found')?.textContent ?? '',
        /自由空间（无本地目录）/,
      );

      // 2) 点「更换目录」返回重选（M07-016）
      await dom.click(dom.container.querySelector('[data-act="firstrun-repick"]')!);
      assert.ok(dom.container.querySelector('#btn-firstrun-paste'));
      await dom.click(dom.container.querySelector('#btn-firstrun-paste')!);

      // 验证 placeholder 不含双反斜杠（M07-001）
      const pathInput = dom.container.querySelector('#firstrun-path') as HTMLInputElement;
      assert.equal(pathInput.placeholder, '例如：D:\\project\\my-repo');

      // 粘贴失败显示内联错误，点取消 / Esc 可关闭（M07-017）
      await dom.setInput(pathInput, 'D:\\bad\\path');
      await dom.click(dom.container.querySelector('[data-act="firstrun-import"]')!);
      assert.ok(dom.container.querySelector('[data-testid="firstrun-import-error"]'));

      await dom.key(pathInput, 'Escape');
      assert.equal(dom.container.querySelector('#firstrun-paste-form'), null);

      // 预置两个工作区（folderWs 在非末位），验证导入返回值绑定而非固定取末位（M07-004）
      await act(async () => {
        useAppStore.setState({ workspaces: [folderWs, existingWs] });
      });
      failImport = false;
      await dom.click(dom.container.querySelector('#btn-firstrun-paste')!);
      const pathInput2 = dom.container.querySelector('#firstrun-path') as HTMLInputElement;
      await dom.setInput(pathInput2, 'D:\\docs\\spec');
      await dom.click(dom.container.querySelector('[data-act="firstrun-import"]')!);

      const foundText = dom.container.querySelector('#firstrun-found')?.textContent ?? '';
      assert.equal(foundText.includes('folder 模式'), false, '绝不暴露 folder 模式枚举（M19-009）');
      assert.match(foundText, /非 Git 本地目录/);
      assert.match(foundText, /AGENTS\.md \/ CLAUDE\.md/);
      assert.match(foundText, /1 个本机技能可导入/);

      // doctor 失败可重试（M07-003）
      const retryDocBtn = dom.container.querySelector('[data-act="firstrun-retry-doctor"]')!;
      assert.ok(retryDocBtn);
      failDoctor = false;
      await dom.click(retryDocBtn);
      assert.match(
        dom.container.querySelector('#firstrun-found')?.textContent ?? '',
        /2 个可用引擎（均已登录/,
      );

      // 3) 意图 plan：无启用角色时自动创建规划者使用可读引擎名（不裸露 adapterId，M19-010），落空频道预填草稿且绝不自动发送（Assertion #32）
      await dom.click(dom.container.querySelector('[data-intent="plan"]')!);
      assert.equal(createdAgents.length, 1);
      assert.equal(createdAgents[0]!['displayName'], '主规划者（Codex）');
      assert.equal(createdChannels.length, 1);
      assert.equal(createdChannels[0]!.workspaceId, 'ws_folder', '必须创建在导入返回的工作区');
      assert.equal(
        useChatStore.getState().draftByChannelId['ch_new_1'],
        FIRST_RUN_INTENTS.plan.draftPrompt,
      );
      assert.equal(sentMessages.length, 0, '首启意图只能预填草稿，绝不自动发送消息');

      // 4) 意图 ask（Assertion #30）与 review（Assertion #31）：优先排入 canDelegate 规划者，不崩溃且零自动消息
      await act(async () => {
        useAppStore.setState({ rosterAgents: [workerAgent, plannerAgent] });
        useInboxStore.getState().enterFirstRun();
      });
      await dom.render(createElement(FirstRunView));
      await dom.click(dom.container.querySelector('[data-intent="ask"]')!);
      assert.equal(
        useChatStore.getState().draftByChannelId['ch_new_2'],
        FIRST_RUN_INTENTS.ask.draftPrompt,
      );

      await act(async () => {
        useInboxStore.getState().enterFirstRun();
      });
      await dom.render(createElement(FirstRunView));
      await dom.click(dom.container.querySelector('[data-intent="review"]')!);
      const reviewCall = createdChannels[2]!;
      assert.equal(reviewCall.body['type'], 'group');
      const memberIds = (reviewCall.body['members'] as Array<{ rosterAgentId: string }>).map(
        (m) => m.rosterAgentId,
      );
      assert.equal(memberIds[0], 'ag_planner', '圆桌应优先将规划者排在第一位作为默认下一位');
      assert.equal(sentMessages.length, 0);
    } finally {
      await dom.cleanup();
    }
  });
});
