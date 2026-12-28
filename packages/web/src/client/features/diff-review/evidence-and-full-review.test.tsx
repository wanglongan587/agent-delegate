import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  PlanDiffResponse,
  RequirementCard,
  RosterAgent,
  ScopedDiffResponse,
  Subtask,
  SubtaskRun,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { DiffFileBlock } from './index.js';
import { RightWorkbench } from '../../app/RightWorkbench.js';
import { EvidenceArtifactsTab, EvidenceTerminalTab } from '../file-workbench/index.js';
import { FileExplorerSidebar } from '../file-workbench/index.js';
import { QuickFilePickerPopover } from '../file-workbench/index.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { disambiguateFileTabLabels, formatScopeTabTitle } from '../../shared/lib/diff-adapter.js';
import {
  MAX_HIGHLIGHT_TOTAL_LINES,
  detectLanguageFromPathOrHint,
  tokenizeCodeBlock,
} from '../../shared/lib/syntax-highlight.js';
import { getVocab } from '../../shared/lib/vocab.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useReviewStore } from './model.js';
import { useRoomCardsStore } from '../rfc-room/model.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly OPEN = 1;
  readyState = 3;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  addEventListener(): void {}
  send(): void {}
  close(): void {}
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  key(target: { dispatchEvent(ev: unknown): boolean }, key: string): Promise<void>;
  resize(width: number): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
  let currentWidth = width;
  const mqlListeners = new Set<(ev: MediaQueryListEvent) => void>();

  Object.defineProperty(win, 'innerWidth', {
    configurable: true,
    get: () => currentWidth,
  });

  (win as unknown as { matchMedia: (query: string) => MediaQueryList }).matchMedia = (
    query: string,
  ) => {
    const isMax1279 = query.includes('1279px');
    const isMax1023 = query.includes('1023px');
    const mql = {
      media: query,
      get matches(): boolean {
        if (isMax1279) return currentWidth <= 1279;
        if (isMax1023) return currentWidth <= 1023;
        return false;
      },
      onchange: null,
      addEventListener: (_t: string, cb: (ev: MediaQueryListEvent) => void) => {
        mqlListeners.add(cb);
      },
      removeEventListener: (_t: string, cb: (ev: MediaQueryListEvent) => void) => {
        mqlListeners.delete(cb);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    };
    return mql as unknown as MediaQueryList;
  };

  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLSelectElement',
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
    'WebSocket',
  ] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }
  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as { PointerEvent?: unknown }).PointerEvent ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    WebSocket: StubWebSocket,
  };
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);

  return {
    window: win,
    container: container as unknown as HTMLElement,
    async render(el) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks(10);
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks(10);
      });
    },
    async setInputValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el as unknown, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks(10);
      });
    },
    async setSelectValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el as unknown, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks(10);
      });
    },
    async key(target, key) {
      await act(async () => {
        target.dispatchEvent(
          new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
        await flushMicrotasks(8);
      });
    },
    async resize(nextWidth) {
      await act(async () => {
        currentWidth = nextWidth;
        for (const cb of mqlListeners) {
          cb({
            matches: nextWidth <= 1279,
            media: '(max-width: 1279px)',
          } as MediaQueryListEvent);
        }
        win.dispatchEvent(new win.Event('resize'));
        await flushMicrotasks(8);
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(4);
      });
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d === undefined) {
          Reflect.deleteProperty(globalThis, key);
        } else {
          Object.defineProperty(globalThis, key, d);
        }
      }
    },
  };
}

function resetAllStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useRoomCardsStore.getState().reset();
  useWorkbenchStore.getState().reset();
}

afterEach(() => {
  resetAllStores();
});

