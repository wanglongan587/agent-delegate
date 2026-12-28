import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  Channel,
  DoctorReport,
  ExecutionPlan,
  PlanDetailResponse,
  RosterAgent,
  RuntimeStatusResponse,
  ScopedDiffResponse,
  Skill,
  Subtask,
  SubtaskRun,
  Workspace,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/contracts';
import { App } from '../../app/App.js';
import { RightWorkbench } from '../../app/RightWorkbench.js';
import { FileWorkbenchViewer } from './index.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from '../../shared/api/auth.js';
import { getVocab } from '../../shared/lib/vocab.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { usePlanStore } from '../plan-dag/model.js';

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
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(_url: string) {}

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(fn);
    this.listeners.set(type, existing);
  }

  send(_data: string): void {}

  close(): void {
    this.readyState = 3;
  }
}

interface DomTestContext {
  readonly window: Window;
  readonly container: HTMLElement;
  render(element: ReturnType<typeof createElement>): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  submitForm(form: HTMLFormElement): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomTestContext(options?: {
  readonly width?: number;
  readonly height?: number;
}): Promise<DomTestContext> {
  const win = new Window({
    url: 'http://127.0.0.1:4123/',
    width: options?.width ?? 1440,
    height: options?.height ?? 900,
  });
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

  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const nextValues: Record<(typeof keys)[number], unknown> = {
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
    requestAnimationFrame: (cb: (time: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
    WebSocket: StubWebSocket,
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: nextValues[key],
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
    async render(element) {
      await act(async () => {
        root.render(element);
        await flushMicrotasks();
      });
    },
    async setInputValue(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (descriptor?.set !== undefined) {
          descriptor.set.call(el, value);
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
      const descriptor = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (descriptor?.set !== undefined) {
          descriptor.set.call(el, value);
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
        const prev = prevDescriptors.get(key);
        if (prev !== undefined) {
          Object.defineProperty(globalThis, key, prev);
        } else {
          Reflect.deleteProperty(globalThis, key);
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
}

const sampleWorkspace: Workspace = {
  id: 'ws_1',
  name: 'Workbench Repo',
  kind: 'git',
  repoPath: '/repo/workbench',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_1.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
};

const sampleOfficeWorkspace: Workspace = {
  ...sampleWorkspace,
  id: 'ws_office',
  name: 'Q4-PRD',
  kind: 'folder',
  repoPath: '/docs/q4-prd',
  defaultBranch: null,
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: 'Lead Planner',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: 'Plan work.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_planner.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
  {
    id: 'ag_exec',
    displayName: 'Code Executor',
    avatar: null,
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Implementation',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'medium',
    personaPrompt: 'Write code and tests.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_exec.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
];

const samplePlan: ExecutionPlan = {
  id: 'plan_1',
  workspaceId: 'ws_1',
  plannerChannelId: 'ch_planner',
  requirementCardId: null,
  plannerAgentId: 'ag_planner',
  title: 'Deliver Right Workbench',
  summary: 'Build Studio diff review',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'dirty_snapshot',
  dirtySnapshotCommit: 'abc1234567890',
  integrationBranch: 'integration/plan_1',
  integrationWorktreePath: '/state/worktrees/integration/plan_1',
  deliverySummary: 'All right-workbench modules ready.',
  verificationNotes: 'Unit and E2E tests pass.',
  approvedAt: '2026-11-30T00:00:01.000Z',
  mergedAt: null,
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:02.000Z',
};

const sampleSubtasks: readonly Subtask[] = [
  {
    id: 'st_1',
    planId: 'plan_1',
    title: 'Implement Studio Diff',
    prompt: 'Build RightWorkbench',
    dependsOn: [],
    assigneeRosterId: 'ag_exec',
    ephemeralSpec: null,
    allowPaths: ['packages/web/src/client/components/layout/RightWorkbench.tsx'],
    verifyCommand: 'pnpm --filter @agent-delegate/web typecheck',
    optional: false,
    status: 'running',
    baseCommit: '1111111',
    subtaskBranch: 'subtask/plan_1/st_1',
    subtaskWorktreePath: '/state/worktrees/subtasks/st_1',
    cliSessionId: 'sess_1',
    sandboxPath: '/state/sandboxes/sess_1',
    latestSummary: null,
    latestReviewFeedback: null,
    mergedCommit: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:01.000Z',
  },
];

const sampleRuns: readonly SubtaskRun[] = [
  {
    id: 'srun_1',
    subtaskId: 'st_1',
    processRunId: 'pr_1',
    attemptNumber: 1,
    adapterId: 'codex',
    cliSessionId: 'sess_1',
    status: 'running',
    summary: null,
    verifyExitCode: null,
    verifyOutputTail: null,
    outOfScopePaths: [],
    reviewerFeedback: null,
    failureReason: null,
    errorMessage: null,
    startedAt: '2026-11-30T00:00:02.000Z',
    finishedAt: null,
  },
];

const samplePlanDetail: PlanDetailResponse = {
  plan: samplePlan,
  subtasks: [...sampleSubtasks],
  runs: [...sampleRuns],
  integrationWorktree: {
    planId: 'plan_1',
    workspaceId: 'ws_1',
    repoPath: '/repo/workbench',
    targetBranch: 'main',
    baseRef: 'HEAD',
    baselineMode: 'dirty_snapshot',
    dirtySnapshotCommit: 'abc1234567890',
    branchName: 'integration/plan_1',
    worktreePath: '/state/worktrees/integration/plan_1',
    status: 'active',
    createdAt: '2026-11-30T00:00:01.000Z',
    cleanedAt: null,
  },
  subtaskWorktrees: [],
};

const sampleUnifiedDiff = [
  'diff --git a/packages/web/src/client/App.tsx b/packages/web/src/client/App.tsx',
  'index 1111111..2222222 100644',
  '--- a/packages/web/src/client/App.tsx',
  '+++ b/packages/web/src/client/App.tsx',
  '@@ -1,3 +1,4 @@',
  ' export function App() {',
  '-  return null;',
  '+  return <div>Workbench</div>;',
  ' }',
].join('\n');

afterEach(() => {
  resetAllStores();
});

describe('v4 RightWorkbench (Unified/Split Diff, Vocab, Role Scope, Apply & Tauri Editor)', () => {
  it('renders unified & split diff, filters 4-scope selector, pauses subtask, applies workspace, and invokes Tauri open_external_editor', async () => {
    const diffCalls: string[] = [];
    let appliedCount = 0;
    let pausedCount = 0;
    const editorCalls: Array<{ cmd: string; args?: Record<string, unknown> }> = [];

    const makeScopedDiff = (
      workspaceId: string,
      workspaceKind: Workspace['kind'],
      scope: ScopedDiffResponse['scope'],
      planStatus: ExecutionPlan['status'] = 'ready_to_merge',
    ): ScopedDiffResponse => ({
      workspaceId,
      workspaceKind,
      scope,
      scopeLabel: scope,
      totalAdditions: 1,
      totalDeletions: 1,
      files: [
        {
          filePath: 'packages/web/src/client/App.tsx',
          status: 'modified',
          oldPath: null,
          additions: 1,
          deletions: 1,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          fileDecision: null,
          hunks: [
            {
              hunkKey: 'hunk_app_1',
              oldStart: 1,
              oldLines: 3,
              newStart: 1,
              newLines: 4,
              header: '@@ -1,3 +1,4 @@',
              decision: null,
              lines: [
                { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'export function App() {' },
                { kind: 'remove', oldLineNo: 2, newLineNo: null, content: '  return null;' },
                {
                  kind: 'add',
                  oldLineNo: null,
                  newLineNo: 2,
                  content: '  return <div>Workbench</div>;',
                },
                { kind: 'context', oldLineNo: 3, newLineNo: 3, content: '}' },
              ],
            },
          ],
        },
      ],
      generatedAt: '2026-11-30T00:00:00.000Z',
      targetPath: workspaceKind === 'folder' ? '/docs/q4-prd' : '/repo/workbench',
      availableRoleCodes: ['BE'],
      activePlanId: workspaceKind === 'folder' ? null : 'plan_1',
      planStatus: workspaceKind === 'folder' ? null : planStatus,
      targetBranch: workspaceKind === 'folder' ? null : 'main',
      canApply: true,
      truncated: false,
    });

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url) => {
        // M0 P0（07 §7）：计划作用域默认走 /api/plans/:id/diff
        if (url.includes('/api/plans/plan_1/diff')) {
          diffCalls.push(url);
          return makeJsonResponse(200, {
            planId: 'plan_1',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'integration/plan_1',
            dirtySnapshotCommit: 'abc1234567890',
            files: [
              {
                path: 'packages/web/src/client/App.tsx',
                status: 'modified',
                additions: 1,
                deletions: 1,
                previousPath: null,
              },
            ],
            unifiedDiff: sampleUnifiedDiff,
            truncated: false,
          });
        }
        if (url.includes('/api/workspaces/ws_1/diff')) {
          diffCalls.push(url);
          const parsed = new URL(url);
          const scope = (parsed.searchParams.get('scope') ??
            'last_turn') as ScopedDiffResponse['scope'];
          return makeJsonResponse(200, makeScopedDiff('ws_1', 'git', scope));
        }
        if (url.includes('/api/workspaces/ws_office/diff')) {
          diffCalls.push(url);
          const parsed = new URL(url);
          const scope = (parsed.searchParams.get('scope') ??
            'last_turn') as ScopedDiffResponse['scope'];
          return makeJsonResponse(200, makeScopedDiff('ws_office', 'folder', scope));
        }
        if (url.endsWith('/api/subtasks/st_1/pause')) {
          pausedCount += 1;
          return makeJsonResponse(200, {
            subtask: { ...sampleSubtasks[0], status: 'paused' },
            run: null,
          });
        }
        if (url.endsWith('/api/workspaces/ws_1/apply')) {
          appliedCount += 1;
          return makeJsonResponse(200, {
            workspaceId: 'ws_1',
            mode: 'merge_commit',
            applied: true,
            mergedCommit: 'fedcba9876',
            targetBranch: 'main',
            cleanedWorktreePaths: ['/state/worktrees/integration/plan_1'],
            diff: {
              ...makeScopedDiff('ws_1', 'git', 'last_turn', 'merged'),
              files: [],
              totalAdditions: 0,
              totalDeletions: 0,
              canApply: false,
            },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWorkspace, sampleOfficeWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: [...sampleAgents],
      diffPaneCollapsed: false,
    });
    usePlanStore.setState({
      // M1（07 §8.2 #7/#13）：计划通道侧栏改为摘要+全宽审阅。本用例验证非计划工作树通道
      // 的传统 diff 面板机制（统一/双栏/作用域/合入/外部编辑器），这些在非计划通道原样保留。
      plansByWorkspace: { ws_1: [] },
      selectedPlanId: null,
      planDetailsById: {},
    });
    useChatStore.setState({
      channelsByWorkspace: {
        ws_1: [
          {
            id: 'ch_planner',
            workspaceId: 'ws_1',
            type: 'planner',
            title: 'Main Planner',
            pinned: false,
            isolationMode: 'worktree',
            defaultRoleId: null,
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            plannerAgentId: 'ag_planner',
            activePlanId: null,
            createdAt: '2026-11-30T00:00:00.000Z',
            updatedAt: '2026-11-30T00:00:00.000Z',
          },
        ],
      },
      selectedChannelId: 'ch_planner',
    });

    const ssrHtml = renderToStaticMarkup(createElement(RightWorkbench));
    assert.match(ssrHtml, /代码变更/);

    const dom = await createDomTestContext();
    (dom.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string, args?: Record<string, unknown>) => {
        editorCalls.push({ cmd, args });
        return null;
      },
    };

    try {
      await dom.render(createElement(RightWorkbench));
      assert.ok(dom.container.querySelector('table.diff-code-table'));
      // M1：非计划工作树通道默认 working_tree，真实请求工作区 diff
      assert.ok(diffCalls.some((u) => u.includes('/api/workspaces/ws_1/diff')));
      const text = dom.container.textContent ?? '';
      assert.match(text, /代码变更/);
      assert.match(text, /\+1/);
      assert.match(text, /-1/);
      assert.match(text, /Workbench/);

      // Switch to 双栏对比 view
      const splitBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '双栏对比',
      );
      assert.ok(splitBtn);
      await dom.click(splitBtn);
      assert.ok(dom.container.querySelector('.diff-split-grid'));
      // 用户手动切回工作区作用域（尊重显式选择），working_tree 请求仍在
      const scopeSelect = dom.container.querySelector('select.wb-scope-select');
      assert.ok(scopeSelect);
      await dom.setSelectValue(scopeSelect as HTMLSelectElement, 'working_tree');
      assert.ok(diffCalls.some((u) => u.includes('scope=working_tree')));

      // Pause running subtask 覆盖移至子任务抽屉 / w2-05 E2E（计划通道侧栏不再内联暂停按钮）。

      // Tauri external editor menu
      const openBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '打开',
      );
      assert.ok(openBtn);
      await dom.click(openBtn);
      const cursorBtn = Array.from(globalThis.document.querySelectorAll('[role="menuitem"]')).find(
        (b) => b.textContent?.includes('Cursor IDE'),
      );
      assert.ok(cursorBtn);
      await dom.click(cursorBtn);
      assert.ok(
        editorCalls.some(
          (c) =>
            c.cmd === 'open_external_editor' &&
            c.args?.['editor'] === 'cursor' &&
            c.args?.['targetPath'] === '/repo/workbench',
        ),
      );

      // Switch to folder workspace -> verifies unified vocab in RightWorkbench
      await act(async () => {
        useAppStore.getState().selectWorkspace('ws_office');
        await flushMicrotasks();
      });
      const folderText = dom.container.textContent ?? '';
      assert.match(folderText, /代码变更/);
      assert.match(folderText, /统一视图/);
      assert.match(folderText, /双栏对比/);

      // Switch back to Git workspace and verify confirmation dialog before 合入主分支 (M12-003)
      await act(async () => {
        useAppStore.getState().selectWorkspace('ws_1');
        await flushMicrotasks();
      });
      const applyBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('合入主分支'),
      );
      assert.ok(applyBtn);
      await dom.click(applyBtn);
      assert.equal(appliedCount, 0, 'First click must open confirmation dialog with 0 API calls');
      const cancelConfirmBtn = Array.from(
        dom.container.querySelectorAll('#worktree-action-dialog button'),
      ).find((b) => b.textContent?.trim() === '取消') as HTMLButtonElement | undefined;
      assert.ok(cancelConfirmBtn, 'Confirmation dialog must offer cancel');
      await dom.click(cancelConfirmBtn);
      assert.equal(appliedCount, 0, 'Cancel must fire 0 API calls');

      await dom.click(applyBtn);
      const confirmWorktreeBtn = dom.container.querySelector(
        '#btn-worktree-confirm',
      ) as HTMLButtonElement | null;
      assert.ok(confirmWorktreeBtn, 'Confirmation button must render');
      await dom.click(confirmWorktreeBtn);
      await flushMicrotasks(4);
      assert.equal(appliedCount, 1);
      // M1：非计划通道合入走 applyWorkspace；合入后无改动，空态说真话
      assert.match(dom.container.textContent ?? '', /这个线程还没有计划，也没有改动|暂无改动文件/);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('Full v4 Studio App composition (TokenGate, Tauri silent bypass, Shortcuts, Responsive Split)', () => {
  it('bootstraps TokenGate, authenticates into Studio, toggles CommandPalette/Diff/Settings, and renders notifications', async () => {
    const runtimeStatus: RuntimeStatusResponse = {
      activeRuns: 1,
      globalMaxParallel: 4,
      perAdapterActive: { 'claude-code': 1, codex: 0, opencode: 0, pi: 0, antigravity: 0 },
      codexQuota: null,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, turns: 1 },
      latestSeqId: 5,
      activePlanRuns: 1,
    };
    const doctorReport: DoctorReport = {
      ok: true,
      scannedAt: '2026-11-30T00:00:00.000Z',
      host: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0',
        nodeVersion: 'v22.22.0',
        isWsl: false,
      },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: 'C:/state',
      git: { installed: true, executablePath: 'git', version: '2.43.0' },
      adapters: [],
      readyAdapterCount: 2,
      totalAdapterCount: 4,
    };
    const plannerChannel: Channel = {
      id: 'ch_planner',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Main Planner',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_1',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const emptySkills: readonly Skill[] = [];
    const emptyTemplates: readonly unknown[] = [];
    const emptyScenarios: readonly unknown[] = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => useAppStore.getState().token,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/health')) {
          return makeJsonResponse(200, {
            ok: true,
            pid: 123,
            version: '0.1.0',
            uptimeMs: 100,
            sqliteWal: true,
            supervisorBackend: 'process_group',
            latestSeqId: 5,
          });
        }
        if (url.endsWith('/api/runtime/status')) {
          return makeJsonResponse(200, runtimeStatus);
        }
        if (url.endsWith('/api/doctor')) {
          return makeJsonResponse(200, doctorReport);
        }
        if (url.endsWith('/api/workspaces')) {
          return makeJsonResponse(200, { workspaces: [sampleWorkspace] });
        }
        if (url.endsWith('/api/roster-agents')) {
          return makeJsonResponse(200, { agents: [...sampleAgents] });
        }
        if (url.endsWith('/api/skills')) {
          return makeJsonResponse(200, { skills: emptySkills });
        }
        if (url.endsWith('/api/room-templates')) {
          return makeJsonResponse(200, { templates: emptyTemplates });
        }
        if (url.endsWith('/api/scenarios')) {
          return makeJsonResponse(200, { scenarios: emptyScenarios });
        }
        if (url.includes('/api/permissions?status=pending')) {
          return makeJsonResponse(200, { requests: [] });
        }
        if (url.endsWith('/api/workspaces/ws_1/channels')) {
          return makeJsonResponse(200, { channels: [plannerChannel] });
        }
        if (url.endsWith('/api/workspaces/ws_1/plans')) {
          return makeJsonResponse(200, { plans: [samplePlan] });
        }
        if (url.endsWith('/api/workspaces/ws_1/requirement-cards')) {
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.endsWith('/api/channels/ch_planner')) {
          return makeJsonResponse(200, { channel: plannerChannel, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_planner/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        if (url.endsWith('/api/plans/plan_1')) {
          return makeJsonResponse(200, samplePlanDetail);
        }
        if (url.endsWith('/api/workspaces/ws_1/worktrees')) {
          const wtRes: WorkspaceWorktreesResponse = {
            workspaceId: 'ws_1',
            maxSlots: 15,
            activeCount: 3,
            worktreeInclude: ['.env'],
            snapshots: [],
          };
          return makeJsonResponse(200, wtRes);
        }
        if (url.includes('/api/workspaces/ws_1/diff')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_1',
            workspaceKind: 'git',
            scope: 'working_tree',
            scopeLabel: 'Working Tree',
            totalAdditions: 1,
            totalDeletions: 0,
            files: [
              {
                filePath: 'src/app.ts',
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
            generatedAt: '2026-11-30T00:00:00.000Z',
            availableRoleCodes: [],
            truncated: false,
          } satisfies ScopedDiffResponse);
        }
        if (url.includes('/api/plans/plan_1/diff')) {
          return makeJsonResponse(200, {
            planId: 'plan_1',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'integration/plan_1',
            dirtySnapshotCommit: null,
            files: [],
            unifiedDiff: sampleUnifiedDiff,
            truncated: false,
          });
        }
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-11-30T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        if (url.endsWith('/api/native-sessions/scan-roots')) {
          return makeJsonResponse(200, {
            includeDefaultWindowsRoots: true,
            extraRoots: [],
          });
        }
        if (url.includes('/api/native-sessions')) {
          return makeJsonResponse(200, {
            sessions: [],
            total: 0,
            bySourceCount: {
              'claude-code': 0,
              codex: 0,
              opencode: 0,
              pi: 0,
              cursor: 0,
              antigravity: 0,
            },
            ftsReady: true,
            lastScannedAt: null,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(App));

      assert.ok(dom.container.querySelector('.token-gate'));
      assert.equal(dom.container.querySelector('.left-sidebar'), null);

      const tokenInput = dom.container.querySelector(
        '#daemon-token-input',
      ) as HTMLInputElement | null;
      const form = dom.container.querySelector('form') as HTMLFormElement | null;
      assert.ok(tokenInput && form);
      await dom.setInputValue(tokenInput, 'tok_workbench_123');
      await dom.submitForm(form);
      await act(async () => {
        await flushMicrotasks(12);
      });

      assert.equal(
        dom.window.sessionStorage.getItem(SESSION_STORAGE_TOKEN_KEY),
        'tok_workbench_123',
      );
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.ok(dom.container.querySelector('#left-sidebar'));
      assert.ok(dom.container.querySelector('#center-pane'));
      assert.ok(dom.container.querySelector('#diff-pane'));
      assert.match(dom.container.textContent ?? '', /Main Planner/);

      // Select Main Planner -> diff pane remains collapsed by default until user expands via Ctrl+\
      const mainPlannerBtn = Array.from(dom.container.querySelectorAll('button.thread-item')).find(
        (b) => b.textContent?.includes('Main Planner'),
      );
      assert.ok(mainPlannerBtn);
      await dom.click(mainPlannerBtn);
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.ok(dom.container.querySelector('#diff-pane.is-collapsed'));

      // Ctrl+\ expands & collapses diff pane
      await act(async () => {
        dom.window.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true }),
        );
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      await act(async () => {
        dom.window.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true }),
        );
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.ok(dom.container.querySelector('#diff-pane.is-collapsed'));

      // Notifications stack
      await act(async () => {
        useAppStore.getState().pushNotification('info', 'Top-Right Toast', 'Studio toast');
        await flushMicrotasks();
      });
      const toastAside = dom.container.querySelector(
        'aside[aria-label="通知"]',
      ) as HTMLElement | null;
      assert.ok(toastAside);
      assert.equal(toastAside.classList.contains('toast-stack'), true);
    } finally {
      await dom.cleanup();
    }
  });

  it('handles narrow <=1023px responsive split-pane & drawer and bypasses TokenGate in Tauri Desktop mode', async () => {
    const plannerChannel: Channel = {
      id: 'ch_planner',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Main Planner',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_1',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => useAppStore.getState().token,
      fetchImpl: async (url) => {
        if (url.endsWith('/api/health')) {
          return makeJsonResponse(200, {
            ok: true,
            pid: 123,
            version: '0.1.0',
            uptimeMs: 100,
            sqliteWal: true,
            supervisorBackend: 'process_group',
            latestSeqId: 5,
          });
        }
        if (url.endsWith('/api/runtime/status')) {
          return makeJsonResponse(200, {
            activeRuns: 0,
            globalMaxParallel: 4,
            perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0, antigravity: 0 },
            codexQuota: null,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
            latestSeqId: 5,
            activePlanRuns: 0,
          } satisfies RuntimeStatusResponse);
        }
        if (url.endsWith('/api/doctor')) {
          return makeJsonResponse(200, {
            ok: true,
            scannedAt: '2026-11-30T00:00:00.000Z',
            host: {
              platform: 'win32',
              arch: 'x64',
              release: '10.0',
              nodeVersion: 'v22.22.0',
              isWsl: false,
            },
            supervisorBackend: 'process_group',
            sqliteWal: true,
            stateDir: 'C:/state',
            git: { installed: true, executablePath: 'git', version: '2.43.0' },
            adapters: [],
          });
        }
        if (url.endsWith('/api/workspaces')) {
          return makeJsonResponse(200, { workspaces: [sampleWorkspace] });
        }
        if (url.endsWith('/api/roster-agents')) {
          return makeJsonResponse(200, { agents: [...sampleAgents] });
        }
        if (url.endsWith('/api/skills')) {
          return makeJsonResponse(200, { skills: [] });
        }
        if (url.endsWith('/api/room-templates')) {
          return makeJsonResponse(200, { templates: [] });
        }
        if (url.endsWith('/api/scenarios')) {
          return makeJsonResponse(200, { scenarios: [] });
        }
        if (url.includes('/api/permissions?status=pending')) {
          return makeJsonResponse(200, { requests: [] });
        }
        if (url.endsWith('/api/workspaces/ws_1/channels')) {
          return makeJsonResponse(200, { channels: [plannerChannel] });
        }
        if (url.endsWith('/api/workspaces/ws_1/plans')) {
          return makeJsonResponse(200, { plans: [samplePlan] });
        }
        if (url.endsWith('/api/workspaces/ws_1/requirement-cards')) {
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.endsWith('/api/channels/ch_planner')) {
          return makeJsonResponse(200, { channel: plannerChannel, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_planner/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        if (url.endsWith('/api/plans/plan_1')) {
          return makeJsonResponse(200, samplePlanDetail);
        }
        if (url.endsWith('/api/workspaces/ws_1/worktrees')) {
          const wtRes: WorkspaceWorktreesResponse = {
            workspaceId: 'ws_1',
            maxSlots: 15,
            activeCount: 3,
            worktreeInclude: ['.env'],
            snapshots: [],
          };
          return makeJsonResponse(200, wtRes);
        }
        if (url.includes('/api/workspaces/ws_1/diff')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_1',
            workspaceKind: 'git',
            scope: 'working_tree',
            scopeLabel: 'Working Tree',
            totalAdditions: 1,
            totalDeletions: 0,
            files: [
              {
                filePath: 'src/app.ts',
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
            generatedAt: '2026-11-30T00:00:00.000Z',
            availableRoleCodes: [],
            truncated: false,
          } satisfies ScopedDiffResponse);
        }
        if (url.includes('/api/plans/plan_1/diff')) {
          return makeJsonResponse(200, {
            planId: 'plan_1',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'integration/plan_1',
            dirtySnapshotCommit: null,
            files: [
              {
                filePath: 'src/narrow.ts',
                status: 'modified',
                additions: 1,
                deletions: 0,
                isBinary: false,
                fileDecision: null,
                hunks: [],
              },
            ],
            unifiedDiff: sampleUnifiedDiff,
            truncated: false,
          });
        }
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-11-30T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    // 1. Narrow 900x800 browser viewport: hashchange + split switcher + drawer
    const domNarrow = await createDomTestContext({ width: 900, height: 800 });
    try {
      await domNarrow.render(createElement(App));
      assert.ok(domNarrow.container.querySelector('.token-gate'));

      await act(async () => {
        domNarrow.window.location.hash = '#token=valid_hash_tok';
        domNarrow.window.dispatchEvent(new domNarrow.window.Event('hashchange'));
        await flushMicrotasks(12);
      });
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(domNarrow.window.location.hash, '');

      // Narrow viewport defaults diffPaneCollapsed = true and splitActivePane = 'stream'
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.equal(
        domNarrow.container.querySelector('.app-shell')?.getAttribute('data-split-pane'),
        'stream',
      );

      // Select Main Planner channel (conditional diff switcher only shows for active channel with changes)
      const mainPlannerBtn = Array.from(
        domNarrow.container.querySelectorAll('button.thread-item'),
      ).find((b) => b.textContent?.includes('Main Planner'));
      assert.ok(mainPlannerBtn);
      await domNarrow.click(mainPlannerBtn);

      // Click "变更" in topbar split switcher
      const diffSwitchBtn = Array.from(
        domNarrow.container.querySelectorAll('#split-pane-switch button'),
      ).find((b) => b.textContent?.trim() === '变更');
      assert.ok(diffSwitchBtn);
      await domNarrow.click(diffSwitchBtn);
      assert.equal(
        domNarrow.container.querySelector('.app-shell')?.getAttribute('data-split-pane'),
        'diff',
      );

      // Open & close mobile drawer via sidebar toggle and Escape
      const sidebarToggle = domNarrow.container.querySelector('#btn-toggle-sidebar');
      assert.ok(sidebarToggle);
      await domNarrow.click(sidebarToggle);
      assert.equal(useAppStore.getState().mobileDrawerOpen, true);
      assert.ok(domNarrow.container.querySelector('#left-sidebar.is-drawer-open'));

      await act(async () => {
        domNarrow.window.dispatchEvent(
          new domNarrow.window.KeyboardEvent('keydown', { key: 'Escape' }),
        );
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().mobileDrawerOpen, false);
    } finally {
      await domNarrow.cleanup();
    }

    // 2. Tauri Desktop silent TokenGate bypass inside <App />
    resetAllStores();
    setSharedApiClient(api);
    const domTauri = await createDomTestContext({ width: 1440, height: 900 });
    (domTauri.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string) => {
        if (cmd === 'get_daemon_connection') {
          return {
            baseUrl: 'http://127.0.0.1:4123',
            wsUrl: 'ws://127.0.0.1:4123/ws',
            token: 'tauri_silent_tok',
          };
        }
        return null;
      },
      transformCallback: () => 1,
      unregisterCallback: () => {},
    };
    try {
      await domTauri.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(12);
      });
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(domTauri.container.querySelector('.token-gate'), null);
      assert.ok(domTauri.container.querySelector('#left-sidebar'));
    } finally {
      await domTauri.cleanup();
    }
  });
});

describe('M0 hemostasis regressions (review F1/F3: gate scope-decoupled, honest failure empty state)', () => {
  const viewerBaseProps = {
    workspace: sampleWorkspace,
    channelId: 'ch_planner',
    vocab: getVocab(sampleWorkspace),
    activeTab: null,
    forceEmptyQuickOpen: false,
    recentFiles: [],
    knownFiles: new Set<string>(),
    knownTopLevelDirs: new Set<string>(),
    scopedDiff: undefined,
    activeDiffScope: 'all_plan' as const,
    diffViewMode: 'unified' as const,
    focusedDiffFilePath: null,
    loadingDiff: false,
    diffError: null,
    hasActivePlan: true,
    planDiffNotice: null,
    mergeGateReason: null,
    onOpenSystemLog: () => {},
    pendingMarkKey: null,
    activePlanDetail: undefined,
    isWorktreeChannel: false,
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
  };

  it('F3: load failure with no cached data shows error + retry + view-logs, never 「暂无」 lies', async () => {
    const dom = await createDomTestContext();
    try {
      // M1：计划通道侧栏改为摘要（错误态在全宽审阅）；本用例验证非计划通道传统面板的加载失败态。
      await dom.render(
        createElement(FileWorkbenchViewer, {
          ...viewerBaseProps,
          hasActivePlan: false,
          diffError: '实时代码对比请求失败，请重试。',
        }),
      );
      const text = dom.container.textContent ?? '';
      assert.equal(text.includes('暂无文件变更'), false);
      assert.match(text, /加载失败|加载异常/);
      assert.match(text, /实时代码对比请求失败/);
      const buttons = Array.from(dom.container.querySelectorAll('button')).map((b) =>
        (b.textContent ?? '').trim(),
      );
      assert.ok(buttons.some((t) => t.includes('重试')));
      assert.ok(buttons.some((t) => t.includes('查看日志')));
    } finally {
      await dom.cleanup();
    }
  });

  it('no-plan thread empty state is honest; plan thread without detail shows loading summary', async () => {
    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement(FileWorkbenchViewer, { ...viewerBaseProps, hasActivePlan: false }),
      );
      assert.match(dom.container.textContent ?? '', /这个线程还没有计划/);
      // M1（#7/#13）：计划通道 detail 未到时走摘要加载态，不再回落旧面板。
      await dom.render(
        createElement(FileWorkbenchViewer, { ...viewerBaseProps, hasActivePlan: true }),
      );
      assert.match(dom.container.textContent ?? '', /正在加载计划变更|正在准备计划摘要/);
    } finally {
      await dom.cleanup();
    }
  });

  it('F1: merge gate stays closed in working_tree scope while plan is running (no scope-switch bypass)', async () => {
    const runningPlan: ExecutionPlan = { ...samplePlan, status: 'running' };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m0',
      fetchImpl: async (url) => {
        if (url.includes('/api/plans/plan_1/review')) {
          return makeJsonResponse(200, { planId: 'plan_1', decisions: [], mergeReadiness: null });
        }
        if (url.includes('/api/plans/plan_1/diff')) {
          return makeJsonResponse(200, {
            planId: 'plan_1',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'integration/plan_1',
            dirtySnapshotCommit: null,
            files: [],
            unifiedDiff: '',
            truncated: false,
          });
        }
        if (url.includes('/api/workspaces/ws_1/diff')) {
          const parsed = new URL(url);
          const scope = (parsed.searchParams.get('scope') ??
            'working_tree') as ScopedDiffResponse['scope'];
          return makeJsonResponse(200, {
            workspaceId: 'ws_1',
            workspaceKind: 'git',
            scope,
            scopeLabel: scope,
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
            generatedAt: '2026-11-30T00:00:00.000Z',
            targetPath: '/repo/workbench',
            availableRoleCodes: [],
            activePlanId: 'plan_1',
            planStatus: 'running',
            canApply: false,
            truncated: false,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: [...sampleAgents],
      diffPaneCollapsed: false,
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [runningPlan] },
      selectedPlanId: 'plan_1',
      planDetailsById: { plan_1: { ...samplePlanDetail, plan: runningPlan } },
    });
    useChatStore.setState({
      channelsByWorkspace: {
        ws_1: [
          {
            id: 'ch_planner',
            workspaceId: 'ws_1',
            type: 'planner',
            title: 'M0 Gate Thread',
            pinned: false,
            isolationMode: 'worktree',
            defaultRoleId: null,
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            plannerAgentId: 'ag_planner',
            activePlanId: 'plan_1',
            createdAt: '2026-11-30T00:00:00.000Z',
            updatedAt: '2026-11-30T00:00:00.000Z',
          },
        ],
      },
      selectedChannelId: 'ch_planner',
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(8);
      const pane = dom.container.querySelector('#diff-pane')!;
      // D2-A / M11-008：紧凑侧栏不挂载合入页脚；进入全宽审阅后承载计划审阅与合入 gate（执行中禁用 #btn-review-merge），
      // 即使切换到 working_tree 作用域也绝不暴露裸工作树「合入主分支」，防止绕过计划合入 gate。
      assert.ok(
        pane.querySelector('.wb-all-changes-pane[data-diff-scope="all_plan"]'),
        'plan channel renders all_plan diff view',
      );
      assert.equal(
        pane.querySelector('#btn-review-merge'),
        null,
        'compact sidebar omits merge footer per D2-A',
      );
      const maxBtn = pane.querySelector('#btn-wb-maximize') as HTMLButtonElement | null;
      assert.ok(maxBtn, 'compact sidebar exposes maximize button to enter full-width review');
      await dom.click(maxBtn);
      await flushMicrotasks(8);
      const planMergeBtn = pane.querySelector('#btn-review-merge') as HTMLButtonElement | null;
      assert.ok(
        planMergeBtn && planMergeBtn.disabled,
        'plan merge button stays disabled while plan is running',
      );
      const exitMaxBtn = pane.querySelector('#btn-wb-maximize') as HTMLButtonElement | null;
      if (exitMaxBtn !== null) {
        await dom.click(exitMaxBtn);
        await flushMicrotasks(8);
      }
      const scopeSel = pane.querySelector('select.wb-scope-select') as HTMLSelectElement;
      assert.ok(scopeSel, 'scope selector visible for scope inspection');
      assert.equal(scopeSel.value, 'all_plan');
      await dom.setSelectValue(scopeSel, 'working_tree');
      await flushMicrotasks(8);
      const mergeBtn = Array.from(pane.querySelectorAll('button')).find(
        (b) =>
          (b.textContent ?? '').includes('合入主分支') ||
          (b.textContent ?? '').includes('合入 main'),
      );
      assert.equal(
        mergeBtn,
        undefined,
        'no merge button in plan-channel sidebar even after switching to working_tree',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('F2/N1: explicit scope choice is restored when switching back to a channel', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m0b',
      fetchImpl: async (url) => {
        if (url.includes('/api/plans/') && url.includes('/diff')) {
          return makeJsonResponse(200, {
            planId: url.includes('plan_2') ? 'plan_2' : 'plan_1',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'integration',
            dirtySnapshotCommit: null,
            files: [],
            unifiedDiff: '',
            truncated: false,
          });
        }
        if (url.includes('/api/workspaces/ws_1/diff')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_1',
            workspaceKind: 'git',
            scope: 'working_tree',
            scopeLabel: 'working_tree',
            totalAdditions: 0,
            totalDeletions: 0,
            files: [],
            generatedAt: '2026-11-30T00:00:00.000Z',
            targetPath: '/repo/workbench',
            availableRoleCodes: [],
            activePlanId: null,
            planStatus: null,
            canApply: false,
            truncated: false,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: [...sampleAgents],
      diffPaneCollapsed: false,
    });
    usePlanStore.setState({
      // M1：作用域选择器保留于非计划通道；本用例验证非计划通道的作用域显式选择恢复。
      plansByWorkspace: { ws_1: [] },
      selectedPlanId: null,
      planDetailsById: {},
    });
    const mkChannel = (id: string, planId: string | null): Channel => ({
      id,
      workspaceId: 'ws_1',
      type: 'planner',
      title: id,
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_planner',
      activePlanId: planId,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [mkChannel('ch_a', null), mkChannel('ch_b', null)] },
      selectedChannelId: 'ch_a',
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(8);
      const scopeValue = (): string =>
        (dom.container.querySelector('select.wb-scope-select') as HTMLSelectElement).value;
      assert.equal(scopeValue(), 'working_tree', 'non-plan channel defaults to working_tree');
      await dom.setSelectValue(
        dom.container.querySelector('select.wb-scope-select') as HTMLSelectElement,
        'last_turn',
      );
      await flushMicrotasks(6);
      assert.equal(scopeValue(), 'last_turn');

      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_b' });
        await flushMicrotasks(8);
      });
      assert.equal(scopeValue(), 'working_tree', 'other channel gets its own default');

      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_a' });
        await flushMicrotasks(8);
      });
      assert.equal(scopeValue(), 'last_turn', 'explicit choice restored on switch-back');
    } finally {
      await dom.cleanup();
    }
  });
});
