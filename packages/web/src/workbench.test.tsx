import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  Channel,
  DoctorReport,
  ExecutionPlan,
  IntegrationWorktree,
  PlanDetailResponse,
  PlanDiffResponse,
  RoomTemplate,
  RosterAgent,
  RuntimeStatusResponse,
  Skill,
  Subtask,
  SubtaskLogsResponse,
  SubtaskRun,
  Workspace,
} from '@agent-delegate/shared';
import { App } from './client/App.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { ExecutionStreamTab } from './client/components/right/ExecutionStreamTab.js';
import { PlanDagTab } from './client/components/right/PlanDagTab.js';
import { TotalDiffTab } from './client/components/right/TotalDiffTab.js';
import { ApiClient } from './client/lib/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from './client/lib/auth.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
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
  private readonly listeners = new Map<string, Array<(ev: unknown) => void>>();

  constructor(_url: string) {
    // No-op socket for isolated DOM tests
  }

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
  const prevCanvasGetContext = Object.getOwnPropertyDescriptor(
    win.HTMLCanvasElement.prototype,
    'getContext',
  );

  Object.defineProperty(win.HTMLCanvasElement.prototype, 'getContext', {
    value: () => ({
      font: '',
      measureText: (text: string) => ({ width: text.length * 7 }),
    }),
    configurable: true,
    writable: true,
  });

  const nextValues: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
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
    requestAnimationFrame: (cb: (time: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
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
      if (prevCanvasGetContext !== undefined) {
        Object.defineProperty(win.HTMLCanvasElement.prototype, 'getContext', prevCanvasGetContext);
      }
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
  repoPath: '/repo/workbench',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  memoryPath: '/state/memories/workspaces/ws_1.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: 'Lead Planner',
    avatar: '🧭',
    specialtySummary: 'Architecture',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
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
    avatar: '⚙️',
    specialtySummary: 'Implementation',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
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
  summary: 'Build DAG, Stream, and Diff views',
  status: 'running',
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
    title: 'Implement DAG Canvas',
    prompt: 'Build PlanDagTab with React Flow',
    dependsOn: [],
    assigneeRosterId: 'ag_exec',
    ephemeralSpec: null,
    allowPaths: ['packages/web/src/client/components/right/PlanDagTab.tsx'],
    verifyCommand: 'pnpm --filter @agent-delegate/web typecheck',
    optional: false,
    status: 'running',
    baseCommit: '1111111',
    subtaskBranch: 'subtask/plan_1/st_1',
    subtaskWorktreePath: '/state/worktrees/subtasks/st_1',
    cliSessionId: 'sess_1',
    sandboxPath: '/state/sandboxes/sess_1',
    latestSummary: null,
    latestReviewFeedback: 'Ensure allowPaths badges are compact.',
    mergedCommit: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:01.000Z',
  },
  {
    id: 'st_2',
    planId: 'plan_1',
    title: 'Wire Total Diff',
    prompt: 'Build TotalDiffTab with git-diff-view',
    dependsOn: ['st_1'],
    assigneeRosterId: null,
    ephemeralSpec: {
      displayName: 'Diff Specialist',
      adapterId: 'opencode',
      model: 'openai/gpt-5',
      personaPrompt: 'Focus on diff rendering.',
      skillIds: [],
    },
    allowPaths: ['packages/web/src/client/components/right/TotalDiffTab.tsx'],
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

describe('PlanDagTab', () => {
  it('renders @xyflow/react DAG graph, toggles Kanban summary, and triggers plan & subtask steering', async () => {
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        const parsedBody =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        calls.push({ url, body: parsedBody });

        if (url.endsWith('/api/plans/plan_1/pause')) {
          return makeJsonResponse(200, {
            plan: { ...samplePlan, status: 'paused' },
            subtasks: [...sampleSubtasks],
          });
        }
        if (url.endsWith('/api/plans/plan_1/resume')) {
          return makeJsonResponse(200, {
            plan: { ...samplePlan, status: 'running' },
            subtasks: [...sampleSubtasks],
          });
        }
        if (url.endsWith('/api/plans/plan_1/cancel')) {
          return makeJsonResponse(200, {
            plan: { ...samplePlan, status: 'cancelled' },
            subtasks: [...sampleSubtasks],
            cleanedWorktreePaths: ['/state/worktrees/integration/plan_1'],
          });
        }
        if (url.endsWith('/api/subtasks/st_1/pause')) {
          return makeJsonResponse(200, {
            subtask: { ...sampleSubtasks[0], status: 'paused' },
            run: null,
          });
        }
        if (url.endsWith('/api/subtasks/st_1/continue')) {
          return makeJsonResponse(200, {
            subtask: { ...sampleSubtasks[0], status: 'running' },
            run: sampleRuns[0],
          });
        }
        if (url.endsWith('/api/subtasks/st_1/reassign')) {
          return makeJsonResponse(200, {
            subtask: { ...sampleSubtasks[0], assigneeRosterId: 'ag_planner' },
            run: sampleRuns[0],
          });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      selectedWorkspaceId: 'ws_1',
      rosterAgents: [...sampleAgents],
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [samplePlan] },
      selectedPlanId: 'plan_1',
      planDetailsById: { plan_1: samplePlanDetail },
      selectedSubtaskId: 'st_1',
    });

    // SSR smoke check (React 19 renders server snapshot without crashing)
    const ssrHtml = renderToStaticMarkup(createElement(PlanDagTab));
    assert.match(ssrHtml, /暂未选择执行计划/);

    const dom = await createDomTestContext();
    try {
      let inspectedLogsFor: string | null = null;
      let inspectedDiffFor: string | null = null;
      await dom.render(
        createElement(PlanDagTab, {
          onInspectSubtaskLogs: (id) => {
            inspectedLogsFor = id;
          },
          onInspectSubtaskDiff: (id) => {
            inspectedDiffFor = id;
          },
        }),
      );

      assert.ok(dom.container.querySelector('.react-flow'));
      const renderedText = dom.container.textContent ?? '';
      assert.match(renderedText, /Implement DAG Canvas/);
      assert.match(renderedText, /Wire Total Diff/);
      assert.match(renderedText, /Diff Specialist/);
      assert.match(renderedText, /临时专家/);
      assert.match(renderedText, /1 次运行/);

      // Toggle to Kanban view
      const kanbanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('看板'),
      );
      assert.ok(kanbanBtn);
      await dom.click(kanbanBtn);
      assert.ok(dom.container.querySelector('.kanban-board'));
      assert.match(dom.container.textContent ?? '', /层级 1/);

      // Quick-links
      const logsBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '查看执行流',
      );
      const diffBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '查看 Diff',
      );
      assert.ok(logsBtn);
      assert.ok(diffBtn);
      await dom.click(logsBtn);
      await dom.click(diffBtn);
      assert.equal(inspectedLogsFor, 'st_1');
      assert.equal(inspectedDiffFor, 'st_1');

      // Subtask steering: Pause -> Continue with feedback & resetSession
      const pauseStBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '暂停',
      );
      assert.ok(pauseStBtn);
      await dom.click(pauseStBtn);

      const feedbackInput = dom.container.querySelector(
        'input[aria-label="继续执行反馈"]',
      ) as HTMLInputElement | null;
      const continueStBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '继续',
      );
      assert.ok(feedbackInput);
      assert.ok(continueStBtn);
      await dom.setInputValue(feedbackInput, 'Check edge cases');
      await dom.click(continueStBtn);

      const continueCall = calls.find((c) => c.url.endsWith('/api/subtasks/st_1/continue'));
      assert.equal(continueCall?.body?.['feedback'], 'Check edge cases');

      // Reassign subtask (toggle Roster vs Ephemeral, then confirm Ephemeral)
      const reassignToggleBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '重派',
      );
      assert.ok(reassignToggleBtn);
      await dom.click(reassignToggleBtn);
      const ephTabBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '临时专家',
      );
      assert.ok(ephTabBtn);
      await dom.click(ephTabBtn);
      const ephNameInput = dom.container.querySelector(
        'input[aria-label="临时专家名称"]',
      ) as HTMLInputElement | null;
      const ephPersonaInput = dom.container.querySelector(
        'textarea[aria-label="临时专家角色提示词"]',
      ) as HTMLTextAreaElement | null;
      assert.ok(ephNameInput);
      assert.ok(ephPersonaInput);
      await dom.setInputValue(ephNameInput, 'Hotfix Agent');
      await dom.setInputValue(ephPersonaInput, 'Fix remaining issues.');
      const confirmReassignBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认重派'),
      );
      assert.ok(confirmReassignBtn);
      await dom.click(confirmReassignBtn);
      const reassignCall = calls.find((c) => c.url.endsWith('/api/subtasks/st_1/reassign'));
      assert.ok(reassignCall);
      assert.equal(reassignCall.body?.['keepChanges'], true);

      // Plan-level Pause -> Resume -> Cancel
      const pausePlanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('暂停计划'),
      );
      assert.ok(pausePlanBtn);
      await dom.click(pausePlanBtn);

      const resumePlanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('继续计划'),
      );
      assert.ok(resumePlanBtn);
      await dom.click(resumePlanBtn);

      const cancelPlanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('取消计划'),
      );
      assert.ok(cancelPlanBtn);
      await dom.click(cancelPlanBtn);
      const cancelCall = calls.find((c) => c.url.endsWith('/api/plans/plan_1/cancel'));
      assert.equal(cancelCall?.body?.['cleanupWorktrees'], true);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('ExecutionStreamTab', () => {
  it('renders live tool-call timeline, thinking/text deltas, and fetches structured subtask logs', async () => {
    const requestedUrls: string[] = [];
    const logsResponse: SubtaskLogsResponse = {
      subtaskId: 'st_1',
      run: sampleRuns[0] ?? null,
      entries: [
        {
          seq: 1,
          ts: '2026-11-30T00:00:03.000Z',
          stream: 'canonical',
          text: '{"type":"turn_started"}',
          event: {
            type: 'turn_started',
            runId: 'srun_1',
            sessionId: 'sess_1',
            timestamp: '2026-11-30T00:00:03.000Z',
            adapterId: 'codex',
          },
        },
        {
          seq: 2,
          ts: '2026-11-30T00:00:04.000Z',
          stream: 'verify',
          text: 'All 4 checks passed',
        },
      ],
      verifyOutputTail: 'typecheck ok (0 errors)',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.includes('/api/subtasks/st_1/logs')) {
          return makeJsonResponse(200, logsResponse);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ selectedWorkspaceId: 'ws_1' });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [samplePlan] },
      selectedPlanId: 'plan_1',
      planDetailsById: { plan_1: samplePlanDetail },
      selectedSubtaskId: 'st_1',
      liveSubtaskEventsByRunId: {
        srun_1: [
          {
            type: 'thinking_delta',
            runId: 'srun_1',
            sessionId: 'sess_1',
            timestamp: '2026-11-30T00:00:02.100Z',
            delta: 'Checking imports...',
          },
          {
            type: 'tool_call_started',
            runId: 'srun_1',
            sessionId: 'sess_1',
            timestamp: '2026-11-30T00:00:02.200Z',
            toolCallId: 'tc_1',
            toolName: 'read_file',
            category: 'read',
            input: { path: 'packages/web/src/client/App.tsx' },
            rawPointer: { filePath: '/logs/srun_1/agent.jsonl', byteOffset: 0, byteLength: 128 },
          },
          {
            type: 'tool_call_finished',
            runId: 'srun_1',
            sessionId: 'sess_1',
            timestamp: '2026-11-30T00:00:02.400Z',
            toolCallId: 'tc_1',
            toolName: 'read_file',
            category: 'read',
            output: 'OK',
            isError: false,
            rawPointer: { filePath: '/logs/srun_1/agent.jsonl', byteOffset: 128, byteLength: 64 },
          },
          {
            type: 'text_delta',
            runId: 'srun_1',
            sessionId: 'sess_1',
            timestamp: '2026-11-30T00:00:02.500Z',
            delta: 'Implemented PlanDagTab cleanly.',
          },
        ],
      },
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(ExecutionStreamTab));

      assert.ok(requestedUrls.some((u) => u.includes('/api/subtasks/st_1/logs?runId=srun_1&tailLines=200')));
      const text = dom.container.textContent ?? '';
      assert.match(text, /Checking imports\.\.\./);
      assert.match(text, /Implemented PlanDagTab cleanly\./);
      assert.match(text, /read_file/);
      assert.match(text, /typecheck ok/);
      assert.match(text, /turn_started \(codex\)/);

      const tailSelect = dom.container.querySelector(
        'select[aria-label="日志末尾行数"]',
      ) as HTMLSelectElement | null;
      assert.ok(tailSelect);
      await dom.setSelectValue(tailSelect, '500');
      assert.ok(requestedUrls.some((u) => u.includes('tailLines=500')));
    } finally {
      await dom.cleanup();
    }
  });
});

