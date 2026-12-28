import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type {
  Channel,
  DoctorReport,
  ExecutionPlan,
  Message,
  PermissionDecision,
  RosterAgent,
  Subtask,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { App } from './App.js';
import { ApiClient } from '../shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from '../shared/api/auth.js';
import type { InboxModel } from '../shared/lib/inbox-model.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { usePaletteStore } from '../shared/state/palette-store.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useRoomCardsStore } from '../features/rfc-room/model.js';
import { useSystemLogStore } from '../features/thread-stream/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  render(el: ReactElement): Promise<void>;
  click(el: Element): Promise<void>;
  key(
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: { readonly ctrlKey?: boolean; readonly metaKey?: boolean; readonly altKey?: boolean },
  ): Promise<void>;
  cleanup(): Promise<void>;
}

// Force a major GC between tests when the runtime allows it (no-op otherwise): the v6 suite renders
// six full App trees; without collection V8 lets ~200MB of collectible Window/React garbage pile up
// until the OS refuses to commit a new semi-space under concurrent workspace test runs.
function forceCollectGarbage(): void {
  try {
    let gc = (globalThis as unknown as { gc?: () => void }).gc;
    if (typeof gc !== 'function') {
      // Allow `node --test file.js` runs without `--expose-gc` to collect deterministically too.
      setFlagsFromString('--expose_gc');
      gc = runInNewContext('gc') as () => void;
    }
    if (typeof gc === 'function') {
      gc();
    }
  } catch {
    // GC is best-effort; never fail a test on teardown.
  }
}

