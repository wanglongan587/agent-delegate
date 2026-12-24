import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Channel, EventEnvelope, ExecutionPlan, RosterAgent, Workspace } from '@agent-delegate/shared';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { App } from './client/App.js';
import { WorkspaceCommandPalette } from './client/components/command/WorkspaceCommandPalette.js';
import { UnsavedChangesDialog } from './client/components/modals/UnsavedChangesDialog.js';
import { SystemLogDock } from './client/components/stream/SystemLogDock.js';
import { ApiClient } from './client/lib/api-client.js';
import { dispatchDomainEvent, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useInboxStore } from './client/stores/inbox-store.js';
import { usePaletteStore } from './client/stores/palette-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { useSystemLogStore } from './client/stores/system-log-store.js';
import { switchSurface } from './client/stores/ui-actions.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(resolve(testDir, '../src/client'))
  ? resolve(testDir, '../src/client')
  : resolve(testDir, './client');

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((r) => setTimeout(r, 0));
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
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  key(el: Window | EventTarget, key: string, init?: KeyboardEventInit): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/#token=tok_b8', width: 1440, height: 900 });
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
    'HTMLButtonElement',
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

  Object.defineProperty(win, 'matchMedia', {
    value: (query: string) => ({
      matches: query.includes('1023px') ? false : false,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => false,
    }),
    configurable: true,
  });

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
    HTMLButtonElement: win.HTMLButtonElement,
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
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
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
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async key(el, key, init = {}) {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new globalThis.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    },
  };
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const WS_B8: Workspace = {
  id: 'ws_b8',
  name: 'b8-repo',
  repoPath: '/repo/b8',
  kind: 'git',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/mem/ws_b8.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
} as Workspace;

function makeChannel(
  id: string,
  title: string,
  type: 'planner' | 'group',
  activePlanId: string | null = null,
  updatedAt = '2026-12-01T00:00:00.000Z',
): Channel {
  return {
    id,
    workspaceId: WS_B8.id,
    type,
    title,
    pinned: false,
    activeScenarioId: null,
    isolationMode: 'worktree',
    rfcRule: 'debate',
    defaultRoleId: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    plannerAgentId: 'ag_mp',
    activePlanId,
    defaultResponderMode: 'auto',
    defaultResponderMemberId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt,
  } as Channel;
}

const PLAN_B8: ExecutionPlan = {
  id: 'plan_b8',
  workspaceId: WS_B8.id,
  plannerChannelId: 'ch_t1',
  requirementCardId: null,
  plannerAgentId: 'ag_mp',
  title: 'B8 测试计划',
  summary: 'summary',
  status: 'ready_to_merge',
  baseRef: 'HEAD',
  integrationWorktreePath: '/wt/int',
  integrationBranch: 'integration/plan_b8',
  targetBranch: 'main',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  deliverySummary: null,
  mergedCommit: null,
  prUrl: null,
  prNumber: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  approvedAt: '2026-12-01T00:01:00.000Z',
} as unknown as ExecutionPlan;

const AGENT_MP: RosterAgent = {
  id: 'ag_mp',
  displayName: 'Main Planner',
  adapterId: 'pi',
  enabled: true,
  canDelegate: true,
  domain: 'engineering',
  defaultTrustMode: 'sandbox_smart',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
} as RosterAgent;

function resetAllStores(): void {
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useInboxStore.getState().reset();
  useSystemLogStore.getState().reset();
  useWorkbenchStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
}