describe('TotalDiffTab', () => {
  it('renders @git-diff-view/react unified diff, subtask filter, dirtySnapshotCommit badge, conflict banner, and safe malformed fallback', async () => {
    const diffCalls: string[] = [];
    const fullDiff: PlanDiffResponse = {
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
    };
    const malformedDiff: PlanDiffResponse = {
      planId: 'plan_1',
      subtaskId: 'st_1',
      baseRef: 'HEAD',
      headRef: 'subtask/plan_1/st_1',
      dirtySnapshotCommit: null,
      files: [],
      unifiedDiff: 'not-a-valid-unified-diff-hunk',
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url) => {
        if (url.includes('/api/plans/plan_1/diff')) {
          diffCalls.push(url);
          if (url.includes('subtaskId=st_1')) {
            return makeJsonResponse(200, malformedDiff);
          }
          return makeJsonResponse(200, fullDiff);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ selectedWorkspaceId: 'ws_1' });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [samplePlan] },
      selectedPlanId: 'plan_1',
      planDetailsById: { plan_1: samplePlanDetail },
      planDiffsByKey: { plan_1: fullDiff },
      mergeConflictsByPlanId: {
        plan_1: [
          {
            planId: 'plan_1',
            subtaskId: 'st_2',
            integrationBranch: 'integration/plan_1',
            subtaskBranch: 'subtask/plan_1/st_2',
            conflictFiles: ['packages/web/src/client/App.tsx'],
          },
        ],
      },
    });

    const ssrHtml = renderToStaticMarkup(createElement(TotalDiffTab));
    assert.match(ssrHtml, /暂无可查看的计划 Diff/);

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(TotalDiffTab));
      assert.ok(dom.container.querySelector('[data-component="git-diff-view"]'));
      const diffText = dom.container.textContent ?? '';
      assert.match(diffText, /脏工作区快照: abc1234/);
      assert.match(diffText, /检测到合并冲突/);
      assert.match(diffText, /Workbench/);

      // Verify long git ref badge carries badge-wrap class (AUD-P2-06)
      const refBadge = Array.from(dom.container.querySelectorAll('.badge')).find((el) =>
        el.textContent?.includes('HEAD..integration/plan_1'),
      );
      assert.ok(refBadge);
      assert.ok(refBadge.classList.contains('badge-wrap'));

      // Toggle to Split diff view mode
      const splitBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '双栏对比',
      );
      assert.ok(splitBtn);
      await dom.click(splitBtn);
      assert.ok(dom.container.querySelector('[data-component="git-diff-view"]'));

      // Filter by st_1 returning malformed diff text -> graceful fallback without crash
      const filterSelect = dom.container.querySelector(
        'select[aria-label="按子任务筛选 Diff"]',
      ) as HTMLSelectElement | null;
      assert.ok(filterSelect);
      await dom.setSelectValue(filterSelect, 'st_1');
      assert.ok(diffCalls.some((u) => u.includes('subtaskId=st_1')));
      assert.match(dom.container.textContent ?? '', /not-a-valid-unified-diff-hunk/);
    } finally {
      await dom.cleanup();
    }
  });

  it('executes Merge Plan and Create PR on ready_to_merge and enforces post-GC guard', async () => {
    let diffCallsAfterReady = 0;
    const readyPlan: ExecutionPlan = {
      ...samplePlan,
      status: 'ready_to_merge',
    };
    const mergedPlan: ExecutionPlan = {
      ...readyPlan,
      status: 'merged',
      mergedAt: '2026-11-30T00:05:00.000Z',
    };
    const cleanedIntegration: IntegrationWorktree = {
      ...samplePlanDetail.integrationWorktree!,
      status: 'cleaned',
      cleanedAt: '2026-11-30T00:05:00.000Z',
    };

    let mergeBody: Record<string, unknown> | undefined;
    let prBody: Record<string, unknown> | undefined;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/plans/plan_1/diff')) {
          diffCallsAfterReady += 1;
          return makeJsonResponse(200, {
            planId: 'plan_1',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'integration/plan_1',
            dirtySnapshotCommit: 'abc1234567890',
            files: [],
            unifiedDiff: sampleUnifiedDiff,
            truncated: false,
          });
        }
        if (url.endsWith('/api/plans/plan_1/create-pr')) {
          prBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return makeJsonResponse(200, {
            plan: readyPlan,
            headBranch: 'integration/plan_1',
            baseBranch: 'main',
            remote: 'origin',
            prUrl: 'https://github.com/org/repo/pull/42',
            prNumber: 42,
            commandRan: 'gh pr create --draft',
          });
        }
        if (url.endsWith('/api/plans/plan_1/merge')) {
          mergeBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return makeJsonResponse(200, {
            plan: mergedPlan,
            mergedCommit: 'fedcba9876543',
            targetBranch: 'main',
            cleanedWorktreePaths: ['/state/worktrees/integration/plan_1'],
          });
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({ selectedWorkspaceId: 'ws_1' });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [readyPlan] },
      selectedPlanId: 'plan_1',
      planDetailsById: { plan_1: { ...samplePlanDetail, plan: readyPlan } },
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(TotalDiffTab));
      assert.equal(diffCallsAfterReady, 1);

      const strategySelect = dom.container.querySelector(
        'select[aria-label="合并策略"]',
      ) as HTMLSelectElement | null;
      const msgInput = dom.container.querySelector(
        'input[aria-label="合并提交说明"]',
      ) as HTMLInputElement | null;
      assert.ok(strategySelect);
      assert.ok(msgInput);

      await dom.setSelectValue(strategySelect, 'squash');
      await dom.setInputValue(msgInput, 'feat: deliver workbench');

      const prBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('创建 PR'),
      );
      assert.ok(prBtn);
      await dom.click(prBtn);
      assert.equal(prBody?.['remote'], 'origin');
      assert.match(dom.container.textContent ?? '', /github\.com\/org\/repo\/pull\/42/);

      const mergeBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('合入主分支'),
      );
      assert.ok(mergeBtn);
      await dom.click(mergeBtn);
      assert.equal(mergeBody?.['strategy'], 'squash');
      assert.equal(mergeBody?.['commitMessage'], 'feat: deliver workbench');
      assert.equal(mergeBody?.['cleanupWorktrees'], true);

      // Post-GC guard: merged plan must show post-merge summary & never re-fetch diff
      assert.match(dom.container.textContent ?? '', /计划已合入且 Worktree 已清理/);
      assert.match(dom.container.textContent ?? '', /fedcba9876543/);
      assert.equal(diffCallsAfterReady, 1);

      // Also verify cleaned integrationWorktree guard on a non-merged plan
      await act(async () => {
        usePlanStore.setState({
          plansByWorkspace: { ws_1: [readyPlan] },
          planDetailsById: {
            plan_1: { ...samplePlanDetail, plan: readyPlan, integrationWorktree: cleanedIntegration },
          },
        });
      });
      await dom.render(createElement(TotalDiffTab));
      assert.match(dom.container.textContent ?? '', /集成 Worktree 已清理（GC 后摘要）/);
      assert.equal(diffCallsAfterReady, 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('supports Cleanup worktrees after PR while keeping PR card visible, plus Workspace Memory save checkboxes (AUD-P2-02, AUD-P2-08)', async () => {
    const readyPlan: ExecutionPlan = {
      ...samplePlan,
      status: 'ready_to_merge',
    };
    let prBody: Record<string, unknown> | undefined;
    let savedMemoryMarkdown: string | undefined;
    let memoryGetCount = 0;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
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
        if (url.endsWith('/api/plans/plan_1/create-pr')) {
          prBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return makeJsonResponse(200, {
            plan: {
              ...readyPlan,
              integrationBranch: null,
              integrationWorktreePath: null,
            },
            headBranch: 'integration/plan_1',
            baseBranch: 'main',
            remote: 'origin',
            prUrl: 'https://github.com/org/repo/pull/88',
            prNumber: 88,
            commandRan: 'gh pr create',
          });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory') && (init?.method ?? 'GET') === 'GET') {
          memoryGetCount += 1;
          return makeJsonResponse(200, {
            memory: {
              workspaceId: 'ws_1',
              filePath: '/state/memories/workspaces/ws_1.md',
              contentMarkdown: '# Existing Memory',
              syncedRepoDocPath: null,
              updatedAt: '2026-11-30T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory') && init?.method === 'PUT') {
          const parsed = JSON.parse(String(init.body)) as { contentMarkdown: string };
          savedMemoryMarkdown = parsed.contentMarkdown;
          return makeJsonResponse(500, {
            code: 'MEMORY_WRITE_ERROR',
            message: 'Disk full',
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ selectedWorkspaceId: 'ws_1' });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [readyPlan] },
      selectedPlanId: 'plan_1',
      planDetailsById: { plan_1: { ...samplePlanDetail, plan: readyPlan } },
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(TotalDiffTab));

      const cleanupPrCheckbox = Array.from(dom.container.querySelectorAll('label')).find((l) =>
        l.textContent?.includes('创建 PR 后自动清理计划 Worktree'),
      )?.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      const saveMemPrCheckbox = dom.container.querySelector(
        'input[aria-label="创建 PR 后将本次结论沉淀至工作空间记忆"]',
      ) as HTMLInputElement | null;
      assert.ok(cleanupPrCheckbox);
      assert.ok(saveMemPrCheckbox);

      await dom.click(cleanupPrCheckbox);
      await dom.click(saveMemPrCheckbox);
      assert.equal(cleanupPrCheckbox.checked, true);
      assert.equal(saveMemPrCheckbox.checked, true);

      const prBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('创建 PR'),
      );
      assert.ok(prBtn);
      await dom.click(prBtn);

      assert.equal(prBody?.['cleanupWorktrees'], true);
      assert.equal(memoryGetCount, 1);
      assert.match(savedMemoryMarkdown ?? '', /^# Existing Memory\n\n## 计划已创建 PR：/);
      assert.match(savedMemoryMarkdown ?? '', /github\.com\/org\/repo\/pull\/88/);

      // Transitions to Post-GC cleaned view while keeping Pull Request Created card visible
      assert.match(dom.container.textContent ?? '', /集成 Worktree 已清理（GC 后摘要）/);
      assert.match(dom.container.textContent ?? '', /PR 已创建/);
      assert.match(dom.container.textContent ?? '', /github\.com\/org\/repo\/pull\/88/);

      // Non-blocking warning notification when Workspace Memory save fails
      assert.ok(
        useAppStore
          .getState()
          .notifications.some((n) => n.level === 'warning' && n.title === '工作空间记忆保存失败'),
      );
    } finally {
      await dom.cleanup();
    }
  });
});

