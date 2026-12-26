import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type {
  Channel,
  ChannelMember,
  DoctorReport,
  Message,
  RequirementCard,
  RosterAgent,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { App } from './client/app/App.js';
import { ApiClient } from './client/shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from './client/shared/api/auth.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from './client/shared/state/app-store.js';
import { useChatStore } from './client/features/thread-stream/model.js';
import { useInboxStore } from './client/app/inbox/inbox-store.js';
import { usePaletteStore } from './client/shared/state/palette-store.js';
import { usePlanStore } from './client/features/plan-dag/model.js';
import { useReviewStore } from './client/features/diff-review/model.js';
import { useRoomCardsStore } from './client/features/rfc-room/model.js';
import { useSystemLogStore } from './client/features/thread-stream/model.js';
import { useWorkbenchStore } from './client/features/file-workbench/model.js';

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

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body?: unknown;
}

function readBody(init?: RequestInit): unknown {
  if (init?.body === undefined || init.body === null) {
    return undefined;
  }
  const raw = String(init.body);
  if (raw.trim().length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

type ExtraHandler = (
  url: string,
  init: RequestInit | undefined,
  method: string,
) => Promise<Response | null> | Response | null;

function createRecordedApi(recorded: RecordedCall[], extra: ExtraHandler): ApiClient {
  return new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_v6',
    fetchImpl: async (url, init) => {
      const method = init?.method ?? 'GET';
      const body = readBody(init);
      recorded.push({ url, method, ...(body !== undefined ? { body } : {}) });
      const custom = await extra(url, init, method);
      if (custom !== null) {
        return custom;
      }
      return defaultFetch(url);
    },
  });
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  unmount(): Promise<void>;
  click(el: Element): Promise<void>;
  cleanup(): Promise<void>;
}

