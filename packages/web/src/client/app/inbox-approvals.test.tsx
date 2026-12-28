import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  PermissionDecision,
  PermissionRequestRecord,
  PlanDetailResponse,
  PlanReviewStateResponse,
  RosterAgent,
  Subtask,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { App } from './App.js';
import { PlanApprovalCard } from '../features/plan-dag/index.js';
import { PlanDeliveryCard } from '../features/plan-dag/index.js';
import { PlanProposalRejectedCard } from '../features/plan-dag/index.js';
import { ApiClient, ApiClientError } from '../shared/api/api-client.js';
import { setStoredToken } from '../shared/api/auth.js';
import { INBOX_KINDS, INBOX_PROMISES } from '../shared/lib/inbox-kinds.js';
import {
  deriveInbox,
  type ActiveRunFact,
  type BriefFact,
  type InboxModel,
} from '../shared/lib/inbox-model.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { usePaletteStore } from '../shared/state/palette-store.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useSystemLogStore } from '../features/thread-stream/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: Element;
  render(element: ReactElement): Promise<void>;
  click(target: Element): Promise<void>;
  key(
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
    opts?: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean; code?: string },
  ): Promise<void>;
  setInput(input: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/' });
  Object.defineProperty(win, 'innerWidth', { value: 1440, writable: true, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: 900, writable: true, configurable: true });

  win.matchMedia = ((query: string): MediaQueryList => {
    const matches = query.includes('max-width: 1023px') ? false : false;
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  }) as unknown as typeof win.matchMedia;

  const entries: ReadonlyArray<readonly [string, unknown]> = [
    ['window', win],
    ['document', win.document],
    ['navigator', win.navigator],
    ['HTMLElement', win.HTMLElement],
    ['HTMLInputElement', win.HTMLInputElement],
    ['HTMLTextAreaElement', win.HTMLTextAreaElement],
    ['HTMLButtonElement', win.HTMLButtonElement],
    ['HTMLFormElement', win.HTMLFormElement],
    ['Element', win.Element],
    ['Node', win.Node],
    ['KeyboardEvent', win.KeyboardEvent],
    ['MouseEvent', win.MouseEvent],
    ['PointerEvent', win.PointerEvent ?? win.MouseEvent],
    ['Event', win.Event],
    ['localStorage', win.localStorage],
    ['sessionStorage', win.sessionStorage],
    [
      'requestAnimationFrame',
      (cb: FrameRequestCallback) => {
        cb(0);
        return 1;
      },
    ],
    ['cancelAnimationFrame', () => {}],
  ];
  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [k, v] of entries) {
    prevDescriptors.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }
  setStoredToken('tok_2b3');

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    window: win,
    container: container as unknown as Element,
    async render(element: ReactElement) {
      await act(async () => {
        if (root === null) {
          root = createRoot(container as unknown as Element);
        }
        root.render(element);
        await flushMicrotasks();
      });
    },
    async click(target: Element) {
      await act(async () => {
        if (typeof (target as HTMLElement).click === 'function') {
          (target as HTMLElement).click();
        } else {
          target.dispatchEvent(
            new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
          );
        }
        await flushMicrotasks();
      });
    },
    async key(target, key, opts) {
      await act(async () => {
        const ev = new win.KeyboardEvent('keydown', {
          key,
          code: opts?.code ?? '',
          ctrlKey: opts?.ctrlKey ?? false,
          metaKey: opts?.metaKey ?? false,
          shiftKey: opts?.shiftKey ?? false,
          bubbles: true,
          cancelable: true,
        });
        target.dispatchEvent(ev as unknown as Event);
        await flushMicrotasks();
      });
    },
    async setInput(input, value) {
      await act(async () => {
        const proto =
          input.tagName === 'TEXTAREA'
            ? win.HTMLTextAreaElement.prototype
            : win.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        setter?.call(input, value);
        input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        input.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks();
      });
      await win.happyDOM.close();
      for (const [k, desc] of prevDescriptors.entries()) {
        if (desc !== undefined) {
          Object.defineProperty(globalThis, k, desc);
        } else {
          Reflect.deleteProperty(globalThis, k);
        }
      }
    },
  };
}

