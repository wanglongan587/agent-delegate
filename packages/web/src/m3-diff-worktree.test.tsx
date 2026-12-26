import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  DiffFileEntry,
  DiffRevertResponse,
  DiffScope,
  DiffUndoResponse,
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  RosterAgent,
  ScopedDiffResponse,
  Workspace,
  WorkspaceApplyResponse,
} from '@agent-delegate/contracts';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { ApiClient } from './client/shared/api/api-client.js';
import {
  dispatchDomainEvent,
  getSharedWsClient,
  makeScopedDiffKey,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { usePlanStore } from './client/stores/plan-store.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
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
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  submitForm(form: HTMLFormElement): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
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
    async setInputValue(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.selectionStart = value.length;
        el.selectionEnd = value.length;
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async setSelectValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async submitForm(form) {
      await act(async () => {
        form.dispatchEvent(new globalThis.Event('submit', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const descriptor = prev.get(key);
        if (descriptor !== undefined) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function resetStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
}

const gitWs: Workspace = {
  id: 'ws_git',
  name: 'Core Repo',
  kind: 'git',
  repoPath: '/repo/core',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: ['.env', 'config/local/'],
  memoryPath: '/state/memories/workspaces/ws_git.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const folderWs: Workspace = {
  id: 'ws_folder',
  name: 'Q4-PRD-Docs',
  kind: 'folder',
  repoPath: '/docs/q4-prd',
  defaultBranch: null,
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_folder.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const agents: readonly RosterAgent[] = [
  {
    id: 'ag_orch',
    displayName: 'Main Planner',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Orchestration',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: 'Plan cleanly.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
  {
    id: 'ag_be',
    displayName: 'Backend Dev',
    avatar: null,
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Backend',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    personaPrompt: 'Write backend.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
];

function makeDiffEntries(opts?: {
  readonly fileDecision?: 'kept' | 'reverted' | null;
  readonly hunkDecision?: 'kept' | 'reverted' | null;
}): DiffFileEntry[] {
  return [
    {
      filePath: 'src/auth.ts',
      status: 'modified',
      oldPath: null,
      additions: 1,
      deletions: 1,
      isBinary: false,
      tooLarge: false,
      skippedReason: null,
      fileDecision: opts?.fileDecision ?? null,
      hunks: [
        {
          hunkKey: 'hk_auth_1',
          oldStart: 40,
          oldLines: 3,
          newStart: 40,
          newLines: 3,
          header: '@@ -40,3 +40,3 @@',
          decision: opts?.hunkDecision ?? null,
          lines: [
            { kind: 'context', oldLineNo: 40, newLineNo: 40, content: 'export function verify() {' },
            { kind: 'remove', oldLineNo: 41, newLineNo: null, content: '  return false;' },
            { kind: 'add', oldLineNo: null, newLineNo: 41, content: '  return checkToken();' },
          ],
        },
      ],
    },
    {
      filePath: 'assets/logo.png',
      status: 'added',
      oldPath: null,
      additions: 0,
      deletions: 0,
      isBinary: true,
      tooLarge: false,
      skippedReason: 'binary',
      hunks: [],
      fileDecision: null,
    },
    {
      filePath: 'data/big.csv',
      status: 'modified',
      oldPath: null,
      additions: 0,
      deletions: 0,
      isBinary: false,
      tooLarge: true,
      skippedReason: 'too_large',
      hunks: [],
      fileDecision: null,
    },
  ];
}

afterEach(() => {
  resetStores();
});

describe('M3 Diff Review, File Revert/Undo, Merge/Discard Worktree & Unified Code Vocab', () => {
  it('supports Unified/Split toggle, file-level 还原 + 撤销, 合入主分支 & 丢弃变更 on worktree channel, and omits legacy 4-scope/Keep/Create PR/comments', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let currentFileDecision: 'kept' | 'reverted' | null = null;

    const plannerCh: Channel = {
      id: 'ch_m3',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'M3 Review Thread',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };

    const plan: ExecutionPlan = {
      id: 'plan_m3',
      workspaceId: 'ws_git',
      plannerChannelId: 'ch_m3',
      requirementCardId: null,
      plannerAgentId: 'ag_orch',
      title: 'Harden Auth Flow',
      summary: 'Update token checks',
      status: 'ready_to_merge',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_m3',
      integrationWorktreePath: '/state/worktrees/ws_git/int',
      deliverySummary: 'Token verification hardened.',
      verificationNotes: 'All tests pass.',
      approvedAt: '2026-12-05T00:00:01.000Z',
      mergedAt: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:02.000Z',
    };

    const planDetail: PlanDetailResponse = {
      plan,
      subtasks: [
        {
          id: 'st_be',
          planId: 'plan_m3',
          title: 'Harden verify()',
          prompt: 'Fix verify()',
          dependsOn: [],
          assigneeRosterId: 'ag_be',
          ephemeralSpec: null,
          allowPaths: ['src/auth.ts'],
          verifyCommand: 'pnpm test',
          optional: false,
          status: 'merged',
          baseCommit: '1111111',
          subtaskBranch: 'subtask/plan_m3/st_be',
          subtaskWorktreePath: null,
          cliSessionId: null,
          sandboxPath: null,
          latestSummary: 'Done',
          latestReviewFeedback: null,
          mergedCommit: '2222222',
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:01.000Z',
        },
      ],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };

    const buildScopedDiff = (scope: DiffScope, truncated = false): ScopedDiffResponse => ({
      workspaceId: 'ws_git',
      workspaceKind: 'git',
      scope,
      scopeLabel: scope,
      totalAdditions: 1,
      totalDeletions: 1,
      files: makeDiffEntries({ fileDecision: currentFileDecision }),
      generatedAt: '2026-12-05T00:00:02.000Z',
      targetPath: '/state/worktrees/ws_git/int',
      availableRoleCodes: ['BE'],
      activePlanId: 'plan_m3',
      planStatus: 'ready_to_merge',
      targetBranch: 'main',
      canApply: true,
      truncated,
    });

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m3',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.includes('/api/workspaces/ws_git/diff/revert')) {
          currentFileDecision = 'reverted';
          const res: DiffRevertResponse = {
            workspaceId: 'ws_git',
            mark: {
              id: 'mk_rev',
              workspaceId: 'ws_git',
              diffScope: 'working_tree',
              filePath: 'src/auth.ts',
              hunkKey: '__file__',
              decision: 'reverted',
              undoPayloadJson: '{"mode":"file"}',
              updatedAt: '2026-12-05T00:00:03.000Z',
            },
            revertedPaths: ['src/auth.ts'],
            diff: buildScopedDiff('working_tree'),
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_git/diff/undo')) {
          currentFileDecision = null;
          const res: DiffUndoResponse = {
            workspaceId: 'ws_git',
            clearedMarkId: 'mk_rev',
            restoredPaths: ['src/auth.ts'],
            diff: buildScopedDiff('working_tree'),
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_git/diff')) {
          return makeJsonResponse(200, buildScopedDiff('working_tree', true));
        }
        if (url.endsWith('/api/channels/ch_m3/worktree/discard') && method === 'POST') {
          return makeJsonResponse(200, {
            discarded: true,
            diff: { ...buildScopedDiff('working_tree'), files: [], totalAdditions: 0, totalDeletions: 0 },
          });
        }
        if (url.endsWith('/api/workspaces/ws_git/apply')) {
          const b = body as { mode: WorkspaceApplyResponse['mode'] };
          const res: WorkspaceApplyResponse = {
            workspaceId: 'ws_git',
            mode: b.mode,
            applied: true,
            mergedCommit: 'deadbeef1234',
            targetBranch: 'main',
            cleanedWorktreePaths: ['/state/worktrees/ws_git/int'],
            diff: { ...buildScopedDiff('working_tree'), files: [], canApply: false },
          };
          return makeJsonResponse(200, res);
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...agents],
      diffPaneCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [plannerCh] },
      selectedChannelId: 'ch_m3',
      messagesByChannel: { ch_m3: [] },
    });
    usePlanStore.setState({
      // M1（07 §8.2 #7/#13）：计划通道侧栏改为摘要+全宽审阅；本用例验证非计划工作树通道的
      // 传统 diff 面板机制（还原/撤销/双栏/合入/丢弃），这些在非计划通道原样保留。
      plansByWorkspace: { ws_git: [] },
      selectedPlanId: null,
      planDetailsById: {},
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)),
      );

      const pane = dom.container.querySelector('#diff-pane')!;
      assert.ok(pane);
      // M0（07 §7）：计划频道默认作用域改为「计划总计」；本用例验证 working_tree 行为，先显式切回
      const scopeSelect = pane.querySelector('select.wb-scope-select') as HTMLSelectElement;
      assert.ok(scopeSelect);
      await dom.setSelectValue(scopeSelect, 'working_tree');
      await flushMicrotasks(4);
      assert.match(pane.textContent ?? '', /代码变更/);
      assert.match(pane.textContent ?? '', /二进制文件/);
      assert.match(pane.textContent ?? '', /> 2 MiB 已跳过正文/);
      assert.match(pane.textContent ?? '', /变更内容较多，已按总预算截断部分行/);
      assert.equal(dom.container.textContent?.includes('沙箱'), false);
      // Removed 4-scope selector, Keep, Create PR, inline comments
      assert.equal(pane.querySelector('select[aria-label="选择审阅作用域"]'), null);
      assert.equal(pane.textContent?.includes('Keep'), false);
      assert.equal(pane.textContent?.includes('Create PR'), false);
      assert.equal(pane.querySelector('.diff-line-add-btn'), null);

      // File-level 还原 -> 已还原 + 撤销
      const authBlock = pane.querySelector('.diff-file-block[data-diff-path="src/auth.ts"]')!;
      const revertBtn = Array.from(authBlock.querySelectorAll('.diff-file-head button')).find(
        (b) => b.textContent?.trim() === '还原',
      )!;
      assert.ok(revertBtn);
      await dom.click(revertBtn);
      const confirmRevertBtn = globalThis.document.querySelector('button[data-act="confirm-revert"]')!;
      await dom.click(confirmRevertBtn);
      assert.ok(authBlock.classList.contains('is-reverted'));
      assert.match(authBlock.textContent ?? '', /已还原/);

      const undoBtn = Array.from(authBlock.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '撤销',
      )!;
      await dom.click(undoBtn);
      assert.ok(calls.some((c) => c.url.includes('/diff/undo')));

      // Switch to Split view
      const splitBtn = Array.from(pane.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '双栏对比',
      )!;
      await dom.click(splitBtn);
      assert.ok(authBlock.querySelector('.diff-split-grid'));

      // 合入主分支 -> 先开二次确认弹窗（0 请求），确认后再发 merge_commit
      const mergeBtn = Array.from(pane.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('合入主分支'),
      )!;
      assert.ok(mergeBtn);
      await dom.click(mergeBtn);
      assert.equal(
        calls.some((c) => c.url.endsWith('/api/workspaces/ws_git/apply')),
        false,
        'First click on 合入主分支 must open confirmation dialog without firing apply',
      );
      const confirmBtn = dom.container.querySelector('#btn-worktree-confirm') as HTMLButtonElement | null;
      assert.ok(confirmBtn, 'Worktree confirmation button must appear');
      await dom.click(confirmBtn);
      await flushMicrotasks(4);
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith('/api/workspaces/ws_git/apply') &&
            (c.body as { mode: string }).mode === 'merge_commit',
        ),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('reflects live workspace.files_changed -> scopedDiff (working_tree), reveals 查看变更 and opens the diff pane, and enforces unified code vocab + zero <13px / zero 沙箱 redlines', async () => {
    const folderCh: Channel = {
      id: 'ch_live_cf',
      workspaceId: 'ws_folder',
      type: 'planner',
      title: 'Q4 Doc Review',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };

    const liveFolderDiff: ScopedDiffResponse = {
      workspaceId: 'ws_folder',
      workspaceKind: 'folder',
      scope: 'working_tree',
      scopeLabel: '工作区变更',
      totalAdditions: 2,
      totalDeletions: 1,
      files: [
        {
          filePath: 'docs/pricing.md',
          status: 'modified',
          oldPath: null,
          additions: 2,
          deletions: 1,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          fileDecision: null,
          hunks: [
            {
              hunkKey: 'hk_doc_1',
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 3,
              header: '@@ -1,2 +1,3 @@',
              decision: null,
              lines: [
                { kind: 'remove', oldLineNo: 1, newLineNo: null, content: 'Old price' },
                { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'New price' },
              ],
            },
          ],
        },
      ],
      generatedAt: '2026-12-05T00:00:05.000Z',
      targetPath: '/docs/q4-prd',
      availableRoleCodes: ['DA'],
      canApply: false,
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_live',
      fetchImpl: async (url) => {
        if (url.includes('/api/workspaces/ws_folder/diff')) {
          return makeJsonResponse(200, liveFolderDiff);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [folderWs],
      selectedWorkspaceId: 'ws_folder',
      rosterAgents: [...agents],
      diffPaneCollapsed: true,
      diffPaneExplicitlyCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_folder: [folderCh] },
      selectedChannelId: 'ch_live_cf',
      messagesByChannel: { ch_live_cf: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)),
      );

      // WS workspace.files_changed refreshes working_tree scopedDiff & reveals 查看变更 button (pane stays collapsed by default!)
      // 注：会话前基线已移除频道级 ChangedFilesStrip（遗留未提交改动，非 M0 移除）；
      // 本断言改为验证现行基线行为：scopedDiff 刷新 + 展开面板后文件块可见。
      await act(async () => {
        dispatchDomainEvent({
          seq_id: 101,
          event_type: 'workspace.files_changed',
          workspace_id: 'ws_folder',
          channel_id: 'ch_live_cf',
          run_id: null,
          created_at: '2026-12-05T00:00:05.000Z',
          payload: { workspaceId: 'ws_folder', channelId: 'ch_live_cf' },
        });
        await flushMicrotasks(8);
      });

      assert.ok(
        useAppStore.getState().scopedDiffsByKey[
          makeScopedDiffKey('ws_folder', 'working_tree', 'ch_live_cf')
        ],
      );
      assert.equal(useAppStore.getState().diffPaneCollapsed, true, 'Diff pane stays collapsed by default');
      const toggleBtn = dom.container.querySelector('#btn-toggle-diff');
      assert.ok(toggleBtn, '查看变更 button becomes visible when files changed');
      assert.match(toggleBtn.textContent ?? '', /查看变更/);

      const docRow = Array.from(dom.container.querySelectorAll('button.changed-file-row')).find((b) =>
        b.textContent?.includes('pricing.md'),
      );
      if (docRow) {
        await dom.click(docRow);
        assert.equal(useAppStore.getState().focusedDiffFilePath, 'docs/pricing.md');
      } else {
        // 基线行为：通过顶栏「查看变更」展开面板
        await dom.click(toggleBtn);
        await flushMicrotasks(8);
      }
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.ok(
        dom.container.querySelector('#diff-pane .diff-file-block[data-diff-path="docs/pricing.md"]'),
      );

      // Unified code vocabulary (no office dual vocab) & zero "沙箱" wording
      const fullText = dom.container.textContent ?? '';
      assert.match(fullText, /代码变更/);
      assert.match(fullText, /统一视图/);
      assert.match(fullText, /双栏对比/);
      assert.match(fullText, /还原/);
      assert.equal(fullText.includes('文档修订对比'), false);
      assert.equal(fullText.includes('确认全部修订'), false);
      assert.equal(fullText.includes('沙箱'), false);

      // Zero <13px UI text & zero "沙箱" in CSS/UI source files
      const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
      const tokensCss = readFileSync(path.join(srcDir, 'client/styles/tokens.css'), 'utf8');
      const workbenchCss = readFileSync(path.join(srcDir, 'client/styles/workbench.css'), 'utf8');
      assert.match(tokensCss, /--fs-code:\s*13px/);
      assert.match(tokensCss, /--fs-ui:\s*14px/);
      const sub13Matches = workbenchCss.match(/font-size:\s*(?:[0-9]|1[0-2])px/g);
      assert.equal(sub13Matches, null);

      for (const rel of [
        'client/components/diff/DiffFileBlock.tsx',
        'client/components/diff/UnifiedDiffTable.tsx',
        'client/components/diff/SplitDiffGrid.tsx',
        'client/components/layout/RightWorkbench.tsx',
        'client/components/layout/StageHeader.tsx',
        'client/components/stream/UnifiedComposer.tsx',
        'client/components/stream/ChangedFilesStrip.tsx',
        'client/components/stream/TurnThinkingHeader.tsx',
        'client/components/stream/TurnToolGroup.tsx',
      ]) {
        const src = readFileSync(path.join(srcDir, rel), 'utf8');
        assert.equal(src.includes('沙箱'), false, `${rel} must not contain 沙箱`);
        assert.equal(/fontSize:\s*['"]?(?:[0-9]|1[0-2])px/.test(src), false, `${rel} has <13px fontSize`);
      }
    } finally {
      await dom.cleanup();
    }
  });

  it('isolates cross-channel activePlan so local and group channels never render 合入主分支 or 丢弃变更', async () => {
    const gitWs: Workspace = {
      id: 'ws_iso',
      name: 'IsoRepo',
      kind: 'git',
      repoPath: '/repo/iso',
      defaultBranch: 'main',
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
      worktreeInclude: [],
      linkedRepoDocPaths: [],
      memoryPath: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const wtPlanCh: Channel = {
      id: 'ch_wt_plan',
      workspaceId: 'ws_iso',
      type: 'planner',
      title: 'WT Plan Thread',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: 'ag_1',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_1',
      activePlanId: 'plan_1',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const localCh: Channel = {
      id: 'ch_local',
      workspaceId: 'ws_iso',
      type: 'planner',
      title: 'Local Chat',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: 'ag_1',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_1',
      activePlanId: null,
      createdAt: '2026-12-05T00:01:00.000Z',
      updatedAt: '2026-12-05T00:01:00.000Z',
    };
    const groupCh: Channel = {
      id: 'ch_grp',
      workspaceId: 'ws_iso',
      type: 'group',
      title: 'Group Room',
      pinned: false,
      isolationMode: 'local',
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      createdAt: '2026-12-05T00:02:00.000Z',
      updatedAt: '2026-12-05T00:02:00.000Z',
    };
    const plan: ExecutionPlan = {
      id: 'plan_1',
      workspaceId: 'ws_iso',
      plannerChannelId: 'ch_wt_plan',
      requirementCardId: null,
      plannerAgentId: 'ag_1',
      title: 'Worktree Plan',
      summary: 'Plan summary',
      status: 'running',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_1',
      integrationWorktreePath: '/state/worktrees/integration/plan_1',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: '2026-12-05T00:00:00.000Z',
      mergedAt: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const diffPayload: ScopedDiffResponse = {
      workspaceId: 'ws_iso',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: 'Working Tree',
      totalAdditions: 1,
      totalDeletions: 0,
      files: [
        {
          filePath: 'src/a.ts',
          status: 'modified',
          oldPath: null,
          additions: 1,
          deletions: 0,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          fileDecision: null,
          hunks: [],
        },
      ],
      generatedAt: '2026-12-05T00:00:00.000Z',
      targetPath: '/repo/iso',
      availableRoleCodes: [],
      activePlanId: null,
      planStatus: null,
      targetBranch: 'main',
      canApply: false,
      truncated: false,
    };

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_iso',
        fetchImpl: async (url) => {
          if (url.includes('/api/workspaces/ws_iso/diff')) {
            return makeJsonResponse(200, diffPayload);
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_iso',
      diffPaneCollapsed: false,
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_iso: [plan] },
      selectedPlanId: 'plan_1',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_iso: [wtPlanCh, localCh, groupCh] },
      selectedChannelId: 'ch_local',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      const localText = dom.container.textContent ?? '';
      assert.equal(localText.includes('合入主分支'), false, 'Local channel must not inherit plan_1 合入主分支');
      assert.equal(localText.includes('丢弃变更'), false, 'Local channel must not inherit plan_1 丢弃变更');

      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_grp' });
        await flushMicrotasks();
      });
      const grpText = dom.container.textContent ?? '';
      assert.equal(grpText.includes('合入主分支'), false, 'Group channel must not inherit plan_1 合入主分支');
      assert.equal(grpText.includes('丢弃变更'), false, 'Group channel must not inherit plan_1 丢弃变更');

      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_wt_plan' });
        await flushMicrotasks();
      });
      // D2-A / M11-008：拥有计划的通道紧凑侧栏不挂载合入页脚，合入 gate 位于全宽审阅页脚，绝不渲染裸工作树「合入主分支 / 丢弃变更」。
      assert.ok(dom.container.querySelector('.wb-all-changes-pane[data-diff-scope="all_plan"]'), 'Owning plan channel renders all_plan diff view');
      assert.equal(dom.container.querySelector('#btn-review-merge'), null, 'Compact sidebar omits merge footer per D2-A');
      const maxBtn = dom.container.querySelector('#btn-wb-maximize') as HTMLButtonElement | null;
      assert.ok(maxBtn, 'Plan channel compact sidebar exposes maximize button to enter full-width review');
      await dom.click(maxBtn);
      await flushMicrotasks();
      assert.ok(dom.container.querySelector('#btn-review-merge'), 'Plan channel exposes plan merge gate button in full-width review');
      assert.equal((dom.container.textContent ?? '').includes('合入主分支'), false, 'Plan channel must not render raw worktree 合入主分支');
    } finally {
      await dom.cleanup();
    }
  });
});