describe('RightWorkbench', () => {
  it('switches across DAG Kanban, Execution Stream, and Total Diff tabs and collapses cleanly', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url) => {
        if (url.includes('/logs')) {
          return makeJsonResponse(200, {
            subtaskId: 'st_1',
            run: null,
            entries: [],
            verifyOutputTail: null,
          });
        }
        if (url.includes('/diff')) {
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ selectedWorkspaceId: 'ws_1', rightPanelOpen: true, rightTab: 'dag' });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [samplePlan] },
      selectedPlanId: 'plan_1',
      planDetailsById: { plan_1: samplePlanDetail },
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(RightWorkbench));
      assert.match(dom.container.textContent ?? '', /执行中/);

      const streamTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('执行流'),
      );
      assert.ok(streamTab);
      await dom.click(streamTab);
      assert.equal(useAppStore.getState().rightTab, 'stream');

      const diffTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('总 Diff'),
      );
      assert.ok(diffTab);
      await dom.click(diffTab);
      assert.equal(useAppStore.getState().rightTab, 'diff');

      const collapseBtn = dom.container.querySelector(
        'button[aria-label="Collapse right workbench"]',
      );
      assert.ok(collapseBtn);
      await dom.click(collapseBtn);
      assert.equal(useAppStore.getState().rightPanelOpen, false);
      assert.equal(dom.container.querySelector('.right-workbench'), null);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('Full App composition (TokenGate -> 3-column workbench & modals)', () => {
  it('bootstraps TokenGate, authenticates into 3-column workbench, mounts modals, and toggles RightWorkbench', async () => {
    const runtimeStatus: RuntimeStatusResponse = {
      activeRuns: 1,
      globalMaxParallel: 4,
      perAdapterActive: { 'claude-code': 1, codex: 0, opencode: 0, pi: 0 },
      codexQuota: null,
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, turns: 1 },
      latestSeqId: 5,
      activePlanRuns: 1,
    };
    const doctorReport: DoctorReport = {
      ok: true,
      scannedAt: '2026-11-30T00:00:00.000Z',
      host: { platform: 'linux', arch: 'x64', release: '6.6', nodeVersion: 'v22.22.1', isWsl: true },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: '/state',
      git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
      adapters: [],
    };
    const plannerChannel: Channel = {
      id: 'ch_planner',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Main Planner',
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_1',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const emptySkills: readonly Skill[] = [];
    const emptyTemplates: readonly RoomTemplate[] = [];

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
        if (url.endsWith('/api/plans/plan_1')) {
          return makeJsonResponse(200, samplePlanDetail);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(App));

      // Initially unauthenticated -> TokenGate mounted
      assert.ok(dom.container.querySelector('.token-gate'));
      assert.equal(dom.container.querySelector('.left-sidebar'), null);

      const tokenInput = dom.container.querySelector('#daemon-token-input') as HTMLInputElement | null;
      const form = dom.container.querySelector('form') as HTMLFormElement | null;
      assert.ok(tokenInput);
      assert.ok(form);
      await dom.setInputValue(tokenInput, 'tok_workbench_123');
      await dom.submitForm(form);
      await act(async () => {
        await flushMicrotasks(12);
      });

      assert.equal(dom.window.sessionStorage.getItem(SESSION_STORAGE_TOKEN_KEY), 'tok_workbench_123');
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.ok(dom.container.querySelector('.left-sidebar'));
      assert.ok(dom.container.querySelector('.center-stream'));
      assert.ok(dom.container.querySelector('.right-workbench'));
      assert.match(dom.container.textContent ?? '', /Main Planner/);
      assert.match(dom.container.textContent ?? '', /Deliver Right Workbench/);

      // Open RosterModal from LeftSidebar to verify modal wiring
      const rosterBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('角色花名册') || b.textContent?.includes('Agent Roster'),
      );
      assert.ok(rosterBtn);
      await dom.click(rosterBtn);
      assert.ok(dom.container.querySelector('[role="dialog"][aria-modal="true"]'));

      const closeRosterBtn =
        dom.container.querySelector('button[aria-label="Close modal"]') ??
        Array.from(dom.container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === '关闭' || b.textContent?.trim() === 'Close',
        );
      assert.ok(closeRosterBtn);
      await dom.click(closeRosterBtn);

      // Collapse and re-open RightWorkbench
      const collapseBtn = dom.container.querySelector(
        'button[aria-label="Collapse right workbench"]',
      );
      assert.ok(collapseBtn);
      await dom.click(collapseBtn);
      assert.equal(dom.container.querySelector('.right-workbench'), null);
      assert.ok(dom.container.querySelector('.app-shell.workbench-collapsed'));

      const showBtn = dom.container.querySelector(
        'button[aria-label="Show right workbench"]',
      );
      assert.ok(showBtn);
      await dom.click(showBtn);
      assert.ok(dom.container.querySelector('.right-workbench'));

      // AUD-P1-08: Toast aside sits at top-right below 52px topbar, never bottom-right
      await act(async () => {
        useAppStore.getState().pushNotification('info', 'Top-Right Toast', 'Never overlaps bottom buttons');
        await flushMicrotasks();
      });
      const toastAside = dom.container.querySelector('aside[aria-label="Notifications"]') as HTMLElement | null;
      assert.ok(toastAside);
      assert.equal(toastAside.style.top, '60px');
      assert.equal(toastAside.style.right, '16px');
      assert.equal(toastAside.style.bottom, '');
      assert.equal(toastAside.style.pointerEvents, 'none');
    } finally {
      await dom.cleanup();
    }
  });

  it('defaults RightWorkbench collapsed at <=1080px, toggles drawer with backdrop & Escape, and handles TokenGate hashchange & RosterModal active ephemeral (AUD-P1-07, AUD-P2-08, AUD-P2-09)', async () => {
    const plannerChannel: Channel = {
      id: 'ch_planner',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Main Planner',
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_1',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const terminalPlan: ExecutionPlan = {
      ...samplePlan,
      id: 'plan_done',
      title: 'Merged Plan',
      status: 'merged',
    };
    let fetchedBgPlanDetail = false;
    const bgActivePlan: ExecutionPlan = {
      ...samplePlan,
      id: 'plan_bg',
      title: 'Background Active Plan',
      status: 'running',
    };
    const bgSubtask: Subtask = {
      ...sampleSubtasks[1]!,
      id: 'st_bg_eph',
      planId: 'plan_bg',
      title: 'Audit Security',
      status: 'running',
      ephemeralSpec: {
        displayName: 'Security Auditor',
        adapterId: 'codex',
        model: 'gpt-5.3-codex',
        personaPrompt: 'Check auth boundaries.',
        skillIds: [],
      },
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
            activeRuns: 1,
            globalMaxParallel: 4,
            perAdapterActive: { 'claude-code': 1, codex: 0, opencode: 0, pi: 0 },
            codexQuota: null,
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, turns: 1 },
            latestSeqId: 5,
            activePlanRuns: 1,
          } satisfies RuntimeStatusResponse);
        }
        if (url.endsWith('/api/doctor')) {
          return makeJsonResponse(200, {
            ok: true,
            scannedAt: '2026-11-30T00:00:00.000Z',
            host: { platform: 'linux', arch: 'x64', release: '6.6', nodeVersion: 'v22.22.1', isWsl: true },
            supervisorBackend: 'process_group',
            sqliteWal: true,
            stateDir: '/state',
            git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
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
        if (url.includes('/api/permissions?status=pending')) {
          return makeJsonResponse(200, { requests: [] });
        }
        if (url.endsWith('/api/workspaces/ws_1/channels')) {
          return makeJsonResponse(200, { channels: [plannerChannel] });
        }
        if (url.endsWith('/api/workspaces/ws_1/plans')) {
          return makeJsonResponse(200, { plans: [samplePlan, bgActivePlan, terminalPlan] });
        }
        if (url.endsWith('/api/workspaces/ws_1/requirement-cards')) {
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.endsWith('/api/plans/plan_1')) {
          return makeJsonResponse(200, samplePlanDetail);
        }
        if (url.endsWith('/api/plans/plan_bg')) {
          fetchedBgPlanDetail = true;
          return makeJsonResponse(200, {
            ...samplePlanDetail,
            plan: bgActivePlan,
            subtasks: [bgSubtask],
          });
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
        if (url.includes('/logs')) {
          return makeJsonResponse(200, {
            subtaskId: 'st_1',
            run: null,
            entries: [],
            verifyOutputTail: null,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    // 1024px narrow viewport context
    const dom = await createDomTestContext({ width: 1024, height: 768 });
    try {
      await dom.render(createElement(App));
      assert.ok(dom.container.querySelector('.token-gate'));

      // AUD-P2-09: hashchange on TokenGate authenticates and scrubs hash
      await act(async () => {
        dom.window.location.hash = '#token=valid_hash_tok';
        dom.window.dispatchEvent(new dom.window.Event('hashchange'));
        await flushMicrotasks(12);
      });
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(dom.window.location.hash, '');

      // AUD-P1-07: right-workbench defaults collapsed at 1024px
      assert.equal(useAppStore.getState().rightPanelOpen, false);
      assert.equal(dom.container.querySelector('.right-workbench'), null);
      assert.equal(dom.container.querySelector('.workbench-drawer-backdrop'), null);

      // Click Show Workbench -> opens drawer + backdrop with full tab access
      const showBtn = dom.container.querySelector('button[aria-label="Show right workbench"]');
      assert.ok(showBtn);
      await dom.click(showBtn);
      assert.equal(useAppStore.getState().rightPanelOpen, true);
      assert.ok(dom.container.querySelector('.right-workbench'));
      const backdrop = dom.container.querySelector('.workbench-drawer-backdrop');
      assert.ok(backdrop);

      // Switch to Total Diff inside drawer
      const diffTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('总 Diff'),
      );
      assert.ok(diffTab);
      await dom.click(diffTab);
      assert.equal(useAppStore.getState().rightTab, 'diff');

      // Backdrop click closes drawer
      await dom.click(backdrop);
      assert.equal(useAppStore.getState().rightPanelOpen, false);
      assert.equal(dom.container.querySelector('.right-workbench'), null);

      // Re-open, open RosterModal (aria-modal="true") -> Escape should NOT close drawer while modal is open
      const showBtnAgain = dom.container.querySelector('button[aria-label="Show right workbench"]');
      assert.ok(showBtnAgain);
      await dom.click(showBtnAgain);
      const rosterBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('角色花名册') || b.textContent?.includes('Agent Roster'),
      );
      assert.ok(rosterBtn);
      await dom.click(rosterBtn);

      // AUD-P2-08: RosterModal loads missing active plan detail without mutating selectedPlanId and shows active ephemerals
      assert.equal(fetchedBgPlanDetail, true);
      assert.equal(usePlanStore.getState().selectedPlanId, 'plan_1');
      const modalText = dom.container.textContent ?? '';
      assert.match(modalText, /Diff Specialist/);
      assert.match(modalText, /Security Auditor/);

      // Escape while modal is open does not close right drawer
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().rightPanelOpen, true);

      const closeRosterBtn =
        dom.container.querySelector('button[aria-label="Close modal"]') ??
        Array.from(dom.container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === '关闭' || b.textContent?.trim() === 'Close',
        );
      assert.ok(closeRosterBtn);
      await dom.click(closeRosterBtn);

      // Escape with no modal open closes narrow right drawer
      await act(async () => {
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().rightPanelOpen, false);
    } finally {
      await dom.cleanup();
    }
  });
});
