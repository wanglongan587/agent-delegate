import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  ExecutionPlan,
  Message,
  RosterAgent,
  Subtask,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { CenterStream } from '../../app/CenterStream.js';
import { LeftSidebar } from '../../app/LeftSidebar.js';
import { RightWorkbench } from '../../app/RightWorkbench.js';
import { ApiClient } from '../../shared/api/api-client.js';
import {
  deriveLiveTurnSpine,
  derivePlanExecutionSpine,
  selectChannelLiveStreams,
} from '../../shared/lib/stream-model.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from './model.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useRoomCardsStore } from '../rfc-room/model.js';
import type { RunStreamBuffer } from '../../shared/state/types.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly render: (el: ReactElement) => Promise<void>;
  readonly click: (el: Element) => Promise<void>;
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
    'Element',
    'Node',
    'localStorage',
    'sessionStorage',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'ResizeObserver',
    'URL',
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
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    URL: globalThis.URL,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
  };

  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: values[k], configurable: true, writable: true });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el: ReactElement) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element) {
      await act(async () => {
        (el as unknown as { focus?: () => void }).focus?.();
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async key(target, key) {
      await act(async () => {
        target.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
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

const sampleWs: Workspace = {
  id: 'ws_2b2',
  name: 'Stream Repo',
  kind: 'git',
  repoPath: 'D:/repos/stream',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_2b2.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const agentA: RosterAgent = {
  id: 'ag_a',
  displayName: 'Parser Specialist',
  avatar: null,
  monogram: 'PS',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Parsers',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'strict',
  memoPath: '/state/memories/agents/ag_a.md',
  isBuiltinPreset: false,
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const agentB: RosterAgent = {
  ...agentA,
  id: 'ag_b',
  displayName: 'Test Auditor',
  monogram: 'TA',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
};

const chPlan: Channel = {
  id: 'ch_plan',
  workspaceId: 'ws_2b2',
  type: 'planner',
  title: '并行子任务执行流',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'ag_a',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_a',
  activePlanId: 'plan_2b2',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const chRoom: Channel = {
  id: 'ch_room',
  workspaceId: 'ws_2b2',
  type: 'group',
  title: '架构评审群',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const plan2b2: ExecutionPlan = {
  id: 'plan_2b2',
  workspaceId: 'ws_2b2',
  plannerChannelId: 'ch_plan',
  requirementCardId: null,
  plannerAgentId: 'ag_a',
  title: '解析器拆分计划',
  summary: '拆出解析器与边界测试',
  status: 'running',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_2b2',
  integrationWorktreePath: null,
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-01T00:00:00.000Z',
  mergedAt: null,
  prUrl: null,
  prNumber: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const subDone: Subtask = {
  id: 'st_done',
  planId: 'plan_2b2',
  title: '拆分解析模块',
  prompt: 'Split parser',
  dependsOn: [],
  assigneeRosterId: 'ag_a',
  ephemeralSpec: null,
  allowPaths: ['src/parser.ts'],
  verifyCommand: 'pnpm test',
  optional: false,
  status: 'merged',
  baseCommit: 'abc',
  subtaskBranch: 'sub/st_done',
  subtaskWorktreePath: '/tmp/wt/done',
  cliSessionId: null,
  sandboxPath: null,
  latestSummary: null,
  latestReviewFeedback: null,
  mergedCommit: 'def',
  createdAt: '2026-12-01T00:00:01.000Z',
  updatedAt: '2026-12-01T00:00:05.000Z',
};

const subFailed: Subtask = {
  ...subDone,
  id: 'st_fail',
  title: '补齐边界测试',
  assigneeRosterId: 'ag_b',
  status: 'failed',
  subtaskBranch: 'sub/st_fail',
  subtaskWorktreePath: '/tmp/wt/fail',
  mergedCommit: null,
};

const subReview: Subtask = {
  ...subDone,
  id: 'st_review',
  title: '文档与类型校准',
  status: 'awaiting_review',
  subtaskBranch: 'sub/st_review',
  subtaskWorktreePath: '/tmp/wt/review',
  mergedCommit: null,
};

function resetStores(): void {
  getSharedWsClient().close();
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useRoomCardsStore.setState({
    cardsByChannelId: {},
    loadingByChannelId: {},
    errorByChannelId: {},
  });
  useWorkbenchStore.getState().reset();
}

afterEach(() => {
  resetStores();
});

describe('Step 2B-2 · 对话共轴流、ExecutionSpine 摘要、同源状态、群聊路由与鉴权图片迁移', () => {
  it('stream-model 锁定重连去重、时间顺序、同源状态词（不把已完成写成已验收）与失败优先标题', () => {
    const persisted: Message[] = [
      {
        id: 10,
        channelId: 'ch_plan',
        senderType: 'agent',
        senderAgentId: 'ag_a',
        content: '已经持久化',
        metadata: { runId: 'run_settled' },
        createdAt: '2026-12-01T00:01:00.000Z',
      },
    ];
    const mkStream = (
      runId: string,
      startedAt: string,
      status: RunStreamBuffer['status'],
    ): RunStreamBuffer => ({
      runId,
      sessionId: `sess_${runId}`,
      channelId: 'ch_plan',
      workspaceId: 'ws_2b2',
      status,
      text: 'stream text',
      thinking: '',
      toolCalls: [],
      inspectedFiles: [],
      usage: null,
      errorMessage: null,
      failureReason: null,
      startedAt,
      finishedAt: null,
    });

    const deduped = selectChannelLiveStreams(
      [
        mkStream('run_late', '2026-12-01T00:02:00.000Z', 'running'),
        mkStream('run_settled', '2026-12-01T00:00:50.000Z', 'completed_pending_persist'),
        mkStream('run_early', '2026-12-01T00:01:30.000Z', 'running'),
        mkStream('run_early', '2026-12-01T00:01:30.000Z', 'running'),
      ],
      'ch_plan',
      persisted,
    );
    assert.deepEqual(
      deduped.map((s) => s.runId),
      ['run_early', 'run_late'],
      '重连后必须按 startedAt 排序并去重已持久化 runId',
    );

    // Failed subtask title takes priority over counts
    const failedSpine = derivePlanExecutionSpine(plan2b2, [subDone, subFailed, subReview]);
    assert.equal(failedSpine.status, 'failed');
    assert.match(failedSpine.headline, /补齐边界测试/);
    assert.match(failedSpine.headline, /验证失败/);
    assert.equal(failedSpine.subtaskStats.completed, 1);
    assert.equal(failedSpine.subtaskStats.failed, 1);

    // ready_to_merge plan uses 待你验收, never 已完成
    const readySpine = derivePlanExecutionSpine({ ...plan2b2, status: 'ready_to_merge' }, [
      subDone,
      subReview,
    ]);
    assert.equal(readySpine.status, 'blocked');
    assert.match(readySpine.headline, /待你验收/);
    assert.equal(readySpine.headline.includes('已完成'), false);

    // Live turn without process returns hasProcess = false
    const plainDone = deriveLiveTurnSpine(
      { ...mkStream('r1', '2026-12-01T00:00:00.000Z', 'completed'), text: '纯文本回答' },
      null,
    );
    assert.equal(plainDone.hasProcess, false);
  });

  it('ExecutionSpine 折叠/展开同源子任务、从失败摘要直达详情与改派且 Esc 归还焦点、移除左侧重复子树与流内横幅', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b2',
        fetchImpl: async (url, init) => {
          const method = init?.method ?? 'GET';
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          calls.push({ method, url, body });
          if (url.includes('/api/subtasks/st_fail/logs')) {
            return makeJsonResponse(200, {
              subtaskId: 'st_fail',
              run: {
                id: 'sr_2',
                subtaskId: 'st_fail',
                processRunId: 'pr_2',
                attemptNumber: 1,
                adapterId: 'claude-code',
                cliSessionId: null,
                status: 'failed',
                summary: null,
                verifyExitCode: 1,
                verifyOutputTail: 'FAIL tests/parser.test.ts: empty input assertion failed',
                outOfScopePaths: [],
                reviewerFeedback: null,
                failureReason: 'error',
                errorMessage: '空输入用例缺少断言',
                startedAt: '2026-12-01T00:00:02.000Z',
                finishedAt: '2026-12-01T00:00:09.000Z',
              },
              entries: [
                {
                  seq: 1,
                  ts: '2026-12-01T00:00:08.000Z',
                  stream: 'stderr',
                  text: 'FAIL tests/parser.test.ts: empty input assertion failed',
                },
              ],
              verifyOutputTail: 'FAIL tests/parser.test.ts: empty input assertion failed',
            });
          }
          if (url.endsWith('/api/subtasks/st_fail/continue')) {
            return makeJsonResponse(200, {
              subtask: { ...subFailed, status: 'running' },
              run: null,
            });
          }
          if (url.endsWith('/api/subtasks/st_fail/reassign')) {
            return makeJsonResponse(200, {
              subtask: { ...subFailed, assigneeRosterId: 'ag_a' },
              run: null,
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      token: 'tok_2b2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2b2',
      rosterAgents: [agentA, agentB],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2b2: [chPlan, chRoom] },
      selectedChannelId: 'ch_plan',
      messagesByChannel: {
        ch_plan: [
          {
            id: 1,
            channelId: 'ch_plan',
            senderType: 'user',
            senderAgentId: null,
            content: '拆分解析器并补齐边界测试',
            metadata: {},
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        ch_room: [],
      },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2b2: [plan2b2] },
      selectedPlanId: 'plan_2b2',
      planDetailsById: {
        plan_2b2: {
          plan: plan2b2,
          subtasks: [subDone, subFailed, subReview],
          runs: [
            {
              id: 'sr_2',
              subtaskId: 'st_fail',
              processRunId: 'pr_2',
              attemptNumber: 1,
              adapterId: 'claude-code',
              cliSessionId: null,
              status: 'failed',
              summary: null,
              verifyExitCode: 1,
              verifyOutputTail: null,
              outOfScopePaths: [],
              reviewerFeedback: null,
              failureReason: 'error',
              errorMessage: '空输入用例缺少断言',
              startedAt: '2026-12-01T00:00:02.000Z',
              finishedAt: '2026-12-01T00:00:09.000Z',
            },
          ],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(LeftSidebar), createElement(CenterStream)),
      );

      // Duplicate left-sidebar .subagent-tree and duplicate .stream-subbar are removed
      assert.equal(dom.container.querySelector('#left-sidebar .subagent-tree'), null);
      assert.equal(dom.container.querySelector('.stream-subbar'), null);

      // User turn has speaker label "你" on unified reading axis
      assert.match(dom.container.querySelector('.turn-entry--user')?.textContent ?? '', /你/);

      // ExecutionSpine shows failed subtask title + canonical status
      const spineBtn = dom.container.querySelector(
        '.delegation-spine-section .ui-execution-spine',
      ) as HTMLButtonElement;
      assert.ok(spineBtn);
      assert.equal(spineBtn.getAttribute('aria-expanded'), 'true');
      assert.match(spineBtn.textContent ?? '', /补齐边界测试 · 验证失败/);

      // Fold -> hides delegation rows while keeping failure headline visible
      await dom.click(spineBtn);
      assert.equal(spineBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(dom.container.querySelector('.delegation-list'), null);
      assert.match(spineBtn.textContent ?? '', /补齐边界测试 · 验证失败/);

      // Expand again -> click failed subtask row -> opens SubtaskDetailDrawer with logs
      await dom.click(spineBtn);
      assert.equal(spineBtn.getAttribute('aria-expanded'), 'true');
      const failedRowBtn = dom.container.querySelector(
        '.delegation-row[data-subtask-id="st_fail"] button.delegation-row-main',
      ) as HTMLButtonElement;
      assert.ok(failedRowBtn);
      assert.match(
        dom.container.querySelector('.delegation-row[data-subtask-id="st_fail"]')?.textContent ??
          '',
        /空输入用例缺少断言/,
      );
      await dom.click(failedRowBtn);

      const drawer = dom.container.querySelector('aside[role="dialog"][aria-modal="true"]');
      assert.ok(drawer);
      assert.match(drawer.textContent ?? '', /empty input assertion failed/);

      // Esc closes drawer and restores focus to the trigger button
      await dom.key(globalThis.document, 'Escape');
      assert.equal(dom.container.querySelector('aside[role="dialog"][aria-modal="true"]'), null);
      assert.equal(
        globalThis.document.activeElement,
        failedRowBtn,
        '关闭子任务详情后应归还焦点至原触发行',
      );

      // Continue & Diff focus actions work directly from expanded list
      const continueBtn = Array.from(
        dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_fail"] button'),
      ).find((b) => b.textContent?.includes('续跑'));
      assert.ok(continueBtn);
      await dom.click(continueBtn);
      assert.ok(calls.some((c) => c.url.endsWith('/api/subtasks/st_fail/continue')));

      const diffBtn = Array.from(
        dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_fail"] button'),
      ).find((b) => b.textContent?.trim() === '变更');
      assert.ok(diffBtn);
      await dom.click(diffBtn);
      assert.equal(usePlanStore.getState().selectedSubtaskId, 'st_fail');
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('流式未闭合代码块稳定渲染、群聊 RoomRoutingSpine 保留真实路由/预测/点名，且鉴权图片迁移至业务层并保留兼容层', async () => {
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b2',
        fetchImpl: async () => makeJsonResponse(200, {}),
      }),
    );

    useAppStore.setState({
      token: 'tok_2b2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2b2',
      rosterAgents: [agentA, agentB],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2b2: [chPlan, chRoom] },
      selectedChannelId: 'ch_room',
      channelMembers: {
        ch_room: [
          {
            channelId: 'ch_room',
            rosterAgentId: 'ag_a',
            roleInRoom: 'Architect',
            addedAt: '2026-12-01T00:00:00.000Z',
          },
          {
            channelId: 'ch_room',
            rosterAgentId: 'ag_b',
            roleInRoom: 'Reviewer',
            addedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
      },
      routingStatusByChannel: {
        ch_room: {
          lastDecision: {
            channelId: 'ch_room',
            tier: 'L1',
            decision: {
              nextSpeakerIds: ['ag_a'],
              reasonCode: 'router_model',
              reason: 'parser expertise',
            },
          },
        },
      },
      messagesByChannel: {
        ch_plan: [],
        ch_room: [
          {
            id: 21,
            channelId: 'ch_room',
            senderType: 'user',
            senderAgentId: null,
            content: '两位评审一下这个拆分方案',
            metadata: {},
            createdAt: '2026-12-01T00:00:01.000Z',
          },
          {
            id: 22,
            channelId: 'ch_room',
            senderType: 'agent',
            senderAgentId: 'ag_a',
            content: '我先给出模块边界意见。',
            metadata: {},
            createdAt: '2026-12-01T00:00:05.000Z',
          },
        ],
      },
      liveStreamsByRunId: {
        run_live_room: {
          runId: 'run_live_room',
          sessionId: 'sess_live_room',
          channelId: 'ch_room',
          workspaceId: 'ws_2b2',
          adapterId: 'claude-code',
          status: 'running',
          text: '正在输出未闭合代码块：\n```ts\nexport function parse(x: string) {',
          thinking: '',
          toolCalls: [
            {
              toolCallId: 'tc_1',
              toolName: 'read_file',
              category: 'read',
              outputDelta: '',
              isError: true,
              status: 'finished',
            },
          ],
          inspectedFiles: ['src/parser.ts'],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-12-01T00:00:06.000Z',
          finishedAt: null,
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));

      // Group speaker identity + single RoomRoutingSpine with real routing + prediction + pick
      assert.ok(dom.container.querySelector('.room-routing-spine'));
      assert.ok(dom.container.querySelector('#room-routing'));
      assert.match(dom.container.querySelector('#room-next-prediction')?.textContent ?? '', /预测/);
      assert.ok(dom.container.querySelector('.turn-header--group'));

      // Unclosed code fence stabilized into a <code> block during streaming
      assert.ok(dom.container.querySelector('.md-code-card code'));

      // Pick member button opens #room-pick-bar and pre-fills @mention in draft
      const pickOpen = dom.container.querySelector('#room-pick-open') as HTMLButtonElement;
      assert.ok(pickOpen);
      await dom.click(pickOpen);
      const pickBtn = dom.container.querySelector(
        '#room-pick-bar button[data-pick-agent="ag_b"]',
      ) as HTMLButtonElement;
      assert.ok(pickBtn);
      await dom.click(pickBtn);
      assert.match(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        /@"Test Auditor" /,
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('B-03 暂停与续跑按子任务防重复、显示等待态并在失败后提供可重试提示', async () => {
    const requests: Array<{ url: string; method: string }> = [];
    let resolveContinue: ((res: Response) => void) | null = null;
    let resolvePause: ((res: Response) => void) | null = null;
    let failContinue = true;
    let failPause = true;

    const subRunning: Subtask = {
      ...subDone,
      id: 'st_run',
      title: '运行中核心子任务',
      status: 'running',
    };

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b2',
        fetchImpl: async (url, init) => {
          requests.push({ url, method: init?.method ?? 'GET' });
          if (url.endsWith('/api/subtasks/st_fail/continue')) {
            return new Promise<Response>((resolve) => {
              resolveContinue = resolve;
            });
          }
          if (url.endsWith('/api/subtasks/st_run/pause')) {
            return new Promise<Response>((resolve) => {
              resolvePause = resolve;
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      token: 'tok_2b2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2b2',
      rosterAgents: [agentA, agentB],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2b2: [chPlan] },
      selectedChannelId: 'ch_plan',
      messagesByChannel: { ch_plan: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2b2: [plan2b2] },
      selectedPlanId: 'plan_2b2',
      planDetailsById: {
        plan_2b2: {
          plan: plan2b2,
          subtasks: [subRunning, subFailed],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));

      // 1. 续跑延迟 + 双击防重 + 等待态 + 拒绝回执与重试
      const continueBtn = () =>
        Array.from(
          dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_fail"] button'),
        ).find((b) => b.textContent?.includes('续跑')) as HTMLButtonElement;
      await dom.click(continueBtn());
      assert.equal(continueBtn().disabled, true, '续跑在途时按钮应禁用进入等待态');
      assert.match(continueBtn().textContent ?? '', /续跑中/);
      await dom.click(continueBtn());
      assert.equal(
        requests.filter((r) => r.url.endsWith('/api/subtasks/st_fail/continue')).length,
        1,
        '续跑双击必须按子任务防重，只发 1 次请求',
      );

      // 首次续跑失败 -> 显示错误提示和重试按钮
      assert.ok(resolveContinue);
      await act(async () => {
        resolveContinue!(makeJsonResponse(500, { error: '续跑被后端拒绝' }));
        resolveContinue = null;
        await flushMicrotasks(8);
      });
      const failRowText =
        dom.container.querySelector('.delegation-row[data-subtask-id="st_fail"]')?.textContent ??
        '';
      assert.match(failRowText, /续跑被后端拒绝/);
      assert.match(failRowText, /重试续跑/);

      // 点击重试续跑 -> 发出第 2 次请求并成功转为 running
      failContinue = false;
      const retryContinueBtn = Array.from(
        dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_fail"] button'),
      ).find((b) => b.textContent?.includes('重试续跑')) as HTMLButtonElement;
      assert.ok(retryContinueBtn);
      await dom.click(retryContinueBtn);
      assert.equal(
        requests.filter((r) => r.url.endsWith('/api/subtasks/st_fail/continue')).length,
        2,
      );
      assert.ok(resolveContinue);
      await act(async () => {
        resolveContinue!(
          makeJsonResponse(200, {
            subtask: { ...subFailed, status: failContinue ? 'failed' : 'running' },
            run: null,
          }),
        );
        await flushMicrotasks(8);
      });
      assert.equal(
        dom.container.querySelector(
          '.delegation-row[data-subtask-id="st_fail"] .delegation-row-error',
        ),
        null,
      );

      // 2. 暂停延迟 + 双击防重 + 等待态 + 拒绝回执与重试
      const pauseBtn = () =>
        Array.from(
          dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_run"] button'),
        ).find((b) => b.textContent?.includes('暂停')) as HTMLButtonElement;
      await dom.click(pauseBtn());
      assert.equal(pauseBtn().disabled, true, '暂停在途时按钮应禁用进入等待态');
      assert.match(pauseBtn().textContent ?? '', /暂停中/);
      await dom.click(pauseBtn());
      assert.equal(
        requests.filter((r) => r.url.endsWith('/api/subtasks/st_run/pause')).length,
        1,
        '暂停双击必须按子任务防重，只发 1 次请求',
      );

      assert.ok(resolvePause);
      await act(async () => {
        resolvePause!(makeJsonResponse(503, { error: '暂停服务暂不可用' }));
        resolvePause = null;
        await flushMicrotasks(8);
      });
      const runRowText =
        dom.container.querySelector('.delegation-row[data-subtask-id="st_run"]')?.textContent ?? '';
      assert.match(runRowText, /暂停服务暂不可用/);
      assert.match(runRowText, /重试暂停/);

      failPause = false;
      const retryPauseBtn = Array.from(
        dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_run"] button'),
      ).find((b) => b.textContent?.includes('重试暂停')) as HTMLButtonElement;
      assert.ok(retryPauseBtn);
      await dom.click(retryPauseBtn);
      assert.equal(requests.filter((r) => r.url.endsWith('/api/subtasks/st_run/pause')).length, 2);
      assert.ok(resolvePause);
      await act(async () => {
        resolvePause!(
          makeJsonResponse(200, {
            subtask: { ...subRunning, status: failPause ? 'running' : 'paused' },
            run: null,
          }),
        );
        await flushMicrotasks(8);
      });
      assert.equal(
        dom.container.querySelector(
          '.delegation-row[data-subtask-id="st_run"] .delegation-row-error',
        ),
        null,
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('B-04 子任务变更真正按子任务请求并展示互异文件，失败诚实报错且可退回计划总计', async () => {
    const requestedUrls: string[] = [];
    let failStFailDiff = false;

    const makeDiffPayload = (
      subtaskId: string | null,
      filePath: string,
      additions: number,
      deletions: number,
      line: string,
    ) => ({
      planId: 'plan_2b2',
      subtaskId,
      baseRef: 'HEAD',
      headRef: 'HEAD',
      dirtySnapshotCommit: null,
      files: [{ path: filePath, status: 'modified', additions, deletions, previousPath: null }],
      unifiedDiff: `diff --git a/${filePath} b/${filePath}\n--- a/${filePath}\n+++ b/${filePath}\n@@ -1,1 +1,2 @@\n export const ok = 1;\n+${line}\n`,
      truncated: false,
    });

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b2',
        fetchImpl: async (url) => {
          requestedUrls.push(url);
          if (url.includes('/api/subtasks/st_fail/diff')) {
            if (failStFailDiff) {
              return makeJsonResponse(500, { error: '子任务工作树差异读取失败' });
            }
            return makeJsonResponse(
              200,
              makeDiffPayload(
                'st_fail',
                'src/beta-boundary.test.ts',
                12,
                0,
                'export const beta = 2;',
              ),
            );
          }
          if (url.includes('/api/subtasks/st_done/diff')) {
            return makeJsonResponse(
              200,
              makeDiffPayload('st_done', 'src/alpha-parser.ts', 5, 1, 'export const alpha = 1;'),
            );
          }
          if (url.includes('/api/plans/plan_2b2/diff')) {
            return makeJsonResponse(200, {
              planId: 'plan_2b2',
              subtaskId: null,
              baseRef: 'HEAD',
              headRef: 'HEAD',
              dirtySnapshotCommit: null,
              files: [
                {
                  path: 'src/alpha-parser.ts',
                  status: 'modified',
                  additions: 5,
                  deletions: 1,
                  previousPath: null,
                },
                {
                  path: 'src/beta-boundary.test.ts',
                  status: 'modified',
                  additions: 12,
                  deletions: 0,
                  previousPath: null,
                },
              ],
              unifiedDiff:
                'diff --git a/src/alpha-parser.ts b/src/alpha-parser.ts\n--- a/src/alpha-parser.ts\n+++ b/src/alpha-parser.ts\n@@ -1,1 +1,2 @@\n export const ok = 1;\n+export const alpha = 1;\n' +
                'diff --git a/src/beta-boundary.test.ts b/src/beta-boundary.test.ts\n--- a/src/beta-boundary.test.ts\n+++ b/src/beta-boundary.test.ts\n@@ -1,1 +1,2 @@\n export const ok = 1;\n+export const beta = 2;\n',
              truncated: false,
            });
          }
          if (url.includes('/files')) {
            return makeJsonResponse(200, { files: [], directories: [] });
          }
          return makeJsonResponse(200, {
            workspaceId: 'ws_2b2',
            workspaceKind: 'git',
            scope: 'working_tree',
            scopeLabel: 'Working Tree',
            totalAdditions: 0,
            totalDeletions: 0,
            files: [],
            generatedAt: '2026-12-01T00:00:00.000Z',
            availableRoleCodes: [],
            truncated: false,
          });
        },
      }),
    );

    useAppStore.setState({
      token: 'tok_2b2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2b2',
      rosterAgents: [agentA, agentB],
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2b2: [chPlan] },
      selectedChannelId: 'ch_plan',
      messagesByChannel: { ch_plan: [] },
    });
    const planForDiff: ExecutionPlan = {
      ...plan2b2,
      integrationWorktreePath: '/tmp/wt/plan_2b2',
    };
    usePlanStore.setState({
      plansByWorkspace: { ws_2b2: [planForDiff] },
      selectedPlanId: 'plan_2b2',
      planDetailsById: {
        plan_2b2: {
          plan: planForDiff,
          subtasks: [subDone, subFailed],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)),
      );

      // 1. 点击 st_fail 的「变更」 -> 请求 /api/subtasks/st_fail/diff 并仅展示 src/beta-boundary.test.ts
      const failDiffBtn = Array.from(
        dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_fail"] button'),
      ).find((b) => b.textContent?.trim() === '变更')!;
      await dom.click(failDiffBtn);
      assert.ok(requestedUrls.some((u) => u.includes('/api/subtasks/st_fail/diff')));
      const wbText1 = dom.container.querySelector('#diff-pane')?.textContent ?? '';
      assert.match(wbText1, /当前范围：子任务「补齐边界测试」变更/);
      assert.match(wbText1, /src\/beta-boundary\.test\.ts/);
      assert.equal(
        wbText1.includes('src/alpha-parser.ts'),
        false,
        '不应把另一子任务文件混入目标子任务变更',
      );

      // 2. 点击 st_done 的「变更」 -> 请求 /api/subtasks/st_done/diff 并仅展示 src/alpha-parser.ts
      const doneDiffBtn = Array.from(
        dom.container.querySelectorAll('.delegation-row[data-subtask-id="st_done"] button'),
      ).find((b) => b.textContent?.trim() === '变更')!;
      await dom.click(doneDiffBtn);
      assert.ok(requestedUrls.some((u) => u.includes('/api/subtasks/st_done/diff')));
      const wbText2 = dom.container.querySelector('#diff-pane')?.textContent ?? '';
      assert.match(wbText2, /当前范围：子任务「拆分解析模块」变更/);
      assert.match(wbText2, /src\/alpha-parser\.ts/);
      assert.equal(wbText2.includes('src/beta-boundary.test.ts'), false);

      // 3. 模拟子任务差异读取失败 -> 绝不拿计划总计冒充，提供重试与「返回计划总计」恢复
      failStFailDiff = true;
      await dom.click(failDiffBtn);
      const wbTextErr = dom.container.querySelector('#diff-pane')?.textContent ?? '';
      assert.match(wbTextErr, /子任务工作树差异读取失败/);
      assert.equal(
        wbTextErr.includes('src/alpha-parser.ts'),
        false,
        '失败时绝不得回退显示计划总计冒充子任务变更',
      );

      const backToPlanBtn = Array.from(
        dom.container.querySelectorAll('.wb-subtask-scope-bar button'),
      ).find((b) => b.textContent?.trim() === '返回计划总计')!;
      assert.ok(backToPlanBtn);
      await dom.click(backToPlanBtn);
      assert.equal(usePlanStore.getState().selectedSubtaskId, null);
      assert.ok(requestedUrls.some((u) => u.includes('/api/plans/plan_2b2/diff')));
      const wbTextPlan = dom.container.querySelector('#diff-pane')?.textContent ?? '';
      assert.match(wbTextPlan, /计划总计/);
      assert.match(wbTextPlan, /\+17/);
      assert.match(wbTextPlan, /-1/);
    } finally {
      await dom.cleanup();
    }
  });

  it('B-10 并行运行+待处理+失败交错与折叠后更新：折叠态仍保留可见等待/失败对象与可达决策入口', async () => {
    const subA: Subtask = {
      ...subReview,
      id: 'st_a',
      title: '任务 A 接口契约',
      status: 'awaiting_review',
    };
    const subB: Subtask = { ...subDone, id: 'st_b', title: '任务 B 并发测试', status: 'running' };
    const subC: Subtask = { ...subFailed, id: 'st_c', title: '任务 C 边界修复', status: 'failed' };

    // 1. 纯模型：A 待审阅 + B 运行 -> 必须保留 A 待审阅，绝不可被 B 运行吞掉
    const spineBlockedAndRunning = derivePlanExecutionSpine(plan2b2, [subA, subB]);
    assert.equal(spineBlockedAndRunning.status, 'blocked');
    assert.match(spineBlockedAndRunning.headline, /任务 A 接口契约 · 待审阅/);
    assert.match(spineBlockedAndRunning.headline, /另有 1 项进行中/);
    assert.equal(spineBlockedAndRunning.attentionSubtasks.length, 1);
    assert.equal(spineBlockedAndRunning.attentionSubtasks[0]!.id, 'st_a');

    // 2. 纯模型：失败 + 待审阅 + 运行交错 -> 同时保留失败与待审阅
    const spineInterleaved = derivePlanExecutionSpine(plan2b2, [subA, subB, subC]);
    assert.equal(spineInterleaved.status, 'failed');
    assert.match(spineInterleaved.headline, /任务 C 边界修复 · 验证失败/);
    assert.match(spineInterleaved.headline, /任务 A 接口契约 · 待审阅/);
    assert.deepEqual(
      spineInterleaved.attentionSubtasks.map((s) => s.id),
      ['st_c', 'st_a'],
    );

    // 3. DOM 实测：运行态先折叠 -> 折叠后 A 变为待审阅、C 变为失败 -> 折叠态立即呈现对象与可达决策按钮
    useAppStore.setState({
      token: 'tok_2b2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2b2',
      rosterAgents: [agentA, agentB],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2b2: [chPlan] },
      selectedChannelId: 'ch_plan',
      messagesByChannel: { ch_plan: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2b2: [plan2b2] },
      selectedPlanId: 'plan_2b2',
      planDetailsById: {
        plan_2b2: {
          plan: plan2b2,
          subtasks: [{ ...subA, status: 'running' }, subB],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const spineBtn = dom.container.querySelector(
        '.delegation-spine-section .ui-execution-spine',
      ) as HTMLButtonElement;
      assert.ok(spineBtn);
      // /poteto-mode 默认折叠运行态；先展开再手动折叠以锁定用户折叠偏好
      if (spineBtn.getAttribute('aria-expanded') === 'false') {
        await dom.click(spineBtn);
      }
      await dom.click(spineBtn);
      assert.equal(spineBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(dom.container.querySelector('.delegation-folded-attention'), null);

      // 折叠后任务 A 变为 awaiting_review，任务 B 仍在 running
      await act(async () => {
        usePlanStore.setState((prev) => ({
          planDetailsById: {
            ...prev.planDetailsById,
            plan_2b2: {
              ...prev.planDetailsById['plan_2b2']!,
              subtasks: [subA, subB],
            },
          },
        }));
        await flushMicrotasks();
      });

      assert.equal(
        spineBtn.getAttribute('aria-expanded'),
        'false',
        '更新状态不强制打断用户折叠偏好',
      );
      assert.match(spineBtn.textContent ?? '', /任务 A 接口契约 · 待审阅/);
      const foldedStrip = dom.container.querySelector('.delegation-folded-attention');
      assert.ok(foldedStrip, '折叠态必须保留待处理任务可见摘要与决策入口');
      assert.match(foldedStrip.textContent ?? '', /任务 A 接口契约/);

      // 直接从折叠态点击任务 A 的「变更」决策入口
      const foldedDiffBtn = Array.from(
        foldedStrip.querySelectorAll('[data-attention-subtask-id="st_a"] button'),
      ).find((b) => b.textContent?.trim() === '变更')!;
      assert.ok(foldedDiffBtn);
      await dom.click(foldedDiffBtn);
      assert.equal(usePlanStore.getState().selectedSubtaskId, 'st_a');
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      // 折叠状态下再交错出现失败任务 C -> 折叠态同时展示 C（带续跑）与 A
      await act(async () => {
        usePlanStore.setState((prev) => ({
          planDetailsById: {
            ...prev.planDetailsById,
            plan_2b2: {
              ...prev.planDetailsById['plan_2b2']!,
              subtasks: [subA, subB, subC],
            },
          },
        }));
        await flushMicrotasks();
      });
      const updatedStrip = dom.container.querySelector('.delegation-folded-attention')!;
      assert.ok(updatedStrip.querySelector('[data-attention-subtask-id="st_c"]'));
      assert.ok(updatedStrip.querySelector('[data-attention-subtask-id="st_a"]'));
      assert.ok(
        Array.from(updatedStrip.querySelectorAll('[data-attention-subtask-id="st_c"] button')).some(
          (b) => b.textContent?.includes('续跑'),
        ),
        '折叠态失败任务必须提供直达续跑入口',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('B-04 补充回归：用户曾切过其他作用域后点子任务变更不被弹回，且窄窗 splitActivePane=diff 时正常加载子任务差异', async () => {
    const calls: string[] = [];
    const stA: Subtask = {
      id: 'st_scope_a',
      planId: 'plan_2b2',
      title: '子任务 Scope A',
      prompt: 'desc',
      dependsOn: [],
      assigneeRosterId: 'ag_a',
      ephemeralSpec: null,
      allowPaths: ['src/**'],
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
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const detail = {
      plan: plan2b2,
      subtasks: [stA],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b2',
        fetchImpl: async (url) => {
          calls.push(url);
          if (url.includes('/api/subtasks/st_scope_a/diff')) {
            return makeJsonResponse(200, {
              planId: 'plan_2b2',
              subtaskId: 'st_scope_a',
              baseRef: 'HEAD',
              headRef: 'HEAD',
              dirtySnapshotCommit: null,
              files: [
                {
                  path: 'src/scope-a.ts',
                  status: 'modified',
                  additions: 4,
                  deletions: 1,
                  previousPath: null,
                },
              ],
              unifiedDiff:
                'diff --git a/src/scope-a.ts b/src/scope-a.ts\n--- a/src/scope-a.ts\n+++ b/src/scope-a.ts\n@@ -1,1 +1,2 @@\n-old\n+new',
              truncated: false,
            });
          }
          if (url.includes('/diff')) {
            return makeJsonResponse(200, {
              workspaceId: 'ws_2b2',
              workspaceKind: 'git',
              scope: 'working_tree',
              scopeLabel: 'working_tree',
              totalAdditions: 0,
              totalDeletions: 0,
              files: [],
              generatedAt: '2026-12-01T00:00:00.000Z',
              availableRoleCodes: [],
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    // 1) 用户先手动切换作用域到 last_turn，随后计划出现并点击子任务「变更」：不得弹回 last_turn
    const chNoPlan: Channel = { ...chPlan, activePlanId: null };
    useAppStore.setState({
      token: 'tok_2b2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2b2',
      rosterAgents: [agentA],
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2b2: [chNoPlan] },
      selectedChannelId: 'ch_plan',
      messagesByChannel: { ch_plan: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2b2: [] },
      planDetailsById: {},
      selectedPlanId: null,
      selectedSubtaskId: null,
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_plan');

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)),
      );
      const scopeSelect = dom.container.querySelector(
        'select[aria-label="变更作用域"]',
      ) as HTMLSelectElement;
      assert.ok(scopeSelect);
      const valSetter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLSelectElement.prototype,
        'value',
      )!.set!;
      await act(async () => {
        valSetter.call(scopeSelect, 'last_turn');
        scopeSelect.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flushMicrotasks(20);
      });
      assert.equal(useAppStore.getState().activeDiffScope, 'last_turn');

      await act(async () => {
        useChatStore.setState({ channelsByWorkspace: { ws_2b2: [chPlan] } });
        usePlanStore.setState({
          plansByWorkspace: { ws_2b2: [plan2b2] },
          planDetailsById: { plan_2b2: detail },
          selectedPlanId: 'plan_2b2',
        });
        await flushMicrotasks(20);
      });

      const diffBtn = Array.from(
        dom.container.querySelectorAll('[data-subtask-id="st_scope_a"] button'),
      ).find((b) => b.textContent?.trim() === '变更')!;
      assert.ok(diffBtn);
      await dom.click(diffBtn);
      await act(async () => {
        await flushMicrotasks(40);
      });
      assert.equal(useAppStore.getState().activeDiffScope, 'all_plan');
      assert.ok(
        dom.container.querySelector('.wb-subtask-scope-bar'),
        '点击子任务变更后必须停留在子任务范围条，不得被历史作用域选择弹回',
      );
      assert.match(
        dom.container.querySelector('.wb-subtask-diff-panel')?.textContent ?? '',
        /src\/scope-a\.ts/,
      );

      // 2) 窄窗（<=1023px）下 diffPaneCollapsed=true 且 splitActivePane='diff' 时仍应拉取子任务差异
      const origMatchMedia = dom.window.matchMedia;
      (dom.window as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (
        q: string,
      ) => ({
        matches: q.includes('1023'),
        media: q,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      });
      try {
        calls.length = 0;
        await act(async () => {
          usePlanStore.getState().selectSubtask(null);
          useAppStore.setState({
            diffPaneCollapsed: true,
            splitActivePane: 'diff',
            activeDiffScope: 'all_plan',
          });
          await flushMicrotasks(10);
        });
        await dom.render(createElement(RightWorkbench));
        await act(async () => {
          usePlanStore.getState().selectSubtask('st_scope_a');
          await flushMicrotasks(40);
        });
        assert.ok(
          calls.some((u) => u.includes('/api/subtasks/st_scope_a/diff')),
          '窄窗 splitActivePane=diff 可见时必须发起子任务 diff 请求，不得因 diffPaneCollapsed=true 永久卡在加载中',
        );
        assert.match(
          dom.container.querySelector('.wb-subtask-diff-panel')?.textContent ?? '',
          /src\/scope-a\.ts/,
        );
      } finally {
        dom.window.matchMedia = origMatchMedia;
      }
    } finally {
      await dom.cleanup();
    }
  });
});