const wsA: Workspace = {
  id: 'ws_a',
  name: 'alpha-repo',
  kind: 'git',
  repoPath: '/repos/alpha',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_a.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const wsB: Workspace = {
  id: 'ws_b',
  name: 'beta-repo',
  kind: 'git',
  repoPath: '/repos/beta',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_b.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const chA1: Channel = {
  id: 'ch_a1',
  workspaceId: 'ws_a',
  type: 'planner',
  title: '主线程 A',
  isolationMode: 'local',
  plannerAgentId: 'ag_planner',
  activePlanId: 'plan_await',
  defaultRoleId: 'ag_planner',
  autoApprovePlans: false,
  pinned: false,
  sessionAdapterOverride: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const chB1: Channel = {
  id: 'ch_b1',
  workspaceId: 'ws_b',
  type: 'planner',
  title: '跨区线程 B',
  isolationMode: 'worktree',
  plannerAgentId: 'ag_planner',
  activePlanId: 'plan_deliv',
  defaultRoleId: 'ag_planner',
  autoApprovePlans: false,
  pinned: false,
  sessionAdapterOverride: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  createdAt: '2026-12-01T00:01:00.000Z',
  updatedAt: '2026-12-01T00:01:00.000Z',
};

const agents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: '架构师',
    avatar: null,
    monogram: '架',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: '架构规划',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    defaultEffort: 'medium',
    personaPrompt: '',
    trustMode: 'sandbox_smart',
    enabled: true,
    skillIds: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as RosterAgent,
  {
    id: 'ag_worker',
    displayName: '后端工匠',
    avatar: null,
    monogram: '后',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: '后端实现',
    adapterId: 'pi',
    model: 'pi-fast',
    defaultEffort: 'low',
    personaPrompt: '',
    trustMode: 'sandbox_smart',
    enabled: true,
    skillIds: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as RosterAgent,
];

const planAwait: ExecutionPlan = {
  id: 'plan_await',
  workspaceId: 'ws_a',
  plannerChannelId: 'ch_a1',
  requirementCardId: null,
  plannerAgentId: 'ag_planner',
  title: '重构鉴权链路',
  summary: '拆分为解析与测试两个并行子任务',
  status: 'awaiting_approval',
  targetBranch: 'main',
  baseRef: 'main',
  baselineMode: null,
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_await',
  integrationWorktreePath: null,
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: null,
  mergedAt: null,
  createdAt: '2026-12-01T00:05:00.000Z',
  updatedAt: '2026-12-01T00:05:00.000Z',
};

const planDelivery: ExecutionPlan = {
  id: 'plan_deliv',
  workspaceId: 'ws_b',
  plannerChannelId: 'ch_b1',
  requirementCardId: null,
  plannerAgentId: 'ag_planner',
  title: '补齐跨区缓存清理',
  summary: '清理过期缓存并补齐单测',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'main',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_deliv',
  integrationWorktreePath: '/repos/beta/.worktrees/plan_deliv',
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-01T00:06:00.000Z',
  mergedAt: null,
  createdAt: '2026-12-01T00:05:30.000Z',
  updatedAt: '2026-12-01T00:10:00.000Z',
};

const subtaskAwait: Subtask = {
  id: 'st_await_1',
  planId: 'plan_await',
  title: '拆分解析器',
  prompt: '分离 parser 与 renderer',
  dependsOn: [],
  assigneeRosterId: 'ag_worker',
  ephemeralSpec: null,
  allowPaths: ['src/parser/'],
  verifyCommand: 'pnpm test',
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
  createdAt: '2026-12-01T00:05:00.000Z',
  updatedAt: '2026-12-01T00:05:00.000Z',
};

const subtaskEscape: Subtask = {
  id: 'st_deliv_1',
  planId: 'plan_deliv',
  title: '缓存清理实现',
  prompt: '清理缓存',
  dependsOn: [],
  assigneeRosterId: 'ag_worker',
  ephemeralSpec: null,
  allowPaths: ['src/cache/'],
  verifyCommand: 'pnpm test',
  optional: false,
  status: 'failed',
  baseCommit: null,
  subtaskBranch: 'subtask/st_deliv_1',
  subtaskWorktreePath: '/repos/beta/.worktrees/st_deliv_1',
  cliSessionId: null,
  sandboxPath: null,
  latestSummary: null,
  latestReviewFeedback: null,
  mergedCommit: null,
  createdAt: '2026-12-01T00:06:00.000Z',
  updatedAt: '2026-12-01T00:09:00.000Z',
};

function buildAllSixKindsModel(): InboxModel {
  const perms: readonly PermissionRequestRecord[] = [
    {
      requestId: 'perm_ch_1',
      runId: 'run_p1',
      sessionId: 'sess_p1',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      subtaskId: 'st_await_1',
      agentId: 'ag_worker',
      toolName: 'write_file',
      category: 'edit',
      description: '写入 tests/auth.test.ts',
      targetPaths: ['tests/auth.test.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:00.000Z',
      resolvedAt: null,
    },
    {
      requestId: 'perm_ch_2',
      runId: 'run_p2',
      sessionId: 'sess_p2',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      agentId: 'ag_planner',
      toolName: 'bash',
      category: 'bash',
      description: '执行迁移脚本',
      command: 'pnpm migrate',
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:30.000Z',
      resolvedAt: null,
    },
    {
      requestId: 'perm_orphan',
      runId: 'run_orphan',
      sessionId: 'sess_orphan',
      workspaceId: 'ws_a',
      channelId: null,
      agentId: 'ag_worker',
      toolName: 'bash',
      category: 'bash',
      description: '孤立后台权限请求（无会话）',
      command: 'rm -rf dist/tmp',
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:12:00.000Z',
      resolvedAt: null,
    },
  ];

  const planDetails: Record<string, PlanDetailResponse> = {
    plan_await: {
      plan: planAwait,
      subtasks: [subtaskAwait],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: {},
    } as unknown as PlanDetailResponse,
    plan_deliv: {
      plan: planDelivery,
      subtasks: [subtaskEscape],
      runs: [
        {
          id: 'srun_escape_1',
          subtaskId: 'st_deliv_1',
          adapterId: 'pi',
          status: 'failed',
          outOfScopePaths: ['package.json', 'README.md'],
          verifyExitCode: 1,
          startedAt: '2026-12-01T00:07:00.000Z',
          finishedAt: '2026-12-01T00:08:00.000Z',
        } as unknown as PlanDetailResponse['runs'][number],
      ],
      integrationWorktree: null,
      subtaskWorktrees: {},
    } as unknown as PlanDetailResponse,
  };

  const reviewByPlanId: Record<string, PlanReviewStateResponse> = {
    plan_deliv: {
      planId: 'plan_deliv',
      decisions: [],
      fileComments: [],
      mergeReadiness: {
        conflictCheckSupported: true,
        conflictFiles: ['src/cache/store.ts'],
        mainAhead: 2,
        checkedAt: '2026-12-01T00:13:00.000Z',
      },
    } as unknown as PlanReviewStateResponse,
  };

  const diffFilesByPlanId: Record<string, readonly DiffFileEntry[]> = {
    plan_deliv: [
      {
        filePath: 'src/cache/store.ts',
        status: 'modified',
        additions: 18,
        deletions: 4,
        isBinary: false,
        hunks: [
          {
            hunkKey: 'src/cache/store.ts::0',
            header: '@@ -1,4 +1,18 @@',
            lines: [],
          },
        ],
      } as unknown as DiffFileEntry,
    ],
  };

  const activeRuns: readonly ActiveRunFact[] = [
    {
      runId: 'run_stalled_1',
      channelId: 'ch_b1',
      adapterId: 'codex',
      status: 'running',
      startedAt: '2026-12-01T00:00:00.000Z',
      lastOutputAt: '2026-12-01T00:01:00.000Z',
      planId: 'plan_deliv',
      subtaskId: 'st_deliv_1',
      lastToolCategory: 'bash',
      lastToolTarget: 'pnpm test',
    },
  ];

  return deriveInbox({
    now: '2026-12-01T00:35:00.000Z',
    workspaces: [
      { id: wsA.id, name: wsA.name, kind: wsA.kind },
      { id: wsB.id, name: wsB.name, kind: wsB.kind },
    ],
    repoPathByWorkspaceId: { ws_a: wsA.repoPath, ws_b: wsB.repoPath },
    channels: [chA1, chB1],
    plans: [planAwait, planDelivery],
    planDetails,
    reviewByPlanId,
    diffFilesByPlanId,
    permissions: perms,
    rosterAgents: agents,
    activeRuns,
    interactiveApprovalByAdapter: { pi: false, codex: true },
    dismissed: [],
  });
}

function resetAllStores(): void {
  try {
    getSharedWsClient().close();
  } catch {
    // ignore
  }
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useInboxStore.getState().reset();
  useSystemLogStore.getState().reset();
  useWorkbenchStore.getState().reset();
  usePaletteStore.getState().closePalette();
}

function makeCommonApiHandler(overrides?: {
  readonly permissions?: () => readonly PermissionRequestRecord[];
  readonly onCustom?: (url: string, init?: RequestInit) => Promise<Response | null>;
}): (url: string, init?: RequestInit) => Promise<Response> {
  return async (url, init) => {
    if (overrides?.onCustom !== undefined) {
      const handled = await overrides.onCustom(url, init);
      if (handled !== null) {
        return handled;
      }
    }
    if (url.endsWith('/api/health')) {
      return makeJsonResponse(200, {
        ok: true,
        pid: 1,
        version: '0.1.0',
        uptimeMs: 1000,
        sqliteWal: true,
        supervisorBackend: 'process_group',
        latestSeqId: 1,
      });
    }
    if (url.endsWith('/api/runtime/status')) {
      return makeJsonResponse(200, {
        activeRuns: 0,
        globalMaxParallel: 4,
        perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
        codexQuota: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
        latestSeqId: 1,
        activePlanRuns: 0,
      });
    }
    if (url.endsWith('/api/doctor')) {
      return makeJsonResponse(200, {
        ok: true,
        scannedAt: '2026-12-01T00:00:00.000Z',
        host: {
          platform: 'win32',
          arch: 'x64',
          release: '10.0',
          nodeVersion: 'v22.0.0',
          isWsl: false,
        },
        supervisorBackend: 'process_group',
        sqliteWal: true,
        stateDir: 'C:/state',
        git: { installed: true, executablePath: 'git', version: '2.43.0' },
        adapters: [],
        readyAdapterCount: 2,
        totalAdapterCount: 4,
      });
    }
    if (url.endsWith('/api/workspaces')) {
      return makeJsonResponse(200, { workspaces: [wsA, wsB] });
    }
    if (url.endsWith('/api/roster-agents')) {
      return makeJsonResponse(200, { agents });
    }
    if (url.endsWith('/api/skills')) {
      return makeJsonResponse(200, { skills: [] });
    }
    if (url.includes('/api/drivers/models')) {
      return makeJsonResponse(200, { engines: [], scannedAt: '2026-12-01T00:00:00.000Z' });
    }
    if (url.includes('/api/workspaces/ws_a/channels')) {
      return makeJsonResponse(200, { channels: [chA1] });
    }
    if (url.includes('/api/workspaces/ws_b/channels')) {
      return makeJsonResponse(200, { channels: [chB1] });
    }
    if (url.includes('/api/workspaces/ws_a/plans')) {
      return makeJsonResponse(200, { plans: [planAwait] });
    }
    if (url.includes('/api/workspaces/ws_b/plans')) {
      return makeJsonResponse(200, { plans: [planDelivery] });
    }
    if (url.includes('/api/plans/plan_await')) {
      return makeJsonResponse(200, {
        plan: planAwait,
        subtasks: [subtaskAwait],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: {},
      });
    }
    if (url.includes('/api/plans/plan_deliv/diff')) {
      return makeJsonResponse(200, {
        planId: 'plan_deliv',
        baseRef: 'main',
        integrationBranch: 'integration/plan_deliv',
        truncated: false,
        files: [
          {
            path: 'src/cache/store.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            binary: false,
          },
        ],
        unifiedDiff: [
          'diff --git a/src/cache/store.ts b/src/cache/store.ts',
          '--- a/src/cache/store.ts',
          '+++ b/src/cache/store.ts',
          '@@ -1,2 +1,3 @@',
          ' export const cache = new Map();',
          '+export function clearExpired() { cache.clear(); }',
        ].join('\n'),
      });
    }
    if (url.includes('/api/plans/plan_deliv/review')) {
      return makeJsonResponse(200, {
        planId: 'plan_deliv',
        decisions: [],
        fileComments: [],
        mergeReadiness: {
          conflictCheckSupported: true,
          conflictFiles: ['src/cache/store.ts'],
          mainAhead: 2,
          checkedAt: '2026-12-01T00:13:00.000Z',
        },
      });
    }
    if (url.includes('/api/plans/plan_deliv')) {
      return makeJsonResponse(200, {
        plan: planDelivery,
        subtasks: [subtaskEscape],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: {},
      });
    }
    if (url.includes('/api/channels/') && url.includes('/messages')) {
      return makeJsonResponse(200, { messages: [] });
    }
    if (url.includes('/api/permissions')) {
      return makeJsonResponse(200, {
        requests: overrides?.permissions ? overrides.permissions() : [],
      });
    }
    if (url.includes('/api/subtasks/') && url.includes('/logs')) {
      return makeJsonResponse(200, {
        subtaskId: 'st_deliv_1',
        run: null,
        entries: [],
        verifyOutputTail: null,
      });
    }
    if (url.includes('/api/events')) {
      return makeJsonResponse(200, { events: [] });
    }
    return makeJsonResponse(200, {
      files: [],
      worktrees: [],
      cards: [],
      templates: [],
      scenarios: [],
    });
  };
}

function seedBaseApp(api: ApiClient): void {
  setSharedApiClient(api);
  useAppStore.setState({
    authStatus: 'authenticated',
    token: 'tok_2b3',
    initialDataLoaded: true,
    activeView: 'workspaces',
    workspaces: [wsA, wsB],
    selectedWorkspaceId: 'ws_a',
    rosterAgents: agents,
    diffPaneCollapsed: true,
    sidebarCollapsed: false,
  });
  useChatStore.setState({
    channelsByWorkspace: {
      ws_a: [chA1],
      ws_b: [chB1],
    },
    selectedChannelId: 'ch_a1',
    messagesByChannel: {
      ch_a1: [],
      ch_b1: [],
    },
    draftByChannelId: {},
  });
  usePlanStore.setState({
    plansByWorkspace: {
      ws_a: [planAwait],
      ws_b: [planDelivery],
    },
    planDetailsById: {
      plan_await: {
        plan: planAwait,
        subtasks: [subtaskAwait],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: {},
      } as unknown as PlanDetailResponse,
      plan_deliv: {
        plan: planDelivery,
        subtasks: [subtaskEscape],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: {},
      } as unknown as PlanDetailResponse,
    },
  });
}

afterEach(() => {
  resetAllStores();
});

describe('Step 2B-3: 审批与全局待办迁移', () => {
  it('六类事项全量验证：前四类计入 attentionCount，后两类归稍后查看；同计划 delivery+conflict 并存、同会话多权限独立裁决', async () => {
    const model = buildAllSixKindsModel();
    const presentKinds = new Set(model.cards.map((c) => c.kind));
    for (const kind of INBOX_KINDS) {
      assert.ok(presentKinds.has(kind), `缺少待办类型：${kind}`);
    }
    // 3 permissions + 1 plan + 1 delivery + 1 conflict = 6 blocking
    assert.equal(model.blocking.length, 6);
    assert.equal(model.attentionCount, 6);
    // stalled + escape = 2 later (non-blocking)
    assert.equal(model.later.length, 2);
    assert.ok(model.blocking.some((c) => c.id === 'delivery:plan_deliv'));
    assert.ok(model.blocking.some((c) => c.id === 'conflict:plan_deliv'));
    assert.equal(INBOX_PROMISES.length, 6);

    const resolvedCalls: Array<{ requestId: string; decision: PermissionDecision }> = [];
    const steeredCalls: Array<{ channelId: string; prompt: string }> = [];
    const stoppedChannels: string[] = [];

    let activePermissions: PermissionRequestRecord[] = [
      {
        requestId: 'perm_ch_1',
        runId: 'run_p1',
        sessionId: 'sess_p1',
        workspaceId: 'ws_a',
        channelId: 'ch_a1',
        subtaskId: 'st_await_1',
        agentId: 'ag_worker',
        toolName: 'write_file',
        category: 'edit',
        description: '写入 tests/auth.test.ts',
        targetPaths: ['tests/auth.test.ts'],
        status: 'pending',
        decision: null,
        createdAt: '2026-12-01T00:11:00.000Z',
        resolvedAt: null,
      },
      {
        requestId: 'perm_ch_2',
        runId: 'run_p2',
        sessionId: 'sess_p2',
        workspaceId: 'ws_a',
        channelId: 'ch_a1',
        agentId: 'ag_planner',
        toolName: 'bash',
        category: 'bash',
        description: '执行迁移脚本',
        command: 'pnpm migrate',
        status: 'pending',
        decision: null,
        createdAt: '2026-12-01T00:11:30.000Z',
        resolvedAt: null,
      },
      {
        requestId: 'perm_orphan',
        runId: 'run_orphan',
        sessionId: 'sess_orphan',
        workspaceId: 'ws_a',
        channelId: null,
        agentId: 'ag_worker',
        toolName: 'bash',
        category: 'bash',
        description: '孤立后台权限请求（无会话）',
        command: 'rm -rf dist/tmp',
        status: 'pending',
        decision: null,
        createdAt: '2026-12-01T00:12:00.000Z',
        resolvedAt: null,
      },
    ];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        permissions: () => activePermissions,
        onCustom: async (url, init) => {
          if (url.includes('/api/permissions/') && url.endsWith('/resolve')) {
            const match = /\/api\/permissions\/([^/]+)\/resolve/.exec(url);
            const body = JSON.parse(String(init?.body ?? '{}')) as { decision: PermissionDecision };
            if (match?.[1]) {
              resolvedCalls.push({ requestId: match[1], decision: body.decision });
              activePermissions = activePermissions.filter((p) => p.requestId !== match[1]);
            }
            return makeJsonResponse(200, { ok: true });
          }
          if (url.includes('/steer')) {
            const match = /\/api\/channels\/([^/]+)\/steer/.exec(url);
            const body = JSON.parse(String(init?.body ?? '{}')) as { prompt: string };
            if (match?.[1]) {
              steeredCalls.push({ channelId: match[1], prompt: body.prompt });
            }
            return makeJsonResponse(200, { ok: true, mode: 'steer' });
          }
          if (url.includes('/abort')) {
            const match = /\/api\/channels\/([^/]+)\/abort/.exec(url);
            if (match?.[1]) {
              stoppedChannels.push(match[1]);
            }
            return makeJsonResponse(200, { ok: true });
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    useAppStore.setState({
      pendingPermissions: activePermissions,
    });
    useInboxStore.setState({ model });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // 孤立权限 (channelId: null) 严禁借用当前会话 ch_a1 内联渲染
      const inlinePerms = [...dom.container.querySelectorAll('.perm-surface')];
      assert.equal(
        inlinePerms.length,
        2,
        '当前会话只应渲染属于 ch_a1 的 2 条权限请求，不得借用 channelId: null',
      );
      assert.equal(
        dom.container.querySelector('.perm-surface[data-request-id="perm_orphan"]'),
        null,
      );
      // 首条权限分开陈述实际请求、请求方、目标路径、路径检查与授权后果（绝不把路径差异标为「被拦原因」），且仅允许本次为唯一主强调按钮
      const perm1El = dom.container.querySelector('.perm-surface[data-request-id="perm_ch_1"]')!;
      assert.equal(perm1El.textContent?.includes('被拦原因'), false, '不得把路径比对标为被拦原因');
      assert.match(perm1El.textContent ?? '', /路径检查：目标路径不在当前子任务允许路径内/);
      assert.match(perm1El.textContent ?? '', /任务结束后仍会检查改动范围/);
      assert.match(perm1El.textContent ?? '', /与本次授权范围匹配的请求/);
      assert.equal(perm1El.querySelectorAll('.ui-btn--primary').length, 1);

      // 裁决同会话中的第一条权限：仅影响 perm_ch_1，perm_ch_2 保留
      const allowOnce1 = [...perm1El.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('仅允许本次'),
      )!;
      await dom.click(allowOnce1);
      assert.deepEqual(resolvedCalls, [{ requestId: 'perm_ch_1', decision: 'allow_once' }]);
      assert.equal(
        useAppStore.getState().pendingPermissions.some((p) => p.requestId === 'perm_ch_2'),
        true,
        '同会话另一条权限请求必须保留',
      );

      // 恢复六类 model 并用 #btn-sidebar-attend 打开全局待办抽屉验证六类卡片渲染、后台插话/停止与越界事后事实
      await act(async () => {
        useInboxStore.setState({ model });
        await flushMicrotasks();
      });
      await dom.click(dom.container.querySelector('#btn-sidebar-attend')!);
      assert.equal(useInboxStore.getState().drawerOpen, true);

      const drawer = dom.container.querySelector('#todo-drawer-content')!;
      assert.ok(drawer);
      for (const kind of INBOX_KINDS) {
        assert.ok(drawer.querySelector(`[data-card-kind="${kind}"]`), `待办抽屉应展示 ${kind} 卡`);
      }

      // 越界已放行明确陈述事后事实，不伪装成待授权
      const escapeCard = drawer.querySelector('[data-card-kind="escape"]')!;
      assert.match(escapeCard.textContent ?? '', /事后事实/);
      assert.match(escapeCard.textContent ?? '', /已经发生/);
      assert.match(escapeCard.textContent ?? '', /package\.json/);

      // 后台运行行内插话与停止（带后果确认）
      const runningRow = drawer.querySelector('[data-running-id="run:run_stalled_1"]')!;
      assert.ok(runningRow);
      await dom.click(runningRow.querySelector('[data-act="steer-open"]')!);
      const steerInput = runningRow.querySelector('[data-act="steer-input"]') as HTMLInputElement;
      await dom.setInput(steerInput, '跳过慢测试先汇总');
      const steerSendBtn = runningRow.querySelector('[data-act="steer-send"]') as HTMLButtonElement;
      assert.equal(steerSendBtn.disabled, false, '输入插话文本后发送按钮应变为可点击');
      await dom.click(steerSendBtn);
      assert.deepEqual(steeredCalls, [{ channelId: 'ch_b1', prompt: '跳过慢测试先汇总' }]);

      // steer 触发 refresh 后模拟运行仍在继续，重新定位当前在场运行行验证停止确认与调用
      await act(async () => {
        useInboxStore.setState({ model });
        await flushMicrotasks();
      });
      const runningRowAfterSteer = drawer.querySelector('[data-running-id="run:run_stalled_1"]')!;
      assert.ok(runningRowAfterSteer);
      await dom.click(runningRowAfterSteer.querySelector('[data-act="stop-open"]')!);
      assert.match(runningRowAfterSteer.textContent ?? '', /已产生的改动留在工作树，不会自动回滚/);
      await dom.click(runningRowAfterSteer.querySelector('[data-act="stop-confirm"]')!);
      assert.deepEqual(stoppedChannels, ['ch_b1']);

      // Esc 关闭待办抽屉
      await dom.key(dom.window.document, 'Escape');
      assert.equal(useInboxStore.getState().drawerOpen, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('异常路径：无 channelId 独立详情防借用、409 过期请求禁用与刷新、防重复点击、跨区返回恢复草稿与滚动位置', async () => {
    const model = buildAllSixKindsModel();
    let resolvePermCalls = 0;
    let resolveGate: (() => void) | null = null;
    let shouldFailExpired = false;
    let refreshCount = 0;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        onCustom: async (url) => {
          if (url.includes('/api/permissions/') && url.endsWith('/resolve')) {
            resolvePermCalls += 1;
            if (shouldFailExpired) {
              return makeJsonResponse(409, {
                error: {
                  code: 'PERMISSION_EXPIRED',
                  message: 'Permission request already resolved or expired',
                },
              });
            }
            await new Promise<void>((r) => {
              resolveGate = r;
            });
            return makeJsonResponse(200, { ok: true });
          }
          if (url.includes('/api/permissions')) {
            refreshCount += 1;
            return makeJsonResponse(200, { requests: [] });
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    useInboxStore.setState({ model });
    useChatStore.setState({
      draftByChannelId: { ch_a1: '跨区跳转前保留的草稿' },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useInboxStore.setState({ model });
        useChatStore.setState({
          draftByChannelId: { ch_a1: '跨区跳转前保留的草稿' },
        });
        await flushMicrotasks();
      });

      // 设置主对话流滚动位置，验证跨区跳转后再返回能恢复草稿 + 阅读位置
      const streamEl = dom.container.querySelector('#center-stream') as HTMLElement;
      assert.ok(streamEl);
      streamEl.scrollTop = 340;

      // 1) 从命令面板点选跨区 delivery 卡（ws_b / ch_b1）
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const delivOption = [...dom.container.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('交付验收 · 补齐跨区缓存清理'),
      )!;
      assert.ok(delivOption);
      await dom.click(delivOption);

      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_b');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_b1');
      assert.equal(
        useChatStore.getState().draftByChannelId['ch_b1'] ?? '',
        '',
        '跨工作区跳转时原会话草稿绝不能泄漏到目标会话',
      );

      // 点击「回原会话」：恢复 ws_a / ch_a1 / 原草稿 / 原 scrollTop
      const returnBtn = dom.container.querySelector('#btn-return-origin-session')!;
      assert.ok(returnBtn);
      await dom.click(returnBtn);
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_a');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a1');
      assert.equal(useChatStore.getState().draftByChannelId['ch_a1'], '跨区跳转前保留的草稿');
      assert.equal((dom.container.querySelector('#center-stream') as HTMLElement).scrollTop, 340);

      // 2) 无 channelId 权限请求：走独立待办详情，禁止借用 ch_a1；模拟 409 过期禁用与刷新
      shouldFailExpired = true;
      await act(async () => {
        useInboxStore.setState({ model });
        await flushMicrotasks();
      });
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const orphanOption = [...dom.container.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('孤立后台权限请求'),
      )!;
      await dom.click(orphanOption);

      assert.equal(useInboxStore.getState().drawerOpen, true);
      assert.equal(useInboxStore.getState().focusedCardId, 'permission:perm_orphan');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a1', '绝不切换或借用当前会话');
      assert.ok(dom.container.querySelector('[data-testid="todo-no-channel-badge"]'));

      const allowOnceBtn = dom.container.querySelector(
        '[data-act="perm-allow-once"]',
      ) as HTMLButtonElement;
      await dom.click(allowOnceBtn);
      assert.equal(resolvePermCalls, 1);
      assert.equal(allowOnceBtn.disabled, true, '409 过期请求必须禁用重复裁决');
      assert.match(dom.container.textContent ?? '', /已过期|已处理/);

      // 再次点击不会发第二次请求
      await dom.click(allowOnceBtn);
      assert.equal(resolvePermCalls, 1);

      // 3) 模拟正在处理中的防重复双击（打开另一条未过期的权限详情，perm_orphan 409 过期态在关闭重开后保持生效）
      shouldFailExpired = false;
      await act(async () => {
        useInboxStore.getState().closeTodoDrawer();
        await flushMicrotasks();
      });
      await act(async () => {
        useInboxStore.setState({ model });
        useInboxStore.getState().openTodoDrawer('permission:perm_ch_2');
        await flushMicrotasks();
      });
      const freshBtn = dom.container.querySelector(
        '[data-act="perm-allow-once"]',
      ) as HTMLButtonElement;
      const beforeDoubleClick = resolvePermCalls;
      await act(async () => {
        freshBtn.dispatchEvent(
          new dom.window.MouseEvent('click', { bubbles: true }) as unknown as Event,
        );
        freshBtn.dispatchEvent(
          new dom.window.MouseEvent('click', { bubbles: true }) as unknown as Event,
        );
        await flushMicrotasks(2);
      });
      assert.equal(resolvePermCalls, beforeDoubleClick + 1, '连续双击只应发出 1 次写请求');
      await act(async () => {
        resolveGate?.();
        await flushMicrotasks(8);
      });

      // 4) 已失效目标 ID：展示失效说明与刷新按钮，绝不借用当前会话
      await act(async () => {
        useInboxStore.getState().openTodoDrawer('permission:perm_already_gone');
        await flushMicrotasks();
      });
      assert.ok(dom.container.querySelector('[data-testid="todo-stale-state"]'));
      assert.match(dom.container.textContent ?? '', /已失效或已处理/);
      const beforeRefresh = refreshCount;
      await dom.click(dom.container.querySelector('[data-act="stale-refresh"]')!);
      assert.ok(refreshCount > beforeRefresh);
    } finally {
      await dom.cleanup();
    }
  });

  it('离开 ≥30 分钟首次有阻塞自动落地不抢输入焦点、简报关闭、仅后台运行鼠标可达、加载错误可重试', async () => {
    const runningOnlyModel: InboxModel = {
      cards: [],
      blocking: [],
      later: [],
      running: [
        {
          id: 'run:r_only',
          runId: 'r_only',
          channelId: 'ch_a1',
          planId: null,
          subtaskId: null,
          agentLabel: '架构师',
          threadTitle: '主线程 A',
          verb: '正在执行命令 pnpm test',
          startedAt: '2026-12-01T00:30:00.000Z',
          elapsedMs: 120_000,
          stalled: false,
          idleMinutes: 0,
        },
      ],
      presenceByChannelId: { ch_a1: 'run' },
      attentionCount: 0,
    };

    let failRefresh = false;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        onCustom: async (url) => {
          if (
            failRefresh &&
            (url.includes('/api/workspaces/') || url.includes('/api/permissions'))
          ) {
            throw new ApiClientError(503, 'UNAVAILABLE', 'daemon temporary unavailable');
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    const brief: BriefFact = {
      awayMinutes: 45,
      deliveredCount: 1,
      waitingCount: 2,
      stalledCount: 0,
      lines: [
        { kind: 'delivered', text: '你离开期间有 1 个交付待你验收' },
        { kind: 'waiting', text: '2 件事在等你' },
      ],
    };

    const dom = await createDomCtx();
    try {
      // 模拟持久化超过 45 分钟前的最后活跃时间，通过真实 noteReturnFromAway + refresh 触发自动落地
      const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60_000).toISOString();
      dom.window.localStorage.setItem('ad:last-active-at', fortyFiveMinsAgo);

      // 先聚焦输入框模拟用户正在编辑
      await dom.render(createElement(App));
      const composer = dom.container.querySelector(
        'textarea[aria-label="消息输入框"]',
      ) as HTMLTextAreaElement;
      assert.ok(composer);
      composer.focus();
      assert.equal(dom.window.document.activeElement, composer);

      // 自动落地摘要条由真实 ≥30 分钟离开规则触发（不抢占正在编辑的输入框焦点）
      const autoBanner = dom.container.querySelector('#away-landing-banner');
      assert.ok(autoBanner, '离开 ≥30 分钟且有阻塞时必须自动显示落地摘要条');
      assert.equal(
        dom.window.document.activeElement,
        composer,
        '自动落地摘要条严禁抢占正在编辑的输入框焦点',
      );

      // 注入包含离开期间变化明细的简报，验证展示离开分钟数与简报关闭
      await act(async () => {
        useInboxStore.setState({
          model: buildAllSixKindsModel(),
          brief,
          awayBannerOpen: true,
        });
        await flushMicrotasks();
      });

      const banner = dom.container.querySelector('#away-landing-banner');
      assert.ok(banner, '存在离开简报时必须显示落地摘要条');
      assert.match(banner.textContent ?? '', /离开 45 分钟后返回/);
      assert.equal(
        dom.window.document.activeElement,
        composer,
        '简报更新严禁抢占正在编辑的输入框焦点',
      );

      // 关闭简报后，摘要条与简报均消失
      await dom.click(banner.querySelector('[data-act="away-dismiss"]')!);
      assert.equal(dom.container.querySelector('#away-landing-banner'), null);
      assert.equal(useInboxStore.getState().brief, null);

      // 仅后台运行状态（blocking=0, later=0, running=1）：鼠标入口仍可达后台运行与插话/停止
      await act(async () => {
        useInboxStore.setState({ model: runningOnlyModel, brief: null });
        await flushMicrotasks();
      });
      assert.equal(dom.container.querySelector('#btn-sidebar-attend'), null);
      const activityPill = dom.container.querySelector('#btn-sidebar-activity');
      assert.ok(activityPill, '仅后台运行时侧栏必须保留鼠标入口');
      await dom.click(activityPill);

      assert.equal(useInboxStore.getState().drawerOpen, true);
      assert.ok(dom.container.querySelector('[data-running-id="run:r_only"]'));

      // 模拟真实 refresh 失败 -> 展示错误条与「重试」 -> 恢复后重试成功清错
      failRefresh = true;
      await dom.click(dom.container.querySelector('[data-act="todo-refresh"]')!);
      assert.ok(useInboxStore.getState().error !== null, '全量待办刷新失败应设置错误状态');
      assert.ok(dom.container.querySelector('[data-testid="todo-error-bar"]'));

      failRefresh = false;
      await dom.click(dom.container.querySelector('[data-act="todo-retry"]')!);
      assert.equal(useInboxStore.getState().error, null);
    } finally {
      await dom.cleanup();
    }
  });

  it('审批与交付组件：计划审批（自动批准/脏工作树基线/调整/取消确认）、路径重叠重规划、交付态迁移无钩子崩溃', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler(),
    });
    seedBaseApp(api);

    const dom = await createDomCtx();
    try {
      // 1) PlanApprovalCard: 自动批准、脏工作树基线、要求调整、取消确认
      const approveCalls: Array<{ planId: string; baseline?: 'clean_head' | 'dirty_snapshot' }> =
        [];
      const autoApproveToggles: boolean[] = [];
      const adjustCalls: string[] = [];
      const cancelCalls: string[] = [];

      const renderApproval = (dirty: boolean) =>
        createElement(PlanApprovalCard, {
          plan: planAwait,
          subtasks: [subtaskAwait],
          rosterMap: new Map(agents.map((a) => [a.id, a])),
          autoApprovePlans: false,
          isDirtyTreeConflict: dirty,
          mutating: false,
          onToggleAutoApprove: (enabled) => autoApproveToggles.push(enabled),
          onApprove: (planId, baseline) =>
            approveCalls.push({ planId, ...(baseline ? { baseline } : {}) }),
          onRequestAdjust: (p) => adjustCalls.push(p.id),
          onCancel: (p) => cancelCalls.push(p.id),
          onClearDirtyConflict: () => {},
          onInspectRight: () => {},
        });

      await dom.render(renderApproval(false));
      assert.equal(dom.container.querySelectorAll('.ui-btn--primary').length, 1);

      const autoCheckbox = dom.container.querySelector(
        'input[type="checkbox"]',
      ) as HTMLInputElement;
      await dom.click(autoCheckbox);
      assert.deepEqual(autoApproveToggles, [true]);

      const adjustBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('要求调整'),
      )!;
      await dom.click(adjustBtn);
      assert.deepEqual(adjustCalls, ['plan_await']);

      const cancelOpenBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('取消计划'),
      )!;
      await dom.click(cancelOpenBtn);
      assert.equal(cancelCalls.length, 0, '点击取消计划后必须等待二次确认');
      const cancelConfirmBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('确认取消'),
      )!;
      await dom.click(cancelConfirmBtn);
      assert.deepEqual(cancelCalls, ['plan_await']);

      // 脏工作树基线选择
      await dom.render(renderApproval(true));
      assert.match(dom.container.textContent ?? '', /工作区存在未提交改动/);
      const dirtySnapBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('使用当前改动快照基线'),
      )!;
      await dom.click(dirtySnapBtn);
      assert.deepEqual(approveCalls, [{ planId: 'plan_await', baseline: 'dirty_snapshot' }]);

      // 2) PlanProposalRejectedCard: 只发送重新规划指令；superseded 降级为历史记录
      const sentInstructions: string[] = [];
      const rejectedMeta = {
        reason: 'allow_paths_overlap' as const,
        overlaps: [
          {
            subtaskIds: ['st_1', 'st_2'] as [string, string],
            paths: [['src/core.ts', 'src/core.ts'] as [string, string]],
          },
        ],
        planStillExists: false,
      };
      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected: rejectedMeta,
          superseded: false,
          onSendInstruction: async (instruction) => {
            sentInstructions.push(instruction);
          },
        }),
      );
      assert.match(dom.container.textContent ?? '', /不会直接改计划/);
      const serializeBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('串行化'),
      )!;
      await dom.click(serializeBtn);
      assert.equal(sentInstructions.length, 1);
      assert.match(sentInstructions[0]!, /串行执行/);
      assert.match(dom.container.textContent ?? '', /已把指令发给规划者/);

      await dom.render(
        createElement(PlanProposalRejectedCard, {
          rejected: rejectedMeta,
          superseded: true,
          onSendInstruction: async () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /历史记录/);
      assert.equal(dom.container.querySelectorAll('button').length, 0);

      // 3) PlanDeliveryCard: ready_to_merge -> merged -> cancelled 状态切换不触发 hooks 顺序崩溃
      const deliveryDetail: PlanDetailResponse = {
        plan: planDelivery,
        subtasks: [subtaskEscape],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: {},
      } as unknown as PlanDetailResponse;
      await dom.render(
        createElement(PlanDeliveryCard, {
          plan: planDelivery,
          detail: deliveryDetail,
          workspaceId: 'ws_b',
          channelId: 'ch_b1',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      assert.ok(dom.container.querySelector('#plan-delivery-card'));

      await dom.render(
        createElement(PlanDeliveryCard, {
          plan: { ...planDelivery, status: 'merged' },
          detail: deliveryDetail,
          workspaceId: 'ws_b',
          channelId: 'ch_b1',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /已合入 main/);

      await dom.render(
        createElement(PlanDeliveryCard, {
          plan: { ...planDelivery, status: 'cancelled' },
          detail: deliveryDetail,
          workspaceId: 'ws_b',
          channelId: 'ch_b1',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /改动已丢弃/);
    } finally {
      await dom.cleanup();
    }
  });

  it('边界加固回归：部分接口 503 不吞权限并告警、Steer/Stop 失败恢复与防双击、聚焦卡切换不串失效态、计划调整不覆写草稿与异步滚动恢复', async () => {
    const permPending: PermissionRequestRecord = {
      requestId: 'perm_ch_1',
      runId: 'run_p1',
      sessionId: 'sess_p1',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      subtaskId: 'st_await_1',
      agentId: 'ag_worker',
      toolName: 'write_file',
      category: 'edit',
      description: '写入 tests/auth.test.ts',
      targetPaths: ['tests/auth.test.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:00.000Z',
      resolvedAt: null,
    };

    let failPermissionsOnly = false;
    let failSteer = true;
    let failStop = true;
    let steerCalls = 0;
    let stopCalls = 0;
    let approveCalls = 0;
    let approveGate: (() => void) | null = null;
    let planDetailFetches = 0;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        permissions: () => [permPending],
        onCustom: async (url) => {
          if (url.includes('/api/permissions/') && url.endsWith('/resolve')) {
            return makeJsonResponse(409, {
              error: {
                code: 'PERMISSION_EXPIRED',
                message: 'Permission request already resolved or expired',
              },
            });
          }
          if (failPermissionsOnly && url.includes('/api/permissions')) {
            throw new ApiClientError(503, 'PERM_UNAVAILABLE', 'permissions endpoint temporary 503');
          }
          if (url.includes('/steer')) {
            steerCalls += 1;
            if (failSteer) {
              throw new ApiClientError(500, 'STEER_FAILED', 'steer endpoint 500');
            }
            return makeJsonResponse(200, { ok: true, mode: 'steer' });
          }
          if (url.includes('/abort')) {
            stopCalls += 1;
            if (failStop) {
              throw new ApiClientError(500, 'ABORT_FAILED', 'abort endpoint 500');
            }
            return makeJsonResponse(200, { ok: true });
          }
          if (url.includes('/api/plans/plan_await/approve')) {
            approveCalls += 1;
            await new Promise<void>((r) => {
              approveGate = r;
            });
            return makeJsonResponse(200, {
              plan: { ...planAwait, status: 'running' },
              subtasks: [subtaskAwait],
            });
          }
          if (url.endsWith('/api/plans/plan_deliv')) {
            planDetailFetches += 1;
            return makeJsonResponse(200, {
              plan: planDelivery,
              subtasks: [subtaskEscape],
              runs: [],
              integrationWorktree: null,
              subtaskWorktrees: {},
            });
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    usePlanStore.setState({
      planDetailsById: {
        plan_await: {
          plan: planAwait,
          subtasks: [subtaskAwait],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: {},
        } as unknown as PlanDetailResponse,
      },
    });
    useChatStore.setState({
      draftByChannelId: { ch_a1: '已有未发送的计划讨论草稿' },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // 1) 初始全量刷新成功 -> 仅 /api/permissions 报 503 时必须保留原权限且弹出 todo-error-bar
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks();
      });
      const countBeforePartialFail = useInboxStore.getState().model.attentionCount;
      assert.ok(countBeforePartialFail >= 1);
      assert.equal(
        useInboxStore.getState().model.blocking.some((c) => c.id === 'permission:perm_ch_1'),
        true,
      );

      failPermissionsOnly = true;
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks();
      });
      assert.ok(useInboxStore.getState().error !== null, '部分核心接口 503 必须暴露错误提示');
      assert.equal(
        useInboxStore.getState().model.blocking.some((c) => c.id === 'permission:perm_ch_1'),
        true,
        'permissions 503 时不得静默清空上次已知待处理权限',
      );
      failPermissionsOnly = false;
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks();
      });
      assert.equal(useInboxStore.getState().error, null);

      // 2) 会话内 PlanApprovalCard「要求调整」不得覆盖已有草稿；同步双击「批准执行计划」只发 1 次请求
      const adjustBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('要求调整'),
      )!;
      assert.ok(adjustBtn);
      await dom.click(adjustBtn);
      assert.equal(
        useChatStore.getState().draftByChannelId['ch_a1'],
        '已有未发送的计划讨论草稿',
        '会话内点击要求调整绝不能覆盖已有草稿',
      );

      const approveBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('批准执行计划'),
      )!;
      assert.ok(approveBtn);
      await act(async () => {
        approveBtn.dispatchEvent(
          new dom.window.MouseEvent('click', { bubbles: true }) as unknown as Event,
        );
        approveBtn.dispatchEvent(
          new dom.window.MouseEvent('click', { bubbles: true }) as unknown as Event,
        );
        await flushMicrotasks(2);
      });
      assert.equal(approveCalls, 1, '连续双击批准执行计划只应发出 1 次写请求');
      await act(async () => {
        approveGate?.();
        await flushMicrotasks(8);
      });

      // 3) TodoDrawer 聚焦详情切换：perm_orphan 触发 409 禁用后，切换聚焦 perm_ch_1 必须重置失效态
      const fullModel = buildAllSixKindsModel();
      await act(async () => {
        useInboxStore.setState({ model: fullModel });
        useInboxStore.getState().openTodoDrawer('permission:perm_orphan');
        await flushMicrotasks();
      });
      const orphanBtn = dom.container.querySelector(
        '[data-act="perm-allow-once"]',
      ) as HTMLButtonElement;
      await dom.click(orphanBtn);
      assert.equal(orphanBtn.disabled, true);

      await act(async () => {
        useInboxStore.getState().openTodoDrawer('permission:perm_ch_1');
        await flushMicrotasks();
      });
      const validBtn = dom.container.querySelector(
        '[data-act="perm-allow-once"]',
      ) as HTMLButtonElement;
      assert.equal(
        validBtn.disabled,
        false,
        '切换到另一条未过期权限详情时不得继承上一条的失效禁用态',
      );

      // 4) 后台 SteerInline / StopInline 失败可恢复（不抛出未捕获拒绝，保留草稿/确认态，展示告警）+ 恢复后成功
      await act(async () => {
        useInboxStore.getState().openTodoDrawer(null);
        await flushMicrotasks();
      });
      const runRow = dom.container.querySelector('[data-running-id="run:run_stalled_1"]')!;
      await dom.click(runRow.querySelector('[data-act="steer-open"]')!);
      const steerInput = runRow.querySelector('[data-act="steer-input"]') as HTMLInputElement;
      await dom.setInput(steerInput, '失败后应保留的插话');
      await dom.click(runRow.querySelector('[data-act="steer-send"]')!);
      assert.equal(steerCalls, 1);
      assert.ok(
        runRow.querySelector('[data-testid="steer-inline-error"]'),
        '插话失败必须显示行内告警',
      );
      assert.equal(steerInput.value, '失败后应保留的插话', '插话失败必须保留草稿供重试');

      failSteer = false;
      await dom.click(runRow.querySelector('[data-act="steer-send"]')!);
      assert.equal(steerCalls, 2);

      await act(async () => {
        useInboxStore.setState({ model: fullModel });
        await flushMicrotasks();
      });
      const runRow2 = dom.container.querySelector('[data-running-id="run:run_stalled_1"]')!;
      await dom.click(runRow2.querySelector('[data-act="stop-open"]')!);
      await dom.click(runRow2.querySelector('[data-act="stop-confirm"]')!);
      assert.equal(stopCalls, 1);
      assert.ok(
        runRow2.querySelector('[data-testid="stop-inline-error"]'),
        '停止失败必须显示行内告警',
      );

      // 5) 跨工作区点击「查看子任务」自动加载目标 plan 详情，不借用当前会话 ch_a1
      const beforePlanDetailFetches = planDetailFetches;
      const escapeCard = dom.container.querySelector('[data-card-kind="escape"]')!;
      await dom.click(escapeCard.querySelector('[data-act="open-subtask"]')!);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a1');
      assert.equal(useChatStore.getState().subtaskDrawerId, 'st_deliv_1');
      assert.ok(
        planDetailFetches > beforePlanDetailFetches,
        '跨区打开子任务详情必须自动补拉目标 plan 详情',
      );
      assert.ok(usePlanStore.getState().planDetailsById['plan_deliv'] !== undefined);

      // 6) 异步消息到达后恢复原会话 scrollTop
      await act(async () => {
        useChatStore.getState().openSubtaskDrawer(null);
        await flushMicrotasks();
      });
      const streamEl = dom.container.querySelector('#center-stream') as HTMLElement;
      streamEl.scrollTop = 280;
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const delivOption = [...dom.container.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('交付验收 · 补齐跨区缓存清理'),
      )!;
      await dom.click(delivOption);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_b1');

      // 清空 ch_a1 消息模拟返回时消息尚未加载完，返回后再异步塞入消息
      await act(async () => {
        useChatStore.setState((s) => ({
          messagesByChannel: { ...s.messagesByChannel, ch_a1: [] },
        }));
        await flushMicrotasks();
      });
      await dom.click(dom.container.querySelector('#btn-return-origin-session')!);
      // 模拟浏览器在无溢出时将 scrollTop 夹回 0，随后异步消息到达
      (dom.container.querySelector('#center-stream') as HTMLElement).scrollTop = 0;
      await act(async () => {
        useChatStore.setState((s) => ({
          messagesByChannel: {
            ...s.messagesByChannel,
            ch_a1: [
              {
                id: 901,
                channelId: 'ch_a1',
                senderType: 'user',
                senderAgentId: null,
                content: '异步加载返回的历史消息',
                metadata: {},
                createdAt: '2026-12-01T00:02:00.000Z',
              },
            ],
          },
        }));
        await flushMicrotasks();
      });
      assert.equal(
        (dom.container.querySelector('#center-stream') as HTMLElement).scrollTop,
        280,
        '异步消息加载完成后仍应恢复原会话 scrollTop',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('B-02 已处理/过期权限跨抽屉、内联与 503 刷新缓存同步：刷新失败保留其他未决项且已成功项绝不复活，支持跨入口防重与关闭重开', async () => {
    const resolveCalls: Array<{ id: string; decision: string }> = [];
    let permListFail503 = false;
    let holdFirstResolve = false;
    let releaseFirstResolve: ((res: Response) => void) | null = null;

    const basePerm: PermissionRequestRecord = {
      requestId: 'perm_first',
      runId: 'run_p1',
      sessionId: 'sess_p1',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      subtaskId: 'st_await_1',
      agentId: 'ag_worker',
      toolName: 'write_file',
      category: 'edit',
      description: '第一条待审批写入',
      targetPaths: ['tests/auth.test.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:00.000Z',
      resolvedAt: null,
    };
    const permFirst: PermissionRequestRecord = { ...basePerm };
    const permSecond: PermissionRequestRecord = {
      ...basePerm,
      requestId: 'perm_second',
      runId: 'run_p2',
      sessionId: 'sess_p2',
      description: '第二条保留待审批',
      createdAt: '2026-12-01T00:11:30.000Z',
    };
    const permExpired: PermissionRequestRecord = {
      ...basePerm,
      requestId: 'perm_stale',
      runId: 'run_p3',
      sessionId: 'sess_p3',
      description: '已过期权限项',
      createdAt: '2026-12-01T00:12:00.000Z',
    };

    let serverPermissions: PermissionRequestRecord[] = [permFirst, permSecond, permExpired];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        permissions: () => serverPermissions,
        onCustom: async (url, init) => {
          if (url.endsWith('/api/permissions') && (!init?.method || init.method === 'GET')) {
            if (permListFail503) {
              return makeJsonResponse(503, { error: '权限服务暂不可用' });
            }
            return makeJsonResponse(200, { requests: serverPermissions });
          }
          if (url.includes('/api/permissions/') && url.endsWith('/resolve')) {
            const match = /\/api\/permissions\/([^/]+)\/resolve/.exec(url);
            const id = match?.[1] ?? '';
            const body = JSON.parse(String(init?.body ?? '{}')) as { decision: string };
            resolveCalls.push({ id, decision: body.decision });
            if (id === 'perm_stale') {
              return makeJsonResponse(409, { error: 'PERMISSION_ALREADY_RESOLVED' });
            }
            if (id === 'perm_first' && holdFirstResolve) {
              return new Promise<Response>((resolve) => {
                releaseFirstResolve = resolve;
              });
            }
            serverPermissions = serverPermissions.filter((p) => p.requestId !== id);
            return makeJsonResponse(200, { ok: true });
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    useAppStore.setState({ pendingPermissions: [...serverPermissions] });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks();
      });

      // 1) 跨入口并发防重：内联正在提交 perm_first 时打开抽屉，抽屉按钮同步禁用且点击 0 重复请求
      holdFirstResolve = true;
      const inlineFirstBtn = [
        ...dom.container.querySelectorAll('.perm-surface[data-request-id="perm_first"] button'),
      ].find((b) => b.textContent?.includes('仅允许本次')) as HTMLButtonElement;
      assert.ok(inlineFirstBtn);
      await dom.click(inlineFirstBtn);
      assert.equal(resolveCalls.length, 1);

      await act(async () => {
        useInboxStore.getState().openTodoDrawer(null);
        await flushMicrotasks();
      });
      const drawerFirstBtn = dom.container.querySelector(
        '[data-card-id="permission:perm_first"] [data-act="perm-allow-once"]',
      ) as HTMLButtonElement;
      assert.ok(drawerFirstBtn);
      assert.equal(drawerFirstBtn.disabled, true, '内联提交在途时抽屉同 ID 按钮必须同步禁用');
      await dom.click(drawerFirstBtn);
      assert.equal(resolveCalls.length, 1, '跨入口并发点击不得发出第 2 次 POST');

      // 2) perm_first 批准成功，紧随的 GET /api/permissions 返回 503 -> perm_first 绝不复活，perm_second 保留
      permListFail503 = true;
      serverPermissions = serverPermissions.filter((p) => p.requestId !== 'perm_first');
      assert.ok(releaseFirstResolve);
      await act(async () => {
        releaseFirstResolve!(makeJsonResponse(200, { ok: true }));
        await flushMicrotasks(12);
      });
      assert.equal(
        dom.container.querySelector('[data-card-id="permission:perm_first"]'),
        null,
        '503 刷新失败后已成功的 perm_first 绝不可复活',
      );
      assert.ok(
        dom.container.querySelector('[data-card-id="permission:perm_second"]'),
        '503 刷新失败应保留其他未决项 perm_second',
      );
      assert.ok(dom.container.querySelector('[data-testid="todo-error-bar"]'));

      // 3) 409 过期状态在关闭重开抽屉及内联间保持同步不可再点
      const staleDrawerBtn = dom.container.querySelector(
        '[data-card-id="permission:perm_stale"] [data-act="perm-allow-once"]',
      ) as HTMLButtonElement;
      assert.ok(staleDrawerBtn);
      await dom.click(staleDrawerBtn);
      assert.equal(resolveCalls.filter((c) => c.id === 'perm_stale').length, 1);
      assert.equal(staleDrawerBtn.disabled, true);

      // 关闭再重开抽屉 -> perm_stale 仍然保持已失效不可点击
      await act(async () => {
        useInboxStore.getState().closeTodoDrawer();
        await flushMicrotasks();
        useInboxStore.getState().openTodoDrawer(null);
        await flushMicrotasks();
      });
      const reopenedStaleBtn = dom.container.querySelector(
        '[data-card-id="permission:perm_stale"] [data-act="perm-allow-once"]',
      ) as HTMLButtonElement;
      assert.ok(reopenedStaleBtn);
      assert.equal(reopenedStaleBtn.disabled, true, '关闭重开抽屉后已过期请求仍应保持禁用');
      await dom.click(reopenedStaleBtn);
      assert.equal(resolveCalls.filter((c) => c.id === 'perm_stale').length, 1);

      // 内联同 ID 也同步禁用
      const inlineStaleBtn = [
        ...dom.container.querySelectorAll('.perm-surface[data-request-id="perm_stale"] button'),
      ].find((b) => b.textContent?.includes('仅允许本次')) as HTMLButtonElement;
      assert.equal(inlineStaleBtn.disabled, true, '过期状态应从抽屉同步至内联卡');

      // 4) 恢复刷新（200）：错误条消失，perm_first 不复活，剩余未决项正常
      permListFail503 = false;
      serverPermissions = [permSecond];
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks();
      });
      assert.equal(dom.container.querySelector('[data-testid="todo-error-bar"]'), null);
      assert.equal(dom.container.querySelector('[data-card-id="permission:perm_first"]'), null);
      assert.ok(dom.container.querySelector('[data-card-id="permission:perm_second"]'));
    } finally {
      await dom.cleanup();
    }
  });

  it('B-05 后台运行与停滞停止入口按目标会话区分已知零、已知 N、未知（缺失/排队未回执/断线恢复），取消零请求且失败可重试', async () => {
    const abortCalls: string[] = [];
    let failAbort = false;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        permissions: () => [],
        onCustom: async (url) => {
          if (url.includes('/abort')) {
            abortCalls.push(url);
            if (failAbort) {
              return makeJsonResponse(500, { error: '后台停止接口失败' });
            }
            return makeJsonResponse(200, {
              channelId: 'ch_b1',
              abortedRunIds: ['run_stalled_1'],
              clearedQueueCount: 2,
              status: 'aborted',
            });
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    const model = buildAllSixKindsModel();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useInboxStore.setState({ model, drawerOpen: true });
        await flushMicrotasks();
      });
      const runRow = () => dom.container.querySelector('[data-running-id="run:run_stalled_1"]')!;
      const stalledCard = () => dom.container.querySelector('[data-card-kind="stalled"]')!;

      // 1) 未知队列态（ch_b1 缺失 queuedCountByChannel）-> 后台运行和停滞入口均说明可能清空待发队列；取消 0 请求
      await dom.click(runRow().querySelector('[data-act="stop-open"]')!);
      assert.match(runRow().querySelector('.inbox-confirm')?.textContent ?? '', /可能清空待发队列/);
      await dom.click(runRow().querySelector('[data-act="stop-abort"]')!);
      assert.equal(abortCalls.length, 0);

      // 2) 已知 N=2 条排队 -> 明确说明清空 2 条并带确认按钮
      await act(async () => {
        useChatStore.setState({
          queuedCountByChannel: { ch_b1: 2 },
          queuedItemsByChannel: { ch_b1: [] },
        });
        await flushMicrotasks();
      });
      await dom.click(stalledCard().querySelector('[data-act="stop-open"]')!);
      assert.match(
        stalledCard().querySelector('.inbox-confirm')?.textContent ?? '',
        /清空当前会话的 2 条待发排队消息/,
      );
      assert.match(
        stalledCard().querySelector('[data-act="stop-confirm"]')?.textContent ?? '',
        /停止并清空 2 条待发消息/,
      );
      await dom.click(stalledCard().querySelector('[data-act="stop-abort"]')!);
      assert.equal(abortCalls.length, 0);

      // 3) 排队请求尚未回执 -> 转为未知态说明可能清空
      await act(async () => {
        useChatStore.setState({
          queuedCountByChannel: { ch_b1: 0 },
          pendingQueueRequestsByChannelId: { ch_b1: 1 },
        });
        await flushMicrotasks();
      });
      await dom.click(runRow().querySelector('[data-act="stop-open"]')!);
      assert.match(runRow().querySelector('.inbox-confirm')?.textContent ?? '', /排队请求尚未回执/);
      await dom.click(runRow().querySelector('[data-act="stop-abort"]')!);

      // 4) 断线恢复后 -> 转为未知态
      await act(async () => {
        useChatStore.setState({
          pendingQueueRequestsByChannelId: {},
          queuedCountByChannel: { ch_b1: 0 },
          queueUnknownAfterReconnectByChannelId: { ch_b1: true },
        });
        await flushMicrotasks();
      });
      await dom.click(runRow().querySelector('[data-act="stop-open"]')!);
      assert.match(
        runRow().querySelector('.inbox-confirm')?.textContent ?? '',
        /连接恢复后待发队列数量尚未重新同步/,
      );

      // 5) 停止失败显示错误并可重试；重试成功
      failAbort = true;
      await dom.click(runRow().querySelector('[data-act="stop-confirm"]')!);
      assert.equal(abortCalls.length, 1);
      assert.match(
        runRow().querySelector('[data-testid="stop-inline-error"]')?.textContent ?? '',
        /后台停止接口失败/,
      );

      failAbort = false;
      await act(async () => {
        useChatStore.setState({
          queueUnknownAfterReconnectByChannelId: {},
          queuedCountByChannel: { ch_b1: 0 },
        });
        await flushMicrotasks();
      });
      assert.match(
        runRow().querySelector('.inbox-confirm')?.textContent ?? '',
        /当前无待发排队消息/,
      );
      await dom.click(runRow().querySelector('[data-act="stop-confirm"]')!);
      assert.equal(abortCalls.length, 2);
    } finally {
      await dom.cleanup();
    }
  });

  it('B-06 权限卡与批准提示诚实分开陈述实际请求、请求方、信任档位（严格/工作区）、路径检查与任务结束校验，缺请求方不臆造', async () => {
    const strictAgent: RosterAgent = {
      ...agents[0]!,
      id: 'ag_strict',
      displayName: '严格执行者',
      defaultTrustMode: 'strict',
    };
    const smartAgent: RosterAgent = {
      ...agents[0]!,
      id: 'ag_smart',
      displayName: '工作区执行者',
      defaultTrustMode: 'sandbox_smart',
    };

    const permStrict: PermissionRequestRecord = {
      requestId: 'perm_strict',
      runId: 'run_strict',
      sessionId: 'sess_strict',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      subtaskId: 'st_await_1',
      agentId: 'ag_strict',
      toolName: 'write_file',
      category: 'edit',
      description: '修改边界测试文件',
      targetPaths: ['packages/core/tests/parser.test.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:00.000Z',
      resolvedAt: null,
    };
    const permNoRequester: PermissionRequestRecord = {
      ...permStrict,
      requestId: 'perm_no_agent',
      runId: 'run_no_agent',
      sessionId: 'sess_no_agent',
      agentId: null,
      subtaskId: null,
      description: '更新说明文档',
      targetPaths: ['README.md'],
    };

    const planAwaitDetail: PlanDetailResponse = {
      plan: planAwait,
      subtasks: [
        {
          ...subtaskAwait,
          assigneeRosterId: 'ag_strict',
          allowPaths: ['packages/core/src/'],
        },
      ],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        permissions: () => [permStrict, permNoRequester],
        onCustom: async (url) => {
          if (url.endsWith('/api/roster-agents')) {
            return makeJsonResponse(200, { agents: [strictAgent, smartAgent] });
          }
          if (url.endsWith('/api/plans/plan_await/approve')) {
            return makeJsonResponse(200, {
              plan: { ...planAwait, status: 'running' },
              subtasks: [],
            });
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    useAppStore.setState({
      rosterAgents: [strictAgent, smartAgent],
      pendingPermissions: [permStrict, permNoRequester],
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_a: [planAwait], ws_b: [] },
      planDetailsById: { plan_await: planAwaitDetail },
    });
    const derivedModel = deriveInbox({
      now: '2026-12-01T00:05:00.000Z',
      workspaces: [{ id: wsA.id, name: wsA.name, kind: wsA.kind }],
      repoPathByWorkspaceId: { ws_a: wsA.repoPath },
      channels: [chA1],
      plans: [planAwait],
      planDetails: { plan_await: planAwaitDetail },
      reviewByPlanId: {},
      diffFilesByPlanId: {},
      permissions: [permStrict, permNoRequester],
      rosterAgents: [strictAgent, smartAgent],
      activeRuns: [],
      dismissed: [],
    });
    useInboxStore.setState({ model: derivedModel });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // 严格档权限卡：显示实际请求、请求方与严格模式、路径检查与任务结束校验、授权后果，绝无「被拦原因」
      const strictEl = dom.container.querySelector('.perm-surface[data-request-id="perm_strict"]')!;
      assert.equal(strictEl.textContent?.includes('被拦原因'), false);
      assert.match(strictEl.textContent ?? '', /严格执行者 · 严格模式/);
      assert.match(strictEl.textContent ?? '', /路径检查：/);
      assert.match(strictEl.textContent ?? '', /不扩大子任务允许路径/);
      assert.match(strictEl.textContent ?? '', /任务结束后仍会检查改动范围/);

      // 缺请求方且无子任务允许路径：明确标示请求方未提供，不编造路径检查或被拦原因
      const noAgentEl = dom.container.querySelector(
        '.perm-surface[data-request-id="perm_no_agent"]',
      )!;
      assert.equal(noAgentEl.textContent?.includes('被拦原因'), false);
      assert.equal(noAgentEl.textContent?.includes('路径检查'), false);
      assert.match(noAgentEl.textContent ?? '', /未提供（工作区默认：工作区内放行/);

      // 批准计划提示不再承诺「执行中若越界会来问你」
      await act(async () => {
        await useInboxStore.getState().approvePlan('plan_await');
        await flushMicrotasks();
      });
      const notifMsg = useAppStore
        .getState()
        .notifications.map((n) => n.message)
        .join(' ');
      assert.equal(notifMsg.includes('执行中若越界会来问你'), false);
      assert.match(notifMsg, /任务结束后会检查改动是否超出子任务允许路径/);
    } finally {
      await dom.cleanup();
    }
  });

  it('B-07 同会话两条权限点选精准滚动聚焦对应 card.id（支持重复选择、跨区首次加载、已过期兜底与返回）', async () => {
    const scrolledIds: string[] = [];
    const perm1: PermissionRequestRecord = {
      requestId: 'perm_ch_1',
      runId: 'run_p1',
      sessionId: 'sess_p1',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      agentId: 'ag_worker',
      toolName: 'write_file',
      category: 'edit',
      description: '写入第一条目标文件',
      targetPaths: ['tests/a.test.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:00.000Z',
      resolvedAt: null,
    };
    const perm2: PermissionRequestRecord = {
      ...perm1,
      requestId: 'perm_ch_2',
      runId: 'run_p2',
      sessionId: 'sess_p2',
      description: '执行第二条迁移脚本',
      createdAt: '2026-12-01T00:11:30.000Z',
    };
    const crossPerm: PermissionRequestRecord = {
      ...perm1,
      requestId: 'perm_cross_ws',
      workspaceId: 'ws_b',
      channelId: 'ch_b1',
      description: '跨工作区权限请求',
    };
    const expiredCrossPerm: PermissionRequestRecord = {
      ...perm1,
      requestId: 'perm_expired_nav',
      workspaceId: 'ws_b',
      channelId: 'ch_b1',
      description: '已过期跨区权限',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        permissions: () => [perm1, perm2, crossPerm],
      }),
    });

    seedBaseApp(api);
    useAppStore.setState({ pendingPermissions: [perm1, perm2] });
    const navModel = deriveInbox({
      now: '2026-12-01T00:05:00.000Z',
      workspaces: [
        { id: wsA.id, name: wsA.name, kind: wsA.kind },
        { id: wsB.id, name: wsB.name, kind: wsB.kind },
      ],
      channels: [chA1, chB1],
      plans: [],
      planDetails: {},
      reviewByPlanId: {},
      diffFilesByPlanId: {},
      permissions: [perm1, perm2, crossPerm, expiredCrossPerm],
      rosterAgents: agents,
      activeRuns: [],
      dismissed: [],
    });
    useInboxStore.setState({ model: navModel });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useAppStore.setState({ pendingPermissions: [perm1, perm2] });
        useInboxStore.setState({ model: navModel });
        await flushMicrotasks();
      });

      // 给两张权限卡挂 scrollIntoView 探针
      for (const reqId of ['perm_ch_1', 'perm_ch_2']) {
        const cardEl = dom.container.querySelector(
          `.perm-surface[data-request-id="${reqId}"]`,
        ) as HTMLElement;
        assert.ok(cardEl);
        cardEl.scrollIntoView = () => {
          scrolledIds.push(reqId);
        };
      }

      // 1) 从搜索面板点选同会话第一条权限 perm_ch_1 -> 精准滚动、聚焦并标记 data-targeted="true"
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const opt1 = [...globalThis.document.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('写入第一条目标文件'),
      )!;
      assert.ok(opt1);
      await dom.click(opt1);
      const card1 = dom.container.querySelector(
        '.perm-surface[data-request-id="perm_ch_1"]',
      ) as HTMLElement;
      assert.equal(card1.getAttribute('data-targeted'), 'true');
      assert.equal(dom.window.document.activeElement, card1, '焦点应精准落到第一条权限卡');
      assert.equal(scrolledIds.at(-1), 'perm_ch_1');

      // 2) 同会话重复选择第二条 -> 再次精准滚动与聚焦
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const opt2 = [...globalThis.document.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('执行第二条迁移脚本'),
      )!;
      await dom.click(opt2);
      const card2 = dom.container.querySelector(
        '.perm-surface[data-request-id="perm_ch_2"]',
      ) as HTMLElement;
      assert.equal(card2.getAttribute('data-targeted'), 'true');
      assert.equal(dom.window.document.activeElement, card2);
      assert.equal(scrolledIds.at(-1), 'perm_ch_2');

      // 3) 跨区首次加载：点击 ws_b 的 crossPerm（最初不在 pendingPermissions），刷新后定位到该卡并保留回原会话
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const optCross = [...globalThis.document.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('跨工作区权限请求'),
      )!;
      await dom.click(optCross);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_b1');
      const crossCard = dom.container.querySelector(
        '.perm-surface[data-request-id="perm_cross_ws"]',
      ) as HTMLElement;
      assert.ok(crossCard, '跨区首次加载应补拉并渲染目标权限卡');
      assert.equal(crossCard.getAttribute('data-targeted'), 'true');
      assert.ok(dom.container.querySelector('#btn-return-origin-session'));

      // 4) 已过期兜底：点击服务端已不存在的 expiredCrossPerm -> 刷新后自动打开抽屉定位该 ID（失效兜底）
      await dom.click(dom.container.querySelector('#btn-return-origin-session')!);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a1');
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const optExpired = [...globalThis.document.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('已过期跨区权限'),
      )!;
      await dom.click(optExpired);
      assert.equal(
        useInboxStore.getState().drawerOpen,
        true,
        '目标权限已过期消失时应兜底打开待办详情',
      );
      assert.equal(useInboxStore.getState().focusedCardId, 'permission:perm_expired_nav');
    } finally {
      await dom.cleanup();
    }
  });

  it('B-11 后台插话按 abort_resume 真实说明且失败保稿；简报关闭在同一离开周期刷新不复现，下次有效离开可重新生成', async () => {
    let failSteer = true;
    let permCount = 1;
    const p1: PermissionRequestRecord = {
      requestId: 'perm_b11_1',
      runId: 'run_b11_1',
      sessionId: 'sess_b11_1',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      agentId: 'ag_worker',
      toolName: 'write_file',
      category: 'edit',
      description: '写入文件 1',
      targetPaths: ['src/a.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:00.000Z',
      resolvedAt: null,
    };
    const p2: PermissionRequestRecord = {
      ...p1,
      requestId: 'perm_b11_2',
      runId: 'run_b11_2',
      sessionId: 'sess_b11_2',
      description: '写入文件 2',
      createdAt: '2026-12-01T00:12:00.000Z',
    };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2b3',
      fetchImpl: makeCommonApiHandler({
        permissions: () =>
          permCount === 1
            ? [p1]
            : permCount === 2
              ? [p1, p2]
              : [
                  p1,
                  p2,
                  {
                    ...p2,
                    requestId: 'perm_b11_3',
                    description: '第二次离开期间新请求',
                    createdAt: new Date(Date.now() - 5 * 60_000).toISOString(),
                  },
                ],
        onCustom: async (url) => {
          if (url.includes('/steer')) {
            if (failSteer) {
              return makeJsonResponse(500, { error: '插话通道繁忙' });
            }
            return makeJsonResponse(200, {
              channelId: 'ch_b1',
              mode: 'abort_resume',
              runId: 'run_resumed',
            });
          }
          return null;
        },
      }),
    });

    seedBaseApp(api);
    const model = buildAllSixKindsModel();
    const away45m = new Date(Date.now() - 45 * 60_000).toISOString();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useInboxStore.setState({
          model,
          drawerOpen: true,
          awaySince: away45m,
          brief: {
            awayMinutes: 45,
            deliveredCount: 0,
            waitingCount: 1,
            stalledCount: 0,
            lines: [{ kind: 'waiting', text: '1 件事在等你' }],
          },
          awayBannerOpen: true,
        });
        await flushMicrotasks();
      });

      // 1) 后台插话失败保留草稿，再重试收到 abort_resume 如实说明「已中止原回合并续跑」而非「当前回合会收到」
      const runRow = dom.container.querySelector('[data-running-id="run:run_stalled_1"]')!;
      await dom.click(runRow.querySelector('[data-act="steer-open"]')!);
      const steerInput = runRow.querySelector('[data-act="steer-input"]') as HTMLInputElement;
      await dom.setInput(steerInput, '优先修边界');
      await dom.click(runRow.querySelector('[data-act="steer-send"]')!);
      assert.equal(
        (runRow.querySelector('[data-act="steer-input"]') as HTMLInputElement).value,
        '优先修边界',
        '后台插话失败必须保留用户输入草稿',
      );
      assert.ok(runRow.querySelector('[data-testid="steer-inline-error"]'));

      failSteer = false;
      await dom.click(runRow.querySelector('[data-act="steer-send"]')!);
      const latestNotif = useAppStore.getState().notifications.at(-1);
      assert.ok(latestNotif);
      assert.match(latestNotif.title, /已中止原回合并续跑/);
      assert.equal(latestNotif.message.includes('当前回合会收到'), false);

      // 2) 关闭简报后，在同一离开周期新增请求并刷新：Store / 抽屉 / 命令面板均不再复现该简报
      await act(async () => {
        useInboxStore.setState({
          awaySince: away45m,
          brief: {
            awayMinutes: 45,
            deliveredCount: 0,
            waitingCount: 1,
            stalledCount: 0,
            lines: [{ kind: 'waiting', text: '1 件事在等你' }],
          },
          awayBannerOpen: true,
        });
        await flushMicrotasks();
      });
      await dom.click(dom.container.querySelector('[data-act="brief-dismiss"]')!);
      assert.equal(useInboxStore.getState().brief, null);
      assert.equal(useInboxStore.getState().awayBannerOpen, false);

      permCount = 2;
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks();
      });
      assert.equal(
        useInboxStore.getState().brief,
        null,
        '同一次离开周期刷新后绝不得复活已关闭简报',
      );
      assert.equal(dom.container.querySelector('[data-testid="todo-brief"]'), null);

      // 命令面板也不应再出现「返回简报」分组
      await act(async () => {
        useInboxStore.getState().closeTodoDrawer();
        await flushMicrotasks();
      });
      await dom.key(dom.window, 'k', { ctrlKey: true });
      assert.equal(
        (globalThis.document.body.textContent ?? '').includes('返回简报'),
        false,
        '同一次离开关闭简报后命令面板不得复现返回简报',
      );
      await dom.key(dom.window, 'Escape');

      // 3) 下一次新的有效离开（≥30 分钟）且离开期间有新请求：允许重新生成简报
      const oldDateNow = Date.now;
      const baseNow = oldDateNow();
      try {
        await act(async () => {
          useInboxStore.getState().noteHidden();
        });
        Date.now = () => baseNow + 40 * 60_000;
        permCount = 3;
        await act(async () => {
          useInboxStore.getState().noteReturnFromAway();
          await useInboxStore.getState().refresh();
          await flushMicrotasks();
        });
        assert.ok(useInboxStore.getState().brief !== null, '下一次有效离开应重新生成简报');
        assert.equal(useInboxStore.getState().awayBannerOpen, true);
      } finally {
        Date.now = oldDateNow;
      }
    } finally {
      await dom.cleanup();
    }
  });

  it('B-02/B-06/B-07/B-11 边界加固回归：glob/混合路径校验准确、已解决权限不被陈旧刷新在流内复活、过期兜底禁用审批、短离开不生假简报', async () => {
    // 1) B-06: glob allowPaths 与混合路径准确判定
    const { derivePermissionPathCheck } = await import('../shared/lib/inbox-model.js');
    const globInside = derivePermissionPathCheck(
      ['packages/core/src/parser.ts'],
      ['packages/core/src/**'],
      null,
    );
    assert.equal(globInside?.relation, 'inside_allow_paths');
    const globOutsideSibling = derivePermissionPathCheck(
      ['packages/core/src-other/parser.ts'],
      ['packages/core/src/**'],
      null,
    );
    assert.equal(globOutsideSibling?.relation, 'outside_allow_paths');
    const mixed = derivePermissionPathCheck(
      ['packages/core/src/a.ts', 'packages/core/tests/b.ts'],
      ['packages/core/src/**'],
      null,
    );
    assert.equal(mixed?.relation, 'outside_allow_paths');
    assert.match(mixed?.summary ?? '', /packages\/core\/tests\/b\.ts/);

    // 2) B-02: 已批准的权限在后续陈旧 refreshPendingPermissions() 返回旧列表时，中央流绝不复活
    const stalePerm: PermissionRequestRecord = {
      requestId: 'perm_stale_resurrect',
      runId: 'run_sr',
      sessionId: 'sess_sr',
      workspaceId: 'ws_a',
      channelId: 'ch_a1',
      subtaskId: null,
      agentId: 'ag_worker',
      toolName: 'write_file',
      category: 'edit',
      description: 'resurrect guard perm',
      targetPaths: ['src/x.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-01T00:11:00.000Z',
      resolvedAt: null,
    };
    let serverList: PermissionRequestRecord[] = [stalePerm];
    seedBaseApp(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_2b3',
        fetchImpl: makeCommonApiHandler({
          permissions: () => serverList,
          onCustom: async (url) => {
            if (url.endsWith('/resolve')) {
              return makeJsonResponse(200, { ok: true });
            }
            return null;
          },
        }),
      }),
    );
    useAppStore.setState({ pendingPermissions: [stalePerm] });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks(20);
      });
      await act(async () => {
        await useInboxStore.getState().resolvePermission('perm_stale_resurrect', 'allow_once');
        await flushMicrotasks(20);
      });
      assert.equal(
        dom.container.querySelectorAll('.perm-surface[data-request-id="perm_stale_resurrect"]')
          .length,
        0,
      );
      await act(async () => {
        await useAppStore.getState().refreshPendingPermissions();
        await flushMicrotasks(20);
      });
      assert.equal(
        dom.container.querySelectorAll('.perm-surface[data-request-id="perm_stale_resurrect"]')
          .length,
        0,
        '陈旧 refreshPendingPermissions() 绝不得在中央流复活已处理权限卡',
      );

      // 3) B-07: 命令面板点选已在服务端过期的权限 -> 兜底抽屉不得呈现可点击的审批按钮
      const gonePerm: PermissionRequestRecord = {
        ...stalePerm,
        requestId: 'perm_gone_palette',
        description: 'already gone perm',
      };
      serverList = [gonePerm];
      await act(async () => {
        await useInboxStore.getState().refresh();
        await flushMicrotasks(20);
      });
      // 模拟服务端已过期且 app-store 已清掉，但收件箱缓存尚未完成防抖刷新
      serverList = [];
      await act(async () => {
        useAppStore.setState({ pendingPermissions: [] });
        await flushMicrotasks(10);
      });
      await dom.click(dom.container.querySelector('#btn-sidebar-search')!);
      const opt = Array.from(globalThis.document.querySelectorAll('.palette-item')).find((el) =>
        el.textContent?.includes('already gone perm'),
      );
      assert.ok(opt);
      await dom.click(opt);
      await act(async () => {
        await flushMicrotasks(60);
      });
      assert.equal(useInboxStore.getState().drawerOpen, true);
      const allowOnceBtn = globalThis.document.querySelector(
        '[data-act="perm-allow-once"]',
      ) as HTMLButtonElement | null;
      const staleBox = globalThis.document.querySelector('[data-testid="todo-stale-state"]');
      assert.ok(
        staleBox !== null || (allowOnceBtn !== null && allowOnceBtn.disabled),
        '过期权限兜底到待办抽屉时必须显示失效态或禁用审批按钮',
      );

      // 4) B-11: 短离开（5 分钟 < 30 分钟）返回后持续活跃 30 分钟，不得误生 35 分钟假简报
      const realNow = Date.now;
      let fakeNow = Date.parse('2026-12-14T10:00:00.000Z');
      Date.now = () => fakeNow;
      try {
        serverList = [
          {
            ...stalePerm,
            requestId: 'perm_short_away',
            description: 'active work perm',
            createdAt: new Date(fakeNow - 2 * 60_000).toISOString(),
          },
        ];
        useInboxStore.getState().noteHidden();
        fakeNow += 5 * 60_000;
        useInboxStore.getState().noteReturnFromAway();
        await act(async () => {
          await useInboxStore.getState().refresh();
          await flushMicrotasks(20);
        });
        assert.equal(useInboxStore.getState().brief, null);
        fakeNow += 30 * 60_000;
        await act(async () => {
          await useInboxStore.getState().refresh();
          await flushMicrotasks(20);
        });
        assert.equal(
          useInboxStore.getState().brief,
          null,
          '仅离开 5 分钟返回后持续活跃 30 分钟，不得把旧隐藏时间错算成 35 分钟离开简报',
        );
      } finally {
        Date.now = realNow;
      }
    } finally {
      await dom.cleanup();
    }
  });
});
