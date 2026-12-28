import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type {
  Channel,
  DoctorReport,
  ExecutionPlan,
  Message,
  PermissionRequestRecord,
  RosterAgent,
  ScopedDiffResponse,
  Subtask,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { App } from './App.js';
import { ApiClient } from '../shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from '../shared/api/auth.js';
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
  setInputValue(el: HTMLTextAreaElement | HTMLInputElement, value: string): Promise<void>;
  key(
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: {
      readonly ctrlKey?: boolean;
      readonly metaKey?: boolean;
      readonly altKey?: boolean;
      readonly shiftKey?: boolean;
      readonly isComposing?: boolean;
      readonly keyCode?: number;
    },
  ): Promise<{ readonly defaultPrevented: boolean }>;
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
    async setInputValue(el, value) {
      await act(async () => {
        const proto =
          el instanceof win.HTMLTextAreaElement
            ? win.HTMLTextAreaElement.prototype
            : win.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter !== undefined) {
          setter.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        await flushMicrotasks();
      });
    },
    async key(target, key, init = {}) {
      let prevented = false;
      await act(async () => {
        const ev = new win.KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          ctrlKey: init.ctrlKey ?? false,
          metaKey: init.metaKey ?? false,
          altKey: init.altKey ?? false,
          shiftKey: init.shiftKey ?? false,
        });
        if (init.isComposing === true) {
          Object.defineProperty(ev, 'isComposing', { value: true });
        }
        if (init.keyCode !== undefined) {
          Object.defineProperty(ev, 'keyCode', { value: init.keyCode });
        }
        target.dispatchEvent(ev);
        prevented = ev.defaultPrevented;
        // happy-dom does not perform the native textarea default action; mirror the browser
        // newline insertion only when the app deliberately did not prevent Shift+Enter.
        if (
          key === 'Enter' &&
          init.shiftKey === true &&
          !prevented &&
          target instanceof win.HTMLTextAreaElement
        ) {
          const setter = Object.getOwnPropertyDescriptor(
            win.HTMLTextAreaElement.prototype,
            'value',
          )?.set;
          const start = target.selectionStart ?? target.value.length;
          const end = target.selectionEnd ?? start;
          const next = `${target.value.slice(0, start)}\n${target.value.slice(end)}`;
          if (setter !== undefined) {
            setter.call(target, next);
          } else {
            target.value = next;
          }
          target.selectionStart = start + 1;
          target.selectionEnd = start + 1;
          target.dispatchEvent(new win.Event('input', { bubbles: true }));
        }
        await flushMicrotasks();
      });
      return { defaultPrevented: prevented };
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

const otherWs: Workspace = {
  ...sampleWs,
  id: 'ws_other',
  name: '其他库',
  kind: 'folder',
  repoPath: 'D:/repos/other',
  defaultBranch: null,
  memoryPath: '/state/memories/ws_other.md',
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
  integrationWorktreePath: '/tmp/wt/plan_v6',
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
];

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

function makeDiffFile(
  filePath: string,
  addedLine: string,
): NonNullable<ScopedDiffResponse['files']>[number] {
  return {
    filePath,
    status: 'modified',
    oldPath: null,
    additions: 1,
    deletions: 0,
    isBinary: false,
    tooLarge: false,
    skippedReason: null,
    fileDecision: null,
    hunks: [
      {
        hunkKey: `hunk_${filePath}`,
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 2,
        header: '@@ -1 +1,2 @@',
        decision: null,
        lines: [
          { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'export const a = 1;' },
          { kind: 'add', oldLineNo: null, newLineNo: 2, content: addedLine },
        ],
      },
    ],
  };
}

function makeScopedDiff(
  workspaceId: string,
  workspaceKind: Workspace['kind'],
  scope: ScopedDiffResponse['scope'],
  files: ScopedDiffResponse['files'],
): ScopedDiffResponse {
  return {
    workspaceId,
    workspaceKind,
    scope,
    scopeLabel: scope,
    totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
    totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
    files,
    generatedAt: '2026-12-17T00:00:00.000Z',
    targetPath: workspaceKind === 'folder' ? '/docs/other' : '/repo/workbench',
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
    return makeJsonResponse(200, makeScopedDiff('ws_v6', 'git', 'working_tree', []));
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

function makeSeedApp(overrides: Partial<ReturnType<typeof useAppStore.getState>> = {}): void {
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
    ...overrides,
  });
}