function seedAuthenticatedApp(): void {
  resetAllStores();
  const chT1 = makeChannel('ch_t1', '线程 1', 'planner', 'plan_b8', '2026-12-01T01:00:00.000Z');
  const chT2 = makeChannel('ch_t2', '线程 2', 'planner', null, '2026-12-01T02:00:00.000Z');
  const chR1 = makeChannel('ch_r1', '圆桌 1', 'group', null, '2026-12-01T01:30:00.000Z');
  const chR2 = makeChannel('ch_r2', '圆桌 2', 'group', null, '2026-12-01T02:30:00.000Z');

  setSharedApiClient(
    new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b8',
      fetchImpl: async (url) => {
        if (url.includes('/api/channels/ch_r1')) {
          return makeJsonResponse(200, { channel: chR1, members: [], sessions: [], messages: [] });
        }
        if (url.includes('/api/channels/ch_r2')) {
          return makeJsonResponse(200, { channel: chR2, members: [], sessions: [], messages: [] });
        }
        if (url.includes('/api/channels/ch_t2')) {
          return makeJsonResponse(200, { channel: chT2, members: [], sessions: [], messages: [] });
        }
        if (url.includes('/api/channels/')) {
          return makeJsonResponse(200, { channel: chT1, members: [], sessions: [], messages: [] });
        }
        return makeJsonResponse(200, {
          ok: true,
          latestSeqId: 0,
          workspaces: [WS_B8],
          agents: [AGENT_MP],
          skills: [],
          channels: [chT1, chT2, chR1, chR2],
          plans: [PLAN_B8],
          plan: PLAN_B8,
          subtasks: [],
          runs: [],
          requests: [],
          events: [],
          files: [],
          items: [],
          engines: [],
          entries: [],
          worktrees: [],
        });
      },
    }),
  );

  useAppStore.setState({
    token: 'tok_b8',
    authStatus: 'authenticated',
    initialDataLoaded: true,
    activeView: 'workspaces',
    workspaces: [WS_B8],
    selectedWorkspaceId: WS_B8.id,
    rosterAgents: [AGENT_MP],
  });
  useChatStore.setState({
    channelsByWorkspace: { [WS_B8.id]: [chT1, chT2, chR1, chR2] },
    selectedChannelId: 'ch_t1',
    messagesByChannel: { ch_t1: [], ch_t2: [], ch_r1: [], ch_r2: [] },
  });
  usePlanStore.setState({
    plansByWorkspace: { [WS_B8.id]: [PLAN_B8] },
  });
}

afterEach(() => {
  resetAllStores();
});

