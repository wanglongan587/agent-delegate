import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  ExecutionPlan,
  PermissionDecision,
  PlanDetailResponse,
  RosterAgent,
  Subtask,
  Workspace,
} from '@agent-delegate/contracts';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { TokenGate } from './client/components/auth/TokenGate.js';
import { FirstRunView } from './client/components/firstrun/FirstRunView.js';
import { InboxEmptyState } from './client/components/inbox/InboxQueueList.js';
import { InboxView } from './client/components/inbox/InboxView.js';
import { TodoDrawer } from './client/components/inbox/TodoDrawer.js';
import { WorkspaceImportDialog } from './client/components/layout/WorkspaceImportDialog.js';
import { UnsavedChangesDialog } from './client/components/modals/UnsavedChangesDialog.js';
import { ReviewDialogs } from './client/components/review/ReviewDialogs.js';
import { PlanDeliveryCard } from './client/components/stream/PlanDeliveryCard.js';
import { SubtaskDetailDrawer } from './client/components/stream/SubtaskDetailDrawer.js';
import { RosterView } from './client/components/settings/RosterView.js';
import { SettingsView } from './client/components/views/SettingsView.js';
import { MarkdownView } from './client/shared/ui/MarkdownView.js';
import { FileWorkbenchViewer } from './client/components/workbench/FileWorkbenchViewer.js';
import { ApiClient } from './client/shared/api/api-client.js';
import { buildPaletteItems } from './client/shared/lib/palette-model.js';
import { getScrollBehavior } from './client/shared/lib/motion.js';
import { getVocab } from './client/shared/lib/vocab.js';
import { createAppStore, getSharedApiClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useInboxStore } from './client/stores/inbox-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import type { InboxModel, PermissionInboxCard } from './client/lib/inbox-model.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testDir = dirname(fileURLToPath(import.meta.url));
const stylesDir = existsSync(resolve(testDir, '../src/client/styles'))
  ? resolve(testDir, '../src/client/styles')
  : resolve(testDir, 'client/styles');

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface DomCtx {
  readonly win: Window;
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(target: Element): Promise<void>;
  setInput(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  key(target: EventTarget, key: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLDialogElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'MutationObserver',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'localStorage',
    'sessionStorage',
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    let value: unknown;
    if (key === 'ResizeObserver') {
      value = StubResizeObserver;
    } else if (key === 'requestAnimationFrame') {
      value = (cb: (t: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0);
    } else if (key === 'cancelAnimationFrame') {
      value = (id: ReturnType<typeof setTimeout>) => {
        globalThis.clearTimeout(id);
      };
    } else {
      value = (win as unknown as Record<string, unknown>)[key];
    }
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  }
  const prevMatchMedia = Object.getOwnPropertyDescriptor(win, 'matchMedia');
  Object.defineProperty(win, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      onchange: null,
      dispatchEvent: () => false,
    }),
  });

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  const root: Root = createRoot(container as unknown as Element);

  return {
    win,
    container: container as unknown as HTMLElement,
    async render(el) {
      await act(async () => {
        root.render(el);
        await flush();
      });
    },
    async click(target) {
      await act(async () => {
        (target as unknown as HTMLElement).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flush();
      });
    },
    async setInput(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      await act(async () => {
        if (setter) setter.call(el, value);
        else el.value = value;
        el.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flush();
      });
    },
    async key(target, key) {
      await act(async () => {
        target.dispatchEvent(
          new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flush();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flush();
      });
      if (prevMatchMedia) {
        Object.defineProperty(win, 'matchMedia', prevMatchMedia);
      }
      win.happyDOM.close();
      for (const [key, desc] of saved.entries()) {
        if (desc === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    },
  };
}

function makeWorkspace(id = 'ws_fix'): Workspace {
  return {
    id,
    name: 'Repo Fix',
    repoPath: 'D:\\repo-fix',
    kind: 'git',
    defaultBranch: 'main',
    currentBranch: 'main',
    gitHeadState: 'branch',
    gitHeadSha: 'abc1234',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: '/state/ws.md',
    linkedRepoDocPaths: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeChannel(id = 'ch_fix', workspaceId = 'ws_fix'): Channel {
  return {
    id,
    workspaceId,
    type: 'planner',
    title: 'Fix Channel',
    pinned: false,
    isolationMode: 'worktree',
    plannerAgentId: 'ag_1',
    defaultRoleId: 'ag_1',
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    activePlanId: 'plan_fix',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeAgent(id = 'ag_1', name = '规划师'): RosterAgent {
  return {
    id,
    displayName: name,
    avatar: null,
    monogram: 'MP',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: 'Responsible planner',
    specialtySummary: 'Plan',
    canDelegate: true,
    defaultTrustMode: 'sandbox_smart',
    defaultStance: 'neutral',
    domain: 'engineering',
    skillIds: [],
    mcpRefs: [],
    memoPath: '/state/ag.md',
    enabled: true,
    isBuiltinPreset: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makePermissionCard(id: string, command: string, createdAt = '2026-01-01T00:00:00.000Z'): PermissionInboxCard {
  return {
    id: `permission:${id}`,
    kind: 'permission',
    requestId: id,
    blocking: true,
    workspaceId: 'ws_fix',
    channelId: 'ch_fix',
    threadTitle: 'Fix Channel',
    agentLabel: '规划师',
    createdAt,
    toolName: 'bash',
    categoryLabel: '命令执行',
    what: `执行 ${command}`,
    command,
    targetPaths: ['src/a.ts'],
    allowPaths: ['src/a.ts'],
    impact: '执行命令',
    trustModeLabel: '工作区内放行',
    blockedReason: '需要用户审批',
    planId: null,
    planTitle: null,
    planStatusWord: null,
    subtaskId: null,
  };
}

function makeSubtask(id = 'st_fix'): Subtask {
  return {
    id,
    planId: 'plan_fix',
    title: '修复子任务',
    prompt: 'Fix issue',
    status: 'failed',
    assigneeRosterId: 'ag_1',
    ephemeralSpec: null,
    dependsOn: [],
    optional: false,
    baseCommit: 'abc1234',
    cliSessionId: null,
    sandboxPath: null,
    mergedCommit: null,
    allowPaths: ['src/a.ts'],
    verifyCommand: 'npm test',
    subtaskBranch: 'sub/fix',
    subtaskWorktreePath: 'D:\\wt\\sub',
    latestSummary: 'verify failed',
    latestReviewFeedback: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makePlan(status: ExecutionPlan['status'] = 'ready_to_merge'): ExecutionPlan {
  return {
    id: 'plan_fix',
    workspaceId: 'ws_fix',
    plannerChannelId: 'ch_fix',
    requirementCardId: null,
    plannerAgentId: 'ag_1',
    title: 'Parity Plan',
    summary: 'summary',
    status,
    targetBranch: 'main',
    baseRef: 'HEAD',
    integrationBranch: 'ad/int-fix',
    integrationWorktreePath: 'D:\\wt\\int',
    deliverySummary: 'done',
    verificationNotes: null,
    baselineMode: 'clean_head',
    dirtySnapshotCommit: null,
    approvedAt: '2026-01-01T00:00:00.000Z',
    mergedAt: null,
    prUrl: null,
    prNumber: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makePlanDetail(status: ExecutionPlan['status'] = 'ready_to_merge'): PlanDetailResponse {
  return {
    plan: makePlan(status),
    subtasks: [makeSubtask()],
    runs: [
      {
        id: 'run_1',
        subtaskId: 'st_fix',
        processRunId: null,
        attemptNumber: 1,
        adapterId: 'claude-code',
        cliSessionId: null,
        status: 'failed',
        summary: 'verify failed',
        verifyExitCode: 1,
        verifyOutputTail: 'FAIL src/a.test.ts',
        outOfScopePaths: [],
        reviewerFeedback: null,
        failureReason: null,
        errorMessage: null,
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:01:00.000Z',
      },
    ],
    integrationWorktree: null,
    subtaskWorktrees: [],
  };
}

function makeModel(blocking: readonly PermissionInboxCard[]): InboxModel {
  return {
    cards: blocking,
    blocking,
    later: [],
    running: [],
    presenceByChannelId: {},
    attentionCount: blocking.length,
  };
}

function resetStores(): void {
  useInboxStore.getState().reset();
  useReviewStore.getState().reset();
  useAppStore.setState({
    authStatus: 'authenticated',
    authError: null,
    workspaces: [makeWorkspace()],
    selectedWorkspaceId: 'ws_fix',
    rosterAgents: [makeAgent()],
    activeView: 'inbox',
    settingsSection: 'engines',
    unsavedDraftSource: null,
    pendingGuardAction: null,
    workspaceImportOpen: false,
    driversModels: null,
    doctorReport: null,
    skills: [],
    scannedSkills: [],
  });
  useChatStore.setState({
    channelsByWorkspace: { ws_fix: [makeChannel()] },
    selectedChannelId: 'ch_fix',
    subtaskDrawerId: null,
    subtaskDrawerFocusIntent: 'default',
    subtaskDrawerFocusNonce: 0,
  });
  usePlanStore.setState({
    plansByWorkspace: { ws_fix: [makePlan()] },
    planDetailsById: { plan_fix: makePlanDetail() },
    subtaskLogsById: {},
  });
}

describe('v6 Parity Fixes (11 defects + focus blindspots)', () => {
  it('Item 1: toast styles are owned by presence-shell.css with prototype top-center / mobile bottom-center and r-xl surface', () => {
    const components = readFileSync(join(stylesDir, 'components.css'), 'utf8');
    const overlays = readFileSync(join(stylesDir, 'fix-overlays.css'), 'utf8');
    const shell = readFileSync(join(stylesDir, 'presence-shell.css'), 'utf8');

    assert.equal(/right:\s*16px/.test(components), false);
    assert.equal(/right:\s*16px/.test(overlays), false);
    assert.equal(/bottom:\s*64px/.test(overlays), false);
    assert.equal(/border-radius:\s*var\(--r-sm\)/.test(overlays.slice(overlays.indexOf('.toast-stack'))), false);
    assert.match(shell, /\.toast-stack\.v6-toasts[\s\S]*left:\s*50%;[\s\S]*top:\s*calc\(var\(--v6-toast-top-offset,\s*64px\)\s*\+\s*8px\);/);
    assert.match(shell, /\.toast\.v6-toast[\s\S]*border-radius:\s*var\(--r-xl\);[\s\S]*background:\s*var\(--bg-surface\);/);
    assert.match(shell, /@media\s*\(max-width:\s*767px\)[\s\S]*\.toast-stack\.v6-toasts[\s\S]*bottom:\s*calc\(var\(--v6-toast-bottom-offset,\s*0px\)\s*\+\s*10px\);/);
  });

  it('Item 2: InboxEmptyState & InboxView show initial loading instead of fake empty state', async () => {
    resetStores();
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(InboxEmptyState, {
          group: 'now',
          resolvedHistoryCount: 0,
          initialLoading: true,
          onSelectGroup: () => {},
          onNewThread: () => {},
        }),
      );
      assert.equal(dom.container.querySelector('[data-empty-state]')?.getAttribute('data-empty-state'), 'loading');
      assert.match(dom.container.textContent ?? '', /正在扫描待处理事项/);
      assert.equal((dom.container.textContent ?? '').includes('需要你的事都处理完了'), false);

      useInboxStore.setState({ loading: true, lastRefreshedAt: null, error: null, activeRunsCoverage: null });
      await dom.render(createElement(InboxView));
      assert.equal(dom.container.querySelector('[data-empty-state]')?.getAttribute('data-empty-state'), 'loading');
      assert.equal(dom.container.querySelector('[data-desk-group="now"] .desk-group-count')?.textContent?.trim(), '…');
      assert.equal((dom.container.textContent ?? '').includes('需要你的事都处理完了'), false);
    } finally {
      await dom.cleanup();
    }
  });

  it('Item 3: TodoDrawer "本会话允许…" opens shared InboxConfirmDialog, cancel has no side effects and restores focus', async () => {
    resetStores();
    const resolved: PermissionDecision[] = [];
    const origResolve = useInboxStore.getState().resolvePermission;
    const card = makePermissionCard('req_todo_1', 'rm -rf /tmp/demo');
    useInboxStore.setState({
      drawerOpen: true,
      lastRefreshedAt: '2026-01-01T00:00:00.000Z',
      model: makeModel([card]),
      resolvePermission: async (_reqId, decision) => {
        resolved.push(decision);
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(TodoDrawer));
      const trigger = dom.container.querySelector<HTMLButtonElement>('[data-act="perm-allow-session"]')!;
      assert.match(trigger.textContent ?? '', /本会话允许…/);
      trigger.focus();
      await dom.click(trigger);

      assert.equal(resolved.length, 0, '点击本会话允许不得绕过确认直接授权');
      const dialog = dom.container.querySelector('dialog.desk-confirm-dialog');
      assert.ok(dialog && dialog.hasAttribute('open'), '应复用 InboxConfirmDialog');

      const cancelBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消')!;
      await dom.click(cancelBtn);
      assert.equal(resolved.length, 0, '取消确认不得有任何副作用');
      assert.equal(
        (dom.win.document.activeElement as unknown) === trigger,
        true,
        `取消后焦点必须返回触发按钮，实际为 ${dom.win.document.activeElement?.getAttribute('data-act') ?? dom.win.document.activeElement?.tagName}`,
      );

      await dom.click(trigger);
      const acceptBtn = dom.container.querySelector<HTMLButtonElement>('[data-act="desk-confirm-accept"]')!;
      await dom.click(acceptBtn);
      assert.deepEqual(resolved, ['allow_session']);
    } finally {
      await dom.cleanup();
      useInboxStore.setState({ resolvePermission: origResolve });
    }
  });

  it('Item 4: review load failure blocks drop delivery confirmation and preserves error + retry', async () => {
    resetStores();
    const prevClient = getSharedApiClient();
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 't',
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('/api/plans/plan_fix/review')) {
            return new Response(
              JSON.stringify({ error: { message: 'GET /api/plans/plan_fix/review 503' } }),
              { status: 503, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url.includes('/api/plans/plan_fix/diff')) {
            return new Response(
              JSON.stringify({
                planId: 'plan_fix',
                subtaskId: null,
                baseRef: 'HEAD',
                headRef: 'ad/int-fix',
                dirtySnapshotCommit: null,
                files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, previousPath: null }],
                unifiedDiff: [
                  'diff --git a/src/a.ts b/src/a.ts',
                  '--- a/src/a.ts',
                  '+++ b/src/a.ts',
                  '@@ -1 +1 @@',
                  '-old',
                  '+new',
                ].join('\n'),
                truncated: false,
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          if (url.includes('/api/plans/plan_fix')) {
            return new Response(JSON.stringify(makePlanDetail()), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(JSON.stringify({}), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as typeof fetch,
      }),
    );
    const conflictReadiness = {
      conflictCheckSupported: true,
      conflictFiles: ['src/a.ts'],
      mainAhead: 1,
      checkedAt: '2026-01-01T00:00:00.000Z',
    };
    useReviewStore.setState({
      planId: 'plan_fix',
      workspaceId: 'ws_fix',
      channelId: 'ch_fix',
      loadStatus: 'error',
      loading: false,
      error: 'GET /api/plans/plan_fix/review 503',
      readiness: conflictReadiness,
    });
    const opened = useReviewStore.getState().openDropDialog();
    assert.equal(opened, false);
    assert.equal(useReviewStore.getState().dropDialogOpen, false);
    assert.equal(useReviewStore.getState().error, 'GET /api/plans/plan_fix/review 503');

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(PlanDeliveryCard, {
            plan: makePlan(),
            detail: makePlanDetail(),
            workspaceId: 'ws_fix',
            channelId: 'ch_fix',
            onOpenReview: () => {},
            onOpenSubtaskDrawer: () => {},
          }),
          createElement(ReviewDialogs),
        ),
      );
      await act(async () => {
        await flush(20);
      });
      assert.equal(dom.container.querySelector('#drop-delivery-dialog'), null);
      assert.match(dom.container.querySelector('[data-testid="delivery-review-error"]')?.textContent ?? '', /503/);
      // Simulate prior readiness snapshot while review load remains in error state
      await act(async () => {
        useReviewStore.setState({ readiness: conflictReadiness });
        await flush(10);
      });
      const dropBtn = dom.container.querySelector<HTMLButtonElement>('[data-act="delivery-drop"]')!;
      assert.equal(dropBtn.disabled, true);
    } finally {
      setSharedApiClient(prevClient);
      await dom.cleanup();
    }
  });

  it('Item 5: Settings keyboard tab switch blocked by unsaved guard keeps focus & aria-selected on original tab until confirmed', async () => {
    resetStores();
    useAppStore.setState({ activeView: 'settings', settingsSection: 'roster' });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement('div', null, createElement(SettingsView), createElement(UnsavedChangesDialog)));
      const nameInput = dom.container.querySelector<HTMLInputElement>('#roster-name-input')!;
      await dom.setInput(nameInput, 'Dirty Agent Name');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'roster');
      const rosterTab = dom.container.querySelector<HTMLButtonElement>('#settings-tab-roster')!;
      const generalTab = dom.container.querySelector<HTMLButtonElement>('#settings-tab-general')!;
      rosterTab.focus();
      await dom.key(rosterTab, 'ArrowRight');

      assert.equal(useAppStore.getState().pendingGuardAction !== null, true);
      const stayBtn = dom.container.querySelector<HTMLButtonElement>('#btn-unsaved-stay')!;
      await dom.click(stayBtn);
      assert.equal(useAppStore.getState().settingsSection, 'roster');
      assert.equal(rosterTab.getAttribute('aria-selected'), 'true');
      assert.equal(dom.win.document.activeElement, rosterTab);

      await dom.key(rosterTab, 'ArrowRight');
      const discardBtn = dom.container.querySelector<HTMLButtonElement>('#btn-unsaved-discard')!;
      await dom.click(discardBtn);
      assert.equal(useAppStore.getState().settingsSection, 'general');
      assert.equal(generalTab.getAttribute('aria-selected'), 'true');
      assert.equal(dom.win.document.activeElement, generalTab);
    } finally {
      await dom.cleanup();
    }
  });

  it('Item 6: WorkspaceImportDialog splits creation and content load so retry never calls create twice', async () => {
    resetStores();
    let createCalls = 0;
    let channelLoadCalls = 0;
    const origImport = useAppStore.getState().importWorkspace;
    const origLoadCh = useChatStore.getState().loadWorkspaceChannels;
    const origLoadPl = usePlanStore.getState().loadWorkspacePlans;
    const origSelectCh = useChatStore.getState().selectChannel;
    useAppStore.setState({
      workspaceImportOpen: true,
      importWorkspace: async () => {
        createCalls += 1;
        return makeWorkspace('ws_new');
      },
    });
    useChatStore.setState({
      loadWorkspaceChannels: async () => {
        channelLoadCalls += 1;
        if (channelLoadCalls === 1) throw new Error('channels network reset');
        return [];
      },
      selectChannel: async () => {},
    });
    usePlanStore.setState({ loadWorkspacePlans: async () => [] });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(WorkspaceImportDialog));
      const pathInput = dom.container.querySelector<HTMLInputElement>('#input-import-path')!;
      await dom.setInput(pathInput, 'D:\\new-repo');
      const submitBtn = dom.container.querySelector<HTMLButtonElement>('[data-act="workspace-import-submit"]')!;
      await dom.click(submitBtn);
      await act(async () => {
        await flush(20);
      });

      assert.equal(createCalls, 1);
      assert.equal(channelLoadCalls, 1);
      assert.match(
        dom.container.querySelector('[data-testid="workspace-import-partial-error"]')?.textContent ?? '',
        /已创建，内容加载失败/,
      );
      const retryBtn = dom.container.querySelector<HTMLButtonElement>('[data-act="workspace-import-retry-load"]')!;
      assert.match(retryBtn.textContent ?? '', /重试加载/);
      await dom.click(retryBtn);
      await act(async () => {
        await flush(20);
      });

      assert.equal(createCalls, 1, '重试加载绝不得再次调用创建接口');
      assert.equal(channelLoadCalls, 2);
      assert.equal(useAppStore.getState().workspaceImportOpen, false);
    } finally {
      await dom.cleanup();
      useAppStore.setState({ importWorkspace: origImport });
      useChatStore.setState({ loadWorkspaceChannels: origLoadCh, selectChannel: origSelectCh });
      usePlanStore.setState({ loadWorkspacePlans: origLoadPl });
    }
  });

  it('Item 7: PlanDeliveryCard passes differentiated intents and SubtaskDetailDrawer expands & focuses verify output on terminal intent', async () => {
    resetStores();
    const intents: Array<{ id: string; intent: string | undefined }> = [];
    usePlanStore.setState({
      subtaskLogsById: {
        st_fix: {
          subtaskId: 'st_fix',
          run: {
            id: 'run_1',
            subtaskId: 'st_fix',
            processRunId: null,
            attemptNumber: 1,
            adapterId: 'claude-code',
            cliSessionId: null,
            status: 'failed',
            summary: 'verify failed',
            verifyExitCode: 1,
            verifyOutputTail: 'FAIL src/a.test.ts',
            outOfScopePaths: [],
            reviewerFeedback: null,
            failureReason: null,
            errorMessage: null,
            startedAt: '2026-01-01T00:00:00.000Z',
            finishedAt: '2026-01-01T00:01:00.000Z',
          },
          entries: [{ seq: 1, ts: '2026-01-01T00:00:01.000Z', stream: 'stdout', text: 'line 1' }],
          verifyOutputTail: 'FAIL src/a.test.ts',
        },
      },
      loadSubtaskLogs: async () => usePlanStore.getState().subtaskLogsById.st_fix!,
    });
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanDeliveryCard, {
          plan: makePlan(),
          detail: makePlanDetail(),
          workspaceId: 'ws_fix',
          channelId: 'ch_fix',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: (id, intent) => intents.push({ id, intent }),
        }),
      );
      await dom.click(dom.container.querySelector('[data-act="delivery-subtask-reassign"]')!);
      await dom.click(dom.container.querySelector('[data-act="delivery-subtask-terminal"]')!);
      assert.deepEqual(intents, [
        { id: 'st_fix', intent: 'reassign' },
        { id: 'st_fix', intent: 'terminal' },
      ]);

      await dom.render(
        createElement(SubtaskDetailDrawer, {
          open: true,
          subtaskId: 'st_fix',
          planId: 'plan_fix',
          focusIntent: 'terminal',
          focusNonce: 1,
          onClose: () => {},
        }),
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const details = dom.container.querySelector<HTMLDetailsElement>('.subtask-tech-details')!;
      assert.equal(details.open, true);
      assert.equal(
        (dom.win.document.activeElement as unknown) === dom.container.querySelector('[data-testid="subtask-verify-output"]'),
        true,
        `expected focus on subtask-verify-output, got ${dom.win.document.activeElement?.getAttribute('data-testid') ?? dom.win.document.activeElement?.tagName}`,
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('Item 8: RosterView creating draft Cancel goes through UnsavedChangesDialog', async () => {
    resetStores();
    useAppStore.setState({ activeView: 'settings', settingsSection: 'roster' });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement('div', null, createElement(RosterView), createElement(UnsavedChangesDialog)));
      await dom.click(dom.container.querySelector('#btn-roster-create')!);
      const nameInput = dom.container.querySelector<HTMLInputElement>('#roster-name-input')!;
      await dom.setInput(nameInput, 'Draft Agent');
      await dom.click(dom.container.querySelector('#btn-roster-cancel-create')!);

      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'), '非空新建草稿点击取消必须弹出未保存保护');
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(dom.container.querySelector<HTMLInputElement>('#roster-name-input')?.value, 'Draft Agent');

      await dom.click(dom.container.querySelector('#btn-roster-cancel-create')!);
      await dom.click(dom.container.querySelector('#btn-unsaved-discard')!);
      assert.equal(dom.container.querySelector('#btn-roster-cancel-create'), null);
    } finally {
      await dom.cleanup();
    }
  });

  it('Item 9: InboxView isolates in-flight requests per card so late error on card A never pollutes card B', async () => {
    resetStores();
    const cardA = makePermissionCard('req_a', 'echo A', '2026-01-01T00:00:02.000Z');
    const cardB = makePermissionCard('req_b', 'echo B', '2026-01-01T00:00:01.000Z');
    let rejectA!: (err: Error) => void;
    let resolveBCalls = 0;
    const origResolve = useInboxStore.getState().resolvePermission;
    useInboxStore.setState({
      lastRefreshedAt: '2026-01-01T00:00:03.000Z',
      model: makeModel([cardA, cardB]),
      resolvePermission: async (reqId) => {
        if (reqId === 'req_a') {
          return new Promise<void>((_res, rej) => {
            rejectA = rej;
          });
        }
        resolveBCalls += 1;
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(InboxView));
      // Trigger allow_once on card A (stays pending)
      await dom.click(dom.container.querySelector('[data-act="desk-perm-allow-once"]')!);
      // Switch to card B
      await dom.click(dom.container.querySelector('[data-ticket-id="permission:req_b"]')!);
      // Reject card A late
      await act(async () => {
        rejectA(new Error('card A exploded'));
        await flush();
      });
      // Card B must NOT display card A's error
      assert.equal((dom.container.textContent ?? '').includes('card A exploded'), false);
      // Card B action must NOT be blocked by global inFlightRef
      await dom.click(dom.container.querySelector('[data-act="desk-perm-allow-once"]')!);
      assert.equal(resolveBCalls, 1);
    } finally {
      await dom.cleanup();
      useInboxStore.setState({ resolvePermission: origResolve });
    }
  });

  it('Item 10: getScrollBehavior & MarkdownView respect prefers-reduced-motion: reduce', async () => {
    const dom = await createDomCtx();
    try {
      Object.defineProperty(dom.win, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (q: string) => ({
          matches: q.includes('reduce'),
          media: q,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
      });
      assert.equal(getScrollBehavior(), 'auto');

      const seen: ScrollIntoViewOptions[] = [];
      const target = dom.win.document.createElement('h2');
      target.id = 'sec-a';
      target.scrollIntoView = (opts?: boolean | ScrollIntoViewOptions) => {
        if (typeof opts === 'object' && opts !== null) seen.push(opts);
      };
      dom.win.document.body.appendChild(target);
      await dom.render(createElement(MarkdownView, { content: '[jump](#sec-a)' }));
      await dom.click(dom.container.querySelector('a')!);
      assert.equal(seen[0]?.behavior, 'auto');
    } finally {
      await dom.cleanup();
    }
  });

  it('Item 11: palette-model and source files use unified 引擎 / 角色工坊 / 通用 labels', () => {
    const items = buildPaletteItems({
      hasPlan: false,
      planFiles: [],
      threads: [],
      rooms: [],
      roles: [],
      evidenceOpen: false,
      canCreateThread: true,
      includeNavigationActions: true,
    });
    assert.equal(items.find((i) => i.id === 'action:settings-engines')?.label, '引擎');
    assert.equal(items.find((i) => i.id === 'action:settings-roster')?.label, '角色工坊');
    assert.equal(items.find((i) => i.id === 'action:settings-general')?.label, '通用');
  });

  it('Blindspots: TokenGate returns focus to token input on error and FirstRun restores focus on paste Esc', async () => {
    resetStores();
    const dom = await createDomCtx();
    try {
      useAppStore.setState({ authStatus: 'unauthenticated', authError: null });
      await dom.render(
        createElement(TokenGate, {
          onSubmitToken: async () => false,
        }),
      );
      const submitBtn = dom.container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      await dom.click(submitBtn);
      const tokenInput = dom.container.querySelector<HTMLInputElement>('#daemon-token-input')!;
      assert.equal(dom.win.document.activeElement, tokenInput);
      assert.equal(tokenInput.getAttribute('aria-invalid'), 'true');

      await act(async () => {
        useAppStore.setState({ authStatus: 'authenticated', workspaces: [] });
      });
      setSharedApiClient(new ApiClient({ baseUrl: 'http://127.0.0.1:4123', getToken: () => 't' }));
      await dom.render(createElement(FirstRunView));
      const pasteBtn = dom.container.querySelector<HTMLButtonElement>('#btn-firstrun-paste')!;
      await dom.click(pasteBtn);
      const pathInput = dom.container.querySelector<HTMLInputElement>('#firstrun-path')!;
      await dom.key(pathInput, 'Escape');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
      assert.equal(dom.win.document.activeElement, pasteBtn);
    } finally {
      await dom.cleanup();
    }
  });

  it('loadInitialData keeps workspaces when listPermissions fails with 500', async () => {
    const ws = makeWorkspace('ws_boot');
    const store = createAppStore({
      getApiClient: () =>
        ({
          getDoctor: async () => ({ adapters: [], readyAdapterCount: 0, totalAdapterCount: 0 }),
          getHealth: async () => ({ status: 'ok', version: '0.1.0', uptimeSec: 1, latestSeqId: 10, pid: 1, host: '127.0.0.1', port: 1234, startedAt: '2026-01-01T00:00:00.000Z', restartToken: 'rt1' }),
          getRuntimeStatus: async () => ({ activeRuns: 0, pendingPermissions: 0, latestSeqId: 10 }),
          listWorkspaces: async () => ({ workspaces: [ws] }),
          listRosterAgents: async () => ({ agents: [makeAgent('ag_1')] }),
          listSkills: async () => ({ skills: [] }),
          listPermissions: async () => {
            throw new Error('controlled permissions 500');
          },
        }) as unknown as ReturnType<Parameters<typeof createAppStore>[0]['getApiClient']>,
    });
    await store.getState().loadInitialData();
    assert.equal(store.getState().workspaces.length, 1);
    assert.equal(store.getState().workspaces[0]?.id, 'ws_boot');
    assert.deepEqual(store.getState().pendingPermissions, []);
    assert.equal(store.getState().initialDataLoaded, true);
  });

  it('FileWorkbenchViewer disables #btn-review-accept-all while reviewDataReady is false even if scopedDiff has pending hunks', async () => {
    resetStores();
    const ws = makeWorkspace('ws_fix');
    const plan = makePlan();
    const detail = makePlanDetail();
    const scopedDiff = parsePlanDiffToScopedDiff('ws_fix', 'git', 'all_plan', {
      planId: 'plan_fix',
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: 'ad/int-fix',
      dirtySnapshotCommit: null,
      files: [{ path: 'src/a.ts', status: 'modified', additions: 1, deletions: 1, previousPath: null }],
      unifiedDiff: [
        'diff --git a/src/a.ts b/src/a.ts',
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1 +1 @@',
        '-old',
        '+new',
      ].join('\n'),
      truncated: false,
    });
    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: ws.id, diffPaneCollapsed: false });
    useReviewStore.setState({
      planId: 'plan_fix',
      workspaceId: 'ws_fix',
      channelId: 'ch_fix',
      loadStatus: 'loading',
      loading: true,
      diff: null,
      decisions: {},
    });
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(FileWorkbenchViewer, {
          workspace: ws,
          channelId: 'ch_fix',
          vocab: getVocab(ws),
          activeTab: null,
          forceEmptyQuickOpen: false,
          isCompactSidebar: false,
          recentFiles: [],
          knownFiles: new Set(['src/a.ts']),
          knownTopLevelDirs: new Set(['src']),
          scopedDiff,
          activeDiffScope: 'all_plan',
          diffViewMode: 'unified',
          focusedDiffFilePath: null,
          loadingDiff: false,
          diffError: null,
          hasActivePlan: true,
          planDiffNotice: null,
          mergeGateReason: null,
          onOpenSystemLog: () => {},
          pendingMarkKey: null,
          activePlanDetail: detail,
          activePlan: plan,
          activePlanId: plan.id,
          isWorktreeChannel: true,
          canMergeWorktree: false,
          canDiscardWorktree: false,
          applyingWorktree: false,
          discardingWorktree: false,
          mutatingPlan: false,
          onChangeDiffScope: () => {},
          onChangeDiffViewMode: () => {},
          onRetryLoadDiff: () => {},
          onRevertFile: () => {},
          onUndoFile: () => {},
          onMergeWorktree: () => {},
          onDiscardWorktree: () => {},
          onPauseSubtask: () => {},
          onContinueSubtask: () => {},
          onOpenFilePath: () => {},
          onNotify: () => {},
        }),
      );
      const acceptAllBtn = dom.container.querySelector<HTMLButtonElement>('#btn-review-accept-all');
      assert.ok(acceptAllBtn, '#btn-review-accept-all should render in full-width review');
      assert.equal(acceptAllBtn.disabled, true, '#btn-review-accept-all must stay disabled while reviewDataReady is false');
      assert.match(acceptAllBtn.getAttribute('title') ?? '', /加载中/);
    } finally {
      await dom.cleanup();
    }
  });
});