const wsB5: Workspace = {
  id: 'ws_b5',
  name: 'agent-delegate',
  kind: 'git',
  repoPath: '/repo/ad',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const chPlanB5: Channel = {
  id: 'ch_plan_b5',
  workspaceId: 'ws_b5',
  type: 'planner',
  title: '主规划室',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: null,
  activePlanId: 'plan_b5',
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const chWtB5: Channel = {
  id: 'ch_wt_b5',
  workspaceId: 'ws_b5',
  type: 'planner',
  title: '独立分支通道',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: null,
  activePlanId: null,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const agentFe: RosterAgent = {
  id: 'ag_fe',
  displayName: '前端执行者',
  avatar: null,
  monogram: 'FE',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Frontend',
  adapterId: 'codex',
  model: 'gpt-5',
  reasoningEffort: null,
  personaPrompt: 'FE',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: false,
  enabled: true,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const planB5: ExecutionPlan = {
  id: 'plan_b5',
  workspaceId: 'ws_b5',
  plannerChannelId: 'ch_plan_b5',
  requirementCardId: 'card_b5_plan',
  plannerAgentId: 'ag_fe',
  title: 'Evidence Bench B5',
  summary: 'Plan summary',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_b5',
  integrationWorktreePath: '/wt/int/plan_b5',
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-19T00:01:00.000Z',
  mergedAt: null,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:02:00.000Z',
};

const sub1: Subtask = {
  id: 'st_b5_1',
  planId: 'plan_b5',
  title: '实现大纲定位',
  prompt: 'Add sticky outline',
  dependsOn: [],
  assigneeRosterId: 'ag_fe',
  ephemeralSpec: null,
  allowPaths: ['src/outline.ts'],
  verifyCommand: 'pnpm --filter @agent-delegate/web test',
  optional: false,
  status: 'merged',
  baseCommit: '1111111',
  subtaskBranch: 'subtask/st_b5_1',
  subtaskWorktreePath: '/wt/st_b5_1',
  cliSessionId: null,
  sandboxPath: null,
  latestSummary: 'done',
  latestReviewFeedback: null,
  mergedCommit: '2222222',
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:01:00.000Z',
};

const sub2: Subtask = {
  ...sub1,
  id: 'st_b5_2',
  title: '补齐端到端校验',
  dependsOn: ['st_b5_1'],
  allowPaths: ['src/check.ts'],
  verifyCommand: 'pnpm run lint:b5',
  status: 'pending',
  mergedCommit: null,
};

const run1: SubtaskRun = {
  id: 'run_b5_1',
  subtaskId: 'st_b5_1',
  processRunId: null,
  attemptNumber: 1,
  adapterId: 'codex',
  cliSessionId: null,
  status: 'completed',
  summary: 'passed',
  verifyExitCode: 0,
  verifyOutputTail: 'ok 15/15 B5 checks',
  outOfScopePaths: [],
  reviewerFeedback: null,
  failureReason: null,
  errorMessage: null,
  startedAt: '2026-12-19T00:00:10.000Z',
  finishedAt: '2026-12-19T00:00:25.000Z',
};

const detailB5: PlanDetailResponse = {
  plan: planB5,
  subtasks: [sub1, sub2],
  runs: [run1],
  integrationWorktree: null,
  subtaskWorktrees: [],
};

const planDiffB5: PlanDiffResponse = {
  planId: 'plan_b5',
  subtaskId: null,
  baseRef: 'HEAD',
  headRef: 'integration/plan_b5',
  dirtySnapshotCommit: null,
  files: [
    { path: 'src/outline.ts', status: 'modified', additions: 2, deletions: 0, previousPath: null },
    { path: 'src/notes.md', status: 'modified', additions: 1, deletions: 0, previousPath: null },
  ],
  unifiedDiff: [
    'diff --git a/src/outline.ts b/src/outline.ts',
    '--- a/src/outline.ts',
    '+++ b/src/outline.ts',
    '@@ -1,1 +1,3 @@',
    ' export const a = 1;',
    '+export const b = 2;',
    '+export const c = 3;',
    'diff --git a/src/notes.md b/src/notes.md',
    '--- a/src/notes.md',
    '+++ b/src/notes.md',
    '@@ -1,1 +1,2 @@',
    ' # Notes',
    '+Added line',
  ].join('\n'),
  truncated: false,
};

describe('Wave B5 · Evidence Panel & Full-Width Review', () => {
  it('D2-A Plan/Terminal/Artifacts tabs show real sourced state, honest uncollected output, and strict room/planner isolation', async () => {
    const bashMsg: Message = {
      id: 11,
      channelId: 'ch_plan_b5',
      senderType: 'agent',
      senderAgentId: 'ag_fe',
      content: 'Checked tests',
      metadata: {
        timeline: [
          {
            kind: 'tool_call',
            toolCallId: 'tc_bash_1',
            toolName: 'bash',
            category: 'bash',
            summary: 'git status --short',
            command: 'git status --short',
            outputPreview: '',
            isError: false,
          },
        ],
      },
      createdAt: '2026-12-19T00:01:00.000Z',
    };

    const dom = await createDomCtx();
    try {
      // 1. Terminal tab: real run + unexecuted subtask verifyCommand + bash tool call (no fake exit 0 for bash tool call)
      await dom.render(
        createElement(EvidenceTerminalTab, { detail: detailB5, messages: [bashMsg] }),
      );
      const termText = dom.container.textContent ?? '';
      assert.match(termText, /pnpm --filter @agent-delegate\/web test/);
      assert.match(termText, /exit 0/);
      assert.match(termText, /ok 15\/15 B5 checks/);
      assert.match(termText, /pnpm run lint:b5/);
      assert.match(termText, /尚未执行/);
      assert.match(termText, /git status --short/);
      assert.match(termText, /未采集到命令输出/);
      const termChips = Array.from(dom.container.querySelectorAll('.v6-term .chip')).map((c) =>
        c.textContent?.trim(),
      );
      assert.equal(
        termChips.filter((c) => c === 'exit 0').length,
        1,
        'Must only show numeric exit 0 for real SubtaskRun with verifyExitCode=0, never fabricate for bash tool call',
      );

      // 2. Artifacts tab isolation: foreign channel card must never appear in room or planner
      const foreignCard: RequirementCard = {
        id: 'card_foreign',
        workspaceId: 'ws_b5',
        sourceGroupRoomId: 'ch_other_room',
        targetPlannerChannelId: 'ch_other_plan',
        sourceMessageIds: [1],
        title: '泄露的跨频道需求卡',
        backgroundGoal: 'Should NOT appear',
        agreedDecisions: [],
        excludedScope: [],
        unresolved: [],
        relatedCodePaths: [],
        status: 'confirmed',
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      };
      const ownRoomCard: RequirementCard = {
        ...foreignCard,
        id: 'card_room_own',
        sourceGroupRoomId: 'ch_room_b5',
        targetPlannerChannelId: null,
        title: '本圆桌真实需求卡',
        backgroundGoal: 'Room own goal',
      };

      // Loading state
      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: true,
          workspaceId: 'ws_b5',
          channelId: 'ch_room_b5',
          cards: [],
          cardsLoading: true,
          cardsError: null,
          plan: null,
          detail: undefined,
        }),
      );
      assert.match(dom.container.textContent ?? '', /加载中/);

      // Error state + retry callback
      let retried = 0;
      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: true,
          workspaceId: 'ws_b5',
          channelId: 'ch_room_b5',
          cards: [],
          cardsLoading: false,
          cardsError: '读取失败 503',
          onRetryLoadCards: () => {
            retried += 1;
          },
          plan: null,
          detail: undefined,
        }),
      );
      assert.match(dom.container.textContent ?? '', /读取失败 503/);
      await dom.click(dom.container.querySelector('[role="alert"] button')!);
      assert.equal(retried, 1);

      // Isolated cards: only ownRoomCard appears, foreignCard filtered out
      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: true,
          workspaceId: 'ws_b5',
          channelId: 'ch_room_b5',
          cards: [foreignCard, ownRoomCard],
          plan: null,
          detail: undefined,
        }),
      );
      assert.match(dom.container.textContent ?? '', /本圆桌真实需求卡/);
      assert.equal((dom.container.textContent ?? '').includes('泄露的跨频道需求卡'), false);
      assert.match(dom.container.textContent ?? '', /已敲定决策：本轮未能从对话中确定/);
      assert.match(dom.container.textContent ?? '', /排除范围：本轮未能从对话中确定/);

      // Structured agreedDecisions & excludedScope render in both room and planner modes,
      // and planner mode prefers the card matching plan.requirementCardId over the last card.
      const boundCard: RequirementCard = {
        ...foreignCard,
        id: 'card_b5_plan',
        sourceGroupRoomId: 'ch_room_b5',
        targetPlannerChannelId: 'ch_plan_b5',
        title: '计划绑定的需求卡',
        backgroundGoal: 'Keep parser deterministic',
        agreedDecisions: ['统一在 parser 入口归一化'],
        excludedScope: ['不修改 CLI 输出协议'],
      };
      const newerUnboundCard: RequirementCard = {
        ...boundCard,
        id: 'card_b5_newer',
        title: '同频道较新的需求卡',
        agreedDecisions: ['较新卡片决策'],
        excludedScope: ['较新卡片排除项'],
      };

      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: true,
          workspaceId: 'ws_b5',
          channelId: 'ch_room_b5',
          cards: [boundCard],
          plan: null,
          detail: undefined,
        }),
      );
      assert.match(dom.container.textContent ?? '', /已敲定决策：统一在 parser 入口归一化/);
      assert.match(dom.container.textContent ?? '', /排除范围：不修改 CLI 输出协议/);

      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: false,
          workspaceId: 'ws_b5',
          channelId: 'ch_plan_b5',
          cards: [boundCard, newerUnboundCard],
          plan: planB5,
          detail: undefined,
        }),
      );
      assert.match(dom.container.textContent ?? '', /计划绑定的需求卡/);
      assert.equal((dom.container.textContent ?? '').includes('同频道较新的需求卡'), false);
      assert.match(dom.container.textContent ?? '', /已敲定决策：统一在 parser 入口归一化/);
      assert.match(dom.container.textContent ?? '', /排除范围：不修改 CLI 输出协议/);

      // Empty fields stay honest in planner mode too
      const emptyPlannerCard: RequirementCard = {
        ...boundCard,
        agreedDecisions: [],
        excludedScope: [],
      };
      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: false,
          workspaceId: 'ws_b5',
          channelId: 'ch_plan_b5',
          cards: [emptyPlannerCard],
          plan: planB5,
          detail: undefined,
        }),
      );
      assert.match(dom.container.textContent ?? '', /已敲定决策：本轮未能从对话中确定/);
      assert.match(dom.container.textContent ?? '', /排除范围：本轮未能从对话中确定/);
    } finally {
      await dom.cleanup();
    }
  });

  it('EvidencePlanTab 3-layer DAG opens SubtaskDetailDrawer and jumps to subtask diff without duplicating diff viewer', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b5',
      fetchImpl: async (url) => {
        if (url.includes('/api/plans/plan_b5/diff')) return makeJsonResponse(200, planDiffB5);
        if (url.includes('/api/subtasks/st_b5_1/diff')) {
          return makeJsonResponse(200, {
            ...planDiffB5,
            subtaskId: 'st_b5_1',
            files: [planDiffB5.files[0]!],
          });
        }
        if (url.includes('/api/plans/plan_b5/review')) {
          return makeJsonResponse(200, {
            planId: 'plan_b5',
            decisions: [],
            bulkAccepted: false,
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: [],
              conflictCheckSupported: true,
              checkedAt: '2026-12-19T00:00:00.000Z',
            },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [wsB5],
      selectedWorkspaceId: 'ws_b5',
      rosterAgents: [agentFe],
      diffPaneCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_b5: [chPlanB5] },
      selectedChannelId: 'ch_plan_b5',
      messagesByChannel: { ch_plan_b5: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_b5: [planB5] },
      selectedPlanId: 'plan_b5',
      planDetailsById: { plan_b5: detailB5 },
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_plan_b5');

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      await dom.click(dom.container.querySelector('[data-ev-tab="plan"]')!);

      const dag = dom.container.querySelector('.v6-dag');
      assert.ok(dag, '3-layer DAG must render');
      assert.match(dag.textContent ?? '', /依赖 实现大纲定位/);
      assert.equal(
        dag.querySelector('.diff-code-table'),
        null,
        'Plan tab must NOT duplicate a diff viewer',
      );

      // Click DAG node -> opens SubtaskDetailDrawer
      await dom.click(dag.querySelector('.v6-dag-node')!);
      assert.equal(useChatStore.getState().subtaskDrawerId, 'st_b5_1');

      // Click 看变更 -> filters subtask diff and switches to changes tab
      const viewDiffBtn = Array.from(dag.querySelectorAll('.v6-dag-node-actions button')).find(
        (b) => b.textContent?.trim() === '看变更',
      )!;
      await dom.click(viewDiffBtn);
      await flushMicrotasks(12);
      assert.equal(usePlanStore.getState().selectedSubtaskId, 'st_b5_1');
      assert.equal(
        dom.container.querySelector('[data-ev-tab="changes"]')?.getAttribute('aria-selected'),
        'true',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('FileExplorerSidebar deduplicates zero counts, distinguishes empty-filter vs zero-diff, pins plan-touched files alongside full tree, and restores focus on clear', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_fe',
      fetchImpl: async (url) => {
        if (url.includes('/files/tree')) {
          return makeJsonResponse(200, {
            effectiveRoot: '/repo/ad',
            workspaceKind: 'git',
            dirPath: '',
            entries: [
              {
                name: 'README.md',
                relativePath: 'README.md',
                kind: 'file',
                sizeBytes: 10,
                gitStatus: null,
                isIgnored: false,
              },
            ],
          });
        }
        if (url.includes('/files/search')) {
          return makeJsonResponse(500, { message: 'search backend failed' });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const changed: DiffFileEntry[] = [
      {
        filePath: 'src/outline.ts',
        status: 'modified',
        oldPath: null,
        additions: 2,
        deletions: 0,
        isBinary: false,
        tooLarge: false,
        skippedReason: null,
        hunks: [],
        fileDecision: null,
      },
    ];

    const dom = await createDomCtx();
    try {
      // 1. Zero changes: zero duplicate `0` count blocks
      await dom.render(
        createElement(FileExplorerSidebar, {
          workspaceId: 'ws_b5',
          workspaceKind: 'git',
          channelId: 'ch_wt_b5',
          changedFiles: [],
          activeTabId: 'all_changes',
          activeFilePath: null,
          externalSessionFiles: [],
          onOpenAllChanges: () => {},
          onSelectChangedFile: () => {},
          onSelectWorkspaceFile: () => {},
        }),
      );
      assert.equal(dom.container.querySelectorAll('.fe-count-badge').length, 0);
      assert.match(dom.container.textContent ?? '', /这里会列出本轮改动过的文件；现在没有改动。/);

      // 2. Active plan: pinned 本计划触碰的文件 + full 所有文件 tree kept intact + filter empty vs zero diff + focus restore
      await dom.render(
        createElement(FileExplorerSidebar, {
          workspaceId: 'ws_b5',
          workspaceKind: 'git',
          channelId: 'ch_plan_b5',
          hasActivePlan: true,
          changedFiles: changed,
          planTouchedFiles: changed,
          activeTabId: 'all_changes',
          activeFilePath: null,
          externalSessionFiles: [],
          onOpenAllChanges: () => {},
          onSelectChangedFile: () => {},
          onSelectWorkspaceFile: () => {},
        }),
      );
      assert.ok(dom.container.querySelector('[data-fe-section="plan-touched"]'));
      assert.ok(dom.container.querySelector('[data-fe-section="all"]'));
      assert.match(
        dom.container.querySelector('[data-fe-section="all"]')?.textContent ?? '',
        /README\.md/,
      );

      const filterInput = dom.container.querySelector('.fe-filter-input') as HTMLInputElement;
      await dom.setInputValue(filterInput, 'no-such-file');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 200));
        await flushMicrotasks(8);
      });
      assert.match(dom.container.textContent ?? '', /没有匹配「no-such-file」的计划文件/);
      // Search error rendered honestly instead of fake empty
      assert.match(dom.container.textContent ?? '', /search backend failed/);

      const clearBtn = Array.from(
        dom.container.querySelectorAll('.fe-empty-row--filter button'),
      ).find((b) => b.textContent?.trim() === '清空筛选')!;
      await dom.click(clearBtn);
      assert.equal(dom.window.document.activeElement, filterInput);
      assert.equal(filterInput.value, '');
    } finally {
      await dom.cleanup();
    }
  });

  it('scopes openFileTab by (workspaceId, channelId, subtaskId, runId, cleanPath) and disambiguates same-path tabs', () => {
    const wb = useWorkbenchStore.getState();
    const id1 = wb.openFileTab({
      workspaceId: 'ws_b5',
      channelId: 'ch_plan_b5',
      subtaskId: 'st_1',
      runId: 'run_1',
      path: 'src/index.ts',
      intent: 'diff',
      source: 'chat',
    });
    const id2 = wb.openFileTab({
      workspaceId: 'ws_b5',
      channelId: 'ch_plan_b5',
      subtaskId: 'st_2',
      runId: 'run_2',
      path: 'src/index.ts',
      intent: 'diff',
      source: 'chat',
    });
    assert.notEqual(id1, id2);
    const tabs = useWorkbenchStore.getState().getChannelState('ch_plan_b5').tabs;
    assert.equal(tabs.length, 2);
    const labels = disambiguateFileTabLabels(tabs);
    assert.notEqual(labels.get(id1), labels.get(id2));
  });

  it('handles full-width outline jump, read-only scope exit notice, comment failure draft preservation, role:XX scope, undoDiff toast, and <=1279px explorer overlay', async () => {
    let failComment = true;
    const postedMessages: string[] = [];
    const requestedDiffScopes: string[] = [];
    const undoPayloads: Array<Record<string, unknown>> = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_full',
      fetchImpl: async (url, init) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        if (url.includes('/api/plans/plan_b5/diff')) return makeJsonResponse(200, planDiffB5);
        if (url.includes('/api/plans/plan_b5/review')) {
          return makeJsonResponse(200, {
            planId: 'plan_b5',
            decisions: [],
            bulkAccepted: false,
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: [],
              conflictCheckSupported: true,
              checkedAt: '2026-12-19T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/plans/plan_b5')) return makeJsonResponse(200, detailB5);
        if (url.includes('/api/channels/ch_plan_b5/messages') && init?.method === 'POST') {
          if (failComment) {
            return makeJsonResponse(503, { message: 'daemon busy' });
          }
          postedMessages.push(String(body.content));
          return makeJsonResponse(201, { message: { id: 200, content: body.content } });
        }
        if (url.includes('/api/workspaces/ws_b5/diff/revert')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_b5',
            mark: {
              id: 'mk_1',
              workspaceId: 'ws_b5',
              diffScope: body.diffScope,
              filePath: body.filePath,
              hunkKey: body.hunkKey,
              decision: 'reverted',
              undoPayloadJson: '{}',
              updatedAt: '2026-12-19T00:02:00.000Z',
            },
            revertedPaths: [body.filePath],
            diff: {
              workspaceId: 'ws_b5',
              workspaceKind: 'git',
              scope: body.diffScope,
              scopeLabel: body.diffScope,
              totalAdditions: 0,
              totalDeletions: 0,
              files: [],
              generatedAt: '2026-12-19T00:02:00.000Z',
              availableRoleCodes: ['FE'],
              truncated: false,
            },
          });
        }
        if (url.includes('/api/workspaces/ws_b5/diff/undo')) {
          undoPayloads.push(body as Record<string, unknown>);
          return makeJsonResponse(200, {
            workspaceId: 'ws_b5',
            clearedMarkId: 'mk_1',
            restoredPaths: [body.filePath],
            diff: {
              workspaceId: 'ws_b5',
              workspaceKind: 'git',
              scope: body.diffScope,
              scopeLabel: body.diffScope,
              totalAdditions: 1,
              totalDeletions: 0,
              files: [
                {
                  filePath: 'src/fe.ts',
                  status: 'modified',
                  oldPath: null,
                  additions: 1,
                  deletions: 0,
                  isBinary: false,
                  tooLarge: false,
                  skippedReason: null,
                  diskSha256: 'sha_fe',
                  hunks: [],
                  fileDecision: null,
                },
              ],
              generatedAt: '2026-12-19T00:02:01.000Z',
              availableRoleCodes: ['FE'],
              truncated: false,
            },
          });
        }
        if (url.includes('/api/workspaces/ws_b5/diff')) {
          const parsed = new URL(url);
          const scope = parsed.searchParams.get('scope') ?? 'working_tree';
          requestedDiffScopes.push(scope);
          return makeJsonResponse(200, {
            workspaceId: 'ws_b5',
            workspaceKind: 'git',
            scope,
            scopeLabel: scope,
            totalAdditions: 1,
            totalDeletions: 0,
            files: [
              {
                filePath: 'src/fe.ts',
                status: 'modified',
                oldPath: null,
                additions: 1,
                deletions: 0,
                isBinary: false,
                tooLarge: false,
                skippedReason: null,
                diskSha256: 'sha_fe',
                hunks: [
                  {
                    hunkKey: 'hk_fe_1',
                    oldStart: 1,
                    oldLines: 1,
                    newStart: 1,
                    newLines: 2,
                    header: '@@ -1,1 +1,2 @@',
                    decision: null,
                    lines: [
                      { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'const x = 1;' },
                    ],
                  },
                ],
                fileDecision: null,
              },
            ],
            generatedAt: '2026-12-19T00:02:00.000Z',
            availableRoleCodes: ['FE'],
            truncated: false,
          } satisfies ScopedDiffResponse);
        }
        if (url.includes('/files/content')) {
          const p = new URL(url).searchParams.get('path') ?? 'src/notes.md';
          return makeJsonResponse(200, {
            kind: 'file',
            relativePath: p,
            displayPath: p,
            resolvedPath: `/repo/ad/${p}`,
            isExternal: false,
            exists: true,
            isDeleted: false,
            isBinary: false,
            mimeType: 'text/markdown',
            sizeBytes: 12,
            truncated: false,
            content: '# Notes\nAdded line\n',
            diskSha256: 'sha_md',
            gitStatus: 'modified',
          });
        }
        if (url.includes('/files/tree')) {
          return makeJsonResponse(200, {
            effectiveRoot: '/repo/ad',
            workspaceKind: 'git',
            dirPath: '',
            entries: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [wsB5],
      selectedWorkspaceId: 'ws_b5',
      rosterAgents: [agentFe],
      diffPaneCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_b5: [chPlanB5, chWtB5] },
      selectedChannelId: 'ch_plan_b5',
      messagesByChannel: { ch_plan_b5: [], ch_wt_b5: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_b5: [planB5] },
      selectedPlanId: 'plan_b5',
      planDetailsById: { plan_b5: detailB5 },
    });

    const dom = await createDomCtx(1200, 900);
    try {
      await act(async () => {
        await useReviewStore
          .getState()
          .openReview('plan_b5', 'ws_b5', 'ch_plan_b5', { maximize: true });
      });
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(12);

      // 1. Sticky outline jump updates focused file
      const outlineBtns = dom.container.querySelectorAll(
        '.v6-ev-outline button[data-act="jump-file"]',
      );
      assert.equal(outlineBtns.length, 2);
      await dom.click(outlineBtns[1]!);
      assert.equal(useAppStore.getState().focusedDiffFilePath, 'src/notes.md');

      // 2. Comment failure preserves draft & shows alert; retry succeeds & clears draft
      const commentInput = dom.container.querySelector(
        '.diff-file-block[data-diff-path="src/outline.ts"] .review-comment-input',
      ) as HTMLInputElement;
      await dom.setInputValue(commentInput, '请保留草稿直到成功');
      const commentBtn = Array.from(
        dom.container.querySelectorAll(
          '.diff-file-block[data-diff-path="src/outline.ts"] .review-comment button',
        ),
      ).find((b) => b.textContent?.trim() === '评论')!;
      await dom.click(commentBtn);
      await flushMicrotasks(10);
      assert.equal(commentInput.value, '请保留草稿直到成功', 'Failed comment must preserve draft');
      assert.ok(dom.container.querySelector('.review-comment [role="alert"]'));

      failComment = false;
      await dom.click(commentBtn);
      await flushMicrotasks(10);
      assert.equal(commentInput.value, '');
      assert.equal(postedMessages.length, 1);

      // 3. Switch scope away from all_plan -> exits hunk write mode cleanly with notice + return CTA
      const scopeSel = dom.container.querySelector('#wb-scope-select') as HTMLSelectElement;
      assert.ok(
        dom.container
          .querySelector('label[for="wb-scope-select"]')
          ?.textContent?.includes('作用域'),
      );
      await dom.setSelectValue(scopeSel, 'working_tree');
      await flushMicrotasks(10);
      assert.equal(dom.container.querySelector('#btn-review-merge'), null);
      assert.match(
        dom.container.querySelector('.wb-scope-readonly-bar')?.textContent ?? '',
        /已退出计划 hunk 审阅写态/,
      );

      // 4. Role scope role:FE is preserved & requested from backend
      assert.ok(Array.from(scopeSel.options).some((o) => o.value === 'role:FE'));
      await dom.setSelectValue(scopeSel, 'role:FE');
      await flushMicrotasks(10);
      assert.ok(requestedDiffScopes.includes('role:FE'));
      assert.equal(useAppStore.getState().activeDiffScope, 'role:FE');

      // 5. Switch to non-plan worktree channel -> revert emits toast with 撤销还原 -> click triggers undoDiff
      await act(async () => {
        useReviewStore.getState().closeReview();
        useChatStore.setState({ selectedChannelId: 'ch_wt_b5' });
        useAppStore.getState().setActiveDiffScope('working_tree');
        useWorkbenchStore.getState().openAllChangesTab('ch_wt_b5');
        await flushMicrotasks(12);
      });
      const revertBtn = Array.from(
        dom.container.querySelectorAll('.diff-file-block[data-diff-path="src/fe.ts"] button'),
      ).find((b) => b.textContent?.trim() === '还原')!;
      await dom.click(revertBtn);
      const confirmRevertBtn = globalThis.document.querySelector(
        'button[data-act="confirm-revert"]',
      )!;
      await dom.click(confirmRevertBtn);
      await flushMicrotasks(10);
      const undoToastBtn = dom.container.querySelector(
        '[data-act="toast-undo-revert"]',
      ) as HTMLButtonElement | null;
      assert.ok(undoToastBtn, 'Revert must render 撤销还原 action in toast');
      await dom.click(undoToastBtn);
      await flushMicrotasks(10);
      assert.equal(undoPayloads.length, 1);
      assert.equal(undoPayloads[0]?.['filePath'], 'src/fe.ts');

      // 6. <= 1279px explorer overlay backdrop + Escape closes explorer and restores focus
      const toggleExplorer = dom.container.querySelector(
        '#btn-wb-toggle-explorer',
      ) as HTMLButtonElement;
      await dom.click(toggleExplorer);
      assert.ok(
        dom.container.querySelector('.fe-overlay-backdrop'),
        '1024-1279px explorer must render backdrop',
      );
      const explorerEl = dom.container.querySelector('#file-explorer-sidebar')!;
      await dom.key(explorerEl, 'Escape');
      assert.equal(useWorkbenchStore.getState().explorerOpen, false);
      assert.equal(dom.window.document.activeElement, toggleExplorer);

      // 7. SingleFileViewerPane Markdown diff toolbar keeps <= 3 controls & unifies --diffpane-w
      await act(async () => {
        useWorkbenchStore.getState().openFileTab({
          workspaceId: 'ws_b5',
          channelId: 'ch_wt_b5',
          path: 'src/notes.md',
          intent: 'diff',
          source: 'chat',
        });
      });
      await flushMicrotasks(10);
      const controls = dom.container.querySelector('.wb-file-controls');
      assert.ok(
        controls && controls.children.length <= 3,
        `Expected <=3 controls, got ${controls?.children.length}`,
      );
      const resizer = dom.container.querySelector('#pane-resizer')!;
      await dom.key(resizer, 'ArrowLeft');
      const paneEl = dom.container.querySelector('#diff-pane') as HTMLElement;
      assert.ok(paneEl.style.getPropertyValue('--diffpane-w').endsWith('px'));
      assert.equal(paneEl.style.getPropertyValue('--diff-pane-w'), '');
    } finally {
      await dom.cleanup();
    }
  });

  it('fixes syntax-highlight java/c/cpp mapping, multi-line block comments/templates, and total-line threshold', () => {
    assert.equal(detectLanguageFromPathOrHint('Main.java'), 'java');
    assert.equal(detectLanguageFromPathOrHint('driver.c'), 'c');
    assert.equal(detectLanguageFromPathOrHint('engine.hpp'), 'cpp');

    const blockLines = [
      '/* block comment line 1',
      ' * block comment line 2',
      ' */',
      'const s = `tpl1',
      'tpl2`;',
    ];
    const tokenized = tokenizeCodeBlock(blockLines, 'demo.ts');
    assert.equal(tokenized.length, blockLines.length);
    tokenized.forEach((toks, i) => {
      assert.equal(toks.map((t) => t.text).join(''), blockLines[i]);
    });
    assert.ok(
      tokenized[1]!.some((t) => t.kind === 'cmt'),
      'line 2 of block comment must highlight as cmt',
    );
    assert.ok(
      tokenized[4]!.some((t) => t.kind === 'str'),
      'line 2 of template string must highlight as str',
    );

    // Exceeding MAX_HIGHLIGHT_TOTAL_LINES across total lines degrades cleanly to plain
    const overLimit = Array.from({ length: MAX_HIGHLIGHT_TOTAL_LINES + 1 }, () => 'const x = 1;');
    const degraded = tokenizeCodeBlock(overLimit, 'demo.ts');
    assert.deepEqual(degraded[0], [{ kind: 'plain', text: 'const x = 1;' }]);
  });

  it('forbids comment submission when channelId === null and validates role scope formatting + B5 CSS invariants', async () => {
    useReviewStore.setState({
      open: true,
      planId: 'plan_b5',
      workspaceId: 'ws_b5',
      channelId: null,
    });
    await assert.rejects(
      () => useReviewStore.getState().addComment('src/a.ts', 'hello'),
      /未绑定频道/,
    );
    assert.equal(
      formatScopeTabTitle({ scope: 'role:FE', totalAdditions: 3, totalDeletions: 1 }).label,
      '角色 FE 变更 (+3 -1)',
    );

    // QuickFilePickerPopover restores focus on clear & surfaces search error honestly
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_qp',
        fetchImpl: async () => makeJsonResponse(503, { message: 'search unavailable' }),
      }),
    );
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(QuickFilePickerPopover, {
          workspaceId: 'ws_b5',
          channelId: 'ch_wt_b5',
          workspaceKind: 'git',
          onSelectFile: () => {},
        }),
      );
      const qInput = dom.container.querySelector('.quick-open-input') as HTMLInputElement;
      await dom.setInputValue(qInput, 'foo');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 160));
        await flushMicrotasks(8);
      });
      assert.match(dom.container.textContent ?? '', /search unavailable/);
      const clearBtn = dom.container.querySelector('button[aria-label="清空搜索"]')!;
      await dom.click(clearBtn);
      assert.equal(dom.window.document.activeElement, qInput);
    } finally {
      await dom.cleanup();
    }

    // DiffFileBlock disables syntax highlighting when totalDiffLines exceeds MAX_HIGHLIGHT_TOTAL_LINES
    const dom2 = await createDomCtx();
    try {
      const multiHunkEntry: DiffFileEntry = {
        filePath: 'src/big.ts',
        status: 'modified',
        oldPath: null,
        additions: 1,
        deletions: 0,
        isBinary: false,
        tooLarge: false,
        skippedReason: null,
        hunks: [
          {
            hunkKey: 'hk_big_1',
            oldStart: 1,
            oldLines: 1,
            newStart: 1,
            newLines: 1,
            header: '@@ -1,1 +1,1 @@',
            decision: null,
            lines: [
              { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'export const big = 1;' },
            ],
          },
        ],
        fileDecision: null,
      };
      await dom2.render(
        createElement(DiffFileBlock, {
          entry: multiHunkEntry,
          vocab: getVocab(wsB5),
          viewMode: 'unified',
          isFocused: false,
          pendingKey: null,
          totalDiffLines: MAX_HIGHLIGHT_TOTAL_LINES + 10,
          onRevertFile: () => {},
          onUndoFile: () => {},
        }),
      );
      assert.equal(dom2.container.querySelectorAll('.tok-kw').length, 0);
    } finally {
      await dom2.cleanup();
    }
  });
});
