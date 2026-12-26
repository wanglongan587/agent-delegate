import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  ExecutionPlan,
  PlanDetailResponse,
  PlanDiffResponse,
  ScopedDiffResponse,
  Subtask,
  Workspace,
} from '@agent-delegate/contracts';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { StageHeader } from './client/components/layout/StageHeader.js';
import { ApiClient } from './client/shared/api/api-client.js';
import { adaptPlanDiffToScopedDiff, clearInFlightDiffRequests } from './client/shared/lib/diff-adapter.js';
import {
  getSharedWsClient,
  makeScopedDiffKey,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

const stylesDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'src',
  'client',
  'styles',
);

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { readonly data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  addEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  keyDown(el: Element, key: string): Promise<void>;
  resize(width: number, height: number): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'sessionStorage',
    'localStorage',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'WebSocket',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    WebSocket: StubWebSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async keyDown(el, key) {
      await act(async () => {
        el.dispatchEvent(new globalThis.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async resize(nextWidth, nextHeight) {
      await act(async () => {
        win.happyDOM.setInnerWidth(nextWidth);
        win.happyDOM.setInnerHeight(nextHeight);
        win.dispatchEvent(new win.Event('resize'));
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flushMicrotasks();
      });
      await win.happyDOM.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc !== undefined) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

const NOW = '2026-12-15T01:00:00.000Z';

const WS: Workspace = {
  id: 'ws_t1',
  name: 'very-long-workspace-repo-name',
  kind: 'git',
  repoPath: '/repo/ws_t1',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: NOW,
  updatedAt: NOW,
};

const PLAN_CHANNEL: Channel = {
  id: 'ch_plan',
  workspaceId: WS.id,
  type: 'planner',
  title: '轨道一精细打磨长标题会话名称',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: null,
  activePlanId: 'plan_t1',
  createdAt: NOW,
  updatedAt: NOW,
};

const PLAN: ExecutionPlan = {
  id: 'plan_t1',
  workspaceId: WS.id,
  plannerChannelId: PLAN_CHANNEL.id,
  requirementCardId: null,
  plannerAgentId: 'ag_1',
  title: '轨道一打磨计划',
  summary: '校验审阅口径与作用域标题',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_t1',
  integrationWorktreePath: '/state/wt/int-t1',
  deliverySummary: '已完成',
  verificationNotes: '通过',
  approvedAt: NOW,
  mergedAt: null,
  createdAt: NOW,
  updatedAt: NOW,
};

const SUBTASK_A: Subtask = {
  id: 'st_alpha',
  planId: PLAN.id,
  title: '补齐边界测试',
  prompt: 'add tests',
  dependsOn: [],
  assigneeRosterId: null,
  ephemeralSpec: null,
  allowPaths: ['src/**'],
  verifyCommand: 'pnpm test',
  optional: false,
  status: 'merged',
  baseCommit: '1111111',
  subtaskBranch: 'subtask/st_alpha',
  subtaskWorktreePath: '/state/wt/st_alpha',
  cliSessionId: null,
  sandboxPath: null,
  latestSummary: 'done',
  latestReviewFeedback: null,
  mergedCommit: '2222222',
  createdAt: NOW,
  updatedAt: NOW,
};

const PLAN_DETAIL: PlanDetailResponse = {
  plan: PLAN,
  subtasks: [SUBTASK_A],
  runs: [],
  integrationWorktree: null,
  subtaskWorktrees: [],
};

const TWO_HUNK_PLAN_DIFF: PlanDiffResponse = {
  planId: PLAN.id,
  subtaskId: null,
  baseRef: 'HEAD',
  headRef: 'integration/plan_t1',
  dirtySnapshotCommit: null,
  unifiedDiff: [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,5 @@',
    ' const base = 1;',
    '-const oldOne = 1;',
    '+const newOne = 1;',
    '+const newTwo = 2;',
    '+const newThree = 3;',
    '@@ -20,2 +22,2 @@',
    '-const rejectedOld = 1;',
    '+const rejectedNew = 2;',
  ].join('\n'),
  files: [
    {
      path: 'src/a.ts',
      status: 'modified',
      additions: 4,
      deletions: 2,
      previousPath: null,
    },
  ],
  truncated: false,
};

const TWO_HUNK_SCOPED_DIFF: ScopedDiffResponse = adaptPlanDiffToScopedDiff(
  WS.id,
  'git',
  'all_plan',
  TWO_HUNK_PLAN_DIFF,
  { scopeLabel: '计划总计', targetPath: WS.repoPath, targetBranch: 'main' },
);
const REJECTED_HUNK_KEY = TWO_HUNK_SCOPED_DIFF.files[0]!.hunks[1]!.hunkKey;

function resetAllStores(): void {
  clearInFlightDiffRequests();
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
}

afterEach(() => {
  resetAllStores();
});

describe('Track 1 Polish (F1–F5) regressions', () => {
  it('F1: syncs RightWorkbench tab stat with plan-review decision totals (excluding rejected hunks) and explains basis in tooltips', async () => {
    resetAllStores();
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes(`/api/plans/${PLAN.id}/diff`)) {
            return makeJsonResponse(200, TWO_HUNK_PLAN_DIFF);
          }
          if (url.includes(`/api/plans/${PLAN.id}/readiness`)) {
            return makeJsonResponse(200, {
              conflictCheckSupported: true,
              conflictFiles: [],
              mainAhead: 0,
              checkedAt: NOW,
            });
          }
          if (url.includes(`/api/plans/${PLAN.id}/review-decisions`)) {
            return makeJsonResponse(200, { decisions: { [REJECTED_HUNK_KEY]: 'rejected' } });
          }
          if (url.includes(`/api/plans/${PLAN.id}/comments`)) {
            return makeJsonResponse(200, { comments: [] });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    const planKey = makeScopedDiffKey(WS.id, 'all_plan', PLAN_CHANNEL.id, { planId: PLAN.id });
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      activeDiffScope: 'all_plan',
      diffPaneCollapsed: false,
      scopedDiffsByKey: { [planKey]: TWO_HUNK_SCOPED_DIFF },
      scopedDiffFullByKey: { [planKey]: TWO_HUNK_SCOPED_DIFF },
      scopedDiffStatOnlyByKey: { [planKey]: false },
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [PLAN_CHANNEL] },
      selectedChannelId: PLAN_CHANNEL.id,
    });
    usePlanStore.setState({
      plansByWorkspace: { [WS.id]: [PLAN] },
      planDetailsById: { [PLAN.id]: PLAN_DETAIL },
      selectedPlanId: PLAN.id,
      selectedSubtaskId: null,
    });
    useReviewStore.setState({
      planId: PLAN.id,
      workspaceId: WS.id,
      channelId: PLAN_CHANNEL.id,
      diff: TWO_HUNK_SCOPED_DIFF,
      decisions: { [REJECTED_HUNK_KEY]: 'rejected' },
      readinessKnown: true,
      readiness: {
        conflictCheckSupported: true,
        conflictFiles: [],
        mainAhead: 0,
        checkedAt: NOW,
      },
    });
    useWorkbenchStore.getState().openAllChangesTab(PLAN_CHANNEL.id);

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(RightWorkbench));
      const tabBtn = dom.container.querySelector('.wb-tab-btn') as HTMLButtonElement | null;
      assert.ok(tabBtn, 'all_changes tab button must render');
      // After rejecting hunk-1 (+1/-1), effective review totals are +3 -1 (raw +4 -2).
      assert.equal(
        tabBtn.textContent?.trim(),
        '计划变更 (+3 -1)',
        `Tab label must follow decision-adjusted totals (+3 -1), got: ${tabBtn.textContent}`,
      );
      const tabTitle = tabBtn.getAttribute('title') ?? '';
      assert.match(tabTitle, /已排除 1 处拒绝/, `Tab tooltip must note rejected exclusion: ${tabTitle}`);
      assert.match(tabTitle, /\+4 -2/, `Tab tooltip must preserve raw totals (+4 -2): ${tabTitle}`);

      const totalsEl = dom.container.querySelector('#review-totals') as HTMLElement | null;
      assert.ok(totalsEl);
      assert.equal(totalsEl.getAttribute('data-totals-basis'), 'review-excluding-rejected');
      const totalsTitle = totalsEl.getAttribute('title') ?? '';
      assert.match(totalsTitle, /已排除 1 处拒绝/);
      assert.match(totalsTitle, /\+4 -2/);
    } finally {
      await dom.cleanup();
    }
  });

  it('F2: hides fake (+0 -0) on subtask diff error and aligns FileExplorerSidebar overview row label with active scope', async () => {
    resetAllStores();
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes(`/api/subtasks/${SUBTASK_A.id}/diff`)) {
            return makeJsonResponse(200, { bad: true });
          }
          if (url.includes('/files/tree')) {
            return makeJsonResponse(200, { entries: [] });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      activeDiffScope: 'all_plan',
      diffPaneCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [PLAN_CHANNEL] },
      selectedChannelId: PLAN_CHANNEL.id,
    });
    usePlanStore.setState({
      plansByWorkspace: { [WS.id]: [PLAN] },
      planDetailsById: { [PLAN.id]: PLAN_DETAIL },
      selectedPlanId: PLAN.id,
      selectedSubtaskId: SUBTASK_A.id,
    });
    useWorkbenchStore.setState({ explorerOpen: true });
    useWorkbenchStore.getState().openAllChangesTab(PLAN_CHANNEL.id);

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(12);

      const tabBtn = dom.container.querySelector('.wb-tab-btn') as HTMLButtonElement | null;
      assert.ok(tabBtn);
      const tabText = tabBtn.textContent?.trim() ?? '';
      assert.equal(
        tabText.includes('(+0 -0)'),
        false,
        `Subtask diff error must not fabricate (+0 -0) in tab label, got: ${tabText}`,
      );
      assert.match(tabText, /子任务变更.*加载异常/);

      const explorerOverview = dom.container.querySelector('.fe-overview-row') as HTMLButtonElement | null;
      assert.ok(explorerOverview, 'FileExplorerSidebar overview row must render when explorerOpen=true');
      assert.match(
        explorerOverview.textContent ?? '',
        /子任务变更/,
        `FileExplorerSidebar overview row must reflect subtask scope rather than hardcoded 所有更改, got: ${explorerOverview.textContent}`,
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('F3: unifies v6 toast positioning in presence-shell.css (desktop top-center, mobile bottom-center) without stale bottom-right override in components.css', () => {
    const componentsCss = readFileSync(path.join(stylesDir, 'components.css'), 'utf8');
    const shellCss = readFileSync(path.join(stylesDir, 'presence-shell.css'), 'utf8');
    const match = /\.toast-stack\s*\{([\s\S]*?)\}/m.exec(componentsCss);
    assert.ok(match, '.toast-stack rule must exist in components.css');
    const baseBody = match[1] ?? '';
    assert.equal(/right\s*:\s*16px/i.test(baseBody), false, 'components.css must not carry stale bottom-right positioning');
    assert.equal(/bottom\s*:\s*64px/i.test(baseBody), false, 'components.css must not carry stale bottom-right offset');
    assert.match(shellCss, /\.toast-stack\.v6-toasts[\s\S]*left:\s*50%;[\s\S]*top:\s*calc\(var\(--v6-toast-top-offset,\s*64px\)\s*\+\s*8px\);/);
    assert.match(shellCss, /@media\s*\(max-width:\s*767px\)[\s\S]*\.toast-stack\.v6-toasts[\s\S]*bottom:\s*calc\(var\(--v6-toast-bottom-offset,\s*0px\)\s*\+\s*10px\);/);
  });

  it('F4: allows breadcrumb repo prefix to truncate cleanly with title tooltip so 1024px header title and stat pill stay separated', async () => {
    const workbenchCss = readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8');
    const repoBlock = /\.stage-header__repo,\s*\.center-header-repo\s*\{([\s\S]*?)\}/m.exec(
      workbenchCss,
    );
    assert.ok(repoBlock, '.center-header-repo rule must exist in workbench.css');
    const repoBody = repoBlock[1] ?? '';
    assert.equal(
      /flex-shrink\s*:\s*0\s*;/.test(repoBody),
      false,
      '.center-header-repo must allow shrinking so it does not crush <h1> at 1024px',
    );
    assert.match(repoBody, /text-overflow\s*:\s*ellipsis\s*;/);
    assert.match(repoBody, /overflow\s*:\s*hidden\s*;/);
    assert.match(repoBody, /max-width\s*:/);

    resetAllStores();
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async () => makeJsonResponse(200, {}),
      }),
    );
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      activeView: 'workspaces',
      diffPaneCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [PLAN_CHANNEL] },
      selectedChannelId: PLAN_CHANNEL.id,
    });

    const dom = await createDomCtx(1024, 768);
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(StageHeader)),
      );
      const centerRepo = dom.container.querySelector('.center-header-repo') as HTMLElement | null;
      assert.ok(centerRepo);
      assert.match(
        centerRepo.getAttribute('title') ?? '',
        new RegExp(WS.name),
        '.center-header-repo must expose full repo/branch text via title attribute',
      );
      const stageRepo = dom.container.querySelector('.stage-header__repo') as HTMLElement | null;
      assert.ok(stageRepo);
      assert.match(
        stageRepo.getAttribute('title') ?? '',
        new RegExp(WS.name),
        '.stage-header__repo must expose full repo/branch text via title attribute',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('F5: clamps manual drag / End key / resize width on #pane-resizer at 1024px to prevent horizontal overflow', async () => {
    const workbenchCss = readFileSync(path.join(stylesDir, 'workbench.css'), 'utf8');
    assert.match(
      workbenchCss,
      /max-width\s*:\s*min\(680px,\s*calc\(100%\s*-\s*345px\)\)/,
      'workbench.css must cap .right-workbench max-width at <=1319px to calc(100% - 345px)',
    );

    resetAllStores();
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok',
        fetchImpl: async () => makeJsonResponse(200, {}),
      }),
    );
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      sidebarCollapsed: false,
      diffPaneCollapsed: false,
      diffPaneWidth: 460,
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [PLAN_CHANNEL] },
      selectedChannelId: PLAN_CHANNEL.id,
    });
    useWorkbenchStore.getState().openAllChangesTab(PLAN_CHANNEL.id);

    const dom = await createDomCtx(1024, 768);
    try {
      await dom.render(createElement(RightWorkbench));
      const resizer = dom.container.querySelector('#pane-resizer') as HTMLElement | null;
      const pane = dom.container.querySelector('#diff-pane') as HTMLElement | null;
      assert.ok(resizer && pane);

      // Press End (request maximum width) at 1024px with sidebar expanded (232 + 340 + 5 = 577 -> max 447px)
      await dom.keyDown(resizer, 'End');
      assert.equal(
        pane.style.width,
        '447px',
        `At 1024px with expanded sidebar, End key must clamp inline width to 447px (not 680px), got: ${pane.style.width}`,
      );
      assert.equal(resizer.getAttribute('aria-valuemax'), '447');
      assert.equal(resizer.getAttribute('aria-valuenow'), '447');

      // Collapse sidebar at 1024px -> available space expands to 1024 - 340 - 5 = 679px
      await act(async () => {
        useAppStore.setState({ sidebarCollapsed: true });
        await flushMicrotasks();
      });
      await dom.keyDown(resizer, 'End');
      assert.equal(pane.style.width, '679px');
      assert.equal(resizer.getAttribute('aria-valuemax'), '679');

      // Expand sidebar again and resize 1440 -> 1024 after setting 680px -> must re-clamp to 447px
      await dom.resize(1440, 900);
      await act(async () => {
        useAppStore.setState({ sidebarCollapsed: false });
        await flushMicrotasks();
      });
      await dom.keyDown(resizer, 'End');
      assert.equal(pane.style.width, '680px');

      await dom.resize(1024, 768);
      assert.equal(
        pane.style.width,
        '447px',
        `Shrinking viewport from 1440px to 1024px must re-clamp custom width to 447px, got: ${pane.style.width}`,
      );
    } finally {
      await dom.cleanup();
    }
  });
});
