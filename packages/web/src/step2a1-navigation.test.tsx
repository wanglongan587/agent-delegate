import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  DoctorReport,
  ExecutionPlan,
  RosterAgent,
  RuntimeStatusResponse,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/shared';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import { App } from './client/App.js';
import { WorkspaceCommandPalette } from './client/components/command/WorkspaceCommandPalette.js';
import { ApiClient } from './client/lib/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from './client/lib/auth.js';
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

async function flushMicrotasks(rounds = 6): Promise<void> {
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
  readonly key: (
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: {
      readonly ctrlKey?: boolean;
      readonly metaKey?: boolean;
      readonly shiftKey?: boolean;
      readonly altKey?: boolean;
      readonly code?: string;
      readonly isComposing?: boolean;
    },
  ) => Promise<void>;
  readonly resize: (width: number, height?: number) => Promise<void>;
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

  (win as unknown as { matchMedia: (query: string) => MediaQueryList }).matchMedia = (query: string) => {
    const isNarrow = query.includes('1023px');
    const mql = {
      media: query,
      get matches(): boolean {
        return isNarrow ? currentWidth <= 1023 : false;
      },
      onchange: null,
      addEventListener: (_type: string, cb: (ev: MediaQueryListEvent) => void) => {
        if (isNarrow) {
          mqlListeners.add(cb);
        }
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
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (time: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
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
  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_2a1');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el: ReactElement) {
      await act(async () => {
        root.render(el);
        await flushMicrotasks(8);
      });
    },
    async click(el: Element) {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks(8);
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
        const ev = { matches: nextWidth <= 1023, media: '(max-width: 1023px)' } as MediaQueryListEvent;
        for (const cb of mqlListeners) {
          cb(ev);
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

const sampleWs: Workspace = {
  id: 'ws_nav_1',
  name: 'Core Repo',
  kind: 'git',
  repoPath: 'D:/repos/core',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_nav_1.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const chA: Channel = {
  id: 'ch_a',
  workspaceId: 'ws_nav_1',
  type: 'planner',
  title: '会话 A · 导航重构',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_1',
  activePlanId: 'plan_nav_1',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const chB: Channel = {
  id: 'ch_b',
  workspaceId: 'ws_nav_1',
  type: 'planner',
  title: '会话 B · 权限审批目标',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_1',
  activePlanId: null,
  createdAt: '2026-12-01T00:00:01.000Z',
  updatedAt: '2026-12-01T00:00:01.000Z',
};

const chRoom: Channel = {
  id: 'ch_room',
  workspaceId: 'ws_nav_1',
  type: 'group',
  title: '架构评审圆桌',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
  createdAt: '2026-12-01T00:00:02.000Z',
  updatedAt: '2026-12-01T00:00:02.000Z',
};

const sampleAgent: RosterAgent = {
  id: 'ag_1',
  displayName: 'Backend Executor',
  avatar: null,
  monogram: 'BE',
  domain: 'engineering',
  canDelegate: false,
  specialtySummary: 'Backend',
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

const samplePlan: ExecutionPlan = {
  id: 'plan_nav_1',
  workspaceId: 'ws_nav_1',
  plannerChannelId: 'ch_a',
  requirementCardId: null,
  plannerAgentId: 'ag_1',
  title: '导航重构计划',
  summary: '移除重复顶栏',
  status: 'running',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_nav_1',
  integrationWorktreePath: null,
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-01T00:00:00.000Z',
  mergedAt: null,
  prUrl: null,
  prNumber: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

function makeEmptyDiff(): ScopedDiffResponse {
  return {
    workspaceId: 'ws_nav_1',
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

function makeInboxWithAllGroups(): { readonly model: InboxModel; readonly brief: BriefFact } {
  const permCard = {
    id: 'perm:req_1',
    kind: 'permission' as const,
    blocking: true,
    createdAt: '2026-12-01T00:05:00.000Z',
    workspaceId: 'ws_nav_1',
    channelId: 'ch_b',
    planId: null,
    subtaskId: null,
    agentLabel: 'Backend Executor',
    threadTitle: '会话 B · 权限审批目标',
    requestId: 'req_1',
    what: '修改 packages/core/tests/parser.test.ts',
    toolName: 'write_file',
    categoryLabel: '写入文件',
    command: null,
    targetPaths: ['packages/core/tests/parser.test.ts'],
    allowPaths: ['packages/core/src/**'],
    blockedReason: '严格模式需审批',
    impact: '仅影响工作树',
    planStatusWord: null,
  };
  const orphanPermCard = {
    ...permCard,
    id: 'perm:req_orphan',
    requestId: 'req_orphan',
    channelId: null,
    threadTitle: null,
    what: '无关联会话权限请求',
  };
  const stalledCard = {
    id: 'stalled:run_slow',
    kind: 'stalled' as const,
    blocking: false,
    createdAt: '2026-12-01T00:01:00.000Z',
    workspaceId: 'ws_nav_1',
    channelId: 'ch_b',
    planId: null,
    subtaskId: null,
    agentLabel: 'Backend Executor',
    threadTitle: '会话 B · 权限审批目标',
    runId: 'run_slow',
    lastOutputAt: '2026-12-01T00:00:00.000Z',
    idleMinutes: 25,
  };
  const runningRow = {
    id: 'run:run_bg',
    runId: 'run_bg',
    channelId: 'ch_b',
    planId: null,
    subtaskId: null,
    agentLabel: 'Backend Executor',
    threadTitle: '会话 B · 权限审批目标',
    verb: '读取 src/app.ts',
    startedAt: '2026-12-01T00:04:00.000Z',
    elapsedMs: 60_000,
    stalled: false,
    idleMinutes: 0,
  };
  return {
    model: {
      cards: [permCard, orphanPermCard, stalledCard],
      blocking: [permCard, orphanPermCard],
      later: [stalledCard],
      running: [runningRow],
      presenceByChannelId: { ch_b: 'attend' },
      attentionCount: 2,
    },
    brief: {
      awayMinutes: 45,
      deliveredCount: 0,
      waitingCount: 2,
      stalledCount: 1,
      lines: [{ kind: 'waiting', text: '2 项待你处理' }],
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

function installMockApi(): ApiClient {
  const runtimeStatus: RuntimeStatusResponse = {
    activeRuns: 0,
    globalMaxParallel: 4,
    perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
    codexQuota: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    latestSeqId: 1,
    activePlanRuns: 0,
  };
  const doctorReport: DoctorReport = {
    ok: true,
    scannedAt: '2026-12-01T00:00:00.000Z',
    host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.0.0', isWsl: false },
    supervisorBackend: 'process_group',
    sqliteWal: true,
    stateDir: 'C:/state',
    git: { installed: true, executablePath: 'git', version: '2.43.0' },
    adapters: [],
    readyAdapterCount: 2,
    totalAdapterCount: 4,
  };

  let createdSeq = 1;

  const api = new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_2a1',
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
      if (url.endsWith('/api/runtime/status')) return makeJsonResponse(200, runtimeStatus);
      if (url.endsWith('/api/doctor')) return makeJsonResponse(200, doctorReport);
      if (url.endsWith('/api/workspaces')) return makeJsonResponse(200, { workspaces: [sampleWs] });
      if (url.endsWith('/api/roster-agents')) return makeJsonResponse(200, { agents: [sampleAgent] });
      if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
      if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
      if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
      if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
      if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
      if (url.endsWith('/api/workspaces/ws_nav_1/channels') && method === 'POST') {
        createdSeq += 1;
        const created: Channel = {
          id: `ch_new_${createdSeq}`,
          workspaceId: 'ws_nav_1',
          type: 'planner',
          title: `新建对话 ${createdSeq}`,
          pinned: false,
          isolationMode: 'local',
          defaultRoleId: null,
          sessionModelOverride: null,
          sessionEffortOverride: null,
          autoApprovePlans: false,
          plannerAgentId: 'ag_1',
          activePlanId: null,
          createdAt: '2026-12-01T00:00:05.000Z',
          updatedAt: '2026-12-01T00:00:05.000Z',
        };
        return makeJsonResponse(201, { channel: created });
      }
      if (url.endsWith('/api/workspaces/ws_nav_1/channels')) {
        return makeJsonResponse(200, { channels: [chA, chB, chRoom] });
      }
      if (url.endsWith('/api/workspaces/ws_nav_1/plans')) {
        return makeJsonResponse(200, { plans: [samplePlan] });
      }
      if (url.endsWith('/api/workspaces/ws_nav_1/requirement-cards')) {
        return makeJsonResponse(200, { cards: [] });
      }
      if (url.endsWith('/api/workspaces/ws_nav_1/worktrees')) {
        return makeJsonResponse(200, {
          workspaceId: 'ws_nav_1',
          maxSlots: 15,
          activeCount: 1,
          worktreeInclude: [],
          snapshots: [],
        });
      }
      if (url.includes('/api/workspaces/ws_nav_1/diff')) {
        return makeJsonResponse(200, makeEmptyDiff());
      }
      if (url.includes('/api/plans/plan_nav_1/review')) {
        return makeJsonResponse(200, {
          planId: 'plan_nav_1',
          hunks: [],
          fileComments: [],
          verifyRuns: [],
        });
      }
      if (url.includes('/api/plans/plan_nav_1/diff')) {
        return makeJsonResponse(200, {
          planId: 'plan_nav_1',
          subtaskId: null,
          baseRef: 'HEAD',
          headRef: 'integration/plan_nav_1',
          dirtySnapshotCommit: null,
          files: [],
          unifiedDiff: '',
          truncated: false,
        });
      }
      if (url.endsWith('/api/plans/plan_nav_1')) {
        return makeJsonResponse(200, { plan: samplePlan, subtasks: [], edges: [] });
      }
      if (url.includes('/api/channels/')) {
        if (url.includes('/messages')) return makeJsonResponse(200, { messages: [] });
        const matched = [chA, chB, chRoom].find((c) => url.endsWith(`/api/channels/${c.id}`)) ?? chA;
        return makeJsonResponse(200, { channel: matched, members: [], sessions: [] });
      }
      if (url.includes('/api/drivers/models')) {
        return makeJsonResponse(200, {
          probedAt: '2026-12-01T00:00:00.000Z',
          cached: true,
          engines: [],
          readonlyIntegrations: [],
        });
      }
      return makeJsonResponse(200, {});
    },
  });
  setSharedApiClient(api);
  return api;
}

function seedAuthenticatedApp(): void {
  resetStores();
  installMockApi();
  useAppStore.setState({
    token: 'tok_2a1',
    authStatus: 'authenticated',
    initialDataLoaded: true,
    activeView: 'workspaces',
    workspaces: [sampleWs],
    selectedWorkspaceId: 'ws_nav_1',
    rosterAgents: [sampleAgent],
    sidebarCollapsed: false,
    diffPaneCollapsed: true,
    splitActivePane: 'stream',
  });
  useChatStore.setState({
    channelsByWorkspace: { ws_nav_1: [chA, chB, chRoom] },
    selectedChannelId: 'ch_a',
    messagesByChannel: { ch_a: [], ch_b: [], ch_room: [] },
  });
  usePlanStore.setState({
    plansByWorkspace: { ws_nav_1: [samplePlan] },
    planDetailsById: {
      plan_nav_1: {
        plan: samplePlan,
        subtasks: [],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: [],
      },
    },
  });
}

afterEach(() => {
  resetStores();
});

describe('Step 2A-1 · 工作台导航、待办搜索接入与叠放 Esc 返回', () => {
  it('移除重复 Topbar，收起侧栏后鼠标可打开，完整路径：收起侧栏 → 标题待处理 → 打开跨会话待办 → 回原会话', async () => {
    seedAuthenticatedApp();
    const { model, brief } = makeInboxWithAllGroups();
    useInboxStore.setState({ model, brief });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));

      // Zero duplicate Topbar
      assert.equal(dom.container.querySelector('header.topbar'), null);
      assert.ok(dom.container.querySelector('#center-header'));

      // Sidebar has blocking attend pill right next to search
      assert.ok(dom.container.querySelector('#btn-sidebar-attend'));

      // Collapse sidebar by mouse
      const collapseBtn = dom.container.querySelector('button[aria-label="收起左侧导航栏"]');
      assert.ok(collapseBtn);
      await dom.click(collapseBtn);
      assert.equal(useAppStore.getState().sidebarCollapsed, true);
      assert.ok(dom.container.querySelector('#left-sidebar.is-collapsed'));

      // Re-open entry & pending attend pill are both visible in #center-header
      const reopenBtn = dom.container.querySelector('#center-header #btn-toggle-sidebar');
      assert.ok(reopenBtn, '收起侧栏后标题栏必须保留鼠标恢复侧栏入口');
      const headerAttend = dom.container.querySelector('[data-testid="header-attend-pill"]');
      assert.ok(headerAttend, '收起侧栏后标题栏必须承接阻塞待办入口');
      assert.match(headerAttend.textContent ?? '', /待处理.*2/);

      // Click header attend pill -> opens TodoDrawer (D1-A); Esc closes it; Mod+K opens CommandPalette with 待你处理 pinned at top
      await dom.click(headerAttend);
      assert.equal(useInboxStore.getState().drawerOpen, true);
      await dom.key(dom.window.document, 'Escape');
      assert.equal(useInboxStore.getState().drawerOpen, false);

      await dom.key(dom.window, 'k', { ctrlKey: true });
      assert.equal(usePaletteStore.getState().open, true);
      const headings = [...dom.container.querySelectorAll('.palette-group')].map((g) => g.textContent?.trim());
      assert.match(headings[0] ?? '', /^待你处理 2/);
      assert.ok(headings.includes('返回简报'));
      assert.ok(headings.includes('后台运行'));
      assert.ok(headings.includes('稍后查看'));

      // Click blocking permission item targeting ch_b
      const permItem = [...dom.container.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('修改 packages/core/tests/parser.test.ts'),
      );
      assert.ok(permItem);
      await dom.click(permItem);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_b');
      assert.equal(useAppStore.getState().activeView, 'workspaces');

      // Return to original session ch_a via mouse button
      const returnBtn = dom.container.querySelector('#btn-return-origin-session');
      assert.ok(returnBtn, '跨会话打开待办后应提供一键回原会话入口');
      await dom.click(returnBtn);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a');

      // Reopen sidebar with mouse
      await dom.click(dom.container.querySelector('#center-header #btn-toggle-sidebar')!);
      assert.equal(useAppStore.getState().sidebarCollapsed, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('无会话待办（channelId: null）进入全局待办详情抽屉，禁止借用当前会话；角色命令保留 roleId', async () => {
    seedAuthenticatedApp();
    const { model } = makeInboxWithAllGroups();
    useInboxStore.setState({ model });

    const dom = await createDomCtx(1440, 900);
    try {
      usePaletteStore.getState().openPalette();
      await dom.render(createElement(WorkspaceCommandPalette));

      const orphanItem = [...dom.container.querySelectorAll('.palette-item')].find((el) =>
        el.textContent?.includes('无关联会话权限请求'),
      );
      assert.ok(orphanItem);
      await dom.click(orphanItem);
      assert.equal(useInboxStore.getState().drawerOpen, true, '无 channelId 必须进入全局待办详情抽屉而非借用当前会话');
      assert.equal(useInboxStore.getState().focusedCardId, 'perm:req_orphan');
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a');

      // Role selection preserves target role.id
      await act(async () => {
        usePaletteStore.getState().openPalette();
        await flushMicrotasks(4);
      });
      await dom.render(createElement(WorkspaceCommandPalette));
      const roleItem = dom.container.querySelector('.palette-item[data-palette-id="role:ag_1"]');
      assert.ok(roleItem);
      await dom.click(roleItem);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(useAppStore.getState().settingsSection, 'roster');
      assert.equal(useAppStore.getState().pendingRosterAgentId, 'ag_1');
    } finally {
      await dom.cleanup();
    }
  });

  it('按实际叠放顺序响应 Esc，支持 assets/settings 返回，不重复响应；全量 Mod 快捷键与按会话记忆右栏', async () => {
    seedAuthenticatedApp();
    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));

      // Mod+\ opens workbench even with 0 changes, and remembers per-channel state (ch_a open, ch_b closed)
      await dom.key(dom.window, '\\', { ctrlKey: true });
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(useWorkbenchStore.getState().getChannelState('ch_a').open, true);

      // Switch to ch_b -> right pane collapses (ch_b default closed)
      const chBBtn = [...dom.container.querySelectorAll('button.thread-item')].find((b) =>
        b.textContent?.includes('会话 B'),
      );
      assert.ok(chBBtn);
      await dom.click(chBBtn);
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);

      // Switch back to ch_a -> right pane restores open!
      const chABtn = [...dom.container.querySelectorAll('button.thread-item')].find((b) =>
        b.textContent?.includes('会话 A'),
      );
      assert.ok(chABtn);
      await dom.click(chABtn);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      // Actual LIFO open order for Esc: open system-log first, then settings -> Esc #1 closes settings, Esc #2 closes system-log
      await act(async () => {
        useSystemLogStore.getState().openDock();
        await flushMicrotasks(4);
      });
      await act(async () => {
        useAppStore.getState().openSettings('engines');
        await flushMicrotasks(4);
      });
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(useSystemLogStore.getState().dockOpen, true);

      // Esc #1 -> closes settings (opened last), leaves system-log open
      await dom.key(dom.window, 'Escape');
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useSystemLogStore.getState().dockOpen, true);

      // Esc #2 -> closes system-log, leaves desktop diff-pane open
      await dom.key(dom.window, 'Escape');
      assert.equal(useSystemLogStore.getState().dockOpen, false);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      // Esc #3 -> closes desktop diff-pane
      await dom.key(dom.window, 'Escape');
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);

      // Reverse order: open settings first, then Mod+K (palette) -> Esc #1 closes palette ONLY, Esc #2 closes settings
      await act(async () => {
        useAppStore.getState().openSettings('roster');
        await flushMicrotasks(4);
      });
      await dom.key(dom.window, 'k', { ctrlKey: true });
      assert.equal(usePaletteStore.getState().open, true);
      await dom.key(dom.window, 'Escape');
      assert.equal(usePaletteStore.getState().open, false);
      assert.equal(useAppStore.getState().activeView, 'settings', '第一次 Esc 不得穿透关闭下层设置页');
      await dom.key(dom.window, 'Escape');
      assert.equal(useAppStore.getState().activeView, 'workspaces');

      // Mod+1..4, Mod+B, Mod+Shift+\, Mod+N
      await dom.key(dom.window, '1', { ctrlKey: true });
      assert.equal(useAppStore.getState().activeView, 'inbox');
      await dom.key(dom.window.document, 'Escape');
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      await dom.key(dom.window, '4', { ctrlKey: true });
      assert.equal(useAppStore.getState().activeView, 'assets');
      // Esc closes assets view!
      await dom.key(dom.window, 'Escape');
      assert.equal(useAppStore.getState().activeView, 'workspaces');

      await dom.key(dom.window, '3', { ctrlKey: true });
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_room');
      await dom.key(dom.window, '2', { ctrlKey: true });
      assert.notEqual(useChatStore.getState().selectedChannelId, 'ch_room');

      await dom.key(dom.window, 'b', { ctrlKey: true });
      assert.equal(useAppStore.getState().sidebarCollapsed, true);
      await dom.key(dom.window, 'b', { ctrlKey: true });
      assert.equal(useAppStore.getState().sidebarCollapsed, false);

      // Select ch_a (has activePlanId) and test Mod+Shift+\ full review + Esc return
      await act(async () => {
        await useChatStore.getState().selectChannel('ch_a');
        await flushMicrotasks(6);
      });
      await dom.key(dom.window, '\\', { ctrlKey: true, shiftKey: true, code: 'Backslash' });
      assert.equal(useReviewStore.getState().open, true);
      await dom.key(dom.window, 'Escape');
      assert.equal(useReviewStore.getState().open, false);

      // Mod+N creates a new thread
      const beforeCount = (useChatStore.getState().channelsByWorkspace['ws_nav_1'] ?? []).length;
      await dom.key(dom.window, 'n', { ctrlKey: true });
      const afterCount = (useChatStore.getState().channelsByWorkspace['ws_nav_1'] ?? []).length;
      assert.equal(afterCount, beforeCount + 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('1024px / 1023px 临界切换：窄窗 0 变更仍保留对话/审阅切换与打开文件，无悬停模式提供行更多操作', async () => {
    seedAuthenticatedApp();
    const dom = await createDomCtx(1024, 900);
    try {
      await dom.render(createElement(App));

      // Open right pane on desktop 1024px
      await dom.key(dom.window, '\\', { ctrlKey: true });
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      // Resize 1024 -> 1023px (narrow)
      await dom.resize(1023);
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.equal(useAppStore.getState().splitActivePane, 'stream');

      // Even with 0 changed files, narrow #split-pane-switch is present and can open diff/files pane
      const diffBtn = [...dom.container.querySelectorAll('#split-pane-switch button')].find(
        (b) => b.textContent?.trim() === '变更',
      );
      assert.ok(diffBtn, '窄窗无变更时也必须保留对话与审阅/文件切换');
      await dom.click(diffBtn);
      assert.equal(useAppStore.getState().splitActivePane, 'diff');
      // StageHeader appears so user can still toggle sidebar or switch back to 对话
      assert.ok(dom.container.querySelector('#stage-header'));
      const streamBtn = [...dom.container.querySelectorAll('#stage-header #split-pane-switch button')].find(
        (b) => b.textContent?.trim() === '对话',
      );
      assert.ok(streamBtn);
      await dom.click(streamBtn);
      assert.equal(useAppStore.getState().splitActivePane, 'stream');

      // Resize 1023 -> 1024px restores ch_a's open desktop right-pane memory
      await dom.resize(1024);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      // Touch/no-hover row more button toggles .is-actions-open and Esc closes only the row menu
      const moreBtn = dom.container.querySelector('button[aria-label="更多操作 会话 A · 导航重构"]');
      assert.ok(moreBtn);
      await dom.click(moreBtn);
      assert.ok(dom.container.querySelector('.thread-row.is-actions-open'));
      await dom.key(dom.window, 'Escape');
      assert.equal(dom.container.querySelector('.thread-row.is-actions-open'), null);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false, '关闭行操作菜单的 Esc 不应穿透关闭右栏');
    } finally {
      await dom.cleanup();
    }
  });

  it('CSS 静态核验：已清除 Idle 态 :focus-within 行操作泄漏并具备无悬停媒体查询与无业务 CommandPalette 原语边界', () => {
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
    const wbCss = readFileSync(path.join(srcDir, 'client/styles/workbench.css'), 'utf8');
    assert.equal(wbCss.includes('.thread-row:focus-within .thread-row-actions'), false);
    assert.match(wbCss, /\.thread-row:has\(:focus-visible\)\s+\.thread-row-actions/);
    assert.match(wbCss, /@media\s*\(hover:\s*none\)/);

    assert.equal(existsSync(path.join(srcDir, 'client/components/ui/CommandPalette.tsx')), false);
    const uiDialog = readFileSync(path.join(srcDir, 'client/components/ui/CommandDialog.tsx'), 'utf8');
    assert.equal(uiDialog.includes('stores/'), false, 'components/ui/CommandDialog.tsx 不得直接依赖业务 store');

    // LeftSidebar retired standalone #sidebar-inbox in 2B-3 (migrated to global TodoDrawer + CommandPalette)
    // and subagent-tree in 2B-2; retains #sidebar-assets until 2C-2
    const sidebarSrc = readFileSync(path.join(srcDir, 'client/components/layout/LeftSidebar.tsx'), 'utf8');
    assert.equal(sidebarSrc.includes('id="sidebar-inbox"'), false);
    assert.match(sidebarSrc, /id="sidebar-assets"/);
    assert.equal(sidebarSrc.includes('className="subagent-tree"'), false);
  });

  it('设置页顶部提供鼠标返回入口，侧栏收起时也能从设置返回原工作区', async () => {
    seedAuthenticatedApp();
    useAppStore.setState({ sidebarCollapsed: true });
    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useAppStore.getState().openSettings('general');
        await flushMicrotasks(4);
      });
      assert.equal(useAppStore.getState().activeView, 'settings');
      const backBtn = dom.container.querySelector('#btn-stage-back');
      assert.ok(backBtn, '侧栏收起时设置页顶部必须有可点击的返回工作区按钮');
      await dom.click(backBtn);
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_a');
    } finally {
      await dom.cleanup();
    }
  });

  it('B-08 窄窗焦点与返回：关闭抽屉移出焦点树、开关 aria-expanded 随视口同步、关闭工作台切回对话并还焦', async () => {
    seedAuthenticatedApp();
    const dom = await createDomCtx(1024, 900);
    try {
      await dom.render(createElement(App));

      // 1024px 桌面态：侧栏可见、无 inert、开关 aria-expanded="true"
      const sidebarDesktop = dom.container.querySelector('#left-sidebar');
      const toggleDesktop = dom.container.querySelector('#center-header #btn-toggle-sidebar');
      assert.ok(sidebarDesktop);
      assert.ok(toggleDesktop);
      assert.equal(sidebarDesktop.getAttribute('aria-hidden'), null);
      assert.equal(sidebarDesktop.hasAttribute('inert'), false);
      assert.equal(toggleDesktop.getAttribute('aria-expanded'), 'true');

      // 1024 -> 1023px 窄窗态：抽屉关闭时侧栏 aria-hidden + inert，开关 aria-expanded="false"
      await dom.resize(1023);
      const sidebarNarrow = dom.container.querySelector('#left-sidebar');
      const toggleNarrow = dom.container.querySelector('#center-header #btn-toggle-sidebar') as HTMLElement | null;
      assert.ok(sidebarNarrow);
      assert.ok(toggleNarrow);
      assert.equal(sidebarNarrow.classList.contains('is-drawer-open'), false);
      assert.equal(sidebarNarrow.getAttribute('aria-hidden'), 'true');
      assert.equal(sidebarNarrow.hasAttribute('inert'), true);
      assert.equal(toggleNarrow.getAttribute('aria-expanded'), 'false');

      // 点击打开窄窗抽屉：侧栏解除 inert/aria-hidden，开关 aria-expanded="true"
      toggleNarrow.focus();
      await dom.click(toggleNarrow);
      assert.equal(sidebarNarrow.classList.contains('is-drawer-open'), true);
      assert.equal(sidebarNarrow.getAttribute('aria-hidden'), null);
      assert.equal(sidebarNarrow.hasAttribute('inert'), false);
      assert.equal(toggleNarrow.getAttribute('aria-expanded'), 'true');

      // 键盘 Esc 关闭抽屉：移回焦点序列外并归还焦点至触发钮
      await dom.key(dom.window, 'Escape');
      assert.equal(sidebarNarrow.classList.contains('is-drawer-open'), false);
      assert.equal(sidebarNarrow.getAttribute('aria-hidden'), 'true');
      assert.equal(sidebarNarrow.hasAttribute('inert'), true);
      assert.equal(toggleNarrow.getAttribute('aria-expanded'), 'false');
      assert.equal(dom.window.document.activeElement, toggleNarrow);

      // 鼠标打开再点侧栏内收起按钮：关闭抽屉并归还焦点到可见开关
      await dom.click(toggleNarrow);
      assert.equal(sidebarNarrow.classList.contains('is-drawer-open'), true);
      const innerCloseBtn = dom.container.querySelector('#left-sidebar button[aria-label="收起左侧导航栏"]');
      assert.ok(innerCloseBtn);
      await dom.click(innerCloseBtn);
      assert.equal(sidebarNarrow.classList.contains('is-drawer-open'), false);
      assert.equal(sidebarNarrow.hasAttribute('inert'), true);
      assert.equal(toggleNarrow.getAttribute('aria-expanded'), 'false');
      assert.equal(dom.window.document.activeElement, toggleNarrow);

      // 窄窗切至变更面板后点击工作台右上角 #btn-wb-close：同步切回 stream 并归还焦点
      const diffBtn = [...dom.container.querySelectorAll('#center-header #split-pane-switch button')].find(
        (b) => b.textContent?.trim() === '变更',
      ) as HTMLElement | undefined;
      assert.ok(diffBtn);
      diffBtn.focus();
      await dom.click(diffBtn);
      assert.equal(useAppStore.getState().splitActivePane, 'diff');
      assert.equal(dom.container.querySelector('.app-shell')?.getAttribute('data-split-pane'), 'diff');

      const wbCloseBtn = dom.container.querySelector('#btn-wb-close') as HTMLElement | null;
      assert.ok(wbCloseBtn, '窄窗变更面板应显示 #btn-wb-close');
      wbCloseBtn.focus();
      await dom.click(wbCloseBtn);
      // 等待 requestAnimationFrame 焦点归还
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
        await flushMicrotasks(4);
      });
      assert.equal(useAppStore.getState().splitActivePane, 'stream');
      assert.equal(dom.container.querySelector('.app-shell')?.getAttribute('data-split-pane'), 'stream');
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      const activeAfterClose = dom.window.document.activeElement as HTMLElement | null;
      assert.ok(
        activeAfterClose !== null && activeAfterClose.closest('#center-header') !== null,
        `关闭工作台后焦点应归还至 #center-header 可见控件，实际为 ${activeAfterClose?.tagName}#${activeAfterClose?.id}`,
      );

      // 键盘路径：再次打开变更后按 Esc 同步切回对话并归还焦点
      await dom.click(diffBtn);
      assert.equal(useAppStore.getState().splitActivePane, 'diff');
      await dom.key(dom.window, 'Escape');
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
        await flushMicrotasks(4);
      });
      assert.equal(useAppStore.getState().splitActivePane, 'stream');
      const activeAfterEsc = dom.window.document.activeElement as HTMLElement | null;
      assert.ok(
        activeAfterEsc !== null && activeAfterEsc.closest('#center-header') !== null,
        `Esc 关闭窄窗变更后焦点应归还至 #center-header，实际为 ${activeAfterEsc?.tagName}#${activeAfterEsc?.id}`,
      );

      // 1023 -> 1024px 切回桌面态：侧栏重新可见且无 inert，开关恢复 aria-expanded="true"
      await dom.resize(1024);
      assert.equal(sidebarNarrow.getAttribute('aria-hidden'), null);
      assert.equal(sidebarNarrow.hasAttribute('inert'), false);
      assert.equal(toggleNarrow.getAttribute('aria-expanded'), 'true');

      // CSS 静态核验：窄窗关闭抽屉具备 visibility: hidden 与 pointer-events: none
      const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
      const wbCss = readFileSync(path.join(srcDir, 'client/styles/workbench.css'), 'utf8');
      assert.match(wbCss, /@media\s*\(max-width:\s*1023px\)[\s\S]*?\.left-sidebar\s*\{[\s\S]*?visibility:\s*hidden;/);
      assert.match(wbCss, /\.left-sidebar\.is-drawer-open\s*\{[\s\S]*?visibility:\s*visible;/);
    } finally {
      await dom.cleanup();
    }
  });
});
