import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  DiffDecisionResponse,
  DiffFileEntry,
  DiffRevertResponse,
  DiffScope,
  DiffUndoResponse,
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  RestoreWorktreeSnapshotResponse,
  RosterAgent,
  ScopedDiffResponse,
  SilentGitInitResponse,
  Workspace,
  WorkspaceApplyResponse,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/shared';
import { WorktreeGcDialog } from './client/components/diff/WorktreeGcDialog.js';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { Topbar } from './client/components/layout/Topbar.js';
import { ApiClient } from './client/lib/api-client.js';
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

describe('M3 Diff Review, Inline Comment Anchors, Revert/Undo, Apply/PR, Worktree GC & Silent Git Init', () => {
  it('supports 4-scope selector, Unified/Split toggle, non-blocking Keep, Revert + dimmed Undo, inline + comment anchor -> composer, Apply to main & Create PR', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    let currentFileDecision: 'kept' | 'reverted' | null = null;
    let currentHunkDecision: 'kept' | 'reverted' | null = null;

    const plannerCh: Channel = {
      id: 'ch_m3',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'M3 Review Thread',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: 'plan_m3',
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
      files: makeDiffEntries({
        fileDecision: currentFileDecision,
        hunkDecision: currentHunkDecision,
      }),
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

        if (url.includes('/api/workspaces/ws_git/diff/decision')) {
          const b = body as { decision: 'kept' | null; hunkKey?: string; diffScope: DiffScope };
          if (b.hunkKey && b.hunkKey !== '__file__') {
            currentHunkDecision = b.decision;
          } else {
            currentFileDecision = b.decision;
            currentHunkDecision = null;
          }
          const res: DiffDecisionResponse = {
            workspaceId: 'ws_git',
            mark: b.decision
              ? {
                  id: 'mk_1',
                  workspaceId: 'ws_git',
                  diffScope: b.diffScope,
                  filePath: 'src/auth.ts',
                  hunkKey: b.hunkKey ?? '__file__',
                  decision: 'kept',
                  undoPayloadJson: null,
                  updatedAt: '2026-12-05T00:00:03.000Z',
                }
              : null,
            cleared: b.decision === null,
            diff: buildScopedDiff(b.diffScope),
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_git/diff/revert')) {
          const b = body as { hunkKey?: string; diffScope: DiffScope };
          if (b.hunkKey && b.hunkKey !== '__file__') {
            currentHunkDecision = 'reverted';
          } else {
            currentFileDecision = 'reverted';
          }
          const res: DiffRevertResponse = {
            workspaceId: 'ws_git',
            mark: {
              id: 'mk_rev',
              workspaceId: 'ws_git',
              diffScope: b.diffScope,
              filePath: 'src/auth.ts',
              hunkKey: b.hunkKey ?? '__file__',
              decision: 'reverted',
              undoPayloadJson: '{"mode":"hunk"}',
              updatedAt: '2026-12-05T00:00:03.000Z',
            },
            revertedPaths: ['src/auth.ts'],
            diff: buildScopedDiff(b.diffScope),
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_git/diff/undo')) {
          const b = body as { hunkKey?: string; diffScope: DiffScope };
          if (b.hunkKey && b.hunkKey !== '__file__') {
            currentHunkDecision = null;
          } else {
            currentFileDecision = null;
          }
          const res: DiffUndoResponse = {
            workspaceId: 'ws_git',
            clearedMarkId: 'mk_rev',
            restoredPaths: ['src/auth.ts'],
            diff: buildScopedDiff(b.diffScope),
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_git/diff')) {
          const scope = (new URL(url).searchParams.get('scope') ?? 'last_turn') as DiffScope;
          return makeJsonResponse(200, buildScopedDiff(scope, scope === 'working_tree'));
        }
        if (url.endsWith('/api/workspaces/ws_git/apply')) {
          const b = body as { mode: WorkspaceApplyResponse['mode'] };
          if (b.mode === 'create_pr') {
            const res: WorkspaceApplyResponse = {
              workspaceId: 'ws_git',
              mode: 'create_pr',
              applied: true,
              prUrl: 'https://github.com/acme/repo/pull/88',
              prNumber: 88,
              cleanedWorktreePaths: [],
              diff: buildScopedDiff('last_turn'),
            };
            return makeJsonResponse(200, res);
          }
          const res: WorkspaceApplyResponse = {
            workspaceId: 'ws_git',
            mode: b.mode,
            applied: true,
            mergedCommit: 'deadbeef1234',
            targetBranch: 'main',
            cleanedWorktreePaths: ['/state/worktrees/ws_git/int'],
            diff: { ...buildScopedDiff('last_turn'), files: [], canApply: false },
          };
          return makeJsonResponse(200, res);
        }
        if (url.endsWith('/api/channels/ch_m3/messages') && method === 'POST') {
          const b = body as { content: string };
          return makeJsonResponse(201, {
            message: {
              id: 10,
              channelId: 'ch_m3',
              senderType: 'user',
              senderAgentId: null,
              content: b.content,
              metadata: {},
              createdAt: '2026-12-05T00:00:05.000Z',
            } satisfies Message,
            triggeredTurnLoop: true,
            mentionedAgentIds: [],
            autoTurnsRemaining: null,
          });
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
      plansByWorkspace: { ws_git: [plan] },
      selectedPlanId: 'plan_m3',
      planDetailsById: { plan_m3: planDetail },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)),
      );

      const pane = dom.container.querySelector('#diff-pane');
      assert.ok(pane);
      assert.match(pane.textContent ?? '', /代码 Diff 审阅/);
      assert.match(pane.textContent ?? '', /二进制文件/);
      assert.match(pane.textContent ?? '', /> 2 MiB 已跳过正文/);
      assert.equal(dom.container.textContent?.includes('沙箱'), false);

      // Browser-mode 打开 ▾ displays honest inline notice
      const openBtn = Array.from(pane.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '打开',
      );
      assert.ok(openBtn);
      await dom.click(openBtn);
      const codeItem = Array.from(pane.querySelectorAll('[role="menuitem"]')).find((b) =>
        b.textContent?.includes('Visual Studio Code'),
      );
      assert.ok(codeItem);
      await dom.click(codeItem);
      assert.match(pane.textContent ?? '', /当前为浏览器模式，仅桌面客户端支持唤起本地 IDE/);

      // 4-scope selector switching: last_turn -> role:BE -> all_plan -> working_tree (truncated banner)
      const scopeSelect = pane.querySelector('select[aria-label="选择审阅作用域"]') as HTMLSelectElement;
      assert.ok(scopeSelect);
      const scopeValues = Array.from(scopeSelect.options).map((o) => o.value);
      assert.deepEqual(scopeValues, ['last_turn', 'role:BE', 'all_plan', 'working_tree']);

      await dom.setSelectValue(scopeSelect, 'role:BE');
      await dom.setSelectValue(scopeSelect, 'all_plan');
      await dom.setSelectValue(scopeSelect, 'working_tree');
      assert.match(pane.textContent ?? '', /变更内容较多，已按总预算截断部分行/);
      await dom.setSelectValue(scopeSelect, 'last_turn');

      // Non-blocking Keep at hunk level, then clear
      const authBlock = pane.querySelector('.diff-file-block[data-diff-path="src/auth.ts"]')!;
      assert.ok(authBlock);
      const hunkBar = authBlock.querySelector('.diff-hunk-bar')!;
      const hunkKeepBtn = Array.from(hunkBar.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Keep',
      )!;
      assert.ok(hunkKeepBtn);
      await dom.click(hunkKeepBtn);
      assert.ok(
        calls.some(
          (c) =>
            c.url.includes('/diff/decision') &&
            (c.body as { decision: string; hunkKey: string }).decision === 'kept' &&
            (c.body as { hunkKey: string }).hunkKey === 'hk_auth_1',
        ),
      );
      const clearKeepBtn = Array.from(authBlock.querySelectorAll('.diff-hunk-bar button')).find(
        (b) => b.textContent?.trim() === '取消保留',
      )!;
      assert.ok(clearKeepBtn);
      await dom.click(clearKeepBtn);

      // Revert hunk -> dimmed .diff-hunk-block.is-reverted + Undo (撤销)
      const hunkRevertBtn = Array.from(authBlock.querySelectorAll('.diff-hunk-bar button')).find(
        (b) => b.textContent?.trim() === 'Revert',
      )!;
      await dom.click(hunkRevertBtn);
      assert.ok(authBlock.querySelector('.diff-hunk-block.is-reverted'));
      assert.match(authBlock.textContent ?? '', /已Revert/);

      const undoBtn = Array.from(authBlock.querySelectorAll('.diff-hunk-bar button')).find(
        (b) => b.textContent?.trim() === '撤销',
      )!;
      await dom.click(undoBtn);
      assert.equal(authBlock.querySelector('.diff-hunk-block.is-reverted'), null);
      assert.ok(calls.some((c) => c.url.includes('/diff/undo')));

      // Inline + comment anchor in Unified mode -> composer [批注 auth.ts:L41]
      const addCommentBtn = authBlock.querySelector('table.diff-code-table .diff-line-add-btn')!;
      assert.ok(addCommentBtn);
      await dom.click(addCommentBtn);
      const commentInput = authBlock.querySelector('#inline-comment-input') as HTMLInputElement;
      assert.ok(commentInput);
      assert.match(authBlock.textContent ?? '', /批注锚点 auth\.ts:L40/);
      await dom.setInputValue(commentInput, 'Add null guard');
      await dom.submitForm(commentInput.closest('form')!);
      assert.equal(useAppStore.getState().composerAnchors.length, 1);
      assert.match(dom.container.querySelector('.composer-anchors')?.textContent ?? '', /auth\.ts:L40/);

      // Switch to Split view and add another inline + comment
      const splitBtn = Array.from(pane.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === 'Split',
      )!;
      await dom.click(splitBtn);
      assert.ok(authBlock.querySelector('.diff-split-grid'));
      const splitAddBtns = authBlock.querySelectorAll('.diff-split-grid .diff-line-add-btn');
      assert.ok(splitAddBtns.length >= 2);
      await dom.click(splitAddBtns[1]!);
      const splitCommentInput = authBlock.querySelector('#inline-comment-input') as HTMLInputElement;
      await dom.setInputValue(splitCommentInput, 'Check expiry');
      await dom.submitForm(splitCommentInput.closest('form')!);
      assert.equal(useAppStore.getState().composerAnchors.length, 2);

      // Submit UnifiedComposer -> prepends [批注 ...] lines and clears composerAnchors
      const composerInput = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(composerInput, 'Please fix both anchors');
      const sendBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(sendBtn);
      const msgCall = calls.find((c) => c.url.endsWith('/api/channels/ch_m3/messages'));
      assert.ok(msgCall);
      assert.match((msgCall.body as { content: string }).content, /\[批注 auth\.ts:L40\] Add null guard/);
      assert.match((msgCall.body as { content: string }).content, /\[批注 auth\.ts:L41\] Check expiry/);
      assert.equal(useAppStore.getState().composerAnchors.length, 0);

      // Apply to main ▾ dropdown -> Create PR modal -> PR URL link
      const applyMenuBtn = pane.querySelector('button[aria-label="展开合入策略菜单"]')!;
      await dom.click(applyMenuBtn);
      const createPrItem = Array.from(pane.querySelectorAll('[role="menuitem"]')).find((b) =>
        b.textContent?.includes('Create PR'),
      )!;
      await dom.click(createPrItem);
      const prDialog = dom.container.querySelector('[role="dialog"][aria-modal="true"]')!;
      assert.ok(prDialog);
      const prForm = prDialog.querySelector('form')!;
      await dom.submitForm(prForm);
      assert.match(prDialog.textContent ?? '', /Pull Request 已创建 \(#88\)/);
      const prLink = prDialog.querySelector('a[href="https://github.com/acme/repo/pull/88"]');
      assert.ok(prLink);
      await dom.click(
        Array.from(prDialog.querySelectorAll('button')).find((b) => b.textContent?.trim() === '完成')!,
      );

      // Apply to main ▾ -> Squash Merge
      await dom.click(pane.querySelector('button[aria-label="展开合入策略菜单"]')!);
      const squashItem = Array.from(pane.querySelectorAll('[role="menuitem"]')).find((b) =>
        b.textContent?.includes('Squash Merge'),
      )!;
      await dom.click(squashItem);
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith('/api/workspaces/ws_git/apply') &&
            (c.body as { mode: string }).mode === 'squash',
        ),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('Topbar #btn-worktree-gc + <WorktreeGcDialog /> shows 15 slots, protected badges, 还原现场, and 在 Diff 中查看', async () => {
    const calls: Array<{ method: string; url: string }> = [];
    let wtData: WorkspaceWorktreesResponse = {
      workspaceId: 'ws_git',
      maxSlots: 15,
      activeCount: 15,
      worktreeInclude: ['.env', 'config/local/'],
      snapshots: [
        {
          id: 'snap_running',
          workspaceId: 'ws_git',
          planId: 'plan_1',
          channelId: null,
          worktreePath: '/state/worktrees/ws_git/int_1',
          baseCommit: 'aaaa111',
          headCommit: 'bbbb222',
          snapshotRef: null,
          branchName: 'integration/plan_1',
          state: 'active',
          lastUsedAt: '2026-12-05T00:00:00.000Z',
          createdAt: '2026-12-05T00:00:00.000Z',
          protected: true,
          protectedReason: 'running',
          roleTag: 'BE',
          changedFilesCount: 3,
        },
        {
          id: 'snap_pinned',
          workspaceId: 'ws_git',
          planId: null,
          channelId: 'ch_pin',
          worktreePath: '/state/worktrees/ws_git/direct_ch_pin',
          baseCommit: 'cccc333',
          headCommit: 'dddd444',
          snapshotRef: null,
          branchName: 'direct/ch_pin',
          state: 'active',
          lastUsedAt: '2026-12-05T00:00:00.000Z',
          createdAt: '2026-12-05T00:00:00.000Z',
          protected: true,
          protectedReason: 'pinned',
          roleTag: 'FE',
          changedFilesCount: 1,
        },
        {
          id: 'snap_archived',
          workspaceId: 'ws_git',
          planId: 'plan_old',
          channelId: null,
          worktreePath: '/state/worktrees/ws_git/int_old',
          baseCommit: 'eeee555',
          headCommit: 'ffff666',
          snapshotRef: 'refs/delegate/snapshots/snap_archived',
          branchName: 'integration/plan_old',
          state: 'pruned',
          lastUsedAt: '2026-12-04T00:00:00.000Z',
          createdAt: '2026-12-04T00:00:00.000Z',
          protected: false,
          protectedReason: null,
          roleTag: 'QA',
          changedFilesCount: 2,
        },
      ],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_gc',
      fetchImpl: async (url, init) => {
        calls.push({ method: init?.method ?? 'GET', url });
        if (url.endsWith('/api/workspaces/ws_git/worktrees/snap_archived/restore')) {
          wtData = {
            ...wtData,
            snapshots: wtData.snapshots.map((s) =>
              s.id === 'snap_archived'
                ? {
                    ...s,
                    state: 'active',
                    worktreePath: '/state/worktrees/restored/ws_git/snap_archived',
                  }
                : s,
            ),
          };
          const res: RestoreWorktreeSnapshotResponse = {
            workspaceId: 'ws_git',
            snapshot: {
              ...wtData.snapshots[2]!,
              state: 'active',
              worktreePath: '/state/worktrees/restored/ws_git/snap_archived',
            },
            worktreePath: '/state/worktrees/restored/ws_git/snap_archived',
            activeCount: 15,
          };
          return makeJsonResponse(200, res);
        }
        if (url.endsWith('/api/workspaces/ws_git/worktrees')) {
          return makeJsonResponse(200, wtData);
        }
        if (url.includes('/api/workspaces/ws_git/diff')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_git',
            workspaceKind: 'git',
            scope: 'working_tree',
            scopeLabel: 'Working Tree',
            totalAdditions: 1,
            totalDeletions: 0,
            files: [],
            generatedAt: '2026-12-05T00:00:00.000Z',
            targetPath: '/state/worktrees/restored/ws_git/snap_archived',
            availableRoleCodes: [],
            snapshotId: 'snap_archived',
            truncated: false,
          } satisfies ScopedDiffResponse);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      worktreesByWorkspace: { ws_git: wtData },
      diffPaneCollapsed: true,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(Topbar), createElement(WorktreeGcDialog)),
      );

      const topWtBtn = dom.container.querySelector('#btn-worktree-gc')!;
      assert.ok(topWtBtn);
      assert.match(topWtBtn.textContent ?? '', /15\/15 WT/);
      await dom.click(topWtBtn);

      const dialog = dom.container.querySelector('[role="dialog"][aria-modal="true"]')!;
      assert.ok(dialog);
      const dialogText = dialog.textContent ?? '';
      assert.match(dialogText, /15 \/ 15/);
      assert.match(dialogText, /\.env/);
      assert.match(dialogText, /config\/local\//);
      assert.match(dialogText, /受保护 · 运行中/);
      assert.match(dialogText, /受保护 · 已置顶/);
      assert.equal(dialogText.includes('沙箱'), false);

      const restoreBtn = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('还原现场'),
      )!;
      assert.ok(restoreBtn);
      await dom.click(restoreBtn);
      assert.ok(
        calls.some((c) => c.url.endsWith('/api/workspaces/ws_git/worktrees/snap_archived/restore')),
      );

      const inspectBtns = Array.from(dialog.querySelectorAll('button')).filter((b) =>
        b.textContent?.includes('在 Diff 中查看'),
      );
      assert.ok(inspectBtns.length >= 3);
      await dom.click(inspectBtns[2]!);
      assert.ok(calls.some((c) => c.url.includes('snapshotId=snap_archived')));
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(useAppStore.getState().worktreeGcOpen, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('UnifiedComposer handles silent-git-init confirmation flow on folder workspace and unlocks local | worktree switcher', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const folderCh: Channel = {
      id: 'ch_folder_init',
      workspaceId: 'ws_folder',
      type: 'planner',
      title: 'Docs Thread',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'local',
      rfcRule: 'debate',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_init',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/workspaces/ws_folder/git-init')) {
          const res: SilentGitInitResponse = {
            workspace: {
              ...folderWs,
              kind: 'git',
              defaultBranch: (body as { defaultBranch?: string })?.defaultBranch ?? 'main',
            },
            initialCommit: 'abc0001',
            defaultBranch: (body as { defaultBranch?: string })?.defaultBranch ?? 'main',
          };
          return makeJsonResponse(200, res);
        }
        if (url.endsWith('/api/workspaces/ws_folder/worktrees')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_folder',
            maxSlots: 15,
            activeCount: 0,
            worktreeInclude: [],
            snapshots: [],
          } satisfies WorkspaceWorktreesResponse);
        }
        if (url.endsWith('/api/channels/ch_folder_init') && method === 'PATCH') {
          return makeJsonResponse(200, {
            channel: { ...folderCh, ...(body as object) },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [folderWs],
      selectedWorkspaceId: 'ws_folder',
      rosterAgents: [...agents],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_folder: [folderCh] },
      selectedChannelId: 'ch_folder_init',
      messagesByChannel: { ch_folder_init: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));

      // Folder workspace shows 原地读写 status pill AND 开启并发隔离保护 (静默 git init) trigger
      assert.ok(dom.container.querySelector('span.capsule-btn[role="status"]'));
      const initTrigger = Array.from(dom.container.querySelectorAll('button.capsule-btn')).find((b) =>
        b.textContent?.includes('开启并发隔离保护 (静默 git init)'),
      )!;
      assert.ok(initTrigger);

      // Open confirmation dialog and cancel first -> must NOT call git-init
      await dom.click(initTrigger);
      const modal = dom.container.querySelector('[role="dialog"][aria-modal="true"]')!;
      assert.ok(modal);
      assert.match(modal.textContent ?? '', /\/docs\/q4-prd/);
      await dom.click(
        Array.from(modal.querySelectorAll('button')).find((b) => b.textContent?.trim() === '取消')!,
      );
      assert.equal(calls.some((c) => c.url.includes('/git-init')), false);

      // Reopen and confirm -> upgrades workspace to git and unlocks Local | Worktree switcher immediately
      await dom.click(initTrigger);
      const modal2 = dom.container.querySelector('[role="dialog"][aria-modal="true"]')!;
      const confirmBtn = Array.from(modal2.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认初始化并开启隔离'),
      )!;
      await dom.click(confirmBtn);
      assert.ok(calls.some((c) => c.url.endsWith('/api/workspaces/ws_folder/git-init')));
      assert.equal(useAppStore.getState().workspaces[0]?.kind, 'git');

      // Isolation switcher button is now unlocked immediately
      const isoBtn = Array.from(dom.container.querySelectorAll('button.capsule-btn')).find(
        (b) => b.textContent?.trim() === 'Local',
      )!;
      assert.ok(isoBtn);
      await dom.click(isoBtn);
      const wtOption = Array.from(dom.container.querySelectorAll('[role="menu"] button.pop-item')).find(
        (b) => b.textContent?.includes('Worktree 隔离工作树'),
      )!;
      assert.ok(wtOption);
      await dom.click(wtOption);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'PATCH' &&
            c.url.endsWith('/api/channels/ch_folder_init') &&
            (c.body as { isolationMode?: string })?.isolationMode === 'worktree',
        ),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('reflects live workspace.files_changed -> scopedDiff (last_turn) in ChangedFilesStrip, focuses DiffReviewPane, and enforces Folder vocab + zero <13px / zero 沙箱 redlines', async () => {
    const folderCh: Channel = {
      id: 'ch_live_cf',
      workspaceId: 'ws_folder',
      type: 'planner',
      title: 'Q4 Doc Review',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'local',
      rfcRule: 'debate',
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
      scope: 'last_turn',
      scopeLabel: '本轮修订',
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
      canApply: true,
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

      // WS workspace.files_changed refreshes last_turn scopedDiff -> populates ChangedFilesStrip & opens RightWorkbench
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

      assert.ok(useAppStore.getState().scopedDiffsByKey[makeScopedDiffKey('ws_folder', 'last_turn')]);
      const docRow = Array.from(dom.container.querySelectorAll('button.changed-file-row')).find((b) =>
        b.textContent?.includes('pricing.md'),
      );
      assert.ok(docRow);

      await dom.click(docRow);
      assert.equal(useAppStore.getState().focusedDiffFilePath, 'docs/pricing.md');
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.ok(
        dom.container.querySelector('#diff-pane .diff-file-block.is-focused[data-diff-path="docs/pricing.md"]'),
      );

      // Dual Folder vocabulary & zero "沙箱" wording
      const fullText = dom.container.textContent ?? '';
      assert.match(fullText, /文档修订对比/);
      assert.match(fullText, /本轮修订/);
      assert.match(fullText, /行内修订/);
      assert.match(fullText, /双栏对照/);
      assert.match(fullText, /保留/);
      assert.match(fullText, /还原/);
      assert.match(fullText, /确认全部修订/);
      assert.equal(fullText.includes('沙箱'), false);

      // Zero <13px UI text & zero "沙箱" in CSS/M3 UI source files
      const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
      const tokensCss = readFileSync(path.join(srcDir, 'client/styles/tokens.css'), 'utf8');
      const workbenchCss = readFileSync(path.join(srcDir, 'client/styles/workbench.css'), 'utf8');
      assert.match(tokensCss, /--fs-code:\s*13px/);
      assert.match(tokensCss, /--fs-ui:\s*14px/);
      const sub13Matches = workbenchCss.match(/font-size:\s*(?:[0-9]|1[0-2])px/g);
      assert.equal(sub13Matches, null);

      for (const rel of [
        'client/components/diff/DiffReviewPane.tsx',
        'client/components/diff/DiffFileBlock.tsx',
        'client/components/diff/UnifiedDiffTable.tsx',
        'client/components/diff/SplitDiffGrid.tsx',
        'client/components/diff/InlineCommentForm.tsx',
        'client/components/diff/WorktreeGcDialog.tsx',
        'client/components/layout/RightWorkbench.tsx',
        'client/components/layout/Topbar.tsx',
        'client/components/stream/UnifiedComposer.tsx',
        'client/components/stream/ChangedFilesStrip.tsx',
      ]) {
        const src = readFileSync(path.join(srcDir, rel), 'utf8');
        assert.equal(src.includes('沙箱'), false, `${rel} must not contain 沙箱`);
        assert.equal(/fontSize:\s*['"]?(?:[0-9]|1[0-2])px/.test(src), false, `${rel} has <13px fontSize`);
      }
    } finally {
      await dom.cleanup();
    }
  });
});