describe('Presence v6 flows · composer, inbox decisions, workspace switch and long-text scroll', () => {
  it('v6 composer sends on Enter, queues while running, honors Shift+Enter/IME, and Stop aborts the selected channel', async () => {
    resetStores();
    const recorded: RecordedCall[] = [];
    let messageSeq = 100;
    const api = createRecordedApi(recorded, async (url, init, method) => {
      if (method === 'POST' && url.endsWith('/api/channels/ch_thread/messages')) {
        const body = readBody(init) as { content?: string } | undefined;
        return makeJsonResponse(201, {
          message: {
            id: messageSeq++,
            channelId: 'ch_thread',
            senderType: 'user',
            senderAgentId: null,
            content: body?.content ?? '',
            metadata: {},
            createdAt: '2026-12-17T00:10:00.000Z',
          } satisfies Message,
          triggeredTurnLoop: false,
          mentionedAgentIds: [],
        });
      }
      if (method === 'POST' && url.endsWith('/api/channels/ch_thread/queue')) {
        return makeJsonResponse(201, {
          channelId: 'ch_thread',
          queueItemId: 'q_live_1',
          position: 1,
          queuedCount: 1,
          queuedRunIds: ['q_live_1'],
        });
      }
      if (method === 'POST' && url.endsWith('/api/channels/ch_thread/abort')) {
        return makeJsonResponse(200, {
          channelId: 'ch_thread',
          abortedRunIds: ['run_live'],
          clearedQueueCount: 1,
          status: 'aborted',
        });
      }
      return null;
    });
    setSharedApiClient(api);
    makeSeedApp();
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: { ch_thread: [] },
      draftByChannelId: {},
      activeRunIdsByChannel: {},
      queuedCountByChannel: {},
      queuedItemsByChannel: {},
    });
    usePlanStore.setState({ plansByWorkspace: { ws_v6: [] } });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(14);
      });
      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      assert.ok(textarea, 'v6 shell 必须渲染输入框');

      // IME composition Enter must not send.
      await dom.setInputValue(textarea, '正在拼音输入');
      await dom.key(textarea, 'Enter', { isComposing: true, keyCode: 229 });
      assert.equal(
        recorded.filter((c) => c.method === 'POST' && c.url.endsWith('/messages')).length,
        0,
        'IME 组字期间 Enter 不得发送消息',
      );
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '正在拼音输入',
      );

      // Shift+Enter is not swallowed: browser inserts a newline and no message is sent.
      await dom.setInputValue(textarea, '第一行');
      const shiftResult = await dom.key(textarea, 'Enter', { shiftKey: true });
      assert.equal(shiftResult.defaultPrevented, false, 'Shift+Enter 不应阻止浏览器插入换行');
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '第一行\n',
        'Shift+Enter 应插入换行而非发送',
      );
      assert.equal(
        recorded.filter((c) => c.method === 'POST' && c.url.endsWith('/messages')).length,
        0,
      );

      // Plain Enter sends a multiline message to the selected channel.
      await dom.setInputValue(textarea, '第一行\n第二行');
      await dom.key(textarea, 'Enter');
      await act(async () => {
        await flushMicrotasks(14);
      });
      const sendCalls = recorded.filter(
        (c) => c.method === 'POST' && c.url.endsWith('/api/channels/ch_thread/messages'),
      );
      assert.equal(sendCalls.length, 1);
      assert.equal(sendCalls[0]!.url, 'http://127.0.0.1:4123/api/channels/ch_thread/messages');
      assert.deepEqual((sendCalls[0]!.body as { content?: string }).content, '第一行\n第二行');
      assert.equal((sendCalls[0]!.body as { senderType?: string }).senderType, 'user');
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        '',
        '发送成功后应清空草稿',
      );

      // Running turn: Enter queues instead of sending a new message.
      await act(async () => {
        useChatStore.setState({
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
              text: '正在执行',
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
        await flushMicrotasks();
      });
      assert.match(
        dom.container.querySelector('.composer-key-hint')?.textContent ?? '',
        /Enter 排队/,
      );
      const taRunning = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(taRunning, '运行中追加任务');
      await dom.key(taRunning, 'Enter');
      await act(async () => {
        await flushMicrotasks(14);
      });
      const queueCalls = recorded.filter(
        (c) => c.method === 'POST' && c.url.endsWith('/api/channels/ch_thread/queue'),
      );
      assert.equal(queueCalls.length, 1, '运行中 Enter 必须走排队接口');
      assert.equal((queueCalls[0]!.body as { content?: string }).content, '运行中追加任务');
      assert.equal(
        recorded.filter((c) => c.method === 'POST' && c.url.endsWith('/messages')).length,
        1,
        '运行中 Enter 不得直接发出新消息',
      );

      // Stop targets the running channel after confirming the known queued count.
      const stopBtn = dom.container.querySelector(
        'button[aria-label="停止"]',
      ) as HTMLButtonElement | null;
      assert.ok(stopBtn, '运行中应出现停止按钮');
      await dom.click(stopBtn);
      const modal = dom.container.querySelector('.modal-dialog');
      assert.ok(modal, '存在待发排队消息时停止必须先弹确认框');
      assert.match(modal.textContent ?? '', /1 条待发/);
      const confirmBtn = Array.from(modal.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('停止并清空 1 条待发消息'),
      );
      assert.ok(confirmBtn);
      await dom.click(confirmBtn);
      await act(async () => {
        await flushMicrotasks(14);
      });
      const abortCalls = recorded.filter(
        (c) => c.method === 'POST' && c.url.endsWith('/api/channels/ch_thread/abort'),
      );
      assert.equal(abortCalls.length, 1, '确认停止必须向当前频道发出真实 abort 请求');
      assert.deepEqual(useChatStore.getState().activeRunIdsByChannel['ch_thread'] ?? [], []);
      assert.equal(useChatStore.getState().queuedCountByChannel['ch_thread'], 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('v6 inbox plan card approves, adjusts into composer draft, confirms cancel, and advances selection while decrementing blocking count', async () => {
    resetStores();
    const recorded: RecordedCall[] = [];
    let planUpgrade: ExecutionPlan = {
      ...samplePlan,
      id: 'plan_upgrade',
      title: '升级 Vitest 到 3.x',
      summary: '更新测试框架并修复配置差异',
      status: 'awaiting_approval',
      approvedAt: null,
      integrationBranch: 'integration/plan_upgrade',
      deliverySummary: null,
      createdAt: '2026-12-17T00:08:00.000Z',
      updatedAt: '2026-12-17T00:08:00.000Z',
    };
    let planBeta: ExecutionPlan = {
      ...planUpgrade,
      id: 'plan_beta',
      title: 'Beta 计划',
      summary: '把缓存层拆成独立模块',
      integrationBranch: 'integration/plan_beta',
      createdAt: '2026-12-17T00:09:00.000Z',
      updatedAt: '2026-12-17T00:09:00.000Z',
    };
    const inboxThread: Channel = { ...threadCh, activePlanId: null };
    const upgradeSubtask: Subtask = {
      ...sampleSubtasks[0]!,
      id: 'st_upgrade_1',
      planId: 'plan_upgrade',
      title: '升级依赖并调整 vitest.config.ts',
      status: 'pending',
      allowPaths: ['package.json', 'vitest.config.ts'],
    };
    const betaSubtask: Subtask = {
      ...upgradeSubtask,
      id: 'st_beta_1',
      planId: 'plan_beta',
      title: '拆分缓存层并保持兼容',
      allowPaths: ['src/cache.ts'],
    };
    const pendingPermission: PermissionRequestRecord = {
      requestId: 'req_push',
      runId: 'run_p',
      sessionId: 'sess_p',
      workspaceId: 'ws_v6',
      channelId: 'ch_thread',
      subtaskId: null,
      agentId: 'ag_mp',
      toolName: 'bash',
      category: 'bash',
      description: '推送变更到远程 main 分支',
      command: 'git push origin main',
      targetPaths: ['src/auth/redirect.ts'],
      status: 'pending',
      decision: null,
      createdAt: '2026-12-17T00:09:50.000Z',
      resolvedAt: null,
    };
    const planDetail = (plan: ExecutionPlan, subtasks: Subtask[]): unknown => ({
      plan,
      subtasks,
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    });

    const api = createRecordedApi(recorded, (url, _init, method) => {
      if (url.endsWith('/api/workspaces/ws_v6/channels')) {
        return makeJsonResponse(200, { channels: [inboxThread] });
      }
      if (url.endsWith('/api/workspaces/ws_v6/plans')) {
        const plans = [planUpgrade, planBeta].filter(
          (p) => p.status === 'awaiting_approval' || p.status === 'running',
        );
        return makeJsonResponse(200, { plans });
      }
      if (url.endsWith('/api/plans/plan_upgrade')) {
        return makeJsonResponse(200, planDetail(planUpgrade, [upgradeSubtask]));
      }
      if (url.endsWith('/api/plans/plan_beta')) {
        return makeJsonResponse(200, planDetail(planBeta, [betaSubtask]));
      }
      if (method === 'POST' && url.endsWith('/api/plans/plan_upgrade/approve')) {
        planUpgrade = {
          ...planUpgrade,
          status: 'running',
          approvedAt: '2026-12-17T00:12:00.000Z',
          updatedAt: '2026-12-17T00:12:00.000Z',
        };
        return makeJsonResponse(200, {
          plan: planUpgrade,
          integrationWorktree: null,
          dispatchedSubtaskIds: ['st_upgrade_1'],
        });
      }
      if (method === 'POST' && url.endsWith('/api/plans/plan_beta/cancel')) {
        planBeta = {
          ...planBeta,
          status: 'cancelled',
          updatedAt: '2026-12-17T00:14:00.000Z',
        };
        return makeJsonResponse(200, {
          plan: planBeta,
          subtasks: [],
          cleanedWorktreePaths: [],
        });
      }
      if (url.includes('/api/permissions')) {
        return makeJsonResponse(200, { requests: [pendingPermission] });
      }
      if (url.endsWith('/api/channels/ch_thread')) {
        return makeJsonResponse(200, { channel: inboxThread, members: [], sessions: [] });
      }
      if (url.includes('/api/channels/ch_thread/messages')) {
        return makeJsonResponse(200, { messages: [] });
      }
      return null;
    });
    setSharedApiClient(api);
    makeSeedApp({ activeView: 'inbox' });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [inboxThread] },
      selectedChannelId: null,
      messagesByChannel: { ch_thread: [] },
      draftByChannelId: {},
    });
    usePlanStore.setState({ plansByWorkspace: {}, selectedPlanId: null, planDetailsById: {} });
    await act(async () => {
      await useInboxStore.getState().refresh();
      await flushMicrotasks(8);
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(16);
      });
      assert.equal(
        dom.container.querySelector('#nav-surface-inbox .attend-count')?.textContent?.trim(),
        '3',
        '初始阻塞项应为 权限 + 2 份待批准计划',
      );

      await dom.click(dom.container.querySelector('[data-ticket-id="plan:plan_upgrade"]')!);
      assert.match(
        dom.container.querySelector('.desk-decision h2')?.textContent ?? '',
        /升级 Vitest 到 3\.x/,
      );
      await dom.click(dom.container.querySelector('[data-act="desk-plan-approve"]')!);
      await act(async () => {
        await flushMicrotasks(24);
      });
      const approveCalls = recorded.filter(
        (c) => c.method === 'POST' && c.url.endsWith('/api/plans/plan_upgrade/approve'),
      );
      assert.equal(approveCalls.length, 1, '批准执行必须发出真实 approve 请求');
      assert.equal(
        usePlanStore.getState().plansByWorkspace['ws_v6']?.find((p) => p.id === 'plan_upgrade')
          ?.status,
        'running',
      );
      assert.equal(
        dom.container.querySelector('#nav-surface-inbox .attend-count')?.textContent?.trim(),
        '2',
        '批准后阻塞计数必须减一',
      );
      assert.match(
        dom.container.querySelector('.desk-decision h2')?.textContent ?? '',
        /Beta 计划/,
        '处理后选中项应自动前进到下一条阻塞事项',
      );

      // 要求调整 navigates back to the thread and prefills the composer draft.
      await dom.click(dom.container.querySelector('[data-act="desk-plan-adjust"]')!);
      await act(async () => {
        await flushMicrotasks(18);
      });
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_thread');
      assert.equal(
        useChatStore.getState().draftByChannelId['ch_thread'],
        '请调整执行计划「Beta 计划」：',
      );
      const composer = dom.container.querySelector('#composer-input') as HTMLTextAreaElement | null;
      assert.ok(composer);
      assert.equal(composer.value, '请调整执行计划「Beta 计划」：');

      // Return to inbox and cancel the remaining plan behind a confirm dialog.
      await dom.click(dom.container.querySelector('#nav-surface-inbox')!);
      await act(async () => {
        await flushMicrotasks(12);
      });
      await dom.click(dom.container.querySelector('[data-ticket-id="plan:plan_beta"]')!);
      assert.match(
        dom.container.querySelector('.desk-decision h2')?.textContent ?? '',
        /Beta 计划/,
      );
      await dom.click(dom.container.querySelector('[data-act="desk-plan-cancel"]')!);
      const dialog = dom.container.querySelector('dialog.desk-confirm-dialog');
      assert.ok(dialog, '取消计划必须先弹确认框');
      assert.ok(dialog.hasAttribute('open'));
      assert.equal(
        recorded.filter((c) => c.method === 'POST' && c.url.endsWith('/cancel')).length,
        0,
        '确认前不得取消计划',
      );
      const dialogCancel = Array.from(dialog.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('取消'),
      );
      assert.ok(dialogCancel);
      await dom.click(dialogCancel);
      assert.equal(dialog.hasAttribute('open'), false);
      assert.equal(
        recorded.filter((c) => c.method === 'POST' && c.url.endsWith('/cancel')).length,
        0,
      );
      await dom.click(dom.container.querySelector('[data-act="desk-plan-cancel"]')!);
      await dom.click(dom.container.querySelector('[data-act="desk-confirm-accept"]')!);
      await act(async () => {
        await flushMicrotasks(24);
      });
      const cancelCalls = recorded.filter(
        (c) => c.method === 'POST' && c.url.endsWith('/api/plans/plan_beta/cancel'),
      );
      assert.equal(cancelCalls.length, 1, '确认取消计划必须发出真实 cancel 请求');
      assert.equal((cancelCalls[0]!.body as { cleanupWorktrees?: boolean }).cleanupWorktrees, true);
      assert.equal(
        dom.container.querySelector('#nav-surface-inbox .attend-count')?.textContent?.trim(),
        '1',
        '取消计划后阻塞计数继续减一',
      );
      assert.match(
        dom.container.querySelector('.desk-decision h2')?.textContent ?? '',
        /允许推送变更到远程 main 分支吗？/,
        '取消后选中项自动落到剩余阻塞项（权限）',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('switching workspace reloads channels/plans, hides the previous workspace plan/diff, and preserves per-channel drafts', async () => {
    resetStores();
    const recorded: RecordedCall[] = [];
    const v6Channel: Channel = { ...threadCh, activePlanId: 'plan_v6' };
    const otherChannel: Channel = {
      ...threadCh,
      id: 'ch_other',
      workspaceId: 'ws_other',
      title: '其他工作区线程',
      activePlanId: null,
    };
    const otherPlan: ExecutionPlan = {
      ...samplePlan,
      id: 'plan_other',
      workspaceId: 'ws_other',
      plannerChannelId: 'ch_other_elsewhere',
      title: '其他工作区计划',
      status: 'draft',
    };
    const api = createRecordedApi(recorded, (url) => {
      if (url.endsWith('/api/workspaces')) {
        return makeJsonResponse(200, { workspaces: [sampleWs, otherWs] });
      }
      if (url.endsWith('/api/workspaces/ws_v6/channels')) {
        return makeJsonResponse(200, { channels: [v6Channel] });
      }
      if (url.endsWith('/api/workspaces/ws_v6/plans')) {
        return makeJsonResponse(200, { plans: [samplePlan] });
      }
      if (url.endsWith('/api/workspaces/ws_other/channels')) {
        return makeJsonResponse(200, { channels: [otherChannel] });
      }
      if (url.endsWith('/api/workspaces/ws_other/plans')) {
        return makeJsonResponse(200, { plans: [otherPlan] });
      }
      if (url.includes('/api/workspaces/ws_other/worktrees')) {
        return makeJsonResponse(200, makeWorktrees('ws_other'));
      }
      if (url.includes('/api/workspaces/ws_other/diff')) {
        return makeJsonResponse(
          200,
          makeScopedDiff('ws_other', 'folder', 'working_tree', [
            makeDiffFile('src/ws_other_only.ts', 'export const other = true;'),
          ]),
        );
      }
      if (url.includes('/api/workspaces/ws_v6/diff')) {
        return makeJsonResponse(
          200,
          makeScopedDiff('ws_v6', 'git', 'all_plan', [
            makeDiffFile('src/ws_v6_only.ts', 'export const v6 = true;'),
          ]),
        );
      }
      if (url.endsWith('/api/plans/plan_v6')) {
        return makeJsonResponse(200, {
          plan: samplePlan,
          subtasks: sampleSubtasks,
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        });
      }
      if (url.includes('/api/plans/plan_v6/diff')) {
        return makeJsonResponse(200, {
          planId: 'plan_v6',
          subtaskId: null,
          baseRef: 'HEAD',
          headRef: 'integration/plan_v6',
          dirtySnapshotCommit: null,
          files: [
            {
              path: 'src/ws_v6_only.ts',
              status: 'modified',
              additions: 1,
              deletions: 0,
              previousPath: null,
            },
          ],
          unifiedDiff:
            'diff --git a/src/ws_v6_only.ts b/src/ws_v6_only.ts\n--- a/src/ws_v6_only.ts\n+++ b/src/ws_v6_only.ts\n@@ -1 +1,2 @@\n ctx\n+export const v6 = true;\n',
          truncated: false,
        });
      }
      if (url.includes('/api/plans/plan_v6/review')) {
        return makeJsonResponse(200, {
          planId: 'plan_v6',
          decisions: [],
          mergeReadiness: {
            conflictCheckSupported: true,
            conflictFiles: [],
            mainAhead: 0,
            checkedAt: '2026-12-17T00:05:00.000Z',
          },
        });
      }
      if (url.endsWith('/api/channels/ch_thread')) {
        return makeJsonResponse(200, { channel: v6Channel, members: [], sessions: [] });
      }
      if (url.includes('/api/channels/ch_thread/messages')) {
        return makeJsonResponse(200, { messages: [] });
      }
      if (url.endsWith('/api/channels/ch_other')) {
        return makeJsonResponse(200, { channel: otherChannel, members: [], sessions: [] });
      }
      if (url.includes('/api/channels/ch_other/messages')) {
        return makeJsonResponse(200, { messages: [] });
      }
      return null;
    });
    setSharedApiClient(api);
    makeSeedApp({
      workspaces: [sampleWs, otherWs],
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [v6Channel] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: { ch_thread: [], ch_other: [] },
      draftByChannelId: {},
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_v6: [samplePlan] },
      selectedPlanId: 'plan_v6',
      planDetailsById: {
        plan_v6: {
          plan: samplePlan,
          subtasks: sampleSubtasks,
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_thread');

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(20);
      });
      const textBefore = dom.container.textContent ?? '';
      assert.match(textBefore, /渲染管线归一化重构/, '初始应显示 ws_v6 的计划');
      assert.match(textBefore, /src\/ws_v6_only\.ts/, '初始应显示 ws_v6 的 diff 文件');

      const textarea = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      assert.ok(textarea);
      await dom.setInputValue(textarea, 'ws_v6 草稿');

      // Switch workspace via sidebar header, then open the second workspace's channel.
      const wsHeader = Array.from(dom.container.querySelectorAll('.ws-header')).find((b) =>
        b.textContent?.includes('其他库'),
      );
      assert.ok(wsHeader, '侧栏应显示第二个工作区');
      await dom.click(wsHeader);
      await act(async () => {
        await flushMicrotasks(20);
      });
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_other');
      assert.ok(
        recorded.some(
          (c) => c.method === 'GET' && c.url.endsWith('/api/workspaces/ws_other/channels'),
        ),
        '切换工作区必须重新加载频道列表',
      );
      assert.ok(
        recorded.some(
          (c) => c.method === 'GET' && c.url.endsWith('/api/workspaces/ws_other/plans'),
        ),
        '切换工作区必须重新加载执行计划',
      );
      assert.ok(
        usePlanStore.getState().plansByWorkspace['ws_other']?.some((p) => p.id === 'plan_other'),
      );

      // Expand the second workspace again (header click toggles collapse) and open its channel.
      const wsHeaderAgain = Array.from(dom.container.querySelectorAll('.ws-header')).find((b) =>
        b.textContent?.includes('其他库'),
      );
      assert.ok(wsHeaderAgain);
      await dom.click(wsHeaderAgain);
      await act(async () => {
        await flushMicrotasks(8);
        useWorkbenchStore.getState().openAllChangesTab('ch_other');
      });
      const otherRow = Array.from(dom.container.querySelectorAll('.thread-item')).find((b) =>
        b.textContent?.includes('其他工作区线程'),
      );
      assert.ok(otherRow, '第二工作区加载后应显示其频道');
      await dom.click(otherRow);
      await act(async () => {
        await flushMicrotasks(24);
      });

      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_other');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_other');
      assert.match(
        dom.container.querySelector('#center-header h1')?.textContent ?? '',
        /其他工作区线程/,
      );
      const textAfter = dom.container.textContent ?? '';
      assert.equal(
        textAfter.includes('渲染管线归一化重构'),
        false,
        '切换后绝不能显示上一工作区的计划',
      );
      assert.equal(
        textAfter.includes('src/ws_v6_only.ts'),
        false,
        '切换后绝不能显示上一工作区的 diff',
      );
      assert.match(textAfter, /src\/ws_other_only\.ts/, '应显示第二工作区自己的 diff');
      const otherComposer = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      assert.equal(otherComposer.value, '', '跨工作区不得泄漏上一频道草稿');
      await dom.setInputValue(otherComposer, 'ws_other 草稿');

      // Switch back to ws_v6 channel: both drafts survive per channel.
      const v6Row = Array.from(dom.container.querySelectorAll('.thread-item')).find((b) =>
        b.textContent?.includes('渲染管线重构'),
      );
      assert.ok(v6Row);
      await dom.click(v6Row);
      await act(async () => {
        await flushMicrotasks(24);
      });
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_v6');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_thread');
      assert.equal(useChatStore.getState().draftByChannelId['ch_thread'], 'ws_v6 草稿');
      assert.equal(useChatStore.getState().draftByChannelId['ch_other'], 'ws_other 草稿');
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'ws_v6 草稿',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('long agent message renders fully; scrolled-up reader keeps scrollTop and sees 回到最新 while bottom-follow updates automatically', async () => {
    resetStores();
    const recorded: RecordedCall[] = [];
    const longLines: string[] = [
      '# 长篇分析',
      '',
      '| 项目 | 状态 |',
      '| --- | --- |',
      '| parser | 已完成 |',
      '',
    ];
    for (let i = 0; i < 160; i += 1) {
      longLines.push(`- 第 ${i + 1} 行详细说明：保留有意义的行尾空格并在解析阶段统一处理。`);
    }
    longLines.push('', '```ts', 'export const sentinel = "LONG_MESSAGE_END_SENTINEL";', '```');
    const longMessage: Message = {
      id: 1,
      channelId: 'ch_thread',
      senderType: 'agent',
      senderAgentId: 'ag_mp',
      content: longLines.join('\n'),
      metadata: {},
      createdAt: '2026-12-17T00:01:00.000Z',
    };
    const api = createRecordedApi(recorded, (url) => {
      if (url.includes('/api/channels/ch_thread/messages')) {
        return makeJsonResponse(200, { messages: [longMessage] });
      }
      return null;
    });
    setSharedApiClient(api);
    makeSeedApp();
    useChatStore.setState({
      channelsByWorkspace: { ws_v6: [threadCh] },
      selectedChannelId: 'ch_thread',
      messagesByChannel: { ch_thread: [longMessage] },
      draftByChannelId: {},
      activeRunIdsByChannel: { ch_thread: ['run_live'] },
      queuedCountByChannel: { ch_thread: 0 },
      liveStreamsByRunId: {
        run_live: {
          runId: 'run_live',
          sessionId: 'sess_live',
          channelId: 'ch_thread',
          workspaceId: 'ws_v6',
          status: 'running',
          text: '第一段实时输出',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          editedFiles: [],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-12-17T00:02:00.000Z',
          finishedAt: null,
        },
      },
    });
    usePlanStore.setState({ plansByWorkspace: { ws_v6: [] } });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(16);
      });
      const streamEl = dom.container.querySelector('#center-stream') as HTMLElement;
      assert.ok(streamEl);
      const renderedText = dom.container.textContent ?? '';
      assert.match(renderedText, /LONG_MESSAGE_END_SENTINEL/, '长消息必须完整渲染，不得截断');
      assert.ok(dom.container.querySelector('.md-table'), '长消息里的表格应真实渲染');
      assert.match(renderedText, /第一段实时输出/);

      let contentHeight = 5000;
      Object.defineProperty(streamEl, 'clientHeight', {
        configurable: true,
        get: () => 600,
      });
      Object.defineProperty(streamEl, 'scrollHeight', {
        configurable: true,
        get: () => contentHeight,
      });

      // User scrolls up away from the bottom.
      streamEl.scrollTop = 420;
      await act(async () => {
        streamEl.dispatchEvent(new dom.window.Event('scroll') as unknown as Event);
        await flushMicrotasks();
      });
      const jumpControl = dom.container.querySelector('#composer-new-messages');
      assert.ok(jumpControl, '向上滚动后应显示回到最新控件');
      assert.match(jumpControl.textContent ?? '', /回到最新/);
      const jumpBtn = jumpControl.querySelector('.composer-hint-btn');
      assert.ok(jumpBtn);
      assert.match(jumpBtn.textContent ?? '', /回到最新/);

      // Append a stream delta while scrolled up: scroll position is preserved.
      await act(async () => {
        contentHeight = 5600;
        const prev = useChatStore.getState().liveStreamsByRunId['run_live']!;
        useChatStore.setState({
          liveStreamsByRunId: {
            ...useChatStore.getState().liveStreamsByRunId,
            run_live: { ...prev, text: `${prev.text}\n新增增量 A` },
          },
        });
        await flushMicrotasks(12);
      });
      assert.equal(streamEl.scrollTop, 420, '用户在下方阅读时新增量不得抢走滚动位置');
      assert.ok(
        dom.container.querySelector('#composer-new-messages'),
        '增量到达后仍保留回到最新控件',
      );
      assert.match(dom.container.textContent ?? '', /新增增量 A/);

      // Activating the control jumps to the bottom and hides the control.
      const liveJumpBtn = dom.container.querySelector('.composer-hint-btn');
      assert.ok(liveJumpBtn);
      await dom.click(liveJumpBtn);
      assert.equal(streamEl.scrollTop, 5600, '点击回到最新应滚到最新内容底部');
      assert.equal(dom.container.querySelector('#composer-new-messages'), null);

      // Already at bottom: the next delta auto-follows to the new bottom.
      await act(async () => {
        contentHeight = 6200;
        const prev = useChatStore.getState().liveStreamsByRunId['run_live']!;
        useChatStore.setState({
          liveStreamsByRunId: {
            ...useChatStore.getState().liveStreamsByRunId,
            run_live: { ...prev, text: `${prev.text}\n新增增量 B` },
          },
        });
        await flushMicrotasks(12);
      });
      assert.equal(streamEl.scrollTop, 6200, '位于底部时新内容应自动跟随到底部');
      assert.equal(dom.container.querySelector('#composer-new-messages'), null);
      assert.match(dom.container.textContent ?? '', /新增增量 B/);
    } finally {
      await dom.cleanup();
    }
  });
});