describe('Wave B8 · 快捷键、浮层焦点、命令面板与系统日志修复验证', () => {
  it('M18-006 / M17-006: 真首启禁用全部全局快捷键；Mod+K 不得穿透已打开的 Modal', async () => {
    seedAuthenticatedApp();
    useInboxStore.getState().enterFirstRun();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // 真首启期间 Mod+K / Mod+4 / Mod+B 均不改变隐藏层状态
      await dom.key(dom.window, 'k', { ctrlKey: true });
      assert.equal(usePaletteStore.getState().open, false);
      await dom.key(dom.window, '4', { ctrlKey: true });
      assert.notEqual(useAppStore.getState().activeView, 'assets');
      await dom.key(dom.window, 'b', { ctrlKey: true });
      assert.equal(useAppStore.getState().sidebarCollapsed, false);

      // 退出首启后，若 Modal 打开（如 workspaceImportOpen），Mod+K 不得穿透打开命令面板
      await act(async () => {
        useInboxStore.setState({ firstRunActive: false });
        useAppStore.getState().setWorkspaceImportOpen(true);
        await flushMicrotasks();
      });
      assert.ok(dom.container.querySelector('.modal-dialog'));
      await dom.key(dom.window, 'k', { ctrlKey: true });
      assert.equal(usePaletteStore.getState().open, false, 'Mod+K 不得穿透已打开的 Modal');
    } finally {
      await dom.cleanup();
    }
  });

  it('M18-007 / M18-008 / M18-011 / M18-017 / M18-004: Mod+2/3 最近访问记忆、Mod+Alt+Shift+\\ 拦截、Mod+B 保焦点、Mod+N 显式校验工作区、Esc 非工作区保护', async () => {
    seedAuthenticatedApp();
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // 访问顺序：ch_t1 -> ch_r1 -> ch_t1；按 Mod+3 应回到最近访问的 ch_r1（而非数组末项 ch_r2）
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_r1' });
        await flushMicrotasks();
        useChatStore.setState({ selectedChannelId: 'ch_t1' });
        await flushMicrotasks();
      });

      await dom.key(dom.window, '3', { ctrlKey: true });
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_r1', 'Mod+3 应切回最近访问的圆桌');

      await dom.key(dom.window, '2', { ctrlKey: true });
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_t1', 'Mod+2 应切回最近访问的线程');

      // Mod+1 直达 InboxView (D1-A)，Mod+4 去 assets；IME 组字期间全部忽略
      await dom.key(dom.window, '1', { ctrlKey: true, isComposing: true });
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      await dom.key(dom.window, '1', { ctrlKey: true });
      assert.equal(useAppStore.getState().activeView, 'inbox');
      await dom.key(dom.window, '4', { ctrlKey: true });
      assert.equal(useAppStore.getState().activeView, 'assets');
      await dom.key(dom.window, 'Escape');
      assert.equal(useAppStore.getState().activeView, 'workspaces');

      // M18-008: Mod+Alt+Shift+\ 不得触发全宽审阅
      await dom.key(dom.window, '\\', { ctrlKey: true, shiftKey: true, altKey: true, code: 'Backslash' });
      assert.equal(useReviewStore.getState().open, false);

      // M18-011: 输入框聚焦时按 Mod+B 收起侧栏不得抢走输入框焦点
      const textarea = dom.container.querySelector('#center-pane textarea') as HTMLTextAreaElement;
      assert.ok(textarea);
      textarea.focus();
      assert.equal(globalThis.document.activeElement, textarea);
      await dom.key(dom.window, 'b', { ctrlKey: true });
      assert.equal(useAppStore.getState().sidebarCollapsed, true);
      assert.equal(globalThis.document.activeElement, textarea, 'Mod+B 收起侧栏不得抢走输入框焦点');

      // M18-004: 在 settings 页面按 Esc，不得越级关闭隐藏的 system-log / full-review
      await act(async () => {
        useSystemLogStore.getState().openDock();
        useAppStore.getState().openSettings('engines');
        await flushMicrotasks();
      });
      await dom.key(dom.window, 'Escape');
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useSystemLogStore.getState().dockOpen, true, '设置页按 Esc 不得关闭隐藏的系统日志');

      // M18-017: 未选中工作区时（即使 workspaces.length > 0），Mod+N 不得静默回退到首个工作区
      await act(async () => {
        useAppStore.setState({ selectedWorkspaceId: null, notifications: [] });
        await flushMicrotasks();
      });
      const beforeChannels = (useChatStore.getState().channelsByWorkspace[WS_B8.id] ?? []).length;
      await dom.key(dom.window, 'n', { ctrlKey: true });
      const afterChannels = (useChatStore.getState().channelsByWorkspace[WS_B8.id] ?? []).length;
      assert.equal(afterChannels, beforeChannels);
      assert.ok(
        useAppStore.getState().notifications.some((n) => n.title.includes('尚未选择工作区')),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('M18-025: UnsavedChangesDialog 初始焦点落在安全的「继续编辑」而非关闭 X 或危险放弃按钮', async () => {
    seedAuthenticatedApp();
    useAppStore.setState({
      unsavedDraftSource: 'roster',
      pendingGuardAction: () => {},
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(UnsavedChangesDialog));
      const stayBtn = dom.container.querySelector('#btn-unsaved-stay');
      const discardBtn = dom.container.querySelector('#btn-unsaved-discard');
      const closeX = dom.container.querySelector('button[aria-label="关闭弹窗"]');
      assert.ok(stayBtn);
      assert.equal(globalThis.document.activeElement, stayBtn);
      assert.notEqual(globalThis.document.activeElement, closeX);
      assert.notEqual(globalThis.document.activeElement, discardBtn);
    } finally {
      await dom.cleanup();
    }
  });

  it('M17-006 / M17-016 / M17-018 / M17-037: 非工作区视图守卫上下文项、系统日志去重、activeIndex 动态夹紧', async () => {
    seedAuthenticatedApp();
    useChatStore.setState({ selectedChannelId: 'ch_r1' });
    useAppStore.setState({ activeView: 'settings' });
    usePaletteStore.setState({
      open: true,
      query: '',
      activeIndex: 99,
      recentIds: ['action:syslog'],
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(WorkspaceCommandPalette));

      // activeIndex 夹紧到有效范围
      const items = [...dom.container.querySelectorAll('.palette-item')];
      assert.ok(items.length > 0);
      assert.ok(usePaletteStore.getState().activeIndex < items.length);

      // 「系统日志」仅在「最近」出现 1 次，不在「动作」重复
      const syslogItems = items.filter(
        (el) => el.getAttribute('data-palette-id') === 'action:syslog',
      );
      assert.equal(syslogItems.length, 1, '「系统日志」不得同时出现在「最近」与「动作」');

      // 设置页下，「管理群成员与回复策略」与「全宽审阅」均呈 disabled 且「文件」组隐藏
      const roomCmd = dom.container.querySelector('[data-palette-id="action:room-members"]');
      const reviewCmd = dom.container.querySelector('[data-palette-id="action:review"]');
      assert.equal(roomCmd?.getAttribute('aria-disabled'), 'true');
      assert.equal(reviewCmd?.getAttribute('aria-disabled'), 'true');
      const groupHeadings = [...dom.container.querySelectorAll('.palette-group')].map((g) =>
        g.textContent?.trim(),
      );
      assert.equal(groupHeadings.includes('文件'), false);
    } finally {
      await dom.cleanup();
    }
  });

  it('M17-012 / M17-013 / M17-021 / Assertion#17: 领域内部事件按归属与 seq_id 去重、A6 同源统计、0 条禁用复制与纯文本防 XSS', async () => {
    seedAuthenticatedApp();
    const dom = await createDomCtx();
    try {
      // 设置 A6 review 统计与计划 diff
      useReviewStore.setState({
        planId: 'plan_b8',
        workspaceId: WS_B8.id,
        channelId: 'ch_t1',
        decisions: { 'f.ts#0': 'accepted', 'f.ts#1': 'rejected' },
        diff: {
          workspaceId: WS_B8.id,
          workspaceKind: 'git',
          scope: 'all_plan',
          scopeLabel: 'plan',
          totalAdditions: 6,
          totalDeletions: 10,
          availableRoleCodes: [],
          truncated: false,
          generatedAt: '2026-12-01T00:00:00.000Z',
          files: [
            {
              filePath: 'f.ts',
              status: 'modified',
              oldPath: null,
              additions: 6,
              deletions: 10,
              isBinary: false,
              tooLarge: false,
              fileDecision: null,
              hunks: [
                {
                  hunkKey: 'f.ts#0',
                  oldStart: 1,
                  oldLines: 7,
                  newStart: 1,
                  newLines: 4,
                  header: '@@ -1,7 +1,4 @@',
                  decision: null,
                  lines: [
                    { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'a1' },
                    { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'a2' },
                    { kind: 'add', oldLineNo: null, newLineNo: 3, content: 'a3' },
                    { kind: 'add', oldLineNo: null, newLineNo: 4, content: 'a4' },
                    { kind: 'remove', oldLineNo: 1, newLineNo: null, content: 'd1' },
                    { kind: 'remove', oldLineNo: 2, newLineNo: null, content: 'd2' },
                    { kind: 'remove', oldLineNo: 3, newLineNo: null, content: 'd3' },
                    { kind: 'remove', oldLineNo: 4, newLineNo: null, content: 'd4' },
                    { kind: 'remove', oldLineNo: 5, newLineNo: null, content: 'd5' },
                    { kind: 'remove', oldLineNo: 6, newLineNo: null, content: 'd6' },
                    { kind: 'remove', oldLineNo: 7, newLineNo: null, content: 'd7' },
                  ],
                },
                {
                  hunkKey: 'f.ts#1',
                  oldStart: 20,
                  oldLines: 3,
                  newStart: 20,
                  newLines: 2,
                  header: '@@ -20,3 +20,2 @@',
                  decision: null,
                  lines: [
                    { kind: 'add', oldLineNo: null, newLineNo: 20, content: 'r1' },
                    { kind: 'add', oldLineNo: null, newLineNo: 21, content: 'r2' },
                    { kind: 'remove', oldLineNo: 20, newLineNo: null, content: 'rd1' },
                    { kind: 'remove', oldLineNo: 21, newLineNo: null, content: 'rd2' },
                    { kind: 'remove', oldLineNo: 22, newLineNo: null, content: 'rd3' },
                  ],
                },
              ],
            },
          ],
        },
      });

      // 注入领域事件（含重复 seq_id、跨工作区伪造事件、含 HTML 字面量事件）
      const wakeupEv: EventEnvelope = {
        seq_id: 101,
        event_type: 'plan.planner_wakeup',
        workspace_id: WS_B8.id,
        channel_id: 'ch_t1',
        run_id: null,
        created_at: '2026-12-01T00:05:00.000Z',
        payload: {
          workspaceId: WS_B8.id,
          plannerChannelId: 'ch_t1',
          planId: 'plan_b8',
          trigger: 'subtask_completed',
          summary: '<script>alert(1)</script> 完成校验',
        },
      };
      const crossWsSpoof: EventEnvelope = {
        seq_id: 102,
        event_type: 'plan.planner_wakeup',
        workspace_id: 'ws_other',
        channel_id: 'ch_t1',
        run_id: null,
        created_at: '2026-12-01T00:05:01.000Z',
        payload: {
          workspaceId: 'ws_other',
          plannerChannelId: 'ch_t1',
          planId: null,
          trigger: 'spoof',
        },
      };

      dispatchDomainEvent(wakeupEv);
      dispatchDomainEvent(wakeupEv); // 重复 seq_id=101 应被去重
      dispatchDomainEvent(crossWsSpoof); // 跨区归属冲突应被拒绝

      await dom.render(createElement(SystemLogDock, { channelId: 'ch_t1' }));
      assert.match(dom.container.querySelector('#system-log-count')?.textContent ?? '', /共 1 条/);
      assert.equal(dom.container.querySelectorAll('script').length, 0, 'HTML 字面量不得成为可执行 DOM 节点');
      assert.ok(
        dom.container.querySelector('.system-log-text')?.textContent?.includes('<script>alert(1)</script>'),
      );

      // A6 同源统计：1 hunk 接受(+4 -7) + 1 hunk 拒绝(原始 +6 -10)
      const statText = dom.container.querySelector('#system-log-diff-stat')?.textContent ?? '';
      assert.match(statText, /\+4\s*−7/);

      // 按类型标签搜索匹配
      const search = dom.container.querySelector('.system-log-search') as HTMLInputElement;
      await dom.setInputValue(search, '规划唤醒');
      assert.match(dom.container.querySelector('#system-log-count')?.textContent ?? '', /显示 1 \/ 共 1 条/);

      // 0 条匹配时禁用复制且不弹成功提示
      await dom.setInputValue(search, 'no-match-xyz');
      const copyBtn = dom.container.querySelector('#btn-system-log-copy') as HTMLButtonElement;
      assert.equal(copyBtn.disabled, true);
      useAppStore.setState({ notifications: [] });
      await dom.click(copyBtn);
      assert.equal(useAppStore.getState().notifications.length, 0);
    } finally {
      await dom.cleanup();
    }

    // 确认 switchSurface(2) 在独立调用时也正确同步最近访问记忆
    seedAuthenticatedApp();
    useChatStore.setState({ selectedChannelId: 'ch_r1' });
    switchSurface(2);
    assert.ok(['ch_t1', 'ch_t2'].includes(useChatStore.getState().selectedChannelId ?? ''));
  });

  it('CSS 静态纪律：fix-overlays.css 仅保留输入框收缩、Toast 层级、高对比度且不重建 palette.css，位置与外观归属 presence-shell.css', () => {
    assert.equal(existsSync(join(clientDir, 'styles/palette.css')), false, '禁止重建 palette.css');
    const css = readFileSync(join(clientDir, 'styles/fix-overlays.css'), 'utf8');
    const shellCss = readFileSync(join(clientDir, 'styles/presence-shell.css'), 'utf8');
    assert.match(css, /\.ui-command-input[\s\S]*flex-shrink:\s*0\s*;/);
    assert.match(css, /--z-toast:\s*90\s*;/);
    assert.match(css, /\.toast-stack\.v6-toasts[\s\S]*z-index:\s*var\(--z-toast\)\s*;/);
    assert.equal(/bottom:\s*64px/.test(css), false, 'fix-overlays.css 不得再将 v6 通知覆盖回右下角');
    assert.match(shellCss, /\.toast-stack\.v6-toasts[\s\S]*left:\s*50%\s*;[\s\S]*transform:\s*translateX\(-50%\)\s*;/);
    assert.match(shellCss, /\.toast\.v6-toast\[data-level='attend'\][\s\S]*var\(--sig-attend\)/);
    assert.match(css, /@media\s*\(forced-colors:\s*active\)/);
    assert.match(css, /\.ui-pill-select__option\[data-highlight-mode='pointer'\]:not\(:focus-visible\)/);
  });
});
