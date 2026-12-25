import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  DoctorReport,
  DriversModelsResponse,
  ExecutionPlan,
  Message,
  RequirementCard,
  RosterAgent,
  Workspace,
} from '@agent-delegate/shared';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { App } from './client/App.js';
import { FirstRunView } from './client/components/firstrun/FirstRunView.js';
import { RoomRequirementCard } from './client/components/room/RoomRequirementCard.js';
import { RoomRoutingSpine } from './client/components/room/RoomRoutingSpine.js';
import { EnginesView } from './client/components/settings/EnginesView.js';
import { CenterEditorialStream } from './client/components/stream/CenterEditorialStream.js';
import { UnifiedComposer } from './client/components/stream/UnifiedComposer.js';
import { SettingsView } from './client/components/views/SettingsView.js';
import { ApiClient } from './client/lib/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from './client/lib/auth.js';
import { INBOX_KINDS } from './client/lib/inbox-kinds.js';
import { DaemonWsClient } from './client/lib/ws-client.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useInboxStore } from './client/stores/inbox-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { formatHandoffChannelTitle, useRoomCardsStore } from './client/stores/room-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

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
  constructor(url: string) {
    this.url = url;
    globalThis.setTimeout(() => {
      this.onerror?.({});
      this.onclose?.({ code: 1006, reason: 'stubbed' });
    }, 0);
  }
  send(): void {}
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(target: Element): Promise<void>;
  key(target: { dispatchEvent(ev: unknown): boolean }, key: string): Promise<void>;
  resize(width: number): Promise<void>;
  cleanup(): Promise<void>;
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

  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_v6_align');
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
    async click(target) {
      await act(async () => {
        target.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async key(target, key) {
      await act(async () => {
        target.dispatchEvent(
          new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
        );
        await flushMicrotasks();
      });
    },
    async resize(newWidth) {
      await act(async () => {
        Object.defineProperty(win, 'innerWidth', { value: newWidth, configurable: true });
        win.dispatchEvent(new win.Event('resize'));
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
        // Ignore teardown socket errors.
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
    },
  };
}

const sampleWs: Workspace = {
  id: 'ws_align',
  name: 'aurora-notes',
  kind: 'git',
  repoPath: 'D:/repos/aurora-notes',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/ws_align.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

const samplePlanner: RosterAgent = {
  id: 'ag_mp',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: '规划与验收',
  adapterId: 'claude-code',
  model: null,
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: '/state/memories/ag_mp.md',
  isBuiltinPreset: true,
  enabled: true,
  defaultStance: 'neutral',
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

const deliveryCh: Channel = {
  id: 'ch_deliv',
  workspaceId: sampleWs.id,
  type: 'planner',
  title: '行尾归一化重构交付',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: samplePlanner.id,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: samplePlanner.id,
  activePlanId: 'plan_deliv',
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

const readyPlan: ExecutionPlan = {
  id: 'plan_deliv',
  workspaceId: sampleWs.id,
  plannerChannelId: deliveryCh.id,
  requirementCardId: null,
  plannerAgentId: samplePlanner.id,
  title: '行尾归一化重构交付',
  summary: '收敛 CRLF 处理',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'ad/plan_deliv',
  integrationWorktreePath: 'D:/repos/wt-plan',
  deliverySummary: '已完成重构',
  verificationNotes: null,
  approvedAt: '2026-12-21T00:01:00.000Z',
  mergedAt: null,
  prUrl: null,
  prNumber: null,
  createdAt: '2026-12-21T00:00:00.000Z',
  updatedAt: '2026-12-21T00:00:00.000Z',
};

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function makeStubApiClient(): ApiClient {
  const fetchImpl = async (url: string): Promise<Response> => {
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
    if (url.endsWith('/api/doctor')) {
      return makeJsonResponse(200, { checkedAt: '2026-12-21T00:00:00.000Z', adapters: [] });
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
    if (url.includes('/api/drivers/models')) {
      return makeJsonResponse(200, {
        probedAt: '2026-12-21T00:00:00.000Z',
        cached: true,
        engines: [],
        readonlyIntegrations: [],
      });
    }
    if (url.includes('/api/workspaces') && !url.includes('/channels') && !url.includes('/plans')) {
      return makeJsonResponse(200, { workspaces: [sampleWs] });
    }
    if (url.includes('/api/roster-agents')) {
      return makeJsonResponse(200, { agents: [samplePlanner] });
    }
    if (url.includes('/api/channels') && url.includes('/messages')) {
      return makeJsonResponse(200, { messages: [] });
    }
    if (url.endsWith(`/api/channels/${deliveryCh.id}`)) {
      return makeJsonResponse(200, { channel: deliveryCh, members: [], sessions: [] });
    }
    if (url.includes('/channels')) {
      return makeJsonResponse(200, { channels: [deliveryCh] });
    }
    if (url.includes('/api/plans/plan_deliv/diff')) {
      return makeJsonResponse(200, { planId: readyPlan.id, files: [], raw: '' });
    }
    if (url.includes('/api/plans/plan_deliv')) {
      return makeJsonResponse(200, {
        plan: readyPlan,
        subtasks: [],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: [],
      });
    }
    if (url.includes('/plans')) {
      return makeJsonResponse(200, { plans: [readyPlan] });
    }
    if (url.includes('/api/permissions')) {
      return makeJsonResponse(200, { requests: [] });
    }
    if (url.includes('/api/events')) {
      return makeJsonResponse(200, { events: [], latestSeqId: 1, nextBeforeSeqId: null });
    }
    return makeJsonResponse(200, {});
  };
  return new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_v6_align',
    fetchImpl,
  });
}

describe('Presence v6 visual alignment regressions', () => {
  it('shows leading live tools once in the summary and keeps later actions after their text', async () => {
    const dom = await createDomCtx(1440, 900);
    const channel = { ...deliveryCh, activePlanId: null };
    setSharedApiClient(makeStubApiClient());
    useAppStore.setState({
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [samplePlanner],
    });
    usePlanStore.setState({ plansByWorkspace: { [sampleWs.id]: [] }, selectedPlanId: null });
    useChatStore.setState({
      channelsByWorkspace: { [sampleWs.id]: [channel] },
      selectedChannelId: channel.id,
      messagesByChannel: { [channel.id]: [] },
      activeRunIdsByChannel: { [channel.id]: ['live'] },
      liveStreamsByRunId: {
        live: {
          runId: 'live', sessionId: 'session', channelId: channel.id, workspaceId: sampleWs.id,
          status: 'running', startedAt: new Date().toISOString(), finishedAt: null,
          thinking: '核对行尾处理', text: '首段', inspectedFiles: [], usage: null,
          errorMessage: null, failureReason: null,
          toolCalls: [
            { toolCallId: 'a', toolName: 'Grep', category: 'search', input: { query: 'trimEnd' },
              status: 'finished', outputDelta: '2 hits', isError: false },
            { toolCallId: 'b', toolName: 'Read', category: 'read', input: { path: 'later.ts' },
              status: 'running', outputDelta: '', isError: false },
          ],
          markers: [
            { kind: 'tool', toolCallId: 'a', atTextOffset: 0 },
            { kind: 'tool', toolCallId: 'b', atTextOffset: 2 },
          ],
        },
      },
    });
    try {
      await dom.render(createElement(CenterEditorialStream));
      const turn = dom.container.querySelector('article[data-stream-phase]')!;
      const summary = turn.querySelector('button.ui-execution-spine')!;
      assert.equal(summary.getAttribute('aria-expanded'), 'false');
      assert.equal(turn.querySelectorAll('.turn-tool-row').length, 1);
      assert.ok(turn.textContent!.indexOf('首段') < turn.textContent!.lastIndexOf('later.ts'));
      await dom.click(summary);
      const detail = turn.querySelector('.live-turn-spine-detail')!;
      assert.match(detail.textContent!, /核对行尾处理/);
      assert.match(detail.textContent!, /2 hits/);
      assert.doesNotMatch(detail.textContent!, /later\.ts/);
      assert.equal(detail.querySelector('.turn-tool-group-toggle'), null);
      assert.equal(turn.querySelectorAll('.turn-tool-row').length, 2);
      await dom.click(summary);
      assert.equal(turn.querySelectorAll('.turn-tool-row').length, 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('D-49: re-evaluates ready_to_merge auto-expand after leaving to inbox, respects 1660px threshold and same-channel collapse', async () => {
    setSharedApiClient(makeStubApiClient());
    useInboxStore.setState({ firstRunActive: false });
    useReviewStore.getState().reset();
    useWorkbenchStore.setState({ channels: {}, workbenchMaximized: false, quickOpenPopoverOpen: false });
    useAppStore.setState({
      authStatus: 'authenticated',
      token: 'tok_v6_align',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [samplePlanner],
      diffPaneCollapsed: true,
      diffPaneExplicitlyCollapsed: false,
      splitActivePane: 'stream',
      activeDiffScope: 'working_tree',
    });
    useChatStore.setState({
      channelsByWorkspace: { [sampleWs.id]: [deliveryCh] },
      selectedChannelId: deliveryCh.id,
      messagesByChannel: { [deliveryCh.id]: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { [sampleWs.id]: [readyPlan] },
      planDetailsById: {
        [readyPlan.id]: {
          plan: readyPlan,
          subtasks: [],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
      selectedPlanId: readyPlan.id,
    });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(App));
      // 1440px (<1660) must stay collapsed.
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.equal(useWorkbenchStore.getState().channels[deliveryCh.id], undefined);

      // Leave to inbox and return at 1660px -> must auto-expand to all_plan.
      await act(async () => {
        useAppStore.getState().setActiveView('inbox');
        await flushMicrotasks();
      });
      await dom.resize(1660);
      await act(async () => {
        useAppStore.getState().setActiveView('workspaces');
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(useAppStore.getState().activeDiffScope, 'all_plan');
      assert.equal(useWorkbenchStore.getState().channels[deliveryCh.id]?.activeTabId, 'all_changes');

      // While staying on the same channel, collapsing (e.g. Esc exit from full-width review)
      // must NOT immediately re-expand.
      await act(async () => {
        useAppStore.getState().setDiffPaneCollapsed(true, { explicit: false });
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);

      // Explicit manual close persists across leaving to inbox and returning at 1920px.
      await act(async () => {
        useWorkbenchStore.getState().setChannelOpen(deliveryCh.id, false);
        useAppStore.getState().setActiveView('inbox');
        await flushMicrotasks();
      });
      await dom.resize(1920);
      await act(async () => {
        useAppStore.getState().setActiveView('workspaces');
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
    } finally {
      await dom.cleanup();
    }
  });

  it('D-37: settings vertical nav stacks tabs to 100% width on desktop and supports ArrowDown/ArrowUp', async () => {
    const css = readFileSync(
      join(__dirname, '..', 'src', 'client', 'styles', 'presence-settings.css'),
      'utf8',
    );
    assert.match(
      css,
      /\.settings-shell\s+\.settings-category-tabs\s*\{[^}]*flex-direction:\s*column[^}]*width:\s*100%/s,
    );
    assert.match(
      css,
      /@media\s*\(max-width:\s*860px\)[\s\S]*\.settings-shell\s+\.settings-category-tabs\s*\{[^}]*flex-direction:\s*row/s,
    );

    setSharedApiClient(makeStubApiClient());
    useAppStore.setState({
      authStatus: 'authenticated',
      token: 'tok_v6_align',
      activeView: 'settings',
      settingsSection: 'engines',
      unsavedDraftSource: null,
    });

    const dom = await createDomCtx(1440, 900);
    try {
      await dom.render(createElement(SettingsView));
      const enginesTab = dom.container.querySelector('#settings-tab-engines');
      assert.ok(enginesTab);
      await dom.key(enginesTab, 'ArrowDown');
      assert.equal(useAppStore.getState().settingsSection, 'roster');
      const rosterTab = dom.container.querySelector('#settings-tab-roster');
      assert.ok(rosterTab);
      await dom.key(rosterTab, 'ArrowDown');
      assert.equal(useAppStore.getState().settingsSection, 'general');
      const generalTab = dom.container.querySelector('#settings-tab-general');
      assert.ok(generalTab);
      await dom.key(generalTab, 'ArrowUp');
      assert.equal(useAppStore.getState().settingsSection, 'roster');
    } finally {
      await dom.cleanup();
    }
  });

  it('P1-1: suppresses idle unknown queue warning and moves context details into popover', async () => {
    const dom = await createDomCtx(1440, 900);
    const driversModels: DriversModelsResponse = {
      probedAt: '2026-12-21T00:00:00.000Z',
      cached: true,
      engines: [
        {
          adapterId: 'claude-code',
          displayName: 'Claude Code',
          executable: true,
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '2.1.0',
          authStatus: 'authenticated',
          credentialSource: null,
          models: ['claude-sonnet-4-5'],
          defaultModel: 'claude-sonnet-4-5',
          modelVariants: {},
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-21T00:00:00.000Z',
          error: null,
        },
      ],
      readonlyIntegrations: [],
    };
    useAppStore.setState({ workspaces: [sampleWs], selectedWorkspaceId: sampleWs.id });
    try {
      const renderWithQueue = (
        queueKnowledge:
          | { readonly kind: 'known_zero' }
          | { readonly kind: 'known_count'; readonly count: number }
          | {
              readonly kind: 'unknown';
              readonly reason: 'missing' | 'pending_queue' | 'reconnected';
              readonly minCount?: number;
            },
      ) =>
        dom.render(
          createElement(UnifiedComposer, {
            channel: { ...deliveryCh, activePlanId: null },
            activeRole: samplePlanner,
            rosterAgents: [samplePlanner],
            members: [],
            skills: [],
            driversModels,
            draft: '',
            hasActiveRun: false,
            queueKnowledge,
            queuedCount: queueKnowledge.kind === 'known_count' ? queueKnowledge.count : 0,
            submitting: false,
            composerError: null,
            composerRef: { current: null },
            onChangeDraft: () => {},
            onUpdateChannel: async () => {},
            onOpenSettings: () => {},
            onSendMessage: async () => ({ ok: true }),
            onQueue: async () => ({ ok: true }),
            onSteer: async () => ({ ok: true }),
            onAbort: async () => true,
          }),
        );

      // Idle missing queue knowledge -> NO .queue-strip rendered
      await renderWithQueue({ kind: 'unknown', reason: 'missing' });
      assert.equal(dom.container.querySelector('.queue-strip'), null);

      // Context chips remain in DOM for a11y/contracts but are visually hidden (0px row)
      const chips = dom.container.querySelector('.composer-context-chips');
      assert.ok(chips);
      assert.equal(chips.classList.contains('visually-hidden'), true);

      // Context details appear on demand inside role trigger popover
      const roleTrigger = dom.container.querySelector('.composer-role-trigger');
      assert.ok(roleTrigger);
      await dom.click(roleTrigger);
      const summary = dom.container.querySelector('.composer-context-summary');
      assert.ok(summary);
      assert.match(summary.textContent ?? '', /aurora-notes/);
      assert.match(summary.textContent ?? '', /当前工作区/);

      // Reconnected, pending_queue, known_count, and missing with minCount DO render .queue-strip
      await renderWithQueue({ kind: 'unknown', reason: 'reconnected' });
      assert.match(dom.container.querySelector('.queue-strip')?.textContent ?? '', /连接已恢复/);

      await renderWithQueue({ kind: 'unknown', reason: 'pending_queue', minCount: 1 });
      assert.match(dom.container.querySelector('.queue-strip')?.textContent ?? '', /正在同步排队指令/);

      await renderWithQueue({ kind: 'known_count', count: 2 });
      assert.match(dom.container.querySelector('.queue-strip')?.textContent ?? '', /已排队指令 \(2\)/);

      await renderWithQueue({ kind: 'unknown', reason: 'missing', minCount: 1 });
      assert.match(dom.container.querySelector('.queue-strip')?.textContent ?? '', /待发队列状态未确认/);
    } finally {
      await dom.cleanup();
    }
  });

  it('P2-2: renders neutral stopped notice for user abort while preserving FailureDiagnosticCard for real errors', async () => {
    const dom = await createDomCtx(1440, 900);
    const codexAgent: RosterAgent = {
      ...samplePlanner,
      id: 'ag_cx',
      displayName: 'Codex Worker',
      monogram: 'CX',
      adapterId: 'codex',
    };
    const streamCh: Channel = {
      ...deliveryCh,
      id: 'ch_stop_test',
      title: '停止态回归',
      activePlanId: null,
    };
    const userMsg: Message = {
      id: 1,
      channelId: streamCh.id,
      senderType: 'user',
      senderAgentId: null,
      content: '请分阶段输出进度',
      metadata: {},
      createdAt: '2026-12-21T00:00:00.000Z',
    };
    const driversModels: DriversModelsResponse = {
      probedAt: '2026-12-21T00:00:00.000Z',
      cached: true,
      engines: [
        {
          adapterId: 'claude-code',
          displayName: 'Claude Code',
          executable: true,
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '2.1.0',
          authStatus: 'authenticated',
          credentialSource: null,
          models: ['claude-sonnet-4-5'],
          defaultModel: 'claude-sonnet-4-5',
          modelVariants: {},
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-21T00:00:00.000Z',
          error: null,
        },
        {
          adapterId: 'codex',
          displayName: 'Codex',
          executable: true,
          installed: true,
          executablePath: '/usr/bin/codex',
          version: '0.42.0',
          authStatus: 'authenticated',
          credentialSource: null,
          models: ['gpt-5-codex'],
          defaultModel: 'gpt-5-codex',
          modelVariants: {},
          supportedEfforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          supportsManualModel: true,
          configSources: [],
          quota: null,
          probedAt: '2026-12-21T00:00:00.000Z',
          error: null,
        },
      ],
      readonlyIntegrations: [],
    };
    setSharedApiClient(makeStubApiClient());
    useAppStore.setState({
      authStatus: 'authenticated',
      token: 'tok_v6_align',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [samplePlanner, codexAgent],
      driversModels,
    });
    usePlanStore.setState({ plansByWorkspace: { [sampleWs.id]: [] } });
    useChatStore.setState({
      channelsByWorkspace: { [sampleWs.id]: [streamCh] },
      selectedChannelId: streamCh.id,
      messagesByChannel: { [streamCh.id]: [userMsg] },
      activeRunIdsByChannel: { [streamCh.id]: [] },
      liveStreamsByRunId: {
        run_stopped: {
          runId: 'run_stopped',
          sessionId: 'sess_stop',
          adapterId: 'claude-code',
          channelId: streamCh.id,
          workspaceId: sampleWs.id,
          status: 'failed',
          text: 'Partial output before stop.',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          editedFiles: [],
          usage: null,
          errorMessage: 'Turn aborted by user.',
          failureReason: 'aborted',
          startedAt: '2026-12-21T00:00:01.000Z',
          finishedAt: '2026-12-21T00:00:02.000Z',
        },
      },
    });
    try {
      await dom.render(createElement(CenterEditorialStream));
      const stoppedNotice = dom.container.querySelector('.turn-stopped-notice');
      assert.ok(stoppedNotice, '主动停止必须渲染中性 .turn-stopped-notice');
      assert.match(stoppedNotice.textContent ?? '', /已停止/);
      assert.equal(dom.container.querySelector('.execution-failure-card'), null);
      assert.equal(dom.container.querySelector('.stream-settle-warning'), null);
      assert.equal(
        dom.container.querySelector('.ui-execution-spine')?.getAttribute('data-spine-status'),
        'stopped',
      );
      assert.equal((dom.container.textContent ?? '').includes('使用 Codex 重试'), false);
      assert.match(dom.container.textContent ?? '', /重试/);

      // Switch to real rate-limit error -> FailureDiagnosticCard MUST still render
      await act(async () => {
        useChatStore.setState({
          liveStreamsByRunId: {
            run_rate: {
              runId: 'run_rate',
              sessionId: 'sess_rate',
              adapterId: 'claude-code',
              channelId: streamCh.id,
              workspaceId: sampleWs.id,
              status: 'failed',
              text: '',
              thinking: '',
              toolCalls: [],
              inspectedFiles: [],
              usage: null,
              errorMessage: '429 rate limit exceeded',
              failureReason: 'rate_limited',
              startedAt: '2026-12-21T00:00:03.000Z',
              finishedAt: '2026-12-21T00:00:04.000Z',
            },
          },
        });
        await flushMicrotasks();
      });
      assert.equal(dom.container.querySelector('.turn-stopped-notice'), null);
      assert.ok(dom.container.querySelector('.execution-failure-card'));
      assert.match(dom.container.textContent ?? '', /使用 Codex 重试/);
    } finally {
      await dom.cleanup();
    }
  });

  it('P2-1/P2-3/P2-4: mobile single-row header, expandable room reason, natural engine grid, and compact first-run details', async () => {
    const surfacesCss = readFileSync(
      join(__dirname, '..', 'src', 'client', 'styles', 'presence-surfaces.css'),
      'utf8',
    );
    const settingsCss = readFileSync(
      join(__dirname, '..', 'src', 'client', 'styles', 'presence-settings.css'),
      'utf8',
    );
    const navCss = readFileSync(
      join(__dirname, '..', 'src', 'client', 'styles', 'fix-navigation.css'),
      'utf8',
    );
    // 引擎行改为单列 inset group（SETTINGS-REDESIGN-PLAN §3.2），行必须撑满分组宽度
    assert.match(settingsCss, /\.settings-shell\s+\.engine-list\s*\{[^}]*align-items:\s*stretch/s);
    assert.match(
      navCss,
      /@media\s*\(max-width:\s*720px\)[\s\S]*\.center-stream\s+\.center-header\s*\{[^}]*flex-wrap:\s*nowrap/s,
    );
    // P1-R3-1: nowrap/ellipsis must NOT apply at tablet/compact-desktop breakpoints (<=1023px / reading <=760px).
    const mq1023Start = surfacesCss.indexOf('@media (max-width: 1023px)');
    const container760Start = surfacesCss.indexOf('@container reading (max-width: 760px)');
    const mq720Start = surfacesCss.indexOf('@media (max-width: 720px)');
    assert.ok(mq1023Start >= 0 && container760Start > mq1023Start && mq720Start > container760Start);
    const mq1023Block = surfacesCss.slice(mq1023Start, container760Start);
    const container760Block = surfacesCss.slice(container760Start, mq720Start);
    const mq720Block = surfacesCss.slice(mq720Start, surfacesCss.indexOf('@container reading (max-width: 580px)', mq720Start));
    assert.equal(/\.room-queue__why[^{]*\{[^}]*(?:white-space:\s*nowrap|text-overflow:\s*ellipsis)/s.test(mq1023Block), false);
    assert.equal(/\.room-queue__why[^{]*\{[^}]*(?:white-space:\s*nowrap|text-overflow:\s*ellipsis)/s.test(container760Block), false);
    assert.match(
      mq720Block,
      /\.room-queue__why\[role='button'\]:not\(\[data-expanded='true'\]\)\s*\{[^}]*white-space:\s*nowrap[^}]*overflow:\s*hidden[^}]*text-overflow:\s*ellipsis/s,
    );

    const dom = await createDomCtx(390, 844);
    try {
      // RoomRoutingSpine reason toggles data-expanded, aria-expanded, and visible full text
      await dom.render(
        createElement(RoomRoutingSpine, {
          lastRealRouting: null,
          next: {
            agentId: 'ag_sr',
            agentName: 'Security Reviewer',
            reasonCode: 'unanswered_mention',
            reasonText: '你点名了 Security Reviewer，Security Reviewer 此后还没有发言',
          },
          members: [{ id: 'ag_sr', displayName: 'Security Reviewer', enabled: true, available: true }],
          pickedAgentId: null,
          pickOpen: false,
          onTogglePick: () => {},
          onPick: () => {},
          onCancelPick: () => {},
        }),
      );
      const fullReason = '你点名了 Security Reviewer，Security Reviewer 此后还没有发言';
      const reasonEl = dom.container.querySelector('#room-next-reason')!;
      assert.equal(reasonEl.getAttribute('data-expanded'), 'false');
      assert.equal(reasonEl.getAttribute('aria-expanded'), 'false');
      assert.equal(reasonEl.getAttribute('title'), fullReason);
      assert.match(reasonEl.textContent ?? '', /理由：被点名，尚未发言/);
      assert.equal((reasonEl.textContent ?? '').includes('此后还没有发言'), false);

      // Click expands full sentence into visible text; clicking again collapses back.
      await dom.click(reasonEl);
      assert.equal(reasonEl.getAttribute('data-expanded'), 'true');
      assert.equal(reasonEl.getAttribute('aria-expanded'), 'true');
      assert.match(reasonEl.textContent ?? '', /你点名了 Security Reviewer，Security Reviewer 此后还没有发言/);

      await dom.click(reasonEl);
      assert.equal(reasonEl.getAttribute('data-expanded'), 'false');
      assert.equal(reasonEl.getAttribute('aria-expanded'), 'false');
      assert.match(reasonEl.textContent ?? '', /理由：被点名，尚未发言/);
      assert.equal((reasonEl.textContent ?? '').includes('此后还没有发言'), false);

      // Keyboard Enter expands and Space collapses.
      await dom.key(reasonEl, 'Enter');
      assert.equal(reasonEl.getAttribute('data-expanded'), 'true');
      assert.equal(reasonEl.getAttribute('aria-expanded'), 'true');
      assert.match(reasonEl.textContent ?? '', /Security Reviewer 此后还没有发言/);

      await dom.key(reasonEl, ' ');
      assert.equal(reasonEl.getAttribute('data-expanded'), 'false');
      assert.equal(reasonEl.getAttribute('aria-expanded'), 'false');
      assert.match(reasonEl.textContent ?? '', /理由：被点名，尚未发言/);

      // P3-R3-1: switching channelId with identical next.agentId/reasonText resets expansion.
      await dom.render(
        createElement(RoomRoutingSpine, {
          channelId: 'ch_room_a',
          lastRealRouting: null,
          next: {
            agentId: 'ag_sr',
            agentName: 'Security Reviewer',
            reasonCode: 'unanswered_mention',
            reasonText: fullReason,
          },
          members: [{ id: 'ag_sr', displayName: 'Security Reviewer', enabled: true, available: true }],
          pickedAgentId: null,
          pickOpen: false,
          onTogglePick: () => {},
          onPick: () => {},
          onCancelPick: () => {},
        }),
      );
      await dom.click(dom.container.querySelector('#room-next-reason')!);
      assert.equal(dom.container.querySelector('#room-next-reason')!.getAttribute('data-expanded'), 'true');
      await dom.render(
        createElement(RoomRoutingSpine, {
          channelId: 'ch_room_b',
          lastRealRouting: null,
          next: {
            agentId: 'ag_sr',
            agentName: 'Security Reviewer',
            reasonCode: 'unanswered_mention',
            reasonText: fullReason,
          },
          members: [{ id: 'ag_sr', displayName: 'Security Reviewer', enabled: true, available: true }],
          pickedAgentId: null,
          pickOpen: false,
          onTogglePick: () => {},
          onPick: () => {},
          onCancelPick: () => {},
        }),
      );
      const switchedReasonEl = dom.container.querySelector('#room-next-reason')!;
      assert.equal(switchedReasonEl.getAttribute('data-expanded'), 'false');
      assert.equal(switchedReasonEl.getAttribute('aria-expanded'), 'false');
      assert.match(switchedReasonEl.textContent ?? '', /理由：被点名，尚未发言/);

      // P3-R3-1: next === null must not expose button semantics or aria-expanded.
      await dom.render(
        createElement(RoomRoutingSpine, {
          channelId: 'ch_room_empty',
          lastRealRouting: null,
          next: null,
          members: [{ id: 'ag_sr', displayName: 'Security Reviewer', enabled: true, available: true }],
          pickedAgentId: null,
          pickOpen: false,
          onTogglePick: () => {},
          onPick: () => {},
          onCancelPick: () => {},
        }),
      );
      const nullReasonEl = dom.container.querySelector('#room-next-reason')!;
      assert.equal(nullReasonEl.getAttribute('role'), null);
      assert.equal(nullReasonEl.getAttribute('tabindex'), null);
      assert.equal(nullReasonEl.getAttribute('aria-expanded'), null);
      assert.equal(nullReasonEl.getAttribute('data-expanded'), null);

      // EnginesView folds version/concurrency/secondary-quota/nosuspend-warning inside .engine-details
      const doctorReport: DoctorReport = {
        ok: true,
        scannedAt: '2026-12-21T00:00:00.000Z',
        host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.0.0', isWsl: false },
        supervisorBackend: 'process_group',
        sqliteWal: true,
        stateDir: '/state',
        git: { installed: true, executablePath: 'git', version: '2.45.0' },
        adapters: [
          {
            adapterId: 'pi',
            installed: true,
            executablePath: '/usr/bin/pi',
            version: '0.35.0',
            authStatus: 'authenticated',
            availableModels: ['pi-default'],
            capabilities: {
              interactiveApproval: false,
              mcpStreamableHttp: false,
              mcpStdio: false,
              persistentProcess: false,
            },
          },
        ],
      };
      useAppStore.setState({
        authStatus: 'authenticated',
        doctorReport,
        driversModels: {
          probedAt: '2026-12-21T00:00:00.000Z',
          cached: true,
          engines: [
            {
              adapterId: 'pi',
              displayName: 'Pi Coding Agent',
              executable: true,
              installed: true,
              executablePath: '/usr/bin/pi',
              version: '0.35.0',
              authStatus: 'authenticated',
              credentialSource: null,
              models: ['pi-default'],
              defaultModel: 'pi-default',
              modelVariants: {},
              supportedEfforts: ['low', 'medium', 'high'],
              defaultEffort: 'medium',
              supportsManualModel: true,
              configSources: [],
              quota: {
                adapterId: 'pi',
                primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: null },
                secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: null },
                fetchedAt: '2026-12-21T00:00:00.000Z',
              },
              probedAt: '2026-12-21T00:00:00.000Z',
              error: null,
            },
          ],
          readonlyIntegrations: [],
        },
        runtimeStatus: null,
      });
      await dom.render(createElement(EnginesView));
      const piCard = dom.container.querySelector('[data-engine-row="pi"]')!;
      const details = piCard.querySelector('details.engine-details') as HTMLDetailsElement;
      assert.ok(details);
      assert.equal(details.open, false);
      assert.equal(piCard.querySelector('.engine-row__meta'), null);
      assert.ok(details.querySelector('[data-engine-concurrency="pi"]'));
      assert.ok(details.querySelector('[data-quota="secondary"]'));
      assert.ok(details.querySelector('[data-nosuspend-warning="pi"]'));

      // FirstRunView collapses 6 promise kinds into closed <details> with SVG grid background
      useAppStore.setState({ workspaces: [], selectedWorkspaceId: null, doctorReport: null });
      await dom.render(createElement(FirstRunView));
      const promiseDetails = dom.container.querySelector('details.firstrun-promise-details') as HTMLDetailsElement;
      assert.ok(promiseDetails);
      assert.equal(promiseDetails.open, false);
      const promiseKinds = Array.from(
        promiseDetails.querySelectorAll('.firstrun-promise-kinds [data-promise-kind]'),
      ).map((el) => el.getAttribute('data-promise-kind'));
      assert.deepEqual(promiseKinds, [...INBOX_KINDS]);
      assert.ok(dom.container.querySelector('svg.firstrun-grid-bg'));
    } finally {
      await dom.cleanup();
    }
  });

  it('P2-5/P2-6: RequirementCard handles structured & incomplete states, and handoff prefixes planner title with 需求：', async () => {
    assert.equal(
      formatHandoffChannelTitle('架构红蓝评审：归一化归属'),
      '需求：架构红蓝评审：归一化归属',
    );
    assert.equal(formatHandoffChannelTitle('需求：已带前缀'), '需求：已带前缀');

    const baseCard: RequirementCard = {
      id: 'card_align_1',
      workspaceId: sampleWs.id,
      sourceGroupRoomId: 'ch_room_align',
      sourceMessageIds: [1],
      title: '架构红蓝评审：归一化归属',
      backgroundGoal: '确定 CRLF 归一化归属模块。',
      agreedDecisions: ['统一在 parser 入口归一化'],
      excludedScope: ['不更改 CLI 输出协议'],
      unresolved: [],
      relatedCodePaths: ['src/engine/parser.ts'],
      status: 'confirmed',
      targetPlannerChannelId: null,
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
    };

    const dom = await createDomCtx(1440, 900);
    try {
      // Structured populated card renders exact fields without incomplete hint
      await dom.render(createElement(RoomRequirementCard, { card: baseCard, variant: 'room' }));
      assert.equal(dom.container.querySelector('#room-card-incomplete'), null);
      assert.match(dom.container.textContent ?? '', /统一在 parser 入口归一化/);
      assert.match(dom.container.textContent ?? '', /不更改 CLI 输出协议/);
      assert.match(dom.container.textContent ?? '', /src\/engine\/parser\.ts/);

      // Incomplete card shows actionable retry & continue discussion actions (no fake data)
      let reextracted = 0;
      let continued = 0;
      await dom.render(
        createElement(RoomRequirementCard, {
          card: { ...baseCard, agreedDecisions: [], excludedScope: [] },
          variant: 'room',
          onReextract: () => {
            reextracted += 1;
          },
          onContinueDiscussion: () => {
            continued += 1;
          },
        }),
      );
      assert.ok(dom.container.querySelector('#room-card-incomplete'));
      await dom.click(dom.container.querySelector('#room-req-reextract')!);
      await dom.click(dom.container.querySelector('#room-req-continue')!);
      assert.equal(reextracted, 1);
      assert.equal(continued, 1);

      // P3-R3-8: incomplete notice names only the actually missing field(s).
      await dom.render(
        createElement(RoomRequirementCard, {
          card: { ...baseCard, excludedScope: [] },
          variant: 'room',
        }),
      );
      const onlyExcludedMissing = dom.container.querySelector('#room-card-incomplete')?.textContent ?? '';
      assert.equal(onlyExcludedMissing.includes('「排除范围」'), true);
      assert.equal(onlyExcludedMissing.includes('「已敲定决策」'), false);

      await dom.render(
        createElement(RoomRequirementCard, {
          card: { ...baseCard, agreedDecisions: [] },
          variant: 'room',
        }),
      );
      const onlyAgreedMissing = dom.container.querySelector('#room-card-incomplete')?.textContent ?? '';
      assert.equal(onlyAgreedMissing.includes('「已敲定决策」'), true);
      assert.equal(onlyAgreedMissing.includes('「排除范围」'), false);

      // Handoff calls PATCH /api/channels/:id to persist 需求： prefixed title
      const calls: Array<{ method: string; url: string; body?: string }> = [];
      const createdChannel: Channel = {
        ...deliveryCh,
        id: 'ch_new_plan',
        title: baseCard.title,
        activePlanId: null,
      };
      const stubApi = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_v6_align',
        fetchImpl: async (url, init) => {
          const method = init?.method ?? 'GET';
          const body = typeof init?.body === 'string' ? init.body : undefined;
          calls.push({ method, url, body });
          if (method === 'POST' && url.endsWith('/api/requirement-cards/card_align_1/handoff')) {
            return makeJsonResponse(200, {
              card: { ...baseCard, status: 'handed_off', targetPlannerChannelId: createdChannel.id },
              channel: createdChannel,
            });
          }
          if (method === 'PATCH' && url.endsWith(`/api/channels/${createdChannel.id}`)) {
            const parsed = JSON.parse(body ?? '{}') as { title?: string };
            return makeJsonResponse(200, {
              channel: { ...createdChannel, title: parsed.title ?? createdChannel.title },
            });
          }
          return makeJsonResponse(200, {});
        },
      });
      setSharedApiClient(stubApi);
      useChatStore.setState({ channelsByWorkspace: { [sampleWs.id]: [deliveryCh] } });
      useRoomCardsStore.getState().reset();
      useRoomCardsStore.setState({ cardsByChannelId: { ch_room_align: [baseCard] } });

      const result = await useRoomCardsStore.getState().handoffCard('card_align_1');
      assert.ok(result !== null);
      assert.equal(result.channel.title, '需求：架构红蓝评审：归一化归属');
      const patchCall = calls.find(
        (c) => c.method === 'PATCH' && c.url.endsWith(`/api/channels/${createdChannel.id}`),
      );
      assert.ok(patchCall, '转交后应通过 PATCH 持久化需求：前缀标题');
      assert.equal(
        (JSON.parse(patchCall.body ?? '{}') as { title?: string }).title,
        '需求：架构红蓝评审：归一化归属',
      );
      const stored = (useChatStore.getState().channelsByWorkspace[sampleWs.id] ?? []).find(
        (c) => c.id === createdChannel.id,
      );
      assert.equal(stored?.title, '需求：架构红蓝评审：归一化归属');
    } finally {
      useRoomCardsStore.getState().reset();
      await dom.cleanup();
    }
  });

  it('P2-R2-3: DaemonWsClient skips dialing unbound ws://127.0.0.1:0/ws via default factory when location is absent', async () => {
    const prevLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
    const prevWebSocket = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
    const defaultFactoryDialedUrls: string[] = [];
    class RecordingWebSocket {
      readonly readyState = 0;
      constructor(url: string) {
        defaultFactoryDialedUrls.push(url);
      }
      addEventListener(): void {}
      send(): void {}
      close(): void {}
    }
    if (prevLocation !== undefined) {
      Object.defineProperty(globalThis, 'location', { value: undefined, configurable: true, writable: true });
    }
    Object.defineProperty(globalThis, 'WebSocket', {
      value: RecordingWebSocket,
      configurable: true,
      writable: true,
    });
    const errors: Error[] = [];
    const statuses: string[] = [];
    const client = new DaemonWsClient({
      fetchEvents: async () => ({ events: [], latestSeqId: 0 }),
      onEvent: () => {},
      onStatusChange: (status) => statuses.push(status),
      onError: (err) => errors.push(err),
    });
    try {
      client.connect('tok_unbound', 0);
      await new Promise((resolve) => globalThis.setTimeout(resolve, 40));
      assert.equal(client.getStatus(), 'DISCONNECTED');
      assert.equal(defaultFactoryDialedUrls.length, 0);
      assert.equal(errors.length, 0);
      assert.equal(statuses.length, 0);

      // Providing an explicit wsUrl proceeds with normal connection flow (custom factory check).
      const explicitStatuses: string[] = [];
      let dialedUrl: string | null = null;
      const explicitClient = new DaemonWsClient({
        wsUrl: 'ws://127.0.0.1:4123/ws',
        fetchEvents: async () => ({ events: [], latestSeqId: 0 }),
        onEvent: () => {},
        onStatusChange: (status) => explicitStatuses.push(status),
        webSocketFactory: (url) => {
          dialedUrl = url;
          return {
            readyState: 0,
            onopen: null,
            onmessage: null,
            onerror: null,
            onclose: null,
            send() {},
            close() {},
          };
        },
      });
      explicitClient.connect('tok_explicit', 0);
      assert.equal(dialedUrl, 'ws://127.0.0.1:4123/ws');
      assert.equal(explicitClient.getStatus(), 'CONNECTING');
      assert.equal(explicitStatuses.includes('CONNECTING'), true);
      explicitClient.dispose();

      // setWsUrl on an initially unbound client only updates the URL/state; it does not
      // auto-dial. Calling connect() afterwards dials the bound URL via the default factory.
      client.setWsUrl('ws://127.0.0.1:4123/ws');
      assert.equal(client.getWsUrl(), 'ws://127.0.0.1:4123/ws');
      assert.equal(client.getStatus(), 'DISCONNECTED');
      assert.equal(defaultFactoryDialedUrls.length, 0);
      assert.equal(statuses.length, 0);

      client.connect('tok_bound', 0);
      assert.deepEqual(defaultFactoryDialedUrls, ['ws://127.0.0.1:4123/ws']);
      assert.equal(client.getStatus(), 'CONNECTING');
      assert.equal(statuses.includes('CONNECTING'), true);
    } finally {
      client.dispose();
      if (prevWebSocket !== undefined) {
        Object.defineProperty(globalThis, 'WebSocket', prevWebSocket);
      } else {
        Reflect.deleteProperty(globalThis, 'WebSocket');
      }
      if (prevLocation !== undefined) {
        Object.defineProperty(globalThis, 'location', prevLocation);
      } else {
        Reflect.deleteProperty(globalThis, 'location');
      }
    }
  });
});
