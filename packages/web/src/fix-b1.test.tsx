import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  DriversModelsResponse,
  ExecutionPlan,
  RosterAgent,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { App } from './client/App.js';
import { LeftSidebar } from './client/components/layout/LeftSidebar.js';
import { WorkspaceImportDialog } from './client/components/layout/WorkspaceImportDialog.js';
import { ApiClient } from './client/shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from './client/shared/api/auth.js';
import type { BriefFact, InboxModel } from './client/lib/inbox-model.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useInboxStore } from './client/stores/inbox-store.js';
import { usePaletteStore } from './client/stores/palette-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { useSystemLogStore } from './client/stores/system-log-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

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
  readonly setInputValue: (input: HTMLInputElement, value: string) => Promise<void>;
  readonly key: (
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: {
      readonly ctrlKey?: boolean;
      readonly metaKey?: boolean;
      readonly shiftKey?: boolean;
      readonly keyCode?: number;
      readonly isComposing?: boolean;
    },
  ) => Promise<void>;
  readonly resize: (width: number) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
  const keys = [
    'window',
    'document',
    'HTMLElement',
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
  ] as const;

  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  let currentWidth = width;
  const mqlListeners = new Set<(ev: MediaQueryListEvent) => void>();

  Object.defineProperty(win, 'innerWidth', {
    configurable: true,
    get: () => currentWidth,
  });

  (win as unknown as { matchMedia: (query: string) => MediaQueryList }).matchMedia = (
    query: string,
  ) => {
    const isNarrow = query.includes('1023px');
    const mql = {
      media: query,
      get matches(): boolean {
        return isNarrow ? currentWidth <= 1023 : false;
      },
      onchange: null,
      addEventListener: (_type: string, cb: (ev: MediaQueryListEvent) => void) => {
        if (isNarrow) mqlListeners.add(cb);
      },
      removeEventListener: (_type: string, cb: (ev: MediaQueryListEvent) => void) => {
        mqlListeners.delete(cb);
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => true,
    };
    return mql as unknown as MediaQueryList;
  };

  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const nextValues: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: win.PointerEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (time: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: nextValues[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_b1');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el: ReactElement) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks(10);
      });
    },
    async click(el: Element) {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks(10);
      });
    },
    async setInputValue(input: HTMLInputElement, value: string) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          win.HTMLInputElement.prototype,
          'value',
        )?.set;
        const tracker = (input as unknown as { _valueTracker?: { setValue(v: string): void } })
          ._valueTracker;
        if (tracker) {
          tracker.setValue(input.value === value ? '' : input.value);
        }
        if (setter) {
          setter.call(input, value);
        } else {
          input.value = value;
        }
        input.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        await flushMicrotasks(6);
      });
    },
    async key(target, key, init = {}) {
      await act(async () => {
        target.dispatchEvent(
          new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
        );
        await flushMicrotasks(8);
      });
    },
    async resize(nextWidth: number) {
      await act(async () => {
        currentWidth = nextWidth;
        const ev = {
          matches: nextWidth <= 1023,
          media: '(max-width: 1023px)',
        } as MediaQueryListEvent;
        for (const cb of mqlListeners) cb(ev);
        win.dispatchEvent(new win.Event('resize'));
        await flushMicrotasks(8);
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(4);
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

function resetStores(): void {
  getSharedWsClient().close();
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useInboxStore.getState().reset();
  useSystemLogStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
}

const ws1: Workspace = {
  id: 'ws_1',
  name: 'Alpha Repo',
  kind: 'git',
  repoPath: 'D:/repos/alpha',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_1.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const ws2: Workspace = {
  id: 'ws_2',
  name: 'Beta Repo',
  kind: 'git',
  repoPath: 'D:/repos/beta',
  defaultBranch: 'develop',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_2.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const ch1: Channel = {
  id: 'ch_1',
  workspaceId: 'ws_1',
  type: 'planner',
  title: '主线线程 Alpha',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_1',
  activePlanId: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const ch1Wt: Channel = {
  id: 'ch_1_wt',
  workspaceId: 'ws_1',
  type: 'planner',
  title: '工作树重构任务 · 超长标题用于验证窄栏不截断',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_1',
  activePlanId: null,
  createdAt: '2026-12-01T00:01:00.000Z',
  updatedAt: '2026-12-01T00:01:00.000Z',
};

const ch1Pin: Channel = {
  id: 'ch_1_pin',
  workspaceId: 'ws_1',
  type: 'group',
  title: '架构圆桌',
  pinned: true,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
  createdAt: '2026-12-01T00:02:00.000Z',
  updatedAt: '2026-12-01T00:02:00.000Z',
};

const ch2Pin: Channel = {
  id: 'ch_2_pin',
  workspaceId: 'ws_2',
  type: 'planner',
  title: '跨工作区置顶任务',
  pinned: true,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_1',
  activePlanId: null,
  createdAt: '2026-12-01T00:03:00.000Z',
  updatedAt: '2026-12-01T00:03:00.000Z',
};

const agentCodex: RosterAgent = {
  id: 'ag_1',
  displayName: '架构设计官',
  avatar: null,
  monogram: 'AD',
  domain: 'engineering',
  canDelegate: false,
  specialtySummary: 'Architecture',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'strict',
  memoPath: '/state/memories/agents/ag_1.md',
  isBuiltinPreset: false,
  enabled: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const agentClaude: RosterAgent = {
  ...agentCodex,
  id: 'ag_2',
  displayName: '评审工程师',
  monogram: 'RE',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-6',
};

function makeDriversModels(codexAuth: boolean, claudeAuth: boolean): DriversModelsResponse {
  return {
    probedAt: '2026-12-01T00:00:00.000Z',
    cached: true,
    engines: [
      {
        adapterId: 'codex',
        displayName: 'Codex',
        executable: true,
        installed: true,
        executablePath: 'codex',
        version: '0.1.0',
        authStatus: codexAuth ? 'authenticated' : 'unauthenticated',
        credentialSource: null,
        models: ['gpt-5.4'],
        defaultModel: 'gpt-5.4',
        modelVariants: {},
        supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        supportsManualModel: true,
        configSources: [],
        quota: null,
        probedAt: '2026-12-01T00:00:00.000Z',
        error: null,
      },
      {
        adapterId: 'claude-code',
        displayName: 'Claude Code',
        executable: true,
        installed: true,
        executablePath: 'claude',
        version: '0.1.0',
        authStatus: claudeAuth ? 'authenticated' : 'unauthenticated',
        credentialSource: null,
        models: ['claude-sonnet-4-6'],
        defaultModel: 'claude-sonnet-4-6',
        modelVariants: {},
        supportedEfforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
        supportsManualModel: true,
        configSources: [],
        quota: null,
        probedAt: '2026-12-01T00:00:00.000Z',
        error: null,
      },
    ],
    readonlyIntegrations: [],
  };
}

function makeEmptyDiff(workspaceId: string): ScopedDiffResponse {
  return {
    workspaceId,
    workspaceKind: 'git',
    scope: 'working_tree',
    scopeLabel: 'Working Tree',
    totalAdditions: 0,
    totalDeletions: 0,
    files: [],
    generatedAt: '2026-12-01T00:00:00.000Z',
    availableRoleCodes: [],
    truncated: false,
  };
}

function makeFullInbox(): { readonly model: InboxModel; readonly brief: BriefFact } {
  const permCard = {
    id: 'perm:req_b1',
    kind: 'permission' as const,
    blocking: true,
    createdAt: '2026-12-01T00:05:00.000Z',
    workspaceId: 'ws_1',
    channelId: 'ch_1',
    planId: null,
    subtaskId: null,
    agentLabel: '架构设计官',
    threadTitle: '主线线程 Alpha',
    requestId: 'req_b1',
    what: '写入 config.ts',
    toolName: 'write_file',
    categoryLabel: '写入文件',
    command: null,
    targetPaths: ['config.ts'],
    allowPaths: [],
    blockedReason: '需审批',
    impact: '仅影响工作树',
    planStatusWord: null,
  };
  const stalledCard = {
    id: 'stalled:run_b1',
    kind: 'stalled' as const,
    blocking: false,
    createdAt: '2026-12-01T00:01:00.000Z',
    workspaceId: 'ws_1',
    channelId: 'ch_1',
    planId: null,
    subtaskId: null,
    agentLabel: '架构设计官',
    threadTitle: '主线线程 Alpha',
    runId: 'run_b1',
    lastOutputAt: '2026-12-01T00:00:00.000Z',
    idleMinutes: 20,
  };
  const runningRow = {
    id: 'run:run_bg_b1',
    runId: 'run_bg_b1',
    channelId: 'ch_1',
    planId: null,
    subtaskId: null,
    agentLabel: '架构设计官',
    threadTitle: '主线线程 Alpha',
    verb: '检查依赖',
    startedAt: '2026-12-01T00:04:00.000Z',
    elapsedMs: 60_000,
    stalled: false,
    idleMinutes: 0,
  };
  return {
    model: {
      cards: [permCard, stalledCard],
      blocking: [permCard],
      later: [stalledCard],
      running: [runningRow],
      presenceByChannelId: { ch_1: 'attend' },
      attentionCount: 1,
    },
    brief: {
      awayMinutes: 35,
      deliveredCount: 0,
      waitingCount: 1,
      stalledCount: 1,
      lines: [{ kind: 'waiting', text: '1 项待处理' }],
    },
  };
}

function seedApi(options?: {
  readonly failWs2Count?: number;
  readonly onRename?: (id: string, title: string) => void;
  readonly onDelete?: (id: string) => void;
  readonly importPromise?: () => Promise<Response>;
}): { getWs2Attempts: () => number } {
  let ws2Attempts = 0;
  const api = new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_b1',
    fetchImpl: async (url, init) => {
      const method = init?.method ?? 'GET';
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
      if (url.endsWith('/api/workspaces') && method === 'POST') {
        if (options?.importPromise) {
          return options.importPromise();
        }
        return makeJsonResponse(200, { workspace: ws2 });
      }
      if (url.endsWith('/api/workspaces')) return makeJsonResponse(200, { workspaces: [ws1, ws2] });
      if (url.endsWith('/api/roster-agents'))
        return makeJsonResponse(200, { agents: [agentCodex, agentClaude] });
      if (url.endsWith('/api/workspaces/ws_1/channels')) {
        return makeJsonResponse(200, { channels: [ch1, ch1Wt, ch1Pin] });
      }
      if (url.endsWith('/api/workspaces/ws_2/channels')) {
        ws2Attempts += 1;
        if ((options?.failWs2Count ?? 0) >= ws2Attempts) {
          return makeJsonResponse(503, { error: '暂不可用' });
        }
        return makeJsonResponse(200, { channels: [ch2Pin] });
      }
      if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
      if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
      if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
      if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
      if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
      if (url.endsWith('/api/workspaces/ws_1/requirement-cards') || url.endsWith('/api/workspaces/ws_2/requirement-cards')) {
        return makeJsonResponse(200, { cards: [] });
      }
      if (url.endsWith('/api/workspaces/ws_1/plans') || url.endsWith('/api/workspaces/ws_2/plans')) {
        return makeJsonResponse(200, { plans: [] as ExecutionPlan[] });
      }
      if (url.includes('/api/workspaces/ws_1/diff')) return makeJsonResponse(200, makeEmptyDiff('ws_1'));
      if (url.includes('/api/workspaces/ws_2/diff')) return makeJsonResponse(200, makeEmptyDiff('ws_2'));
      if (url.includes('/api/workspaces/') && url.endsWith('/worktrees')) {
        return makeJsonResponse(200, {
          workspaceId: 'ws_1',
          maxSlots: 15,
          activeCount: 0,
          worktreeInclude: [],
          snapshots: [],
        });
      }
      if (url.includes('/api/channels/') && method === 'PATCH') {
        const id = url.split('/').pop()!;
        const body = JSON.parse(String(init?.body ?? '{}')) as { title?: string };
        options?.onRename?.(id, body.title ?? '');
        return makeJsonResponse(200, { channel: { ...ch1, id, title: body.title ?? ch1.title } });
      }
      if (url.includes('/api/channels/') && method === 'DELETE') {
        const id = url.split('/').pop()!;
        options?.onDelete?.(id);
        return makeJsonResponse(200, { id, deleted: true });
      }
      if (url.includes('/api/channels/') && url.includes('/messages')) {
        return makeJsonResponse(200, { messages: [] });
      }
      if (url.includes('/api/channels/')) {
        const id = url.split('/').pop()!;
        const matched = [ch1, ch1Wt, ch1Pin, ch2Pin].find((c) => c.id === id) ?? ch1;
        return makeJsonResponse(200, { channel: matched, members: [], sessions: [] });
      }
      if (url.includes('/api/drivers/models')) {
        return makeJsonResponse(200, makeDriversModels(true, true));
      }
      return makeJsonResponse(200, {});
    },
  });
  setSharedApiClient(api);
  return { getWs2Attempts: () => ws2Attempts };
}

afterEach(() => {
  resetStores();
});

describe('Wave B1 · Navigation, Shell, Sidebar & Dialog Fixes', () => {
  it('M03-004 / M03-005 / M03-013 / M03-022: 桌面设置页保留待办与搜索可达性、唯一 #topbar-breadcrumb 且隔离隐藏工作区', async () => {
    resetStores();
    seedApi();
    const { model, brief } = makeFullInbox();
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_1',
      driversModels: makeDriversModels(true, true),
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
      splitActivePane: 'stream',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1] },
      selectedChannelId: 'ch_1',
      messagesByChannel: { ch_1: [] },
    });
    useInboxStore.setState({ model, brief });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useInboxStore.setState({ model, brief });
        await flushMicrotasks();
      });

      await act(async () => {
        useAppStore.getState().openSettings('engines');
        await flushMicrotasks();
      });

      // Hidden #view-workspaces is isolated via aria-hidden + inert
      const hiddenWsPanel = dom.container.querySelector('#view-workspaces');
      assert.ok(hiddenWsPanel);
      assert.equal(hiddenWsPanel.getAttribute('aria-hidden'), 'true');
      assert.equal(hiddenWsPanel.hasAttribute('inert'), true);

      // Unique #topbar-breadcrumb inside #stage-header
      assert.equal(dom.container.querySelectorAll('#topbar-breadcrumb').length, 1);
      assert.ok(dom.container.querySelector('#stage-header #topbar-breadcrumb'));

      // Desktop settings keeps visible attend pill, activity pill, search button, and independent Esc return button
      const attendPill = dom.container.querySelector('#stage-header [data-testid="header-attend-pill"]');
      const activityPill = dom.container.querySelector('#stage-header [data-testid="header-activity-pill"]');
      const searchBtn = dom.container.querySelector('#stage-header button[aria-label="打开搜索与命令面板"]');
      const backBtn = dom.container.querySelector('#stage-header #btn-stage-back');
      assert.ok(attendPill);
      assert.equal(attendPill.classList.contains('split-only'), false);
      assert.ok(activityPill);
      assert.equal(activityPill.classList.contains('split-only'), false);
      assert.ok(searchBtn);
      assert.ok(backBtn);

      // Clicking attend pill opens TodoDrawer (D1-A)
      await dom.click(attendPill);
      assert.equal(useInboxStore.getState().drawerOpen, true);
      await dom.key(dom.window.document, 'Escape');
      assert.equal(useInboxStore.getState().drawerOpen, false);

      // Clicking search button opens CommandPalette
      await dom.click(searchBtn);
      assert.equal(usePaletteStore.getState().open, true);
    } finally {
      await dom.cleanup();
    }
  });

  it('M05-002: 多工作空间首开即自动加载次级工作区与跨区置顶项；加载失败时展示明确重试状态', async () => {
    resetStores();
    seedApi();
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [ws1, ws2],
      selectedWorkspaceId: 'ws_1',
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
      splitActivePane: 'stream',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1, ch1Pin] },
      selectedChannelId: 'ch_1',
      messagesByChannel: { ch_1: [] },
    });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      // Secondary workspace ws_2 auto-loaded on first open -> ch2Pin visible in both 置顶 and Beta Repo
      const pinnedRows = [...dom.container.querySelectorAll('.thread-row--pinned')];
      assert.ok(
        pinnedRows.some((r) => r.textContent?.includes('跨工作区置顶任务')),
        '跨工作区置顶项应在首开即出现在置顶分组',
      );
      assert.match(dom.container.textContent ?? '', /跨工作区置顶任务/);
    } finally {
      await dom.cleanup();
    }

    // Failure case -> shows explicit retry button when unloaded, clicking retries and succeeds
    resetStores();
    seedApi({ failWs2Count: 2 });
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [ws1, ws2],
      selectedWorkspaceId: 'ws_1',
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
      splitActivePane: 'stream',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1] },
      selectedChannelId: 'ch_1',
      messagesByChannel: { ch_1: [] },
    });

    const domFail = await createDomCtx(1440, 900);
    try {
      await domFail.render(createElement(LeftSidebar));
      // Unloaded secondary workspace renders explicit unloaded indicator while expanded
      assert.ok(domFail.container.querySelector('[data-ws-unloaded="ws_2"]'));

      // Toggle ws_2 collapse & re-expand (both fail with 503 -> shows explicit retry button)
      const betaHeader = [...domFail.container.querySelectorAll('.ws-header')].find((el) =>
        el.textContent?.includes('Beta Repo'),
      )!;
      await domFail.click(betaHeader); // collapses & attempt #1 fails
      await domFail.click(betaHeader); // re-expands & attempt #2 fails -> retry button visible
      const retryBtn = domFail.container.querySelector(
        'button[data-ws-unloaded="ws_2"]',
      ) as HTMLButtonElement | null;
      assert.ok(retryBtn, '未加载的工作区加载失败且处于展开态时必须显示明确重试按钮');
      await domFail.click(retryBtn); // attempt #3 succeeds
      assert.match(domFail.container.textContent ?? '', /跨工作区置顶任务/);
    } finally {
      await domFail.cleanup();
    }
  });

  it('M05-001 / M05-018 / M05-014 / M05-015 / M05-005 / M05-017 / M05-019: 胶囊共存、诚实信任文案、分支/圆桌标记与引擎状态', async () => {
    resetStores();
    seedApi();
    const { model, brief } = makeFullInbox();
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_1',
      driversModels: makeDriversModels(false, false),
      sidebarCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1, ch1Wt, ch1Pin] },
      selectedChannelId: 'ch_1',
    });
    useInboxStore.setState({ model, brief });

    const dom = await createDomCtx(1320, 900);
    try {
      await dom.render(createElement(LeftSidebar));

      // Attend pill & activity pill coexist; activity pill shows all active segments (运行 + 简报 + 稍后)
      const attendBtn = dom.container.querySelector('#btn-sidebar-attend');
      const activityBtn = dom.container.querySelector('#btn-sidebar-activity');
      assert.ok(attendBtn);
      assert.ok(activityBtn);
      assert.match(activityBtn.textContent ?? '', /运行.*1/);
      assert.match(activityBtn.textContent ?? '', /简报/);
      assert.match(activityBtn.textContent ?? '', /稍后.*1/);

      // Inbox surface nav displays running indicator alongside attend count
      const inboxNav = dom.container.querySelector('#nav-surface-inbox')!;
      assert.ok(inboxNav.querySelector('.v6-surface-run'));
      assert.equal(inboxNav.querySelector('.attend-count')?.textContent?.trim(), '1');

      // Honest local trust note (never falsely claims zero cloud upload for external CLIs)
      const trustFoot = dom.container.querySelector('.v6-trust-foot')!;
      assert.equal((trustFoot.textContent ?? '').includes('零云端上传'), false);
      assert.match(trustFoot.textContent ?? '', /本地工作区/);

      // Engine pill reflects 0/2 none state cleanly
      const enginePill = dom.container.querySelector('.v6-engine-pill')!;
      assert.equal(enginePill.getAttribute('data-ready'), 'none');
      assert.match(enginePill.textContent ?? '', /0\/2.*引擎可用/);

      // Branch & room badges
      assert.equal(dom.container.querySelector('.ws-branch')?.textContent?.trim(), 'main');
      assert.ok(dom.container.querySelector('.thread-room-tag'));

      // Guard M05-017 / M05-019: pinned row hides rename/delete while regular row keeps them
      const pinnedRow = dom.container.querySelector('.thread-row--pinned')!;
      assert.equal(pinnedRow.querySelector('button[aria-label^="重命名对话"]'), null);
      assert.equal(pinnedRow.querySelector('button[aria-label^="删除对话"]'), null);
    } finally {
      await dom.cleanup();
    }
  });

  it('M05-009 / M05-011 / M05-016: 行内重命名自动聚焦+IME+切频道重置、记忆与规则记录回原会话、删除披露不可撤销后果', async () => {
    resetStores();
    const renamed: Array<{ id: string; title: string }> = [];
    const deleted: string[] = [];
    seedApi({
      onRename: (id, title) => renamed.push({ id, title }),
      onDelete: (id) => deleted.push(id),
    });
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_1',
      driversModels: makeDriversModels(true, true),
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1, ch1Wt, ch1Pin] },
      selectedChannelId: 'ch_1',
      messagesByChannel: { ch_1: [], ch_1_wt: [], ch_1_pin: [] },
    });

    const dom = await createDomCtx(1060, 900);
    try {
      await dom.render(createElement(App));

      // M05-009: Click rename -> auto-focuses input, ignores IME Enter/Escape, resets on channel switch
      const renameBtn = dom.container.querySelector('button[aria-label="重命名对话 主线线程 Alpha"]')!;
      await dom.click(renameBtn);
      const renameInput = dom.container.querySelector('.thread-inline-edit input') as HTMLInputElement;
      assert.ok(renameInput);
      assert.equal(dom.window.document.activeElement, renameInput);

      await dom.setInputValue(renameInput, '新标题 IME');
      await dom.key(renameInput, 'Enter', { isComposing: true });
      assert.equal(renamed.length, 0, 'IME 组合态 Enter 不得提前提交重命名');
      await dom.key(renameInput, 'Escape', { keyCode: 229 });
      assert.ok(dom.container.querySelector('.thread-inline-edit'), 'IME 组合态 Esc 不得取消重命名');

      // Switch channel -> resets inline rename
      const wtBtn = [...dom.container.querySelectorAll('.thread-item')].find((el) =>
        el.textContent?.includes('工作树重构任务'),
      )!;
      await dom.click(wtBtn);
      assert.equal(dom.container.querySelector('.thread-inline-edit'), null, '切换频道必须重置行内重命名');

      // M05-016: Delete worktree thread shows full consequence warning and does not delete until confirmed
      const delBtn = dom.container.querySelector(
        `button[aria-label="删除对话 ${ch1Wt.title}"]`,
      )!;
      await dom.click(delBtn);
      const strip = dom.container.querySelector('.thread-confirm-strip')!;
      assert.ok(strip);
      assert.match(strip.textContent ?? '', /清理关联工作树.*不可撤销/);
      assert.equal(deleted.length, 0);
      await dom.click(strip.querySelector(`button[aria-label="确认删除对话 ${ch1Wt.title}"]`)!);
      assert.deepEqual(deleted, ['ch_1_wt']);

      // M05-011: Click 记忆与规则 records navigationOrigin so #btn-stage-back returns to ch_1
      await act(async () => {
        await useChatStore.getState().selectChannel('ch_1');
        await flushMicrotasks();
      });
      const assetsNav = dom.container.querySelector('#sidebar-assets')!;
      await dom.click(assetsNav);
      assert.equal(useAppStore.getState().activeView, 'assets');
      assert.equal(useAppStore.getState().navigationOrigin?.channelId, 'ch_1');

      const backBtn = dom.container.querySelector('#btn-stage-back')!;
      await dom.click(backBtn);
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_1');
    } finally {
      await dom.cleanup();
    }
  });

  it('M05-010: WorkspaceImportDialog 在导入进行中阻止 Esc、遮罩点击与关闭按钮关闭', async () => {
    resetStores();
    let resolveImport!: (res: Response) => void;
    seedApi({
      importPromise: () =>
        new Promise<Response>((resolve) => {
          resolveImport = resolve;
        }),
    });
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaceImportOpen: true,
    });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(WorkspaceImportDialog));
      const pathInput = dom.container.querySelector('#input-import-path') as HTMLInputElement;
      await dom.setInputValue(pathInput, 'D:/repos/beta');

      const submitBtn = dom.container.querySelector(
        'button[form="workspace-import-form"]',
      ) as HTMLButtonElement;
      await dom.click(submitBtn);
      assert.equal(submitBtn.disabled, true, '提交进行中按钮必须进入 disabled/loading 态');

      // In-flight: Esc, backdrop click, close button must NOT close dialog
      await dom.key(dom.window.document, 'Escape');
      assert.equal(useAppStore.getState().workspaceImportOpen, true);

      const backdrop = dom.container.querySelector('.modal-backdrop')!;
      await dom.click(backdrop);
      assert.equal(useAppStore.getState().workspaceImportOpen, true);

      const closeBtn = dom.container.querySelector('button[aria-label="关闭弹窗"]')!;
      await dom.click(closeBtn);
      assert.equal(useAppStore.getState().workspaceImportOpen, true);

      await act(async () => {
        resolveImport(makeJsonResponse(200, { workspace: ws2 }));
        await flushMicrotasks(12);
      });
      assert.equal(useAppStore.getState().workspaceImportOpen, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('M05-012 / M19-008: 新建群聊弹窗使用引擎显示名并在成员引擎中途不可用时同步更新计数与禁用态', async () => {
    resetStores();
    seedApi();
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: [agentCodex, agentClaude],
      driversModels: makeDriversModels(true, true),
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1] },
      selectedChannelId: 'ch_1',
    });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(LeftSidebar));
      const addBtn = dom.container.querySelector('[data-ws-add-for="ws_1"]')!;
      await dom.click(addBtn);
      const newGroupItem = [...dom.container.querySelectorAll('[role="menuitem"]')].find((el) =>
        el.textContent?.includes('新建群聊'),
      )!;
      await dom.click(newGroupItem);

      const modal = dom.container.querySelector('[role="dialog"]')!;
      assert.ok(modal);
      // M19-008: displays human engine names, not raw adapterId
      const modalText = modal.textContent ?? '';
      assert.match(modalText, /Codex/);
      assert.match(modalText, /Claude Code/);
      assert.equal(modalText.includes('claude-code'), false);
      assert.equal(modalText.includes('codex'), false);

      const checkboxes = [...modal.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
      assert.equal(checkboxes.length, 2);
      await dom.click(checkboxes[0]!);
      await dom.click(checkboxes[1]!);

      const submitBtn = modal.querySelector('button[form="sidebar-create-group-form"]') as HTMLButtonElement;
      assert.match(submitBtn.textContent ?? '', /创建群聊（2）/);
      assert.equal(submitBtn.disabled, false);

      // Simulate Claude Code becoming unauthenticated while modal is open
      await act(async () => {
        useAppStore.setState({ driversModels: makeDriversModels(true, false) });
        await flushMicrotasks();
      });

      assert.match(submitBtn.textContent ?? '', /创建群聊（1）/);
      assert.equal(submitBtn.disabled, true);
      assert.equal(checkboxes[1]!.disabled, true);
      assert.equal(checkboxes[1]!.checked, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('M17-040 / CSS 静态合规: error 通知使用 role="alert" 且 fix-navigation.css 遵守所有静态约束', async () => {
    resetStores();
    seedApi();
    useAppStore.setState({
      token: 'tok_b1',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [ws1],
      selectedWorkspaceId: 'ws_1',
      driversModels: makeDriversModels(true, true),
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch1] },
      selectedChannelId: 'ch_1',
    });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useAppStore.setState({ notifications: [] });
        useAppStore.getState().pushNotification('info', '提示', '普通状态');
        useAppStore.getState().pushNotification('error', '失败', '严重错误');
        await flushMicrotasks();
      });
      const alerts = [...dom.container.querySelectorAll('.v6-toast[role="alert"]')];
      const statuses = [...dom.container.querySelectorAll('.v6-toast[role="status"]')];
      assert.equal(
        alerts.length,
        1,
        `Expected 1 alert toast, got ${alerts.length}: ${alerts.map((a) => a.textContent).join(' | ')}`,
      );
      assert.equal(
        statuses.length,
        1,
        `Expected 1 status toast, got ${statuses.length}: ${statuses.map((s) => s.textContent).join(' | ')}`,
      );
    } finally {
      await dom.cleanup();
    }

    const baseDir = path.dirname(fileURLToPath(import.meta.url));
    const cssPath = existsSync(path.resolve(baseDir, '../src/client/styles/fix-navigation.css'))
      ? path.resolve(baseDir, '../src/client/styles/fix-navigation.css')
      : path.resolve(baseDir, 'client/styles/fix-navigation.css');
    const css = readFileSync(cssPath, 'utf8');
    assert.equal(css.includes('.thread-row:focus-within'), false);
    assert.equal(/(linear|radial|conic)-gradient/i.test(css), false);
    assert.equal(/@keyframes/i.test(css), false);
  });
});
