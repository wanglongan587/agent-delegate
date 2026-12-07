import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  AgentMemo,
  Channel,
  ChannelMember,
  DoctorReport,
  DriversModelsResponse,
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  PlanDiffResponse,
  RequirementCard,
  RosterAgent,
  ScenarioProfile,
  Subtask,
  SubtaskLogsResponse,
  Workspace,
} from '@agent-delegate/shared';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { LeftSidebar } from './client/components/layout/LeftSidebar.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { EnginesView } from './client/components/settings/EnginesView.js';
import { RosterView } from './client/components/settings/RosterView.js';
import { EmptyThreadStarter } from './client/components/stream/EmptyThreadStarter.js';
import { WorkTrace } from './client/components/stream/WorkTrace.js';
import { SettingsView } from './client/components/views/SettingsView.js';
import { ApiClient } from './client/lib/api-client.js';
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
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_git.md',
  linkedRepoDocPaths: ['AGENTS.md'],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const folderWs: Workspace = {
  id: 'ws_folder',
  name: 'Q4-PRD-Folder',
  kind: 'folder',
  repoPath: '/docs/q4-prd',
  defaultBranch: null,
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_folder.md',
  linkedRepoDocPaths: ['CLAUDE.md'],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const m2Agents: readonly RosterAgent[] = [
  {
    id: 'ag_orch',
    displayName: 'Main Planner',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture & orchestration',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: 'Orchestrate cleanly.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_orch.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
  {
    id: 'ag_codex_spec',
    displayName: 'Backend Specialist',
    avatar: null,
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Backend & SQLite',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    personaPrompt: 'Write solid backend code.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_codex_spec.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
  {
    id: 'ag_pi_spec',
    displayName: 'Pi Fast Explorer',
    avatar: null,
    monogram: 'PI',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Fast local inspection',
    adapterId: 'pi',
    model: 'claude-haiku-4-5',
    reasoningEffort: 'low',
    personaPrompt: 'Inspect files rapidly.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'strict',
    memoPath: null,
    isBuiltinPreset: false,
    enabled: true,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  },
];

const m2DriversModels: DriversModelsResponse = {
  probedAt: '2026-12-05T01:00:00.000Z',
  cached: false,
  engines: [
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/claude',
      version: '1.0.50',
      authStatus: 'authenticated',
      credentialSource: '~/.claude/.credentials.json',
      models: ['claude-sonnet-4-5', 'claude-opus-4-1'],
      defaultModel: 'claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: ['~/.claude/settings.json'],
      quota: null,
      probedAt: '2026-12-05T01:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'codex',
      displayName: 'OpenAI Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '0.172.0',
      authStatus: 'authenticated',
      credentialSource: '~/.codex/auth.json',
      models: ['gpt-5.3-codex', 'o4-mini'],
      defaultModel: 'gpt-5.3-codex',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: ['~/.codex/config.toml'],
      quota: {
        adapterId: 'codex',
        fetchedAt: '2026-12-05T01:00:00.000Z',
        primary: {
          usedPercent: 42,
          windowDurationMins: 300,
          resetsAt: '2026-12-05T06:00:00.000Z',
        },
        secondary: {
          usedPercent: 18,
          windowDurationMins: 10080,
          resetsAt: '2026-12-10T00:00:00.000Z',
        },
        recommendedMaxParallel: 4,
        blocked: false,
        blockedReason: null,
      },
      probedAt: '2026-12-05T01:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'opencode',
      displayName: 'OpenCode',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/opencode',
      version: '0.2.15',
      authStatus: 'authenticated',
      credentialSource: '~/.local/share/opencode/auth.json',
      models: ['anthropic/claude-sonnet-4-5', 'ollama/qwen3:32b', 'lmstudio/deepseek-r1'],
      defaultModel: 'anthropic/claude-sonnet-4-5',
      modelVariants: { 'anthropic/claude-sonnet-4-5': ['high', 'max'] },
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: ['~/.config/opencode/opencode.jsonc'],
      quota: null,
      probedAt: '2026-12-05T01:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'pi',
      displayName: 'Pi Coding Agent',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/pi',
      version: '0.5.4',
      authStatus: 'authenticated',
      credentialSource: '~/.pi/agent/auth.json',
      models: ['claude-haiku-4-5'],
      defaultModel: 'claude-haiku-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: ['~/.pi/agent/settings.json'],
      quota: null,
      probedAt: '2026-12-05T01:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [
    {
      source: 'cursor',
      displayName: 'Cursor IDE',
      executable: false,
      detected: true,
      version: '0.49.0',
      binaryAvailable: true,
      executablePath: '/usr/bin/cursor',
      configPath: '~/.cursor/mcp.json',
      configExists: true,
      dbPath: '~/.config/Cursor/User/globalStorage/state.vscdb',
      dbExists: true,
      probedAt: '2026-12-05T01:00:00.000Z',
      error: null,
    },
    {
      source: 'antigravity',
      displayName: 'Google Antigravity',
      executable: false,
      detected: true,
      version: '2.0.1',
      binaryAvailable: true,
      executablePath: '/usr/bin/agy',
      configPath: '~/.gemini/config/mcp_config.json',
      configExists: true,
      dbPath: '~/.gemini/antigravity',
      dbExists: true,
      probedAt: '2026-12-05T01:00:00.000Z',
      error: null,
    },
  ],
};

afterEach(() => {
  resetStores();
});

describe('M2 Stream & Settings Components', () => {
  it('WorkTrace enforces 4-state fold priority: manual override > error/permission > running > completed collapsed', async () => {
    const dom = await createDomCtx();
    try {
      // 4) Completed -> collapsed by default
      await dom.render(
        createElement(WorkTrace, {
          turnKey: 'turn-1',
          isRunning: false,
          hasError: false,
          hasPendingPermission: false,
          steps: [{ kind: 'read', text: 'App.tsx', status: 'finished' }],
        }),
      );
      let details = dom.container.querySelector('details.work-trace') as HTMLDetailsElement | null;
      assert.ok(details);
      assert.equal(details.open, false);
      assert.match(details.textContent ?? '', /已完成 · 1 次工具调用/);

      // 1) Manual toggle opens completed trace
      const summary = details.querySelector('summary');
      assert.ok(summary);
      await dom.click(summary);
      assert.equal(details.open, true);

      // 3) New turnKey + running -> clears manual override & opens automatically
      await dom.render(
        createElement(WorkTrace, {
          turnKey: 'turn-2',
          isRunning: true,
          liveLine: 'grep: UnifiedComposer',
          steps: [{ kind: 'search', text: 'UnifiedComposer', status: 'running' }],
        }),
      );
      details = dom.container.querySelector('details.work-trace') as HTMLDetailsElement;
      assert.equal(details.open, true);
      assert.match(details.textContent ?? '', /grep: UnifiedComposer/);

      // 1) Manual toggle closes running trace (manual > running)
      await dom.click(details.querySelector('summary')!);
      assert.equal(details.open, false);

      // 2) Transition to finished clears manual override; error/permission forces open
      await dom.render(
        createElement(WorkTrace, {
          turnKey: 'turn-2',
          isRunning: false,
          hasError: true,
          steps: [{ kind: 'bash', text: 'pnpm test failed', status: 'finished', isError: true }],
        }),
      );
      assert.equal(details.open, true);
      assert.match(details.textContent ?? '', /执行遇到异常/);

      await dom.render(
        createElement(WorkTrace, {
          turnKey: 'turn-3',
          isRunning: false,
          hasPendingPermission: true,
          steps: [{ kind: 'edit', text: 'auth.ts', status: 'finished' }],
        }),
      );
      assert.equal(details.open, true);
      assert.match(details.textContent ?? '', /等待人工权限裁决/);
    } finally {
      await dom.cleanup();
    }
  });

  it('DelegationList + SubtaskDetailDrawer + LeftSidebar handle Tier-1/Tier-2 child nodes, pause/continue/logs/reassign', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_t1',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'Feature Delivery',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: 'plan_t1',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const plan: ExecutionPlan = {
      id: 'plan_t1',
      workspaceId: 'ws_git',
      plannerChannelId: 'ch_t1',
      requirementCardId: null,
      plannerAgentId: 'ag_orch',
      title: 'Tier-1 Delegate Task',
      summary: '[tier1] Delegate backend unit tests',
      status: 'running',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'dirty_snapshot',
      dirtySnapshotCommit: 'snap_1',
      integrationBranch: 'integration/plan_t1',
      integrationWorktreePath: '/wt/int_t1',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: '2026-12-05T00:00:01.000Z',
      mergedAt: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:01.000Z',
    };
    const subtask: Subtask = {
      id: 'st_t1_1',
      planId: 'plan_t1',
      title: 'Write backend unit tests',
      prompt: 'Cover edge cases in auth.ts',
      dependsOn: [],
      assigneeRosterId: 'ag_codex_spec',
      ephemeralSpec: null,
      allowPaths: ['packages/daemon/src/auth.ts'],
      verifyCommand: 'pnpm test',
      optional: false,
      status: 'running',
      baseCommit: 'abc',
      subtaskBranch: 'subtask/plan_t1/st_t1_1',
      subtaskWorktreePath: '/wt/st_t1_1',
      cliSessionId: null,
      sandboxPath: null,
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:01.000Z',
    };
    const planDetail: PlanDetailResponse = {
      plan,
      subtasks: [subtask],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };
    const subtaskLogs: SubtaskLogsResponse = {
      subtaskId: 'st_t1_1',
      run: {
        id: 'srun_1',
        subtaskId: 'st_t1_1',
        processRunId: 'pr_1',
        attemptNumber: 1,
        adapterId: 'codex',
        cliSessionId: null,
        status: 'running',
        summary: null,
        verifyExitCode: 0,
        verifyOutputTail: 'PASS 12/12',
        outOfScopePaths: [],
        reviewerFeedback: null,
        failureReason: null,
        errorMessage: null,
        startedAt: '2026-12-05T00:00:01.000Z',
        finishedAt: null,
      },
      entries: [
        { seq: 1, ts: '2026-12-05T00:00:02.000Z', stream: 'stdout', text: 'Running test runner...' },
        { seq: 2, ts: '2026-12-05T00:00:03.000Z', stream: 'stderr', text: 'Minor deprecation notice' },
      ],
      verifyOutputTail: 'PASS 12/12',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        apiCalls.push({ method, url, body });

        if (url.endsWith('/api/plans/plan_t1')) {
          return makeJsonResponse(200, planDetail);
        }
        if (url.includes('/api/subtasks/st_t1_1/logs')) {
          return makeJsonResponse(200, subtaskLogs);
        }
        if (url.endsWith('/api/subtasks/st_t1_1/pause')) {
          return makeJsonResponse(200, {
            subtask: { ...subtask, status: 'paused' },
            run: null,
          });
        }
        if (url.endsWith('/api/subtasks/st_t1_1/continue')) {
          return makeJsonResponse(200, {
            subtask: { ...subtask, status: 'running' },
            run: null,
          });
        }
        if (url.endsWith('/api/subtasks/st_t1_1/reassign')) {
          return makeJsonResponse(200, {
            subtask: { ...subtask, assigneeRosterId: 'ag_pi_spec' },
            run: null,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...m2Agents],
      driversModels: m2DriversModels,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [plannerCh] },
      selectedChannelId: 'ch_t1',
      messagesByChannel: {
        ch_t1: [
          {
            id: 1,
            channelId: 'ch_t1',
            senderType: 'user',
            senderAgentId: null,
            content: 'Run tests',
            metadata: {},
            createdAt: '2026-12-05T00:00:00.000Z',
          },
        ],
      },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_git: [plan] },
      selectedPlanId: 'plan_t1',
      planDetailsById: { plan_t1: planDetail },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(LeftSidebar), createElement(CenterStream)),
      );

      // Tier-1 MUST NOT render PlanApprovalCard
      assert.equal(dom.container.textContent?.includes('批准执行计划'), false);

      // LeftSidebar renders indented child node for activePlanId
      const sidebarNode = dom.container.querySelector('#left-sidebar .subagent-node');
      assert.ok(sidebarNode);
      assert.match(sidebarNode.textContent ?? '', /Write backend unit tests/);
      assert.match(sidebarNode.textContent ?? '', /运行中/);

      // DelegationList pause -> continue
      const pauseBtn = Array.from(
        dom.container.querySelectorAll('#center-pane .delegation-row-meta button'),
      ).find((b) => b.textContent?.includes('暂停'));
      assert.ok(pauseBtn);
      await dom.click(pauseBtn);
      assert.ok(apiCalls.some((c) => c.url.endsWith('/api/subtasks/st_t1_1/pause')));

      const continueBtn = Array.from(
        dom.container.querySelectorAll('#center-pane .delegation-row-meta button'),
      ).find((b) => b.textContent?.includes('续跑'));
      assert.ok(continueBtn);
      await dom.click(continueBtn);
      assert.ok(apiCalls.some((c) => c.url.endsWith('/api/subtasks/st_t1_1/continue')));

      // Open SubtaskDetailDrawer -> loads logs -> follow-up prompt -> reassign
      const rowMain = dom.container.querySelector('#center-pane button.delegation-row-main');
      assert.ok(rowMain);
      await dom.click(rowMain);

      const drawer = dom.container.querySelector('aside[role="dialog"][aria-modal="true"]');
      assert.ok(drawer);
      assert.match(drawer.textContent ?? '', /PASS 12\/12/);
      assert.match(drawer.textContent ?? '', /Minor deprecation notice/);
      assert.match(drawer.textContent ?? '', /Running test runner\.\.\./);

      const followUpInput = drawer.querySelector('#subtask-followup-input') as HTMLTextAreaElement;
      assert.ok(followUpInput);
      await dom.setInputValue(followUpInput, 'Also test token expiration');
      const followUpForm = followUpInput.closest('form') as HTMLFormElement;
      await dom.submitForm(followUpForm);
      assert.ok(
        apiCalls.some(
          (c) =>
            c.url.endsWith('/api/subtasks/st_t1_1/continue') &&
            (c.body as { prompt?: string })?.prompt === 'Also test token expiration',
        ),
      );

      const reassignSelect = drawer.querySelector(
        'select[aria-label="改派执行角色"]',
      ) as HTMLSelectElement;
      await dom.setSelectValue(reassignSelect, 'ag_pi_spec');
      const reassignBtn = Array.from(drawer.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '改派角色',
      );
      assert.ok(reassignBtn);
      await dom.click(reassignBtn);
      assert.ok(
        apiCalls.some(
          (c) =>
            c.url.endsWith('/api/subtasks/st_t1_1/reassign') &&
            (c.body as { assigneeRosterId?: string })?.assigneeRosterId === 'ag_pi_spec',
        ),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('ChangedFilesStrip renders outside <details> and focuses/scrolls matching RightWorkbench .diff-file-block.is-focused', async () => {
    const plannerCh: Channel = {
      id: 'ch_cf',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'Changed Files Thread',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: 'plan_cf',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const plan: ExecutionPlan = {
      id: 'plan_cf',
      workspaceId: 'ws_git',
      plannerChannelId: 'ch_cf',
      requirementCardId: null,
      plannerAgentId: 'ag_orch',
      title: 'Diff Focus Plan',
      summary: 'Test changed files focus',
      status: 'ready_to_merge',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_cf',
      integrationWorktreePath: '/wt/int_cf',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: '2026-12-05T00:00:01.000Z',
      mergedAt: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:02.000Z',
    };
    const diffResp: PlanDiffResponse = {
      planId: 'plan_cf',
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: 'integration/plan_cf',
      dirtySnapshotCommit: null,
      files: [
        { path: 'src/alpha.ts', status: 'modified', additions: 2, deletions: 1, previousPath: null },
        { path: 'src/beta.ts', status: 'added', additions: 5, deletions: 0, previousPath: null },
      ],
      unifiedDiff: [
        'diff --git a/src/alpha.ts b/src/alpha.ts',
        '--- a/src/alpha.ts',
        '+++ b/src/alpha.ts',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '-const b = 2;',
        '+const b = 3;',
        '+const c = 4;',
        'diff --git a/src/beta.ts b/src/beta.ts',
        '--- /dev/null',
        '+++ b/src/beta.ts',
        '@@ -0,0 +1,2 @@',
        '+export const beta = true;',
      ].join('\n'),
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async (url) => {
        if (url.endsWith('/api/plans/plan_cf')) {
          return makeJsonResponse(200, {
            plan,
            subtasks: [],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/api/plans/plan_cf/diff')) {
          return makeJsonResponse(200, diffResp);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...m2Agents],
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [plannerCh] },
      selectedChannelId: 'ch_cf',
      messagesByChannel: {
        ch_cf: [
          {
            id: 1,
            channelId: 'ch_cf',
            senderType: 'agent',
            senderAgentId: 'ag_orch',
            content: 'Updated beta.ts',
            metadata: {
              adapterId: 'claude-code',
              thinking: 'Checked dependencies',
              changedFiles: [
                { path: 'src/alpha.ts', status: 'modified', added: 2, removed: 1 },
                { path: 'src/beta.ts', status: 'added', added: 5, removed: 0, roleCode: 'BE' },
              ],
            },
            createdAt: '2026-12-05T00:00:02.000Z',
          },
        ],
      },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_git: [plan] },
      selectedPlanId: 'plan_cf',
      planDiffsByKey: { plan_cf: diffResp },
    });

    const dom = await createDomCtx();
    const scrolledPaths: string[] = [];
    const origScrollIntoView = dom.window.Element.prototype.scrollIntoView;
    dom.window.Element.prototype.scrollIntoView = function (this: Element): void {
      const p = this.getAttribute('data-diff-path');
      if (p) {
        scrolledPaths.push(p);
      }
    };

    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)),
      );

      // WorkTrace is collapsed, ChangedFilesStrip sits outside <details>
      const details = dom.container.querySelector('details.work-trace') as HTMLDetailsElement;
      assert.equal(details.open, false);
      const betaRow = Array.from(dom.container.querySelectorAll('button.changed-file-row')).find(
        (b) => b.textContent?.includes('beta.ts'),
      );
      assert.ok(betaRow);
      assert.equal(betaRow.closest('details.work-trace'), null);

      await dom.click(betaRow);
      assert.equal(useAppStore.getState().focusedDiffFilePath, 'src/beta.ts');
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      const focusedBlock = dom.container.querySelector('#diff-pane .diff-file-block.is-focused');
      assert.ok(focusedBlock);
      assert.equal(focusedBlock.getAttribute('data-diff-path'), 'src/beta.ts');
      assert.ok(scrolledPaths.includes('src/beta.ts'));
    } finally {
      dom.window.Element.prototype.scrollIntoView = origScrollIntoView;
      await dom.cleanup();
    }
  });

  it('PlanApprovalCard supports autoApprovePlans toggle and DIRTY_WORKING_TREE recovery choices', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_t2',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'Tier-2 Plan',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: 'plan_t2',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const plan: ExecutionPlan = {
      id: 'plan_t2',
      workspaceId: 'ws_git',
      plannerChannelId: 'ch_t2',
      requirementCardId: null,
      plannerAgentId: 'ag_orch',
      title: 'Refactor Storage Layer',
      summary: 'Split repositories cleanly',
      status: 'awaiting_approval',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: null,
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: null,
      mergedAt: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const detail: PlanDetailResponse = {
      plan,
      subtasks: [
        {
          id: 'st_t2_1',
          planId: 'plan_t2',
          title: 'Update SQLite repo',
          prompt: 'Update repo',
          dependsOn: [],
          assigneeRosterId: 'ag_codex_spec',
          ephemeralSpec: null,
          allowPaths: ['packages/daemon/src/storage/**'],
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
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        },
      ],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/plans/plan_t2')) {
          return makeJsonResponse(200, detail);
        }
        if (url.endsWith('/api/channels/ch_t2') && method === 'PATCH') {
          return makeJsonResponse(200, { channel: { ...plannerCh, ...(body as object) } });
        }
        if (url.endsWith('/api/plans/plan_t2/approve')) {
          const b = body as { baselineMode?: string };
          if (!b?.baselineMode) {
            return makeJsonResponse(409, {
              code: 'DIRTY_WORKING_TREE',
              message: 'Dirty tree',
            });
          }
          return makeJsonResponse(200, {
            plan: { ...plan, status: 'running', baselineMode: b.baselineMode },
            integrationWorktree: null,
            dispatchedSubtaskIds: ['st_t2_1'],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...m2Agents],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [plannerCh] },
      selectedChannelId: 'ch_t2',
      messagesByChannel: { ch_t2: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_git: [plan] },
      selectedPlanId: 'plan_t2',
      planDetailsById: { plan_t2: detail },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const autoCheck = dom.container.querySelector(
        'section[aria-label^="执行计划审批"] input[type="checkbox"]',
      ) as HTMLInputElement | null;
      assert.ok(autoCheck);
      await dom.click(autoCheck);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'PATCH' &&
            c.url.endsWith('/api/channels/ch_t2') &&
            (c.body as { autoApprovePlans?: boolean })?.autoApprovePlans === true,
        ),
      );

      const approveBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('批准执行计划'),
      );
      assert.ok(approveBtn);
      await dom.click(approveBtn);
      assert.match(dom.container.textContent ?? '', /DIRTY_WORKING_TREE/);

      const cleanHeadBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('使用纯净 HEAD 基线'),
      );
      assert.ok(cleanHeadBtn);
      await dom.click(cleanHeadBtn);
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith('/api/plans/plan_t2/approve') &&
            (c.body as { baselineMode?: string })?.baselineMode === 'clean_head',
        ),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('RfcReviewControls + RfcConsensusCard switch rfcRule, render rebuttalTarget, lock CONSENSUS LOCKED, and handoff via /api/plans/from-rfc', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const scenario: ScenarioProfile = {
      id: 'sc_audit',
      name: '架构安全审计',
      description: 'Security audit',
      workspaceId: null,
      preferredDomain: 'engineering',
      defaultRoleId: 'ag_orch',
      modelOverride: null,
      effortOverride: null,
      isolationMode: 'worktree',
      autoApprovePlans: false,
      roleSkillGrants: [],
      memoryBlockIds: [],
      mcpMounts: [],
      isBuiltin: true,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const rfcCh: Channel = {
      id: 'ch_rfc',
      workspaceId: 'ws_git',
      type: 'group',
      title: 'RFC: Auth Hardening',
      pinned: false,
      activeScenarioId: 'sc_audit',
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      roomMode: 'debate',
      scenarioPrompt: null,
      maxAutoTurns: 5,
      autoTurnsRemaining: 4,
      isPausedForUser: false,
      templateId: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const members: readonly ChannelMember[] = [
      {
        channelId: 'ch_rfc',
        rosterAgentId: 'ag_codex_spec',
        roleInRoom: '反方质询',
        stanceRole: '红军反方质询',
        addedAt: '2026-12-05T00:00:00.000Z',
      },
    ];
    const msgs: readonly Message[] = [
      {
        id: 1,
        channelId: 'ch_rfc',
        senderType: 'agent',
        senderAgentId: 'ag_codex_spec',
        content: 'Token rotation must invalidate old session.',
        metadata: {
          adapterId: 'codex',
          stanceRole: '红军反方质询',
          rebuttalTarget: {
            author: 'Main Planner',
            quote: 'Keep single static token',
          },
        },
        createdAt: '2026-12-05T00:00:01.000Z',
      },
    ];
    const lockedCard: RequirementCard = {
      id: 'card_lock_1',
      workspaceId: 'ws_git',
      sourceGroupRoomId: 'ch_rfc',
      targetPlannerChannelId: null,
      sourceMessageIds: [1],
      title: 'Auth Token Rotation Consensus',
      backgroundGoal: 'Rotate token cleanly',
      agreedDecisions: ['Invalidate stale sessions immediately'],
      excludedScope: ['Third-party SSO'],
      relatedCodePaths: ['packages/daemon/src/server/auth.ts'],
      status: 'confirmed',
      createdAt: '2026-12-05T00:00:02.000Z',
      updatedAt: '2026-12-05T00:00:02.000Z',
    };
    const newPlannerCh: Channel = {
      id: 'ch_rfc_exec',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'Exec: Auth Token Rotation',
      pinned: false,
      activeScenarioId: 'sc_audit',
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: 'ag_orch',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: null,
      createdAt: '2026-12-05T00:00:03.000Z',
      updatedAt: '2026-12-05T00:00:03.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/channels/ch_rfc') && method === 'PATCH') {
          return makeJsonResponse(200, { channel: { ...rfcCh, ...(body as object) } });
        }
        if (url.endsWith('/api/channels/ch_rfc/continue')) {
          return makeJsonResponse(200, { channel: rfcCh, triggeredTurnLoop: true });
        }
        if (url.endsWith('/api/channels/ch_rfc/rfc-synthesize')) {
          return makeJsonResponse(200, {
            channelId: 'ch_rfc',
            card: lockedCard,
            extractionMode: 'llm',
            rfcRule: 'audit',
            consensusLocked: true,
          });
        }
        if (url.endsWith('/api/plans/from-rfc')) {
          return makeJsonResponse(201, {
            card: {
              ...lockedCard,
              status: 'handed_off',
              targetPlannerChannelId: 'ch_rfc_exec',
            },
            plannerChannel: newPlannerCh,
            handoffMessage: {
              id: 99,
              channelId: 'ch_rfc_exec',
              senderType: 'system',
              senderAgentId: null,
              content: 'Received RFC handoff',
              metadata: { requirementCardId: 'card_lock_1' },
              createdAt: '2026-12-05T00:00:03.000Z',
            },
            inheritedScenarioId: 'sc_audit',
          });
        }
        if (url.endsWith('/api/channels/ch_rfc_exec')) {
          return makeJsonResponse(200, { channel: newPlannerCh, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_rfc_exec/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...m2Agents],
      scenarios: [scenario],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [rfcCh] },
      selectedChannelId: 'ch_rfc',
      channelMembers: { ch_rfc: members },
      messagesByChannel: { ch_rfc: msgs },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const text = dom.container.textContent ?? '';
      assert.match(text, /红军反方质询/);
      assert.match(text, /质询 Main Planner/);
      assert.match(text, /Keep single static token/);

      // Switch RFC rule via footer control
      const auditBtn = Array.from(
        dom.container.querySelectorAll('[aria-label="切换评审议事规则"] button'),
      ).find((b) => b.textContent?.includes('边界挑刺'));
      assert.ok(auditBtn);
      await dom.click(auditBtn);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'PATCH' &&
            c.url.endsWith('/api/channels/ch_rfc') &&
            (c.body as { rfcRule?: string })?.rfcRule === 'audit',
        ),
      );

      // Next round
      const nextRoundBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('下一轮质询'),
      );
      assert.ok(nextRoundBtn);
      await dom.click(nextRoundBtn);
      assert.ok(calls.some((c) => c.url.endsWith('/api/channels/ch_rfc/continue')));

      // Synthesize & lock consensus -> renders RfcConsensusCard
      const synthBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('收敛并锁定决议'),
      );
      assert.ok(synthBtn);
      await dom.click(synthBtn);

      const consensusSurface = dom.container.querySelector('.consensus-surface');
      assert.ok(consensusSurface);
      assert.match(consensusSurface.textContent ?? '', /CONSENSUS LOCKED/);
      assert.match(consensusSurface.textContent ?? '', /绑定场景：架构安全审计/);
      assert.match(consensusSurface.textContent ?? '', /Invalidate stale sessions immediately/);

      // One-click handoff
      const handoffBtn = Array.from(consensusSurface.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('转交主控启动执行'),
      );
      assert.ok(handoffBtn);
      await dom.click(handoffBtn);
      assert.ok(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/plans/from-rfc')));
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_rfc_exec');
    } finally {
      await dom.cleanup();
    }
  });

  it('EmptyThreadStarter distinguishes git vs folder workspaces with zero forbidden Sandbox wording', async () => {
    const baseThread: Channel = {
      id: 'ch_empty',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'Empty Thread',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_orch',
      activePlanId: null,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(EmptyThreadStarter, {
          workspace: gitWs,
          channel: baseThread,
          activeScenario: null,
          doctorReport: null,
          creatingChannel: false,
          onOpenWorkspaceImport: () => {},
          onOpenEnginesSettings: () => {},
          onQuickCreateChannel: () => {},
          onSwitchEmptyMode: () => {},
          onSelectStarterPrompt: () => {},
        }),
      );
      const gitText = dom.container.textContent ?? '';
      assert.match(gitText, /调研仓库结构并制定可验证的实施计划/);
      assert.equal(gitText.includes('沙箱'), false);

      await dom.render(
        createElement(EmptyThreadStarter, {
          workspace: folderWs,
          channel: { ...baseThread, workspaceId: 'ws_folder', isolationMode: 'local' },
          activeScenario: null,
          doctorReport: null,
          creatingChannel: false,
          onOpenWorkspaceImport: () => {},
          onOpenEnginesSettings: () => {},
          onQuickCreateChannel: () => {},
          onSwitchEmptyMode: () => {},
          onSelectStarterPrompt: () => {},
        }),
      );
      const folderText = dom.container.textContent ?? '';
      assert.match(folderText, /审阅并修订当前目录核心文档条款/);
      assert.equal(folderText.includes('沙箱'), false);
    } finally {
      await dom.cleanup();
    }
  });

  it('UnifiedComposer handles specialist vs orchestrator routing, hides unsupported xhigh effort, shows honest folder pill, and executes mid-flight Steer/Queue/Abort', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_comp',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'Composer Thread',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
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
      getToken: () => 'tok_m2',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/channels/ch_comp') && method === 'PATCH') {
          const updated: Channel = { ...plannerCh, ...(body as object) };
          return makeJsonResponse(200, { channel: updated });
        }
        if (url.endsWith('/api/channels/ch_comp/steer')) {
          return makeJsonResponse(200, {
            channelId: 'ch_comp',
            runId: 'run_live',
            adapterId: 'claude-code',
            mode: 'native',
            newRunId: null,
          });
        }
        if (url.endsWith('/api/channels/ch_comp/queue')) {
          return makeJsonResponse(201, {
            channelId: 'ch_comp',
            queueItemId: 'q_item_1',
            position: 1,
            queuedCount: 1,
            queuedRunIds: ['q_item_1'],
          });
        }
        if (url.endsWith('/api/channels/ch_comp/abort')) {
          return makeJsonResponse(200, {
            channelId: 'ch_comp',
            abortedRunIds: ['run_live'],
            clearedQueueCount: 1,
            status: 'aborted',
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs, folderWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...m2Agents],
      driversModels: m2DriversModels,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [plannerCh] },
      selectedChannelId: 'ch_comp',
      messagesByChannel: { ch_comp: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));

      // Open role selector popover -> claude-code active -> xhigh effort MUST be hidden
      const roleCapsule = Array.from(dom.container.querySelectorAll('button.capsule-btn')).find(
        (b) => b.textContent?.includes('Main Planner'),
      );
      assert.ok(roleCapsule);
      await dom.click(roleCapsule);

      const rolePopover = dom.container.querySelector('[aria-label="选择角色与会话模型"]');
      assert.ok(rolePopover);
      assert.match(rolePopover.textContent ?? '', /主控委派角色/);
      assert.match(rolePopover.textContent ?? '', /专项直连角色/);

      const effortButtons = Array.from(
        rolePopover.querySelectorAll('[aria-label="本会话推理强度覆盖"] button'),
      ).map((b) => b.textContent?.trim());
      assert.deepEqual(effortButtons, ['low', 'medium', 'high']);

      // Select specialist (Pi Fast Explorer) -> sends { defaultRoleId: 'ag_pi_spec', plannerAgentId: null }
      const piItem = Array.from(rolePopover.querySelectorAll('button.pop-item')).find((b) =>
        b.textContent?.includes('Pi Fast Explorer'),
      );
      assert.ok(piItem);
      await dom.click(piItem);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'PATCH' &&
            c.url.endsWith('/api/channels/ch_comp') &&
            (c.body as { defaultRoleId?: string; plannerAgentId?: string | null })?.defaultRoleId ===
              'ag_pi_spec' &&
            (c.body as { plannerAgentId?: string | null })?.plannerAgentId === null,
        ),
      );

      // Reopen role selector -> codex/pi shows xhigh; switch back to orchestrator sends plannerAgentId: 'ag_orch'
      const piCapsule = Array.from(dom.container.querySelectorAll('button.capsule-btn')).find(
        (b) => b.textContent?.includes('Pi Fast Explorer'),
      );
      assert.ok(piCapsule);
      await dom.click(piCapsule);
      const rolePopover2 = dom.container.querySelector('[aria-label="选择角色与会话模型"]')!;
      const piEfforts = Array.from(
        rolePopover2.querySelectorAll('[aria-label="本会话推理强度覆盖"] button'),
      ).map((b) => b.textContent?.trim());
      assert.deepEqual(piEfforts, ['low', 'medium', 'high', 'xhigh']);

      const orchItem = Array.from(rolePopover2.querySelectorAll('button.pop-item')).find((b) =>
        b.textContent?.includes('Main Planner'),
      );
      assert.ok(orchItem);
      await dom.click(orchItem);
      assert.ok(
        calls.some(
          (c) =>
            c.method === 'PATCH' &&
            c.url.endsWith('/api/channels/ch_comp') &&
            (c.body as { defaultRoleId?: string; plannerAgentId?: string | null })?.plannerAgentId ===
              'ag_orch',
        ),
      );

      // Folder workspace shows honest non-clickable "原地读写" status pill (no button)
      await act(async () => {
        useChatStore.setState({
          channelsByWorkspace: {
            ws_git: [plannerCh],
            ws_folder: [{ ...plannerCh, id: 'ch_folder', workspaceId: 'ws_folder', isolationMode: 'local' }],
          },
          selectedChannelId: 'ch_folder',
        });
      });
      const folderPill = dom.container.querySelector('span.capsule-btn[role="status"]');
      assert.ok(folderPill);
      assert.match(folderPill.textContent ?? '', /原地读写/);
      assert.equal(dom.container.textContent?.includes('沙箱'), false);

      // Switch back to ch_comp and simulate active run -> Steer / Queue / Abort
      await act(async () => {
        useChatStore.setState({
          selectedChannelId: 'ch_comp',
          activeRunIdsByChannel: { ch_comp: ['run_live'] },
          liveStreamsByRunId: {
            run_live: {
              runId: 'run_live',
              sessionId: 'sess_live',
              channelId: 'ch_comp',
              workspaceId: 'ws_git',
              status: 'running',
              text: 'Working...',
              thinking: '',
              toolCalls: [],
              inspectedFiles: [],
              usage: null,
              errorMessage: null,
              failureReason: null,
              startedAt: '2026-12-05T00:00:00.000Z',
              finishedAt: null,
            },
          },
        });
      });

      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(textarea, 'Pivot to SQLite WAL checks');
      const steerBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '纠偏',
      );
      assert.ok(steerBtn);
      await dom.click(steerBtn);
      assert.ok(
        calls.some(
          (c) =>
            c.url.endsWith('/api/channels/ch_comp/steer') &&
            (c.body as { prompt?: string })?.prompt === 'Pivot to SQLite WAL checks',
        ),
      );

      await dom.setInputValue(textarea, 'Next run docs update');
      const queueBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '排队',
      );
      assert.ok(queueBtn);
      await dom.click(queueBtn);
      assert.ok(calls.some((c) => c.url.endsWith('/api/channels/ch_comp/queue')));
      assert.match(dom.container.textContent ?? '', /已排队指令 \(1\)：Next run docs update/);

      const abortBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '中止',
      );
      assert.ok(abortBtn);
      await dom.click(abortBtn);
      assert.ok(calls.some((c) => c.url.endsWith('/api/channels/ch_comp/abort')));
      assert.equal(useChatStore.getState().queuedCountByChannel['ch_comp'], 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('RosterView handles cold adapter default efforts, supportedEfforts filtering when loaded, zero Sandbox wording, and Agent Memo save', async () => {
    const savedMemos: string[] = [];
    const memoPayload: AgentMemo = {
      rosterAgentId: 'ag_orch',
      filePath: '/state/memories/agents/ag_orch.md',
      contentMarkdown: '# Initial Memo',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/roster-agents/ag_orch/memo') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { contentMarkdown: string };
          savedMemos.push(body.contentMarkdown);
          return makeJsonResponse(200, { memo: { ...memoPayload, contentMarkdown: body.contentMarkdown } });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'checking',
      driversModels: null,
      rosterAgents: [...m2Agents],
      agentMemos: { ag_orch: memoPayload },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RosterView));
      assert.equal((dom.container.textContent ?? '').includes('沙箱'), false);

      // Cold state (driversModels === null): claude-code defaults to low/medium/high (no xhigh)
      const effortSelect = dom.container.querySelector('#roster-effort-select') as HTMLSelectElement;
      assert.ok(effortSelect);
      assert.deepEqual(
        Array.from(effortSelect.options).map((o) => o.value),
        ['low', 'medium', 'high'],
      );

      // Switch to codex agent -> cold defaults include xhigh
      const codexRow = Array.from(dom.container.querySelectorAll('button.session-row')).find((b) =>
        b.textContent?.includes('Backend Specialist'),
      );
      assert.ok(codexRow);
      await dom.click(codexRow);
      assert.deepEqual(
        Array.from(effortSelect.options).map((o) => o.value),
        ['low', 'medium', 'high', 'xhigh'],
      );

      // Loaded driversModels filters supportedEfforts strictly
      await act(async () => {
        useAppStore.setState({
          driversModels: {
            ...m2DriversModels,
            engines: m2DriversModels.engines.map((e) =>
              e.adapterId === 'claude-code' ? { ...e, supportedEfforts: ['medium', 'high'] } : e,
            ),
          },
        });
      });
      const orchRow = Array.from(dom.container.querySelectorAll('button.session-row')).find((b) =>
        b.textContent?.includes('Main Planner'),
      );
      assert.ok(orchRow);
      await dom.click(orchRow);
      assert.deepEqual(
        Array.from(effortSelect.options).map((o) => o.value),
        ['medium', 'high'],
      );

      // Edit and save Agent Memo
      const memoArea = dom.container.querySelector('#roster-memo-input') as HTMLTextAreaElement;
      assert.ok(memoArea);
      assert.equal(memoArea.value, '# Initial Memo');
      await dom.setInputValue(memoArea, '# Updated M2 Memo');
      const saveMemoBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('保存备忘卡'),
      );
      assert.ok(saveMemoBtn);
      await dom.click(saveMemoBtn);
      assert.deepEqual(savedMemos, ['# Updated M2 Memo']);
    } finally {
      await dom.cleanup();
    }
  });

  it('EnginesView renders 4 executable engines + 2 readonly integrations and triggers refresh on rescan', async () => {
    const calls: string[] = [];
    const doctorReport: DoctorReport = {
      ok: true,
      scannedAt: '2026-12-05T01:00:00.000Z',
      host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.22.0', isWsl: false },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: 'C:/state',
      git: { installed: true, executablePath: 'git', version: '2.45.0' },
      adapters: [],
    };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.endsWith('/api/doctor/scan')) {
          return makeJsonResponse(200, doctorReport);
        }
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, m2DriversModels);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      wsStatus: 'LIVE',
      doctorReport,
      driversModels: m2DriversModels,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(EnginesView));
      const text = dom.container.textContent ?? '';

      assert.match(text, /Claude Code/);
      assert.match(text, /OpenAI Codex/);
      assert.match(text, /OpenCode/);
      assert.match(text, /Pi Coding Agent/);
      assert.match(text, /变体 1 组 · Ollama 1 · LM Studio 1/);
      assert.match(text, /Codex 5h 窗口已用: 42%/);
      assert.match(text, /Cursor IDE/);
      assert.match(text, /Google Antigravity/);
      assert.match(text, /仅只读索引与资产同步集成 · 不参与命令执行/);

      const rescanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('重新扫描本地环境'),
      );
      assert.ok(rescanBtn);
      await dom.click(rescanBtn);

      assert.ok(calls.some((u) => u.endsWith('/api/doctor/scan')));
      assert.ok(calls.some((u) => u.includes('/api/drivers/models?refresh=1')));
    } finally {
      await dom.cleanup();
    }
  });

  it('does not leak selectedScenarioId or Channel A activeScenarioId into Channel B (activeScenarioId: null) across CenterStream and SettingsView', async () => {
    const scenario1: ScenarioProfile = {
      id: 'scenario_1',
      name: '深度审计场景',
      description: 'Audit scenario',
      workspaceId: null,
      preferredDomain: 'engineering',
      defaultRoleId: 'ag_orch',
      modelOverride: null,
      effortOverride: null,
      isolationMode: 'worktree',
      autoApprovePlans: false,
      roleSkillGrants: [],
      memoryBlockIds: [],
      mcpMounts: [],
      isBuiltin: true,
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    };
    const channelA: Channel = {
      id: 'ch_scen_a',
      workspaceId: 'ws_git',
      type: 'planner',
      title: 'Channel A',
      pinned: false,
      activeScenarioId: 'scenario_1',
      isolationMode: 'worktree',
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
    const channelB: Channel = {
      ...channelA,
      id: 'ch_scen_b',
      title: 'Channel B',
      activeScenarioId: null,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m2',
      fetchImpl: async () => makeJsonResponse(200, {}),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [...m2Agents],
      scenarios: [scenario1],
      selectedScenarioId: 'scenario_1',
      activeView: 'settings',
      settingsSection: 'scenarios',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [channelA, channelB] },
      selectedChannelId: 'ch_scen_a',
      messagesByChannel: { ch_scen_a: [], ch_scen_b: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(SettingsView)),
      );

      // Channel A has scenario_1 bound across CenterEditorialStream, UnifiedComposer rail, and SettingsView
      assert.ok(dom.container.querySelector('.scenario-rail'));
      assert.match(dom.container.querySelector('.scenario-rail')?.textContent ?? '', /深度审计场景/);
      assert.match(dom.container.querySelector('#view-settings')?.textContent ?? '', /当前激活/);

      // Switch to Channel B (activeScenarioId: null) while selectedScenarioId stays 'scenario_1'
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_scen_b' });
        await flushMicrotasks();
      });

      assert.equal(dom.container.querySelector('.scenario-rail'), null);
      assert.match(dom.container.textContent ?? '', /挂载场景/);
      assert.match(dom.container.textContent ?? '', /未挂载业务场景/);
      assert.equal(
        (dom.container.querySelector('#view-settings')?.textContent ?? '').includes('当前激活'),
        false,
      );
    } finally {
      await dom.cleanup();
    }
  });
});