function forceCollectGarbage(): void {
  try {
    let gc = (globalThis as unknown as { gc?: () => void }).gc;
    if (typeof gc !== 'function') {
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
    requestAnimationFrame: (cb: (t: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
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
    async unmount() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks(4);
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
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks(4);
      });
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

interface MatchMediaStub {
  setDark(value: boolean): void;
  notify(): void;
}

function installMatchMedia(dom: DomCtx): MatchMediaStub {
  let dark = false;
  const listeners = new Set<() => void>();
  const orig =
    typeof dom.window.matchMedia === 'function'
      ? dom.window.matchMedia.bind(dom.window)
      : null;
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => {
      if (query.includes('prefers-color-scheme: dark')) {
        return {
          matches: dark,
          media: query,
          addEventListener: (_ev: string, fn: () => void) => {
            listeners.add(fn);
          },
          removeEventListener: (_ev: string, fn: () => void) => {
            listeners.delete(fn);
          },
        };
      }
      if (orig !== null) {
        return orig(query);
      }
      return {
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    },
  });
  return {
    setDark(value: boolean) {
      dark = value;
    },
    notify() {
      for (const fn of [...listeners]) {
        fn();
      }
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
  activePlanId: null,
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

const conAgent: RosterAgent = {
  ...mpAgent,
  id: 'ag_sec',
  displayName: 'Security Reviewer',
  monogram: 'SR',
  defaultStance: 'con',
};

const proAgent: RosterAgent = { ...mpAgent, defaultStance: 'pro' };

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

function makeRuntimeStatus(activeRuns = 0): unknown {
  return {
    activeRuns,
    globalMaxParallel: 4,
    perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
    codexQuota: null,
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
    latestSeqId: 1,
    activePlanRuns: 0,
  };
}

function emptyScopedDiff(workspaceId: string, kind: Workspace['kind']): ScopedDiffResponse {
  return {
    workspaceId,
    workspaceKind: kind,
    scope: 'working_tree',
    scopeLabel: 'working_tree',
    totalAdditions: 0,
    totalDeletions: 0,
    files: [],
    generatedAt: '2026-12-17T00:00:00.000Z',
    targetPath: kind === 'virtual' ? null : '/repo/workbench',
    availableRoleCodes: [],
    truncated: false,
  };
}

function makeWorktrees(workspaceId: string): unknown {
  return {
    workspaceId,
    maxSlots: 15,
    activeCount: 0,
    protectedCount: 0,
    reclaimableCount: 0,
    worktreeInclude: [],
    snapshots: [],
  };
}

function defaultFetch(url: string): Response {
  if (url.endsWith('/api/health')) {
    return makeJsonResponse(200, {
      ok: true,
      pid: 1,
      version: '0.1.0',
      uptimeMs: 1000,
      sqliteWal: true,
      supervisorBackend: 'process_group',
      latestSeqId: 1,
      daemonInstanceId: 'inst_v6',
    });
  }
  if (url.endsWith('/api/doctor')) return makeJsonResponse(200, sampleDoctor);
  if (url.endsWith('/api/workspaces')) return makeJsonResponse(200, { workspaces: [sampleWs] });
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
  if (url.includes('/api/workspaces/ws_v6/channels')) {
    return makeJsonResponse(200, { channels: [threadCh] });
  }
  if (url.includes('/api/workspaces/ws_v6/plans')) {
    return makeJsonResponse(200, { plans: [] });
  }
  if (url.includes('/api/workspaces/ws_v6/worktrees')) {
    return makeJsonResponse(200, makeWorktrees('ws_v6'));
  }
  if (url.includes('/api/workspaces/ws_v6/diff')) {
    return makeJsonResponse(200, emptyScopedDiff('ws_v6', 'git'));
  }
  if (url.includes('/api/channels/ch_thread/messages')) {
    return makeJsonResponse(200, { messages: [] });
  }
  if (url.endsWith('/api/channels/ch_thread')) {
    return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
  }
  if (url.includes('/api/channels') && url.includes('/requirement-cards')) {
    return makeJsonResponse(200, { cards: [] });
  }
  if (url.includes('/api/permissions')) return makeJsonResponse(200, { requests: [] });
  if (url.includes('/api/events')) return makeJsonResponse(200, { events: [], latestSeqId: 1 });
  if (url.includes('/api/runtime/status')) return makeJsonResponse(200, makeRuntimeStatus());
  return makeJsonResponse(200, {});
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

describe('Presence v6 restore · theme, roundtable handover and session remount', () => {
  it('v6 inbox theme toggle cycles light -> dark -> system, updates data-theme/localStorage, follows OS in system mode, and persists across remount', async () => {
    resetStores();
    const recorded: RecordedCall[] = [];
    setSharedApiClient(createRecordedApi(recorded, () => null));
    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'inbox',
      themePreference: 'light',
      theme: 'light',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_v6',
      rosterAgents: [mpAgent],
      doctorReport: sampleDoctor,
      sidebarCollapsed: false,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh] },
      selectedChannelId: null,
      messagesByChannel: { ch_thread: [] },
    });
    usePlanStore.setState({ plansByWorkspace: { ws_v6: [] } });
    await act(async () => {
      await useInboxStore.getState().refresh();
      await flushMicrotasks(6);
    });

    let savedPreference: string | null = null;
    const domA = await createDomCtx();
    const mediaA = installMatchMedia(domA);
    try {
      await domA.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(18);
      });
      const themeBtn = (): HTMLButtonElement | null =>
        domA.container.querySelector('.desk-head-actions .btn--icon') as HTMLButtonElement | null;
      assert.ok(themeBtn(), 'v6 收件箱头部应渲染主题切换按钮');
      assert.equal(useAppStore.getState().themePreference, 'light');
      assert.equal(domA.window.document.documentElement.getAttribute('data-theme'), 'light');
      assert.equal(domA.window.localStorage.getItem('color-scheme'), 'light');
      assert.equal(themeBtn()!.getAttribute('aria-label'), '切换到深色主题');

      // click 1: light -> dark
      await domA.click(themeBtn()!);
      assert.equal(useAppStore.getState().themePreference, 'dark');
      assert.equal(domA.window.document.documentElement.getAttribute('data-theme'), 'dark');
      assert.equal(domA.window.localStorage.getItem('color-scheme'), 'dark');
      assert.equal(themeBtn()!.getAttribute('aria-label'), '切换到浅色主题');

      // click 2: dark -> system (OS is light, so effective theme returns to light)
      await domA.click(themeBtn()!);
      assert.equal(useAppStore.getState().themePreference, 'system');
      assert.equal(domA.window.document.documentElement.getAttribute('data-theme'), 'light');
      assert.equal(domA.window.localStorage.getItem('color-scheme'), null);
      assert.equal(themeBtn()!.getAttribute('aria-label'), '切换到深色主题');

      // system mode follows prefers-color-scheme changes
      await act(async () => {
        mediaA.setDark(true);
        mediaA.notify();
        await flushMicrotasks(8);
      });
      assert.equal(useAppStore.getState().themePreference, 'system');
      assert.equal(domA.window.document.documentElement.getAttribute('data-theme'), 'dark');
      assert.equal(themeBtn()!.getAttribute('aria-label'), '切换到浅色主题');

      // return OS to light, then toggle to an explicit dark preference for persistence
      await act(async () => {
        mediaA.setDark(false);
        mediaA.notify();
        await flushMicrotasks(8);
      });
      assert.equal(domA.window.document.documentElement.getAttribute('data-theme'), 'light');
      await domA.click(themeBtn()!);
      assert.equal(useAppStore.getState().themePreference, 'dark');
      assert.equal(domA.window.localStorage.getItem('color-scheme'), 'dark');
      savedPreference = domA.window.localStorage.getItem('color-scheme');
    } finally {
      await domA.cleanup();
    }
    assert.equal(savedPreference, 'dark');

    // Fresh window + fresh store snapshot reading localStorage simulates a remount.
    const domB = await createDomCtx();
    installMatchMedia(domB);
    domB.window.localStorage.setItem('color-scheme', savedPreference);
    const recordedB: RecordedCall[] = [];
    try {
      await act(async () => {
        resetStores();
        setSharedApiClient(createRecordedApi(recordedB, () => null));
        useAppStore.setState({ activeView: 'inbox' });
        await flushMicrotasks();
      });
      assert.equal(
        useAppStore.getState().themePreference,
        'dark',
        '冷启动初始化应读取 localStorage color-scheme',
      );
      await domB.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(20);
      });
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(useAppStore.getState().themePreference, 'dark');
      assert.equal(domB.window.document.documentElement.getAttribute('data-theme'), 'dark');
      assert.equal(domB.window.localStorage.getItem('color-scheme'), 'dark');
      const themeBtnB = domB.container.querySelector(
        '.desk-head-actions .btn--icon',
      ) as HTMLButtonElement | null;
      assert.ok(themeBtnB, '重新挂载后仍应显示 v6 收件箱');
      assert.equal(themeBtnB.getAttribute('aria-label'), '切换到浅色主题');
    } finally {
      await domB.cleanup();
    }
  });

  it('v6 roundtable creates a requirement card, hands off to a NEW planner channel with source/room linkage, and returning to the room still shows the card', async () => {
    resetStores();
    const recorded: RecordedCall[] = [];
    const members: ChannelMember[] = [
      {
        channelId: 'ch_room',
        rosterAgentId: 'ag_mp',
        roleInRoom: 'pro',
        addedAt: '2026-12-17T00:00:00.000Z',
      },
      {
        channelId: 'ch_room',
        rosterAgentId: 'ag_sec',
        roleInRoom: 'con',
        addedAt: '2026-12-17T00:00:00.000Z',
      },
    ];
    const userRoomMessage: Message = {
      id: 9,
      channelId: 'ch_room',
      senderType: 'user',
      senderAgentId: null,
      content: '请讨论行尾归一化方案。',
      metadata: {},
      createdAt: '2026-12-17T00:04:00.000Z',
    };
    const proMessage: Message = {
      id: 10,
      channelId: 'ch_room',
      senderType: 'agent',
      senderAgentId: 'ag_mp',
      content: '正方：行尾归一化应统一收敛到解析阶段。',
      metadata: {},
      createdAt: '2026-12-17T00:05:00.000Z',
    };
    const conMessage: Message = {
      id: 11,
      channelId: 'ch_room',
      senderType: 'agent',
      senderAgentId: 'ag_sec',
      content: '反方：渲染阶段也需要保留尾随换行，避免回归。',
      metadata: {},
      createdAt: '2026-12-17T00:05:30.000Z',
    };
    const createdCard: RequirementCard = {
      id: 'card_room_1',
      workspaceId: 'ws_v6',
      sourceGroupRoomId: 'ch_room',
      targetPlannerChannelId: null,
      sourceMessageIds: [10, 11],
      title: '行尾归一化收敛',
      backgroundGoal: '把行尾归一化收敛到 parser，保留渲染尾随换行。',
      agreedDecisions: [],
      excludedScope: [],
      unresolved: [],
      relatedCodePaths: ['src/engine/parser.ts'],
      status: 'draft',
      createdAt: '2026-12-17T00:06:00.000Z',
      updatedAt: '2026-12-17T00:06:00.000Z',
    };
    const handedCard: RequirementCard = {
      ...createdCard,
      status: 'handed_off',
      targetPlannerChannelId: 'ch_handoff',
      updatedAt: '2026-12-17T00:07:00.000Z',
    };
    const handoffChannel: Channel = {
      ...threadCh,
      id: 'ch_handoff',
      title: '行尾归一化收敛',
      isolationMode: 'worktree',
      activePlanId: null,
      plannerAgentId: 'ag_mp',
      createdAt: '2026-12-17T00:07:00.000Z',
      updatedAt: '2026-12-17T00:07:00.000Z',
    };
    const handoffMessage: Message = {
      id: 50,
      channelId: 'ch_handoff',
      senderType: 'user',
      senderAgentId: null,
      content: '需求卡：行尾归一化收敛',
      metadata: { requirementCardId: createdCard.id },
      createdAt: '2026-12-17T00:07:00.000Z',
    };
    let roomCards: readonly RequirementCard[] = [];
    let handoffDone = false;

    const api = createRecordedApi(recorded, (url, init, method) => {
      if (url.endsWith('/api/roster-agents')) {
        return makeJsonResponse(200, { agents: [proAgent, conAgent] });
      }
      if (url.endsWith('/api/workspaces/ws_v6/channels')) {
        return makeJsonResponse(200, {
          channels: handoffDone ? [threadCh, roomCh, handoffChannel] : [threadCh, roomCh],
        });
      }
      if (url.endsWith('/api/workspaces/ws_v6/plans')) {
        return makeJsonResponse(200, { plans: [] });
      }
      if (url.endsWith('/api/channels/ch_room')) {
        return makeJsonResponse(200, { channel: roomCh, members, sessions: [] });
      }
      if (url.includes('/api/channels/ch_room/messages')) {
        return makeJsonResponse(200, { messages: [userRoomMessage, proMessage, conMessage] });
      }
      if (method === 'POST' && url.endsWith('/api/channels/ch_room/requirement-cards')) {
        roomCards = [createdCard];
        return makeJsonResponse(201, { card: createdCard });
      }
      if (method === 'GET' && url.includes('/api/channels/ch_room/requirement-cards')) {
        return makeJsonResponse(200, { cards: roomCards });
      }
      if (url.endsWith('/api/channels/ch_handoff')) {
        return makeJsonResponse(200, { channel: handoffChannel, members: [], sessions: [] });
      }
      if (url.includes('/api/channels/ch_handoff/messages')) {
        return makeJsonResponse(200, { messages: handoffDone ? [handoffMessage] : [] });
      }
      if (method === 'GET' && url.includes('/api/channels/ch_handoff/requirement-cards')) {
        return makeJsonResponse(200, {
          cards: roomCards.filter((card) => card.targetPlannerChannelId === 'ch_handoff'),
        });
      }
      if (method === 'POST' && url.endsWith('/api/requirement-cards/card_room_1/handoff')) {
        handoffDone = true;
        roomCards = [handedCard];
        return makeJsonResponse(200, {
          card: handedCard,
          channel: handoffChannel,
          message: handoffMessage,
        });
      }
      if (url.endsWith('/api/channels/ch_thread')) {
        return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
      }
      if (url.includes('/api/channels/ch_thread/messages')) {
        return makeJsonResponse(200, { messages: [] });
      }
      return null;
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
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh, roomCh] },
      selectedChannelId: 'ch_room',
      messagesByChannel: { ch_room: [userRoomMessage, proMessage, conMessage], ch_handoff: [] },
      channelMembers: { ch_room: members },
      draftByChannelId: {},
    });
    usePlanStore.setState({ plansByWorkspace: { ws_v6: [] } });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(20);
      });
      assert.match(
        dom.container.querySelector('.room-routing-spine')?.textContent ?? '',
        /下一位/,
        '圆桌应显示下一位发言预测与理由',
      );
      const stances = Array.from(dom.container.querySelectorAll('.v6-speech-stance')).map(
        (el) => el.textContent?.trim(),
      );
      assert.deepEqual(stances, ['正方', '反方'], '圆桌讨论应保留每位发言者的真实立场');

      await dom.click(dom.container.querySelector('#room-req-create')!);
      await act(async () => {
        await flushMicrotasks(18);
      });
      const createCall = recorded.find(
        (c) => c.method === 'POST' && c.url.endsWith('/api/channels/ch_room/requirement-cards'),
      );
      assert.ok(createCall, '收敛提炼必须调用需求卡创建接口');
      const roomCardEl = dom.container.querySelector('#room-req-card');
      assert.ok(roomCardEl, '提炼后圆桌应显示需求卡');
      assert.match(roomCardEl.textContent ?? '', /行尾归一化收敛/);
      assert.match(roomCardEl.textContent ?? '', /把行尾归一化收敛到 parser/);
      assert.equal(useRoomCardsStore.getState().cardsByChannelId['ch_room']?.length, 1);

      await dom.click(dom.container.querySelector('#room-req-handoff')!);
      await act(async () => {
        await flushMicrotasks(26);
      });
      const handoffCall = recorded.find(
        (c) =>
          c.method === 'POST' &&
          c.url.endsWith('/api/requirement-cards/card_room_1/handoff'),
      );
      assert.ok(handoffCall, '转交必须调用需求卡 handoff 接口');
      const cardsAfterHandoff = useRoomCardsStore.getState().cardsByChannelId;
      assert.deepEqual(
        cardsAfterHandoff['ch_handoff']?.map((c) => c.id),
        ['card_room_1'],
        '转交后新规划频道应绑定该需求卡',
      );
      assert.equal(cardsAfterHandoff['ch_room']?.[0]?.status, 'handed_off');
      assert.equal(cardsAfterHandoff['ch_room']?.[0]?.targetPlannerChannelId, 'ch_handoff');
      assert.equal(cardsAfterHandoff['ch_room']?.[0]?.sourceGroupRoomId, 'ch_room');

      // Auto-navigates to the newly handed-off planner channel & updates channelsByWorkspace
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_handoff');
      const channels = useChatStore.getState().channelsByWorkspace['ws_v6'] ?? [];
      const createdChannel = channels.find((c) => c.id === 'ch_handoff');
      assert.ok(createdChannel, '转交创建的规划频道必须进入频道列表');
      assert.equal(createdChannel.type, 'planner');
      const handoffCardInChannel = useRoomCardsStore
        .getState()
        .cardsByChannelId['ch_handoff']?.[0];
      assert.equal(handoffCardInChannel?.sourceGroupRoomId, 'ch_room');
      assert.equal(handoffCardInChannel?.targetPlannerChannelId, 'ch_handoff');
      const handoffCardEl = dom.container.querySelector('#handoff-req-card');
      assert.ok(handoffCardEl, '新规划频道应渲染交接单需求卡');
      assert.match(handoffCardEl.textContent ?? '', /需求卡（来自圆桌「行尾归一化收敛」）/);

      // Return to the original room: the handed-off card and manual open button are still shown there.
      await dom.click(dom.container.querySelector('#handoff-back-to-room')!);
      await act(async () => {
        await flushMicrotasks(26);
      });
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_room');
      const returnedCard = dom.container.querySelector('#room-req-card');
      assert.ok(returnedCard, '返回圆桌后需求卡仍应显示');
      assert.match(returnedCard.textContent ?? '', /已转交/);
      const openTargetBtn = dom.container.querySelector('#room-req-open-target');
      assert.ok(openTargetBtn, '已转交卡应保留打开新频道入口（供守卫拦截或返回后再次打开）');

      // Manual open button navigates back to ch_handoff, and #handoff-back-to-room returns cleanly
      await dom.click(openTargetBtn);
      await act(async () => {
        await flushMicrotasks(26);
      });
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_handoff');
      assert.ok(dom.container.querySelector('#handoff-req-card'));
      await dom.click(dom.container.querySelector('#handoff-back-to-room')!);
      await act(async () => {
        await flushMicrotasks(26);
      });
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_room');
      assert.equal(useRoomCardsStore.getState().cardsByChannelId['ch_room']?.[0]?.id, 'card_room_1');
    } finally {
      await dom.cleanup();
    }
  });

  it('remounting App with the sessionStorage token restores workspace/channel selection, theme and draft, and reconciles an in-flight run without duplicating messages', async () => {
    resetStores();
    const recorded: RecordedCall[] = [];
    const userMessage: Message = {
      id: 1,
      channelId: 'ch_thread',
      senderType: 'user',
      senderAgentId: null,
      content: '刷新前的问题',
      metadata: {},
      createdAt: '2026-12-17T00:10:00.000Z',
    };
    const api = createRecordedApi(recorded, (url) => {
      if (url.includes('/api/channels/ch_thread/messages')) {
        return makeJsonResponse(200, { messages: [userMessage] });
      }
      if (url.endsWith('/api/channels/ch_thread')) {
        return makeJsonResponse(200, { channel: threadCh, members: [], sessions: [] });
      }
      if (url.endsWith('/api/workspaces/ws_v6/channels')) {
        return makeJsonResponse(200, { channels: [threadCh] });
      }
      if (url.endsWith('/api/workspaces/ws_v6/plans')) {
        return makeJsonResponse(200, { plans: [] });
      }
      if (url.includes('/api/workspaces/ws_v6/diff')) {
        return makeJsonResponse(200, emptyScopedDiff('ws_v6', 'git'));
      }
      if (url.includes('/api/workspaces/ws_v6/worktrees')) {
        return makeJsonResponse(200, makeWorktrees('ws_v6'));
      }
      if (url.includes('/api/runtime/status')) {
        return makeJsonResponse(200, makeRuntimeStatus(1));
      }
      return null;
    });
    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_v6',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      themePreference: 'dark',
      theme: 'dark',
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
      messagesByChannel: { ch_thread: [userMessage] },
      draftByChannelId: { ch_thread: '刷新后仍保留的草稿' },
      activeRunIdsByChannel: { ch_thread: ['run_live'] },
      queuedCountByChannel: { ch_thread: 0 },
      queuedItemsByChannel: { ch_thread: [] },
      liveStreamsByRunId: {
        run_live: {
          runId: 'run_live',
          sessionId: 'sess_live',
          channelId: 'ch_thread',
          workspaceId: 'ws_v6',
          status: 'running',
          text: '正在生成的第一段',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          editedFiles: [],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-12-17T00:10:05.000Z',
          finishedAt: null,
        },
      },
    });
    usePlanStore.setState({ plansByWorkspace: { ws_v6: [] } });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(20);
      });
      const healthCallsBefore = recorded.filter((c) => c.url.endsWith('/api/health')).length;
      assert.equal(dom.window.sessionStorage.getItem(SESSION_STORAGE_TOKEN_KEY), 'tok_v6');
      assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), 'dark');
      assert.equal(dom.window.localStorage.getItem('color-scheme'), 'dark');
      assert.match(dom.container.querySelector('#center-header h1')?.textContent ?? '', /渲染管线重构/);
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '刷新后仍保留的草稿',
      );
      assert.equal(dom.container.querySelectorAll('.turn-entry--user').length, 1);
      assert.equal(
        dom.container.querySelectorAll('[aria-label^="实时输出流 run_live"]').length,
        1,
      );
      assert.ok(dom.container.querySelector('button[aria-label="停止"]'), '在途运行应保持可停止状态');

      // Unmount and remount the full App while keeping the session token in sessionStorage.
      await dom.unmount();
      assert.equal(dom.container.querySelector('#composer-input'), null);
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(24);
      });
      const healthCallsAfter = recorded.filter((c) => c.url.endsWith('/api/health')).length;
      assert.ok(healthCallsAfter > healthCallsBefore, '重挂后应使用 sessionStorage 令牌重新校验');
      assert.equal(dom.container.querySelector('.token-gate'), null);
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_v6');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_thread');
      assert.equal(useAppStore.getState().themePreference, 'dark');
      assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), 'dark');
      assert.equal(dom.window.localStorage.getItem('color-scheme'), 'dark');
      assert.match(dom.container.querySelector('#center-header h1')?.textContent ?? '', /渲染管线重构/);
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '刷新后仍保留的草稿',
      );
      assert.equal(dom.container.querySelectorAll('.turn-entry--user').length, 1);
      assert.equal(
        dom.container.querySelectorAll('[aria-label^="实时输出流 run_live"]').length,
        1,
      );
      assert.match(dom.container.textContent ?? '', /正在生成的第一段/);
      assert.ok(dom.container.querySelector('button[aria-label="停止"]'));

      // Reconcile the in-flight run after reconnect; persisted history must not duplicate.
      await act(async () => {
        await useChatStore.getState().reconcileAfterDaemonReconnect({
          daemonRestarted: false,
          serverActiveRunCount: 1,
          workspaceId: 'ws_v6',
        });
        await flushMicrotasks(18);
      });
      assert.deepEqual(useChatStore.getState().activeRunIdsByChannel['ch_thread'], ['run_live']);
      assert.equal(useChatStore.getState().liveStreamsByRunId['run_live']?.status, 'running');
      assert.equal(useChatStore.getState().messagesByChannel['ch_thread']?.length, 1);
      assert.equal(dom.container.querySelectorAll('.turn-entry--user').length, 1);
      assert.equal(
        dom.container.querySelectorAll('[aria-label^="实时输出流 run_live"]').length,
        1,
        '重连对账后同一在途运行不得重复渲染',
      );

      // A duplicate message.created frame is deduplicated by message id.
      await act(async () => {
        useChatStore.getState().handleDomainEvent({
          seq_id: 2,
          event_type: 'message.created',
          workspace_id: 'ws_v6',
          channel_id: 'ch_thread',
          run_id: null,
          created_at: userMessage.createdAt,
          payload: { message: userMessage },
        });
        await flushMicrotasks(6);
      });
      assert.equal(useChatStore.getState().messagesByChannel['ch_thread']?.length, 1);
      assert.equal(dom.container.querySelectorAll('.turn-entry--user').length, 1);
      assert.equal(
        dom.container.querySelectorAll('[aria-label^="实时输出流 run_live"]').length,
        1,
      );
    } finally {
      await dom.cleanup();
    }
  });
});