// The real browser WebSocket must never be dialled from happy-dom tests (Node ships a native
// WebSocket that would open ws://127.0.0.1:0/ws and schedule reconnect timers inside the test).
// This stub fails the handshake asynchronously, matching a refused loopback connection without
// touching the network.
class StubWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;
  readonly readyState = 3;
  readonly url: string;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  private handshakeFailed = false;
  constructor(url: string) {
    this.url = url;
    globalThis.setTimeout(() => {
      this.handshakeFailed = true;
      this.onerror?.({});
      this.onclose?.({ code: 1006, reason: 'stubbed loopback refusal' });
    }, 0);
  }
  send(): void {}
  close(): void {
    if (!this.handshakeFailed) {
      this.handshakeFailed = true;
      this.onclose?.({ code: 1000, reason: 'Client closed' });
    }
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLDialogElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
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
    'WebSocket',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLDialogElement:
      (win as unknown as Record<string, unknown>)['HTMLDialogElement'] ?? win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLSelectElement: win.HTMLSelectElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
    WebSocket: StubWebSocket,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  // Ensure happy-dom <dialog> supports showModal/close cleanly
  const proto = (win.HTMLElement as unknown as { prototype: Record<string, unknown> }).prototype;
  if (typeof proto['showModal'] !== 'function') {
    proto['showModal'] = function showModal(this: HTMLElement): void {
      this.setAttribute('open', '');
    };
  }
  if (typeof proto['close'] !== 'function') {
    proto['close'] = function close(this: HTMLElement): void {
      this.removeAttribute('open');
    };
  }

  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_v6');
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    window: win,
    container: container as unknown as HTMLElement,
    async render(el: ReactElement) {
      await act(async () => {
        if (root === null) {
          root = createRoot(container as unknown as Element);
        }
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element) {
      await act(async () => {
        el.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async key(target, key, init = {}) {
      await act(async () => {
        target.dispatchEvent(
          new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks(4);
      });
      // Drop any reconnect timers / sockets created during the test before tearing the window down.
      try {
        getSharedWsClient().close();
      } catch {
        // The client may be mid-connect during teardown.
      }
      container.replaceChildren();
      (container as unknown as { remove(): void }).remove();
      win.document.body.replaceChildren();
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d !== undefined) {
          Object.defineProperty(globalThis, key, d);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
      forceCollectGarbage();
    },
  };
}

const sampleWs: Workspace = {
  id: 'ws_v6',
  name: 'repo',
  kind: 'git',
  repoPath: 'D:/repos/repo',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/ws_v6.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
};

const threadCh: Channel = {
  id: 'ch_thread',
  workspaceId: 'ws_v6',
  type: 'planner',
  title: '渲染管线重构',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'ag_mp',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_mp',
  activePlanId: 'plan_v6',
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
};

const roomCh: Channel = {
  id: 'ch_room',
  workspaceId: 'ws_v6',
  type: 'group',
  title: '架构红蓝评审',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
  createdAt: '2026-12-17T00:01:00.000Z',
  updatedAt: '2026-12-17T00:01:00.000Z',
};

const mpAgent: RosterAgent = {
  id: 'ag_mp',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Architecture & planning',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: '/state/memories/ag_mp.md',
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
};

const samplePlan: ExecutionPlan = {
  id: 'plan_v6',
  workspaceId: 'ws_v6',
  plannerChannelId: 'ch_thread',
  requirementCardId: null,
  plannerAgentId: 'ag_mp',
  title: '渲染管线归一化重构',
  summary: '把行尾处理统一放在解析阶段',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_v6',
  integrationWorktreePath: null,
  deliverySummary: '已完成重构',
  verificationNotes: null,
  approvedAt: '2026-12-17T00:02:00.000Z',
  mergedAt: null,
  prUrl: null,
  prNumber: null,
  createdAt: '2026-12-17T00:01:00.000Z',
  updatedAt: '2026-12-17T00:05:00.000Z',
};

const sampleSubtasks: Subtask[] = [
  {
    id: 'st_1',
    planId: 'plan_v6',
    title: 'parser 归一化 CRLF 并移除 trimEnd',
    prompt: 'Update parser',
    dependsOn: [],
    assigneeRosterId: 'ag_mp',
    ephemeralSpec: null,
    allowPaths: ['src/engine/parser.ts'],
    verifyCommand: 'pnpm test',
    optional: false,
    status: 'merged',
    baseCommit: null,
    subtaskBranch: 'subtask/plan_v6/st_1',
    subtaskWorktreePath: null,
    cliSessionId: null,
    sandboxPath: null,
    latestSummary: null,
    latestReviewFeedback: null,
    mergedCommit: null,
    createdAt: '2026-12-17T00:01:00.000Z',
    updatedAt: '2026-12-17T00:03:00.000Z',
  },
  {
    id: 'st_2',
    planId: 'plan_v6',
    title: '补充 parser/render 回归用例',
    prompt: 'Add tests',
    dependsOn: ['st_1'],
    assigneeRosterId: 'ag_mp',
    ephemeralSpec: null,
    allowPaths: ['src/engine/parser.test.ts'],
    verifyCommand: 'pnpm test',
    optional: false,
    status: 'failed',
    baseCommit: null,
    subtaskBranch: 'subtask/plan_v6/st_2',
    subtaskWorktreePath: null,
    cliSessionId: null,
    sandboxPath: null,
    latestSummary: null,
    latestReviewFeedback: null,
    mergedCommit: null,
    createdAt: '2026-12-17T00:01:00.000Z',
    updatedAt: '2026-12-17T00:04:00.000Z',
  },
];

const sampleDoctor: DoctorReport = {
  ok: true,
  scannedAt: '2026-12-17T00:00:00.000Z',
  host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.19.0', isWsl: false },
  supervisorBackend: 'process_group',
  sqliteWal: true,
  stateDir: 'C:/state',
  git: { installed: true, executablePath: 'git', version: '2.43.0' },
  adapters: [],
  readyAdapterCount: 3,
  totalAdapterCount: 4,
};

function makeV6InboxModel(): InboxModel {
  const permCard = {
    id: 'permission:req_push',
    kind: 'permission' as const,
    blocking: true,
    createdAt: '2026-12-17T00:09:50.000Z',
    workspaceId: 'ws_v6',
    channelId: 'ch_thread',
    planId: null,
    subtaskId: null,
    agentLabel: 'Codex 执行者',
    threadTitle: '渲染管线重构',
    requestId: 'req_push',
    what: '推送变更到远程 main 分支',
    toolName: 'bash',
    categoryLabel: '命令执行',
    command: 'git push origin main',
    targetPaths: ['src/auth/redirect.ts'],
    allowPaths: ['src/auth/redirect.ts'],
    blockedReason: '推送需要网络写入权限',
    impact: '将更新远程仓库的 main 分支。推送后无法撤回。',
    planStatusWord: null,
  };
  const planCard = {
    id: 'plan:plan_upgrade',
    kind: 'plan' as const,
    blocking: true,
    createdAt: '2026-12-17T00:08:00.000Z',
    workspaceId: 'ws_v6',
    channelId: 'ch_thread',
    planId: 'plan_upgrade',
    subtaskId: null,
    agentLabel: 'Main Planner',
    threadTitle: '渲染管线重构',
    title: '升级 Vitest 到 3.x',
    summary: '更新测试框架并修复配置差异',
    steps: [
      {
        subtaskId: 'st_u1',
        title: '升级依赖并调整 vitest.config.ts',
        agentLabel: 'Main Planner',
        allowPaths: ['package.json', 'vitest.config.ts'],
        verifyCommand: 'pnpm test',
      },
    ],
  };
  const stalledCard = {
    id: 'stalled:run_slow',
    kind: 'stalled' as const,
    blocking: false,
    createdAt: '2026-12-17T00:01:00.000Z',
    workspaceId: 'ws_v6',
    channelId: 'ch_thread',
    planId: null,
    subtaskId: null,
    agentLabel: 'OpenCode',
    threadTitle: '渲染管线重构',
    runId: 'run_slow',
    lastOutputAt: '2026-12-17T00:00:00.000Z',
    idleMinutes: 24,
  };
  const runningRow = {
    id: 'run:run_live',
    runId: 'run_live',
    channelId: 'ch_room',
    planId: null,
    subtaskId: null,
    agentLabel: 'Architect',
    threadTitle: '架构红蓝评审',
    verb: '正在反驳 Security Reviewer',
    startedAt: '2026-12-17T00:09:40.000Z',
    elapsedMs: 18_000,
    stalled: false,
    idleMinutes: 0,
  };
  return {
    cards: [permCard, planCard, stalledCard],
    blocking: [permCard, planCard],
    later: [stalledCard],
    running: [runningRow],
    presenceByChannelId: { ch_thread: 'attend', ch_room: 'run' },
    attentionCount: 2,
  };
}

function resetStores(): void {
  try {
    getSharedWsClient().close();
  } catch {
    // The client may be mid-connect during teardown.
  }
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useInboxStore.getState().reset();
  useSystemLogStore.getState().reset();
  useRoomCardsStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
}

afterEach(() => {
  resetStores();
});

describe('Presence v6 Redesign · Scheme A Inbox, Sidebar Surfaces & Agent Output', () => {
  it('renders v6 sidebar surfaces (收件箱/线程/圆桌/记忆与规则 + engine pill) and opens Scheme A dual-column InboxView', async () => {
    resetStores();
    const resolvedDecisions: Array<{ requestId: string; decision: PermissionDecision }> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_v6',
      fetchImpl: async (url, init) => {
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
        if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
        if (url.endsWith('/api/roster-agents')) return makeJsonResponse(200, { agents: [mpAgent] });
        if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
        if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
        if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-17T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        if (url.includes('/api/permissions/') && url.endsWith('/resolve')) {
          const reqId = url.split('/api/permissions/')[1]?.split('/')[0] ?? '';
          const body = JSON.parse(String(init?.body ?? '{}')) as { decision: PermissionDecision };
          resolvedDecisions.push({ requestId: reqId, decision: body.decision });
          return makeJsonResponse(200, { ok: true });
        }
        if (url.endsWith('/api/workspaces'))
          return makeJsonResponse(200, { workspaces: [sampleWs] });
        if (url.includes('/api/channels/ch_thread/messages'))
          return makeJsonResponse(200, { messages: [] });
        if (url.includes('/api/channels/ch_room/messages'))
          return makeJsonResponse(200, { messages: [] });
        if (url.endsWith('/api/channels/ch_thread')) {
          return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
        }
        if (url.endsWith('/api/channels/ch_room')) {
          return makeJsonResponse(200, { channel: roomCh, members: [], sessions: [] });
        }
        if (url.includes('/api/workspaces/ws_v6/channels') || url.includes('/api/channels')) {
          return makeJsonResponse(200, { channels: [threadCh, roomCh] });
        }
        if (url.includes('/api/plans')) return makeJsonResponse(200, { plans: [samplePlan] });
        if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
        if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
        if (url.includes('/api/runtime/status')) {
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_v6',
      rosterAgents: [mpAgent],
      doctorReport: sampleDoctor,
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh, roomCh] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: { ch_thread: [], ch_room: [] },
    });
    useInboxStore.setState({ model: makeV6InboxModel() });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useInboxStore.setState({ model: makeV6InboxModel() });
        await flushMicrotasks();
      });

      // Sidebar shows v6 brand, surfaces, blocking count (2, NOT 3), engine pill (3/4)
      assert.match(
        dom.container.querySelector('.v6-brand-name')?.textContent ?? '',
        /Agent Delegate/,
      );
      const inboxNav = dom.container.querySelector('#nav-surface-inbox')!;
      assert.ok(inboxNav);
      assert.equal(inboxNav.querySelector('.attend-count')?.textContent?.trim(), '2');
      assert.equal(dom.container.querySelector('#nav-surface-threads'), null);
      assert.equal(
        dom.container.querySelector('#nav-surface-rooms .v6-surface-count')?.textContent?.trim(),
        '1',
      );
      assert.match(
        dom.container.querySelector('.v6-engine-pill')?.textContent ?? '',
        /3\/4.*引擎可用/,
      );

      // Click 收件箱 -> opens full Scheme A dual-column InboxView
      await act(async () => {
        useInboxStore.setState({ model: makeV6InboxModel() });
        await flushMicrotasks();
      });
      await dom.click(inboxNav);
      assert.equal(useAppStore.getState().activeView, 'inbox');
      assert.ok(dom.container.querySelector('#view-inbox'));
      assert.ok(dom.container.querySelector('.desk-split'));
      assert.equal(dom.container.querySelectorAll('.desk-ticket').length, 2);

      // First item (permission) is selected in detail panel with command shell & primary 仅允许本次
      assert.match(
        dom.container.querySelector('.desk-shell code')?.textContent ?? '',
        /git push origin main/,
      );
      assert.match(
        dom.container.querySelector('.desk-decision h2')?.textContent ?? '',
        /允许推送变更到远程 main 分支吗？/,
        '权限审批标题应使用可读中文而非内部工具名 bash',
      );
      assert.ok(dom.container.querySelector('[data-act="desk-perm-allow-once"]'));

      // ARIA contract: role="tab" and role="option" must not carry invalid aria-pressed
      for (const tab of dom.container.querySelectorAll('[role="tab"]')) {
        assert.equal(tab.getAttribute('aria-pressed'), null, 'role="tab" 不应带 aria-pressed');
      }
      for (const opt of dom.container.querySelectorAll('[role="option"]')) {
        assert.equal(opt.getAttribute('aria-pressed'), null, 'role="option" 不应带 aria-pressed');
      }

      // Keyboard ArrowDown moves selection to the 2nd blocking item (plan approval)
      await dom.key(dom.window.document, 'ArrowDown');
      assert.match(
        dom.container.querySelector('.desk-decision h2')?.textContent ?? '',
        /升级 Vitest 到 3\.x/,
      );

      // While a modal ([aria-modal="true"]) is open, ArrowUp must NOT leak to Inbox selection
      await act(async () => {
        useInboxStore.getState().openTodoDrawer(null);
        await flushMicrotasks();
      });
      await dom.key(dom.window.document, 'ArrowUp');
      assert.match(
        dom.container.querySelector('.desk-decision h2')?.textContent ?? '',
        /升级 Vitest 到 3\.x/,
        '模态抽屉打开时上下方向键不能穿透改写收件箱选中项',
      );
      await act(async () => {
        useInboxStore.getState().closeTodoDrawer();
        await flushMicrotasks();
      });

      // Keyboard ArrowUp returns to the 1st item (permission)
      await dom.key(dom.window.document, 'ArrowUp');
      assert.match(
        dom.container.querySelector('.desk-shell code')?.textContent ?? '',
        /git push origin main/,
      );

      // Clicking 本会话允许… opens native <dialog> confirmation before resolving
      await dom.click(dom.container.querySelector('[data-act="desk-perm-allow-session"]')!);
      const dialog = dom.container.querySelector('dialog.desk-confirm-dialog')!;
      assert.ok(dialog.hasAttribute('open'), '本会话允许必须先弹确认说明持续影响');
      assert.equal(resolvedDecisions.length, 0);

      // Cancel dialog -> still not resolved; then click primary 仅允许本次
      const cancelBtn = [...dialog.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('取消'),
      )!;
      await dom.click(cancelBtn);
      assert.equal(dialog.hasAttribute('open'), false);

      await dom.click(dom.container.querySelector('[data-act="desk-perm-allow-once"]')!);
      assert.deepEqual(resolvedDecisions, [{ requestId: 'req_push', decision: 'allow_once' }]);

      // Resolved history tab records real decision
      const historyTab = dom.container.querySelector('[data-desk-group="history"]')!;
      assert.match(historyTab.textContent ?? '', /已处理.*1/);
      await dom.click(historyTab);
      assert.match(
        dom.container.querySelector('.desk-outcome-bar')?.textContent ?? '',
        /已允许本次/,
      );

      // Running strip shows live agent row; single-click 插话 immediately reveals input (no double-click!)
      assert.match(dom.container.querySelector('.desk-activity')?.textContent ?? '', /正在运行.*1/);
      assert.match(dom.container.querySelector('.desk-active-row')?.textContent ?? '', /Architect/);
      const interruptBtn = dom.container.querySelector('.desk-interrupt')!;
      await dom.click(interruptBtn);
      assert.ok(
        dom.container.querySelector('.desk-active-steer [data-act="steer-input"]'),
        '单击插话应立即展开输入框，不需要点两次',
      );
      await dom.click(dom.container.querySelector('.desk-active-steer [data-act="steer-cancel"]')!);
      assert.equal(
        dom.container.querySelector('.desk-active-steer'),
        null,
        '点击取消应收起整条插话区',
      );

      // Stop dialog on running row warns honestly about queued messages (Contract B-05)
      await act(async () => {
        useChatStore.setState({ queuedCountByChannel: { ch_room: 3 } });
        await flushMicrotasks();
      });
      await dom.click(dom.container.querySelector('.desk-halt')!);
      const stopDialog = dom.container.querySelector('dialog.desk-confirm-dialog')!;
      assert.ok(stopDialog.hasAttribute('open'));
      assert.match(
        stopDialog.textContent ?? '',
        /清空当前会话的 3 条待发排队消息/,
        '停止确认框必须诚实提示将被清空的排队消息数量',
      );
      const stopCancel = [...stopDialog.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('取消'),
      )!;
      await dom.click(stopCancel);

      // Jumping from InboxView to a thread preserves inbox origin -> "返回收件箱" returns cleanly
      await dom.click(dom.container.querySelector('.desk-active-source')!);
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      const returnInboxBtn = dom.container.querySelector('#btn-return-origin-session')!;
      assert.ok(returnInboxBtn, '从收件箱跳转线程后应显示返回收件箱入口');
      assert.match(returnInboxBtn.textContent ?? '', /返回收件箱/);
      await dom.click(returnInboxBtn);
      assert.equal(useAppStore.getState().activeView, 'inbox');
    } finally {
      await dom.cleanup();
    }
  });

  it('renders Codex-calm Agent Output with right-aligned user bubble, subtle byline, borderless table, and collapsible PlanDock', async () => {
    resetStores();
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_v6',
      fetchImpl: async (url) => {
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
        if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
        if (url.endsWith('/api/workspaces'))
          return makeJsonResponse(200, { workspaces: [sampleWs] });
        if (url.endsWith('/api/roster-agents')) return makeJsonResponse(200, { agents: [mpAgent] });
        if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
        if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
        if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
        if (url.includes('/api/channels/ch_thread/messages'))
          return makeJsonResponse(200, { messages });
        if (url.endsWith('/api/channels/ch_thread')) {
          return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
        }
        if (url.includes('/subtasks/') && url.includes('/logs')) {
          return makeJsonResponse(200, {
            subtaskId: 'st_1',
            run: null,
            verifyOutputTail: null,
            entries: [],
          });
        }
        if (url.includes('/api/workspaces/ws_v6/channels'))
          return makeJsonResponse(200, { channels: [threadCh, roomCh] });
        if (url.includes('/api/workspaces/ws_v6/plans'))
          return makeJsonResponse(200, { plans: [samplePlan] });
        if (url.endsWith('/api/plans/plan_v6')) {
          return makeJsonResponse(200, {
            plan: samplePlan,
            subtasks: sampleSubtasks,
            runs: [
              {
                id: 'run_fail',
                subtaskId: 'st_2',
                processRunId: 'dr_2',
                attemptNumber: 1,
                adapterId: 'codex',
                cliSessionId: null,
                status: 'failed',
                summary: '1 test failed',
                verifyExitCode: 1,
                verifyOutputTail: null,
                outOfScopePaths: [],
                reviewerFeedback: null,
                failureReason: null,
                errorMessage: null,
                startedAt: '2026-12-17T00:03:00.000Z',
                finishedAt: '2026-12-17T00:04:00.000Z',
              },
            ],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
        if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-17T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        if (url.includes('/api/runtime/status')) {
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const messages: readonly Message[] = [
      {
        id: 1,
        channelId: 'ch_thread',
        senderType: 'user',
        senderAgentId: null,
        content: '把这次重构拆成可并行的子任务，出一份执行计划。',
        metadata: {},
        createdAt: '2026-12-17T00:01:00.000Z',
      },
      {
        id: 2,
        channelId: 'ch_thread',
        senderType: 'agent',
        senderAgentId: 'ag_mp',
        content: [
          '**建议把行尾处理统一放在解析阶段。** 当前解析器会删掉有意义的空格。',
          '',
          '### 关键发现',
          '',
          '| 位置 | 行为 | 影响 |',
          '| --- | --- | --- |',
          '| `parser.ts` | 逐行调用 `trimEnd()` | 行尾空格被误删 |',
          '| `render.ts` | 拼接时遗漏最后的换行 | Git 提示末行缺少换行符 |',
        ].join('\n'),
        metadata: { durationMs: 38_000 },
        createdAt: '2026-12-17T00:01:38.000Z',
      },
    ];

    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_v6',
      rosterAgents: [mpAgent],
      doctorReport: sampleDoctor,
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh, roomCh] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: { ch_thread: messages, ch_room: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_v6: [samplePlan] },
      selectedPlanId: 'plan_v6',
      planDetailsById: {
        plan_v6: {
          plan: samplePlan,
          subtasks: sampleSubtasks,
          runs: [
            {
              id: 'run_fail',
              subtaskId: 'st_2',
              processRunId: 'dr_2',
              attemptNumber: 1,
              adapterId: 'codex',
              cliSessionId: null,
              status: 'failed',
              summary: '1 test failed',
              verifyExitCode: 1,
              verifyOutputTail: null,
              outOfScopePaths: [],
              reviewerFeedback: null,
              failureReason: null,
              errorMessage: null,
              startedAt: '2026-12-17T00:03:00.000Z',
              finishedAt: '2026-12-17T00:04:00.000Z',
            },
          ],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useInboxStore.setState({ model: makeV6InboxModel() });
        await flushMicrotasks();
      });

      // Subtle agent byline rendered without re-introducing .turn-header in 1v1 planner thread
      assert.equal(dom.container.querySelector('.turn-header'), null);
      const byline = dom.container.querySelector('.v6-agent-byline')!;
      assert.ok(byline);
      assert.match(byline.textContent ?? '', /MP.*Main Planner/);

      // Codex table rendered inside keyboard-scrollable region
      const tableWrap = dom.container.querySelector('.md-table-wrapper')!;
      assert.ok(tableWrap);
      assert.equal(tableWrap.getAttribute('tabindex'), '0');
      assert.equal(tableWrap.getAttribute('role'), 'region');
      assert.ok(dom.container.querySelector('.md-table'));

      // Collapsible PlanDock renders summary (1/2 完成 · 1 失败) and expands subtasks
      const dock = dom.container.querySelector('.v6-plan-dock')!;
      assert.ok(dock);
      assert.match(dock.textContent ?? '', /渲染管线归一化重构/);
      assert.match(dock.textContent ?? '', /1\/2 完成/);
      assert.match(dock.textContent ?? '', /1 失败/);
      assert.equal(dom.container.querySelector('.v6-plan-dock-steps'), null);

      const toggleBtn = dock.querySelector('.v6-plan-dock-toggle')!;
      await dom.click(toggleBtn);
      const steps = dom.container.querySelectorAll('.v6-plan-dock-step');
      assert.equal(steps.length, 2);

      // Clicking a subtask step opens SubtaskDetailDrawer
      await dom.click(steps[0]!);
      assert.equal(useChatStore.getState().subtaskDrawerId, 'st_1');

      // Connection status banner: transitions LIVE -> DISCONNECTED show calm offline banner, LIVE hides it
      assert.equal(dom.container.querySelector('[data-testid="connection-status-banner"]'), null);
      await act(async () => {
        useAppStore.setState({ wsStatus: 'LIVE' });
        await flushMicrotasks();
      });
      await act(async () => {
        useAppStore.setState({ wsStatus: 'DISCONNECTED' });
        await flushMicrotasks();
      });
      const offlineBanner = dom.container.querySelector(
        '[data-testid="connection-status-banner"]',
      )!;
      assert.ok(offlineBanner, 'WS 连接从 LIVE 断开后必须展示离线/断连状态条');
      assert.match(offlineBanner.textContent ?? '', /实时连接已断开/);
      await act(async () => {
        useAppStore.setState({ wsStatus: 'LIVE' });
        await flushMicrotasks();
      });
      assert.equal(dom.container.querySelector('[data-testid="connection-status-banner"]'), null);
    } finally {
      await dom.cleanup();
    }
  });

  it('auto-expands evidence bench on wide screens (>=1660px) for ready_to_merge threads', async () => {
    resetStores();
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_v6',
      fetchImpl: async (url) => {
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
        if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
        if (url.endsWith('/api/workspaces'))
          return makeJsonResponse(200, { workspaces: [sampleWs] });
        if (url.endsWith('/api/roster-agents')) return makeJsonResponse(200, { agents: [mpAgent] });
        if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
        if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
        if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
        if (url.includes('/api/channels/ch_thread/messages'))
          return makeJsonResponse(200, { messages: [] });
        if (url.endsWith('/api/channels/ch_thread')) {
          return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
        }
        if (url.includes('/api/workspaces/ws_v6/channels'))
          return makeJsonResponse(200, { channels: [threadCh] });
        if (url.includes('/api/workspaces/ws_v6/plans'))
          return makeJsonResponse(200, { plans: [samplePlan] });
        if (url.endsWith('/api/plans/plan_v6')) {
          return makeJsonResponse(200, {
            plan: samplePlan,
            subtasks: sampleSubtasks,
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
        if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-17T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        if (url.includes('/api/runtime/status')) {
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_v6',
      rosterAgents: [mpAgent],
      doctorReport: sampleDoctor,
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: { ch_thread: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_v6: [samplePlan] },
      selectedPlanId: 'plan_v6',
    });

    const dom = await createDomCtx(1920, 1080);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks();
      });
      assert.equal(
        useAppStore.getState().diffPaneCollapsed,
        false,
        '宽屏 (>=1660px) 打开待验收线程应自动展开证据台',
      );
      assert.equal(useAppStore.getState().activeDiffScope, 'all_plan');
    } finally {
      await dom.cleanup();
    }
  });

  it('keeps agent turn header on one compact row (merging duration into leading TurnToolGroup when no thinking) and keeps sidebar collapse out of #sidebar-top', async () => {
    resetStores();
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_v6',
      fetchImpl: async (url) => {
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
        if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
        if (url.endsWith('/api/workspaces'))
          return makeJsonResponse(200, { workspaces: [sampleWs] });
        if (url.endsWith('/api/roster-agents')) return makeJsonResponse(200, { agents: [mpAgent] });
        if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
        if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
        if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
        if (url.includes('/api/channels/ch_thread/messages'))
          return makeJsonResponse(200, { messages: [] });
        if (url.endsWith('/api/channels/ch_thread')) {
          return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
        }
        if (url.includes('/api/workspaces/ws_v6/channels'))
          return makeJsonResponse(200, { channels: [threadCh] });
        if (url.includes('/api/workspaces/ws_v6/plans'))
          return makeJsonResponse(200, { plans: [samplePlan] });
        if (url.endsWith('/api/plans/plan_v6')) {
          return makeJsonResponse(200, {
            plan: samplePlan,
            subtasks: sampleSubtasks,
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
        if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-17T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        if (url.includes('/api/runtime/status')) {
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const messages: readonly Message[] = [
      {
        id: 10,
        channelId: 'ch_thread',
        senderType: 'agent',
        senderAgentId: 'ag_mp',
        content: '建议把行尾处理统一放在解析阶段。',
        metadata: {
          durationMs: 38_000,
          timeline: [
            {
              kind: 'tool_call',
              toolCallId: 'tc_r1',
              toolName: 'Read',
              category: 'read',
              summary: 'src/engine/parser.ts',
              targetPaths: ['src/engine/parser.ts'],
              isError: false,
            },
            {
              kind: 'tool_call',
              toolCallId: 'tc_s1',
              toolName: 'Grep',
              category: 'search',
              summary: 'trimEnd',
              isError: false,
            },
            {
              kind: 'text',
              text: '建议把行尾处理统一放在解析阶段。',
            },
          ],
        },
        createdAt: '2026-12-17T00:01:38.000Z',
      },
      {
        id: 11,
        channelId: 'ch_thread',
        senderType: 'agent',
        senderAgentId: 'ag_mp',
        content: '补充说明：保留完整思考记录。',
        metadata: {
          durationMs: 12_000,
          thinking: '先核对空文件与尾随换行边界。',
          timeline: [
            {
              kind: 'tool_call',
              toolCallId: 'tc_r2',
              toolName: 'Read',
              category: 'read',
              summary: 'src/engine/render.ts',
              targetPaths: ['src/engine/render.ts'],
              isError: false,
            },
            {
              kind: 'text',
              text: '补充说明：保留完整思考记录。',
            },
          ],
        },
        createdAt: '2026-12-17T00:02:00.000Z',
      },
    ];

    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_v6',
      rosterAgents: [mpAgent],
      doctorReport: sampleDoctor,
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: { ch_thread: messages },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_v6: [samplePlan] },
      selectedPlanId: 'plan_v6',
    });

    const dom = await createDomCtx(1920, 1080);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useInboxStore.setState({ model: makeV6InboxModel() });
        await flushMicrotasks();
      });

      // Collapse button sits in .v6-brand so #sidebar-top never crushes 搜索或跳转
      const brand = dom.container.querySelector('.v6-brand')!;
      assert.ok(brand.querySelector('.sidebar-collapse-btn'));
      const sidebarTop = dom.container.querySelector('#sidebar-top')!;
      assert.equal(sidebarTop.querySelector('.sidebar-collapse-btn'), null);
      assert.ok(sidebarTop.querySelector('#btn-sidebar-search'));
      assert.ok(sidebarTop.querySelector('#btn-sidebar-attend'));

      const heads = dom.container.querySelectorAll('.v6-agent-turn-head');
      assert.equal(heads.length, 2);

      // Message 10 (no thinking): duration merged into TurnToolGroup, no orphan TurnThinkingHeader
      const firstHead = heads[0]!;
      assert.equal(firstHead.querySelector('.turn-thinking-wrap'), null);
      const firstToolToggle = firstHead.querySelector('button.turn-tool-group-toggle')!;
      assert.ok(firstToolToggle);
      assert.match(firstToolToggle.textContent ?? '', /已读取 1 个文件 · 1 次搜索 · 用时 38s/);

      // Message 11 (has thinking + Read): unified single trigger merges thinking and tool group
      const secondHead = heads[1]!;
      assert.equal(secondHead.querySelector('button.turn-thinking-header'), null);
      const secondToolToggle = secondHead.querySelector('button.turn-tool-group-toggle')!;
      assert.ok(secondToolToggle);
      assert.match(secondToolToggle.textContent ?? '', /已读取 1 个文件/);
      assert.match(secondToolToggle.textContent ?? '', /用时 12s/);

      // Expanding the unified trigger reveals both the thinking text and tool group body
      await dom.click(secondToolToggle);
      assert.ok(secondHead.querySelector('.turn-thinking-body'));
      assert.ok(secondHead.querySelector('.turn-tool-group-body'));
      assert.equal(secondToolToggle.getAttribute('aria-expanded'), 'true');
    } finally {
      await dom.cleanup();
    }
  });

  it('syncs InboxView theme toggle icon and store.theme when OS prefers-color-scheme changes in system mode', async () => {
    resetStores();
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_v6',
      fetchImpl: async (url) => {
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
        if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
        if (url.endsWith('/api/workspaces'))
          return makeJsonResponse(200, { workspaces: [sampleWs] });
        if (url.endsWith('/api/roster-agents')) return makeJsonResponse(200, { agents: [mpAgent] });
        if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
        if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
        if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
        if (url.includes('/api/workspaces/ws_v6/channels') || url.includes('/api/channels')) {
          return makeJsonResponse(200, { channels: [threadCh] });
        }
        if (url.includes('/api/plans')) return makeJsonResponse(200, { plans: [] });
        if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
        if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-17T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        if (url.includes('/api/runtime/status')) {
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'inbox',
      themePreference: 'system',
      theme: 'light',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_v6',
      rosterAgents: [mpAgent],
      doctorReport: sampleDoctor,
    });
    useChatStore.setState({ channelsByWorkspace: { ws_v6: [threadCh] } });
    useInboxStore.setState({ model: makeV6InboxModel() });

    const dom = await createDomCtx(1440, 900);
    try {
      let darkMatches = false;
      const listeners = new Set<() => void>();
      const origMatchMedia = dom.window.matchMedia.bind(dom.window);
      Object.defineProperty(dom.window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (query: string) => {
          if (query.includes('prefers-color-scheme: dark')) {
            return {
              matches: darkMatches,
              media: query,
              addEventListener: (_ev: string, fn: () => void) => listeners.add(fn),
              removeEventListener: (_ev: string, fn: () => void) => listeners.delete(fn),
            };
          }
          return origMatchMedia(query);
        },
      });

      await dom.render(createElement(App));
      const initialBtn = dom.container.querySelector('.desk-head-actions .btn--icon')!;
      assert.equal(initialBtn.getAttribute('aria-label'), '切换到深色主题');

      // Simulate OS switching to dark mode while preference stays 'system'
      await act(async () => {
        darkMatches = true;
        for (const fn of listeners) fn();
        await flushMicrotasks();
      });

      assert.equal(useAppStore.getState().themePreference, 'system');
      assert.equal(useAppStore.getState().theme, 'dark');
      const updatedBtn = dom.container.querySelector('.desk-head-actions .btn--icon')!;
      assert.equal(
        updatedBtn.getAttribute('aria-label'),
        '切换到浅色主题',
        '系统暗色切换时收件箱主题按钮必须同步切换为浅色提示图标',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('replicates Presence v6 prototype interactions: 5-tab Evidence Bench, DAG/Terminal/Artifacts tabs, Full-Width Review, compact composer, room stance & RosterView stance', async () => {
    resetStores();
    const patchedAgents: Array<{ id: string; body: unknown }> = [];
    const proAgent: RosterAgent = { ...mpAgent, defaultStance: 'pro' };
    const conAgent: RosterAgent = {
      ...mpAgent,
      id: 'ag_sec',
      displayName: 'Security Reviewer',
      monogram: 'SR',
      defaultStance: 'con',
    };
    const activePlanForTest: ExecutionPlan = {
      ...samplePlan,
      integrationWorktreePath: '/tmp/wt/plan_v6',
    };
    const planWithRun = {
      plan: activePlanForTest,
      subtasks: sampleSubtasks,
      runs: [
        {
          id: 'run_v6_1',
          subtaskId: 'st_1',
          processRunId: 'dr_1',
          attemptNumber: 1,
          adapterId: 'codex' as const,
          cliSessionId: null,
          status: 'completed' as const,
          summary: 'Parser tests passed',
          verifyExitCode: 0,
          verifyOutputTail: 'ok 12/12 parser tests',
          outOfScopePaths: [],
          reviewerFeedback: null,
          failureReason: null,
          errorMessage: null,
          startedAt: '2026-12-17T00:02:00.000Z',
          finishedAt: '2026-12-17T00:02:30.000Z',
        },
      ],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_v6',
      fetchImpl: async (url, init) => {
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
        if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
        if (url.endsWith('/api/workspaces'))
          return makeJsonResponse(200, { workspaces: [sampleWs] });
        if (url.endsWith('/api/roster-agents')) {
          return makeJsonResponse(200, { agents: [proAgent, conAgent] });
        }
        if (url.includes('/api/roster-agents/') && init?.method === 'PATCH') {
          const id = url.split('/api/roster-agents/')[1] ?? '';
          const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          patchedAgents.push({ id, body });
          return makeJsonResponse(200, { agent: { ...proAgent, ...body } });
        }
        if (url.endsWith('/api/skills')) return makeJsonResponse(200, { skills: [] });
        if (url.endsWith('/api/room-templates')) return makeJsonResponse(200, { templates: [] });
        if (url.endsWith('/api/scenarios')) return makeJsonResponse(200, { scenarios: [] });
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-17T00:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
        }
        if (url.includes('/api/channels/ch_thread/messages'))
          return makeJsonResponse(200, { messages: [] });
        if (url.includes('/api/channels/ch_room/messages')) {
          return makeJsonResponse(200, {
            messages: [
              {
                id: 10,
                channelId: 'ch_room',
                senderType: 'agent',
                senderAgentId: 'ag_sec',
                content: '这里存在路径越权风险，需要加白名单。',
                metadata: {},
                createdAt: '2026-12-17T00:05:00.000Z',
              },
            ],
          });
        }
        if (url.endsWith('/api/channels/ch_thread')) {
          return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
        }
        if (url.endsWith('/api/channels/ch_room')) {
          return makeJsonResponse(200, { channel: roomCh, members: [], sessions: [] });
        }
        if (url.includes('/api/workspaces/ws_v6/channels')) {
          return makeJsonResponse(200, { channels: [threadCh, roomCh] });
        }
        if (url.includes('/api/workspaces/ws_v6/plans')) {
          return makeJsonResponse(200, { plans: [activePlanForTest] });
        }
        if (url.endsWith('/api/plans/plan_v6')) return makeJsonResponse(200, planWithRun);
        if (url.includes('/api/plans/plan_v6/diff')) {
          return makeJsonResponse(200, {
            planId: 'plan_v6',
            subtaskId: null,
            baseRef: 'HEAD',
            headRef: 'HEAD',
            dirtySnapshotCommit: null,
            files: [
              {
                path: 'src/parser.ts',
                status: 'modified',
                additions: 3,
                deletions: 1,
                previousPath: null,
              },
            ],
            unifiedDiff:
              'diff --git a/src/parser.ts b/src/parser.ts\n--- a/src/parser.ts\n+++ b/src/parser.ts\n@@ -1,2 +1,4 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n+const d = 5;\n',
            truncated: false,
          });
        }
        if (url.includes('/api/plans/plan_v6/readiness')) {
          return makeJsonResponse(200, {
            conflictCheckSupported: true,
            conflictFiles: [],
            mainAhead: 0,
            checkedAt: '2026-12-17T00:05:00.000Z',
          });
        }
        if (url.includes('/api/plans/plan_v6/review-decisions')) {
          return makeJsonResponse(200, { decisions: {} });
        }
        if (url.includes('/api/plans/plan_v6/comments')) {
          return makeJsonResponse(200, { comments: [] });
        }
        if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
        if (url.includes('/api/events')) return makeJsonResponse(200, { events: [] });
        if (url.includes('/api/runtime/status')) {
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_v6',
      rosterAgents: [proAgent, conAgent],
      doctorReport: sampleDoctor,
      sidebarCollapsed: false,
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh, roomCh] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: {
        ch_thread: [],
        ch_room: [
          {
            id: 10,
            channelId: 'ch_room',
            senderType: 'agent',
            senderAgentId: 'ag_sec',
            content: '这里存在路径越权风险，需要加白名单。',
            metadata: {},
            createdAt: '2026-12-17T00:05:00.000Z',
          },
        ],
      },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_v6: [activePlanForTest] },
      selectedPlanId: 'plan_v6',
      planDetailsById: { plan_v6: planWithRun },
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_thread');

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(12);
      });

      // 1. Thread header shows PresenceMark status chip, system log icon button, and 证据台 toggle
      assert.ok(dom.container.querySelector('.v6-header-status .mark'));
      assert.ok(dom.container.querySelector('#btn-toggle-syslog'));
      assert.ok(dom.container.querySelector('.v6-ev-toggle-btn'));

      // 2. Composer renders quiet left branch·role trigger + right Enter 发送 hint + circular primary CTA
      const ctxTrigger = dom.container.querySelector('.composer-context-trigger')!;
      assert.ok(ctxTrigger);
      const branchLabel = ctxTrigger.querySelector('.composer-context-branch');
      assert.ok(branchLabel);
      assert.match(branchLabel.textContent ?? '', /main/);
      assert.match(ctxTrigger.textContent ?? '', /Main Planner/);
      assert.match(
        dom.container.querySelector('.composer-key-hint')?.textContent ?? '',
        /Enter 发送/,
        'Idle composer displays quiet prototype Enter 发送 hint beside circular send CTA',
      );
      assert.equal(
        dom.container.querySelector('.composer-primary-cta')?.getAttribute('aria-label'),
        '发送',
      );

      // 3. 5-tab Evidence Bench: 计划 | 变更 | 文件 | 终端 | 产物
      const evTabs = Array.from(dom.container.querySelectorAll('.v6-ev-tab')).map((b) =>
        b.textContent?.trim(),
      );
      assert.deepEqual(evTabs, ['计划', '变更', '文件', '终端', '产物']);

      // Compact sidebar Changes tab exposes 全宽审阅 button
      const fullReviewBtn = dom.container.querySelector(
        '.v6-ev-full-review-btn',
      ) as HTMLButtonElement;
      assert.ok(fullReviewBtn, '侧栏变更摘要底部应渲染「全宽审阅」按钮');

      // Plan tab renders visual DAG
      await dom.click(dom.container.querySelector('[data-ev-tab="plan"]')!);
      assert.ok(dom.container.querySelector('.v6-dag'));
      assert.match(dom.container.querySelector('.v6-dag')?.textContent ?? '', /parser/);

      // Terminal tab renders verify command & output
      await dom.click(dom.container.querySelector('[data-ev-tab="terminal"]')!);
      assert.match(
        dom.container.querySelector('.v6-term')?.textContent ?? '',
        /ok 12\/12 parser tests/,
      );

      // Artifacts tab renders verification summary
      await dom.click(dom.container.querySelector('[data-ev-tab="artifacts"]')!);
      assert.ok(dom.container.querySelector('.v6-artifact'));

      // Return to Changes & enter Full-Width Review -> hides LeftSidebar, shows 返回对话 + <progress>
      await dom.click(dom.container.querySelector('[data-ev-tab="changes"]')!);
      await dom.click(dom.container.querySelector('.v6-ev-full-review-btn')!);
      await flushMicrotasks(12);
      assert.ok(dom.container.querySelector('.app-shell--review-full'));
      assert.equal(dom.container.querySelector('#left-sidebar'), null, '全宽审阅应隐藏左侧栏');
      assert.match(dom.container.querySelector('.v6-ev-full-head')?.textContent ?? '', /返回对话/);
      assert.ok(dom.container.querySelector('.v6-ev-full-progress progress'));

      // Exit Full-Width Review
      await dom.click(dom.container.querySelector('#btn-wb-maximize')!);
      await flushMicrotasks(8);
      assert.ok(dom.container.querySelector('#left-sidebar'));

      // 4. Switch to Roundtable room -> direct 收敛提炼 button + 反方 stance label
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_room' });
        await flushMicrotasks(8);
      });
      assert.ok(dom.container.querySelector('#room-req-create'));
      assert.match(dom.container.querySelector('.v6-speech-stance')?.textContent ?? '', /反方/);

      // 5. Open Settings -> Roster -> change 圆桌默认立场 to 反方 -> PATCH includes defaultStance: 'con'
      await act(async () => {
        useAppStore.getState().openSettings('roster');
        await flushMicrotasks(8);
      });
      const conBtn = Array.from(
        dom.container.querySelectorAll('[aria-label="圆桌默认立场"] button'),
      ).find((b) => b.textContent?.includes('反方'));
      assert.ok(conBtn, '智能体编辑页应提供「圆桌默认立场」分段控件');
      await dom.click(conBtn);
      const saveBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('保存修改'),
      );
      assert.ok(saveBtn);
      await dom.click(saveBtn);
      assert.ok(
        patchedAgents.some(
          (p) => p.id === 'ag_mp' && (p.body as { defaultStance?: string }).defaultStance === 'con',
        ),
        '保存智能体配置应提交 defaultStance 到后端 PATCH 契约',
      );
    } finally {
      await dom.cleanup();
    }
  });
});
