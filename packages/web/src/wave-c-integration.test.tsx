import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  ChannelMember,
  DoctorReport,
  DriversModelsResponse,
  ExecutionPlan,
  Message,
  RequirementCard,
  RosterAgent,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { App } from './client/App.js';
import { MemoryRulesView } from './client/components/assets/MemoryRulesView.js';
import { DiffFileBlock } from './client/components/diff/DiffFileBlock.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { RoomMembersModal } from './client/components/modals/RoomMembersModal.js';
import { DropDeliveryDialog } from './client/components/review/DropDeliveryDialog.js';
import { MergeReceiptDialog } from './client/components/review/MergeReceiptDialog.js';
import { GeneralView } from './client/components/settings/GeneralView.js';
import { RosterView } from './client/components/settings/RosterView.js';
import { CenterEditorialStream } from './client/components/stream/CenterEditorialStream.js';
import { PlanDeliveryCard } from './client/components/stream/PlanDeliveryCard.js';
import { Modal } from './client/shared/ui/Modal.js';
import { SettingsView } from './client/components/views/SettingsView.js';
import { EvidenceArtifactsTab } from './client/components/workbench/EvidenceTabsBody.js';
import { FileExplorerSidebar } from './client/components/workbench/FileExplorerSidebar.js';
import { QuickFilePickerPopover } from './client/components/workbench/QuickFilePickerPopover.js';
import { ApiClient } from './client/shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from './client/shared/api/auth.js';
import { getStudioShortcuts } from './client/shared/lib/platform.js';
import { getVocab } from './client/shared/lib/vocab.js';
import {
  createAppStore,
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useInboxStore } from './client/stores/inbox-store.js';
import { usePaletteStore } from './client/stores/palette-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { useRoomCardsStore } from './client/stores/room-store.js';
import { useSystemLogStore } from './client/stores/system-log-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testDir = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(resolve(testDir, '../src/client'))
  ? resolve(testDir, '../src/client')
  : resolve(testDir, './client');
const stylesDir = join(clientDir, 'styles');

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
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
  render(el: ReactElement): Promise<void>;
  click(el: Element): Promise<void>;
  mouseDown(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  key(
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
    init?: {
      readonly ctrlKey?: boolean;
      readonly metaKey?: boolean;
      readonly shiftKey?: boolean;
      readonly keyCode?: number;
      readonly isComposing?: boolean;
    },
  ): Promise<void>;
  resize(nextWidth: number, nextHeight?: number): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
  let currentWidth = width;
  const mqlListeners = new Set<(ev: MediaQueryListEvent) => void>();
  const keys = [
    'window',
    'document',
    'location',
    'history',
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'HTMLDialogElement',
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
    'WebSocket',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  Object.defineProperty(win, 'matchMedia', {
    value: (query: string) => {
      const isNarrow = query.includes('1023px');
      return {
        get matches(): boolean {
          return isNarrow ? currentWidth <= 1023 : false;
        },
        media: query,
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
        dispatchEvent: () => false,
      };
    },
    configurable: true,
  });

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    HTMLSelectElement: win.HTMLSelectElement,
    HTMLDialogElement:
      (win as unknown as Record<string, unknown>)['HTMLDialogElement'] ?? win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as Record<string, unknown>).PointerEvent ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
    WebSocket: StubWebSocket,
  };

  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: values[k], configurable: true, writable: true });
  }

  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_wc');
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  const root: Root = createRoot(container as unknown as Element);

  return {
    window: win,
    container: container as unknown as HTMLElement,
    async render(el: ReactElement): Promise<void> {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element): Promise<void> {
      await act(async () => {
        el.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async mouseDown(el: Element): Promise<void> {
      await act(async () => {
        el.dispatchEvent(
          new win.MouseEvent('mousedown', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
      await act(async () => {
        const proto =
          el.tagName === 'TEXTAREA'
            ? win.HTMLTextAreaElement.prototype
            : win.HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter !== undefined) {
          setter.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
        el.dispatchEvent(new win.Event('change', { bubbles: true }) as unknown as Event);
        await flushMicrotasks();
      });
    },
    async key(target, key, init = {}): Promise<void> {
      await act(async () => {
        const ev = new win.KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          ctrlKey: init.ctrlKey ?? false,
          metaKey: init.metaKey ?? false,
          shiftKey: init.shiftKey ?? false,
          keyCode: init.keyCode ?? 0,
          isComposing: init.isComposing ?? false,
        });
        target.dispatchEvent(ev);
        await flushMicrotasks();
      });
    },
    async resize(nextWidth: number, nextHeight = height): Promise<void> {
      await act(async () => {
        currentWidth = nextWidth;
        Object.defineProperty(win, 'innerWidth', { value: nextWidth, configurable: true, writable: true });
        Object.defineProperty(win, 'innerHeight', { value: nextHeight, configurable: true, writable: true });
        const matches = nextWidth <= 1023;
        for (const cb of mqlListeners) {
          cb({ matches, media: '(max-width: 1023px)' } as MediaQueryListEvent);
        }
        win.dispatchEvent(new win.Event('resize'));
        await flushMicrotasks(8);
      });
    },
    async cleanup(): Promise<void> {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(4);
      });
      try {
        getSharedWsClient().close();
      } catch {
        // ignore
      }
      await win.happyDOM.close();
      for (const k of keys) {
        const d = prev.get(k);
        if (d !== undefined) {
          Object.defineProperty(globalThis, k, d);
        } else {
          Reflect.deleteProperty(globalThis, k);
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
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useInboxStore.getState().reset();
  useRoomCardsStore.getState().reset();
  useSystemLogStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
}

const sampleWs: Workspace = {
  id: 'ws_wc',
  name: 'WaveC Repo',
  kind: 'git',
  repoPath: 'D:/repos/wave-c',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_wc.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

function makeAgent(
  id: string,
  displayName: string,
  adapterId: 'codex' | 'claude-code' = 'codex',
  canDelegate = false,
): RosterAgent {
  return {
    id,
    displayName,
    avatar: null,
    monogram: displayName.slice(0, 2).toUpperCase(),
    domain: 'engineering',
    canDelegate,
    specialtySummary: displayName,
    adapterId,
    model: adapterId === 'codex' ? 'gpt-5.4' : 'claude-sonnet-4-6',
    reasoningEffort: 'medium',
    personaPrompt: '',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: `/state/memories/agents/${id}.md`,
    isBuiltinPreset: false,
    enabled: true,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
  };
}

const sampleDrivers: DriversModelsResponse = {
  probedAt: '2026-12-19T00:00:00.000Z',
  cached: true,
  engines: [
    {
      adapterId: 'codex',
      displayName: 'Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '0.42.0',
      authStatus: 'authenticated',
      credentialSource: '~/.codex/auth.json',
      models: ['gpt-5.4'],
      defaultModel: 'gpt-5.4',
      modelVariants: {},
      supportedEfforts: ['medium'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-19T00:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/claude',
      version: '2.1.0',
      authStatus: 'unauthenticated',
      credentialSource: null,
      models: ['claude-sonnet-4-6'],
      defaultModel: 'claude-sonnet-4-6',
      modelVariants: {},
      supportedEfforts: ['medium'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-19T00:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

afterEach(() => {
  resetStores();
});

describe('Wave C Serial Integration, C1 CSS Cleanup & C2 A11y/Copy Regressions', () => {
  it('B6 -> CenterEditorialStream: M14-011/017/009/010/031/003/007/022/024 & handoff status fallback', async () => {
    resetStores();
    const mp = makeAgent('ag_mp', 'Main Planner', 'codex', true);
    const ar = makeAgent('ag_ar', 'Architect', 'codex');
    const off = makeAgent('ag_off', 'Claude Reviewer', 'claude-code');
    const roomChannel: Channel = {
      id: 'ch_room_wc',
      workspaceId: sampleWs.id,
      type: 'group',
      title: '圆桌整合验证',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const plannerHandoff: Channel = {
      id: 'ch_plan_handoff',
      workspaceId: sampleWs.id,
      type: 'planner',
      title: '交接规划',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: 'ag_mp',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_mp',
      activePlanId: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const members: ChannelMember[] = [
      { channelId: roomChannel.id, rosterAgentId: 'ag_mp', roleInRoom: null, addedAt: '2026-12-19T00:00:00.000Z' },
      { channelId: roomChannel.id, rosterAgentId: 'ag_ar', roleInRoom: null, addedAt: '2026-12-19T00:00:01.000Z' },
      { channelId: roomChannel.id, rosterAgentId: 'ag_off', roleInRoom: null, addedAt: '2026-12-19T00:00:02.000Z' },
    ];
    let handoffCardsMode: 'fail' | 'empty' = 'fail';
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_wc',
      fetchImpl: async (url) => {
        if (url.includes(`/api/channels/${roomChannel.id}/requirement-cards`)) {
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.includes(`/api/channels/${plannerHandoff.id}/requirement-cards`)) {
          if (handoffCardsMode === 'fail') {
            return makeJsonResponse(500, { message: '交接卡读取失败' });
          }
          return makeJsonResponse(200, { cards: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    // 1. M14-011: initialDataLoaded=true + empty rosterAgents never stays stuck on loading copy
    useAppStore.setState({
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [],
      driversModels: sampleDrivers,
    });
    useChatStore.setState({
      channelsByWorkspace: { [sampleWs.id]: [roomChannel, plannerHandoff] },
      selectedChannelId: roomChannel.id,
      channelMembers: { [roomChannel.id]: [] },
      messagesByChannel: {
        [roomChannel.id]: [
          {
            id: 1,
            channelId: roomChannel.id,
            senderType: 'agent',
            senderAgentId: 'ag_ar',
            content: '还没有用户发言。',
            metadata: {},
            createdAt: '2026-12-19T00:00:00.000Z',
          },
        ],
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      assert.equal(
        (dom.container.querySelector('#room-next-reason')?.textContent ?? '').includes('正在读取房间成员'),
        false,
        '空花名册但 initialDataLoaded=true 时不得卡在读取成员态',
      );
      // M14-022: #room-req-create disabled when no user message exists
      const createBtn = dom.container.querySelector('#room-req-create') as HTMLButtonElement;
      assert.equal(createBtn.disabled, true);

      // 2. M14-017 / M14-009 / M14-010 / M14-031: populate roster + user message
      await act(async () => {
        useAppStore.setState({ rosterAgents: [mp, ar, off] });
        useChatStore.setState({
          channelMembers: { [roomChannel.id]: members },
          messagesByChannel: {
            [roomChannel.id]: [
              {
                id: 1,
                channelId: roomChannel.id,
                senderType: 'user',
                senderAgentId: null,
                content: '请核对接口契约',
                metadata: {},
                createdAt: '2026-12-19T00:00:00.000Z',
              },
            ],
          },
        });
        await flushMicrotasks();
      });
      assert.equal((dom.container.querySelector('#room-req-create') as HTMLButtonElement).disabled, false);

      // Open pick bar -> unavailable member disabled -> pick Main Planner -> switch to Architect -> Esc closes
      await dom.click(dom.container.querySelector('#room-pick-open')!);
      const pickOffBtn = dom.container.querySelector('#room-pick-bar button[data-pick-agent="ag_off"]') as HTMLButtonElement;
      assert.equal(pickOffBtn.disabled, true);
      await dom.click(dom.container.querySelector('#room-pick-bar button[data-pick-agent="ag_mp"]')!);
      assert.equal(useChatStore.getState().draftByChannelId[roomChannel.id], '@"Main Planner" ');

      // Incoming arbitrary message does NOT wipe pickedAgentId while mention stays in draft
      await act(async () => {
        useChatStore.setState((prev) => ({
          messagesByChannel: {
            ...prev.messagesByChannel,
            [roomChannel.id]: [
              ...(prev.messagesByChannel[roomChannel.id] ?? []),
              {
                id: 2,
                channelId: roomChannel.id,
                senderType: 'agent',
                senderAgentId: 'ag_ar',
                content: '收到，我补充一条约束。',
                metadata: {},
                createdAt: '2026-12-19T00:01:00.000Z',
              },
            ],
          },
        }));
        await flushMicrotasks();
      });
      assert.match(dom.container.querySelector('#room-next-who')?.textContent ?? '', /Main Planner/);

      // Switch pick replaces ONLY auto token, preserving user draft text
      await act(async () => {
        useChatStore.getState().setChannelDraft(roomChannel.id, '@"Main Planner" 请顺便检查超时');
        await flushMicrotasks();
      });
      await dom.click(dom.container.querySelector('#room-pick-open')!);
      await dom.click(dom.container.querySelector('#room-pick-bar button[data-pick-agent="ag_ar"]')!);
      assert.equal(useChatStore.getState().draftByChannelId[roomChannel.id], '@Architect 请顺便检查超时');

      // Re-open pick bar and close via Escape (M14-031)
      await dom.click(dom.container.querySelector('#room-pick-open')!);
      assert.ok(dom.container.querySelector('#room-pick-bar'));
      await dom.key(dom.window.document, 'Escape');
      assert.equal(dom.container.querySelector('#room-pick-bar'), null);

      // M14-024: #room-card-error renders RoomCardErrorBanner
      await act(async () => {
        useRoomCardsStore.setState({ errorByChannelId: { [roomChannel.id]: '提炼需求卡超时' } });
        await flushMicrotasks();
      });
      const cardErr = dom.container.querySelector('#room-card-error');
      assert.ok(cardErr?.classList.contains('room-card-error'));

      // M14-003 / M14-007: Planner handoff channel with requirementCardId message but missing card renders RoomHandoffCardStatus
      const handoffMsg: Message = {
        id: 50,
        channelId: plannerHandoff.id,
        senderType: 'user',
        senderAgentId: null,
        content: '来自圆桌的交接单摘要内容',
        metadata: { requirementCardId: 'card_missing_1' },
        createdAt: '2026-12-19T00:02:00.000Z',
      };
      await act(async () => {
        useChatStore.setState((prev) => ({
          selectedChannelId: plannerHandoff.id,
          messagesByChannel: {
            ...prev.messagesByChannel,
            [plannerHandoff.id]: [handoffMsg],
          },
        }));
        await flushMicrotasks(12);
      });
      assert.ok(dom.container.querySelector('#handoff-req-card-error'));
      handoffCardsMode = 'empty';
      await dom.click(dom.container.querySelector('#handoff-req-card-error button')!);
      assert.ok(dom.container.querySelector('#handoff-req-card-missing'));
      assert.match(dom.container.textContent ?? '', /来自圆桌的交接单摘要内容/);
    } finally {
      await dom.cleanup();
    }
  });

  it('EvidenceArtifactsTab (isRoom): 4 honest states including empty 收敛提炼 & ready 打开转交后的频道', async () => {
    const dom = await createDomCtx();
    let created = 0;
    const opened: string[] = [];
    const handedCard: RequirementCard = {
      id: 'card_wc_1',
      workspaceId: sampleWs.id,
      sourceGroupRoomId: 'ch_room_wc',
      targetPlannerChannelId: 'ch_target_wc',
      sourceMessageIds: [1],
      title: '测试产物卡片',
      backgroundGoal: '验证四态与跳转',
      agreedDecisions: [],
      excludedScope: [],
      unresolved: [],
      relatedCodePaths: [],
      status: 'handed_off',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    try {
      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: true,
          workspaceId: sampleWs.id,
          channelId: 'ch_room_wc',
          cards: [],
          canCreateCard: true,
          onCreateCard: () => {
            created += 1;
          },
          plan: null,
          detail: undefined,
        }),
      );
      await dom.click(dom.container.querySelector('#ev-room-req-create')!);
      assert.equal(created, 1);

      await dom.render(
        createElement(EvidenceArtifactsTab, {
          isRoom: true,
          workspaceId: sampleWs.id,
          channelId: 'ch_room_wc',
          cards: [handedCard],
          onOpenTargetChannel: (id) => opened.push(id),
          plan: null,
          detail: undefined,
        }),
      );
      await dom.click(dom.container.querySelector('#ev-room-open-target')!);
      assert.deepEqual(opened, ['ch_target_wc']);
    } finally {
      await dom.cleanup();
    }
  });

  it('B8 & B1 & B2: 通知 aria-label="通知"、warning 中性不进 attend、dedupe、M17-011 弹窗遮罩保护、M19-010 人类引擎名', async () => {
    resetStores();
    let createdBody: unknown = null;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_wc',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/health')) {
          return makeJsonResponse(200, {
            ok: true,
            pid: 1,
            version: '0.1.0',
            uptimeMs: 1,
            sqliteWal: true,
            supervisorBackend: 'process_group',
            latestSeqId: 1,
          });
        }
        if (url.endsWith('/api/runtime/status')) {
          return makeJsonResponse(200, {
            activeRuns: 0,
            globalMaxParallel: 4,
            perAdapterActive: {},
            codexQuota: null,
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
            latestSeqId: 1,
            activePlanRuns: 0,
          });
        }
        if (url.endsWith('/api/doctor/scan')) {
          const report: DoctorReport = {
            ok: true,
            scannedAt: '2026-12-19T00:00:00.000Z',
            host: { platform: 'win32', arch: 'x64', release: '10', nodeVersion: 'v22.19.0', isWsl: false },
            supervisorBackend: 'process_group',
            sqliteWal: true,
            stateDir: '/state',
            git: { installed: true, executablePath: 'git', version: '2.47.0' },
            totalAdapterCount: 1,
            readyAdapterCount: 1,
            adapters: [
              {
                adapterId: 'codex',
                installed: true,
                executablePath: '/usr/bin/codex',
                version: '0.42.0',
                authStatus: 'authenticated',
                availableModels: ['gpt-5.4'],
                capabilities: {
                  interactiveApproval: true,
                  mcpStreamableHttp: true,
                  mcpStdio: true,
                  persistentProcess: true,
                },
              },
            ],
          };
          return makeJsonResponse(200, report);
        }
        if (url.endsWith('/api/roster-agents') && init?.method === 'POST') {
          createdBody = JSON.parse(String(init.body ?? '{}'));
          return makeJsonResponse(201, { agent: makeAgent('ag_new', '默认智能体 (Codex)', 'codex', true) });
        }
        // Sparse {} responses for defensive Array.isArray checks
        return makeJsonResponse(200, {});
      },
    });

    const store = createAppStore({ getApiClient: () => api, notificationAutoDismissMs: 0 });
    await store.getState().loadInitialData();
    assert.deepEqual(store.getState().pendingPermissions, []);
    await store.getState().findOrCreatePlannerAgent();
    assert.equal((createdBody as { displayName?: string }).displayName, '默认智能体 (Codex)');

    // Dedupe identical notifications
    store.getState().pushNotification('warning', '普通提示', '内容一致');
    store.getState().pushNotification('warning', '普通提示', '内容一致');
    assert.equal(store.getState().notifications.length, 1);

    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_wc',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [makeAgent('ag_mp', 'Main Planner', 'codex', true)],
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));
      await act(async () => {
        useAppStore.getState().pushNotification('warning', '警告条', '保持中性');
        useAppStore.getState().pushNotification('attend', '阻塞决策', '需要确认');
        useAppStore.getState().pushNotification('error', '错误条', '操作失败');
        await flushMicrotasks();
      });

      const aside = dom.container.querySelector('aside[aria-label="通知"]');
      assert.ok(aside, '通知区必须使用中文 aria-label="通知"');
      assert.equal(dom.container.querySelector('aside[aria-label="Notifications"]'), null);
      const toasts = [...aside.querySelectorAll('.v6-toast')];
      const warnToast = toasts.find((t) => t.textContent?.includes('警告条'))!;
      const attendToast = toasts.find((t) => t.textContent?.includes('阻塞决策'))!;
      const errToast = toasts.find((t) => t.textContent?.includes('错误条'))!;
      assert.equal(warnToast.getAttribute('data-level'), 'warning');
      assert.equal(warnToast.getAttribute('role'), 'status');
      assert.equal(attendToast.getAttribute('data-level'), 'attend');
      assert.equal(attendToast.getAttribute('role'), 'alert');
      assert.equal(errToast.getAttribute('data-level'), 'attend');
      assert.equal(errToast.getAttribute('role'), 'alert');

      // M17-011: MergeReceiptDialog & DropDeliveryDialog ignore drag-out backdrop click
      let mergeClosed = 0;
      await dom.render(
        createElement(MergeReceiptDialog, {
          open: true,
          applying: false,
          targetBranch: 'main',
          integrationBranch: 'integration/p1',
          subtaskCount: 1,
          totals: { accepted: 1, rejected: 0, pending: 0, add: 1, del: 0, all: 1 },
          conflictFiles: [],
          conflictCheckSupported: true,
          readinessKnown: true,
          verifyFailedCount: 0,
          forceMerge: false,
          bulkAccepted: false,
          onClose: () => {
            mergeClosed += 1;
          },
          onConfirm: () => {},
        }),
      );
      await dom.mouseDown(dom.container.querySelector('#merge-receipt-dialog')!);
      await dom.click(dom.container.querySelector('.modal-backdrop')!);
      assert.equal(mergeClosed, 0);

      let dropClosed = 0;
      await dom.render(
        createElement(DropDeliveryDialog, {
          open: true,
          applying: false,
          integrationBranch: 'integration/p1',
          subtaskCount: 1,
          totals: { accepted: 0, rejected: 0, pending: 0, add: 0, del: 0, all: 0 },
          onClose: () => {
            dropClosed += 1;
          },
          onConfirm: () => {},
        }),
      );
      await dom.mouseDown(dom.container.querySelector('#drop-delivery-dialog')!);
      await dom.click(dom.container.querySelector('.modal-backdrop')!);
      assert.equal(dropClosed, 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('B5 & C2: searchWorkspaceFiles AbortSignal, Modal 680px, SettingsView/RightWorkbench tabs, IME/Esc, GeneralView/RoomMembers/MemoryRules copy', async () => {
    resetStores();
    let seenSignal: AbortSignal | undefined;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_wc',
      fetchImpl: async (_url, init) => {
        seenSignal = init?.signal as AbortSignal | undefined;
        return makeJsonResponse(200, { entries: [] });
      },
    });
    const controller = new AbortController();
    await api.searchWorkspaceFiles('ws_wc', { q: 'foo' }, { signal: controller.signal });
    assert.equal(seenSignal, controller.signal);

    // M16-046: platform shortcut has no (steer) jargon
    const steerRow = getStudioShortcuts(false).find((s) => s.id === 'steer');
    assert.ok(steerRow && !steerRow.label.includes('steer'));

    const dom = await createDomCtx();
    try {
      // M17-019: Modal default maxWidth=680
      await dom.render(
        createElement(Modal, { open: true, onClose: () => {}, title: '默认宽度' }, 'body'),
      );
      const modalEl = dom.container.querySelector('.modal-dialog') as HTMLElement;
      assert.equal(modalEl.style.getPropertyValue('--modal-max-width'), '680px');

      // M16-029: SettingsView tablist aria-controls + tabpanel + ArrowRight/Left
      useAppStore.setState({ authStatus: 'authenticated', activeView: 'settings', settingsSection: 'engines' });
      await dom.render(createElement(SettingsView));
      const tabEngines = dom.container.querySelector('#settings-tab-engines') as HTMLButtonElement;
      assert.equal(tabEngines.getAttribute('aria-controls'), 'settings-panel-engines');
      assert.ok(dom.container.querySelector('#settings-panel-engines[role="tabpanel"]'));
      await dom.key(tabEngines, 'ArrowRight');
      assert.equal(useAppStore.getState().settingsSection, 'roster');
      assert.equal(dom.window.document.activeElement?.id, 'settings-tab-roster');

      // M16-046 / M16-050: GeneralView removes /api/health & supports theme radiogroup arrows
      useAppStore.setState({ themePreference: 'system', health: null, loading: false });
      await dom.render(createElement(GeneralView));
      assert.equal((dom.container.textContent ?? '').includes('/api/health'), false);
      const sysRadio = dom.container.querySelector('[data-theme-option="system"]') as HTMLButtonElement;
      await dom.key(sysRadio, 'ArrowRight');
      assert.equal(useAppStore.getState().themePreference, 'light');

      // M14-047: RoomMembersModal shows Chinese label alongside Lead
      useAppStore.setState({ rosterAgents: [makeAgent('ag_mp', 'Main Planner', 'codex', true)] });
      useChatStore.setState({
        channelMembers: {
          ch_rm: [{ channelId: 'ch_rm', rosterAgentId: 'ag_mp', roleInRoom: null, addedAt: '2026-12-19T00:00:00.000Z' }],
        },
      });
      await dom.render(
        createElement(RoomMembersModal, {
          open: true,
          onClose: () => {},
          channelId: 'ch_rm',
          channelTitle: '测试圆桌',
        }),
      );
      assert.match(dom.container.textContent ?? '', /主责 Lead/);

      // M15-037: MemoryRulesView empty state uses 工作区 consistently
      useAppStore.setState({ workspaces: [], selectedWorkspaceId: null });
      await dom.render(createElement(MemoryRulesView));
      assert.match(dom.container.textContent ?? '', /先选择一个工作区/);

      // M18-005 / M18-022: QuickFilePickerPopover IME + Esc stopPropagation; FileExplorerSidebar Esc clears filter
      let closeCount = 0;
      let parentKeyCount = 0;
      await dom.render(
        createElement(
          'div',
          {
            onKeyDown: () => {
              parentKeyCount += 1;
            },
          },
          createElement(QuickFilePickerPopover, {
            workspaceId: null,
            channelId: null,
            workspaceKind: 'virtual',
            recentFiles: ['src/a.ts'],
            onSelectFile: () => {},
            onClose: () => {
              closeCount += 1;
            },
          }),
        ),
      );
      const qoInput = dom.container.querySelector('.quick-open-input') as HTMLInputElement;
      await dom.key(qoInput, 'Escape', { isComposing: true });
      assert.equal(closeCount, 0);
      parentKeyCount = 0;
      await dom.key(qoInput, 'Escape');
      assert.equal(closeCount, 1);
      assert.equal(parentKeyCount, 0);

      // DiffFileBlock IME Enter guard
      let addedComments = 0;
      await dom.render(
        createElement(DiffFileBlock, {
          entry: {
            filePath: 'src/a.ts',
            status: 'modified',
            oldPath: null,
            additions: 1,
            deletions: 0,
            isBinary: false,
            tooLarge: false,
            fileDecision: null,
            hunks: [],
          },
          vocab: getVocab(sampleWs),
          viewMode: 'unified',
          isFocused: false,
          pendingKey: null,
          planReview: {
            decisions: {},
            readOnly: false,
            pendingHunkKeys: {},
            comments: [],
            onHunkDecision: () => {},
            onAddComment: () => {
              addedComments += 1;
            },
          },
          onRevertFile: () => {},
          onUndoFile: () => {},
        }),
      );
      const commentInput = dom.container.querySelector('.review-comment-input') as HTMLInputElement;
      await dom.setInputValue(commentInput, '中文输入法');
      await dom.key(commentInput, 'Enter', { isComposing: true });
      assert.equal(addedComments, 0);

      // FileExplorerSidebar Esc clears filter without closing overlay
      let overlayClosed = 0;
      await dom.render(
        createElement(FileExplorerSidebar, {
          workspaceId: null,
          workspaceKind: 'virtual',
          channelId: null,
          changedFiles: [],
          activeTabId: null,
          activeFilePath: null,
          externalSessionFiles: ['a.ts'],
          isOverlayMode: true,
          onCloseOverlay: () => {
            overlayClosed += 1;
          },
          onOpenAllChanges: () => {},
          onSelectChangedFile: () => {},
          onSelectWorkspaceFile: () => {},
        }),
      );
      const feInput = dom.container.querySelector('.fe-filter-input') as HTMLInputElement;
      await dom.setInputValue(feInput, 'a.ts');
      await dom.key(feInput, 'Escape');
      assert.equal(feInput.value, '');
      assert.equal(overlayClosed, 0);

      // M13-037: RightWorkbench .v6-ev-tabs arrow keys
      const chPlanner: Channel = {
        id: 'ch_wb_wc',
        workspaceId: sampleWs.id,
        type: 'planner',
        title: 'Tab 键盘验证',
        pinned: false,
        isolationMode: 'local',
        defaultRoleId: null,
        sessionModelOverride: null,
        sessionEffortOverride: null,
        autoApprovePlans: false,
        plannerAgentId: null,
        activePlanId: null,
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      };
      const emptyDiff: ScopedDiffResponse = {
        workspaceId: sampleWs.id,
        workspaceKind: 'git',
        scope: 'working_tree',
        scopeLabel: 'Working Tree',
        totalAdditions: 0,
        totalDeletions: 0,
        files: [],
        generatedAt: '2026-12-19T00:00:00.000Z',
        availableRoleCodes: [],
        truncated: false,
      };
      setSharedApiClient(
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_wc',
          fetchImpl: async (url) => {
            if (url.includes('/diff')) return makeJsonResponse(200, emptyDiff);
            if (url.includes('/worktrees')) return makeJsonResponse(200, { worktrees: [], snapshots: [] });
            return makeJsonResponse(200, {});
          },
        }),
      );
      useAppStore.setState({
        workspaces: [sampleWs],
        selectedWorkspaceId: sampleWs.id,
        diffPaneCollapsed: false,
      });
      useChatStore.setState({
        channelsByWorkspace: { [sampleWs.id]: [chPlanner] },
        selectedChannelId: chPlanner.id,
      });
      await dom.render(createElement(RightWorkbench));
      const changesTab = dom.container.querySelector('[data-ev-tab="changes"]') as HTMLButtonElement;
      await dom.key(changesTab, 'ArrowRight');
      assert.equal(
        dom.container.querySelector('[data-ev-tab="files"]')?.getAttribute('aria-selected'),
        'true',
      );
    } finally {
      await dom.cleanup();
    }

    // C1 CSS & dead-code assertions
    assert.equal(existsSync(join(clientDir, 'components/room/RoomQueueBar.tsx')), false);
    assert.equal(existsSync(join(stylesDir, 'palette.css')), false);
    const inboxCss = readFileSync(join(stylesDir, 'inbox.css'), 'utf8');
    assert.equal(/min-height:\s*100vh\s*;/.test(inboxCss), false);
    assert.match(inboxCss, /min-height:\s*100dvh\s*;/);
    const workbenchCss = readFileSync(join(stylesDir, 'workbench.css'), 'utf8');
    for (const dead of [
      '.sidebar-health-trigger',
      '.turn-entry--director',
      '.rebuttal-quote',
      '.consensus-surface',
      '.scan-roots-list',
      '.subtabs',
      '.work-trace',
    ]) {
      assert.equal(workbenchCss.includes(dead), false, `Dead selector still in workbench.css: ${dead}`);
    }
    const reviewCss = readFileSync(join(stylesDir, 'review.css'), 'utf8');
    assert.equal(reviewCss.includes('.review-outline-item'), false);
    const compCss = readFileSync(join(stylesDir, 'components.css'), 'utf8');
    assert.match(compCss, /--modal-max-width,\s*680px/);
  });

  it('窄屏 (900x800) 全宽审阅：直接进入、跨频道 preserveReviewTarget、宽屏缩窄保持隔离与 Esc 退出恢复', async () => {
    const chA: Channel = {
      id: 'ch_narrow_a',
      workspaceId: sampleWs.id,
      type: 'planner',
      title: '窄屏审阅计划频道',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: 'plan_narrow_1',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const chB: Channel = {
      id: 'ch_narrow_b',
      workspaceId: sampleWs.id,
      type: 'planner',
      title: '窄屏普通频道',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const planNarrow = {
      id: 'plan_narrow_1',
      workspaceId: sampleWs.id,
      plannerChannelId: chA.id,
      title: '窄屏全宽审阅计划',
      status: 'ready_to_merge',
      integrationWorktreePath: '/tmp/wt-narrow',
      targetBranch: 'main',
      approvedAt: '2026-12-19T00:00:00.000Z',
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const planDiffBody = {
      planId: planNarrow.id,
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: 'integration/plan_narrow_1',
      dirtySnapshotCommit: null,
      files: [{ filePath: 'src/a.ts', status: 'modified', oldPath: null, additions: 1, deletions: 0, hunks: [] }],
      unifiedDiff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n',
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_wc',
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
            scannedAt: '2026-12-19T00:00:00.000Z',
            host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.0.0', isWsl: false },
            supervisorBackend: 'process_group',
            sqliteWal: true,
            stateDir: 'C:/state',
            git: { installed: true, executablePath: 'git', version: '2.43.0' },
            adapters: [],
            readyAdapterCount: 2,
            totalAdapterCount: 4,
          });
        }
        if (url.endsWith('/api/workspaces')) {
          return makeJsonResponse(200, { workspaces: [sampleWs] });
        }
        if (url.endsWith('/api/roster-agents')) {
          return makeJsonResponse(200, { agents: [] });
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
        if (url.includes('/api/permissions')) {
          return makeJsonResponse(200, { requests: [] });
        }
        if (url.includes('/api/events')) {
          return makeJsonResponse(200, { events: [] });
        }
        if (url.endsWith(`/api/workspaces/${sampleWs.id}/channels`)) {
          return makeJsonResponse(200, { channels: [chA, chB] });
        }
        if (url.endsWith(`/api/workspaces/${sampleWs.id}/plans`)) {
          return makeJsonResponse(200, { plans: [planNarrow] });
        }
        if (url.endsWith(`/api/workspaces/${sampleWs.id}/requirement-cards`)) {
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.endsWith(`/api/workspaces/${sampleWs.id}/worktrees`)) {
          return makeJsonResponse(200, {
            workspaceId: sampleWs.id,
            maxSlots: 15,
            activeCount: 1,
            worktreeInclude: [],
            snapshots: [],
          });
        }
        if (url.includes(`/api/plans/${planNarrow.id}/diff`)) {
          return makeJsonResponse(200, planDiffBody);
        }
        if (url.includes(`/api/plans/${planNarrow.id}/review`)) {
          return makeJsonResponse(200, {
            planId: planNarrow.id,
            hunks: [],
            fileComments: [],
            verifyRuns: [],
          });
        }
        if (url.includes(`/api/plans/${planNarrow.id}/merge-readiness`)) {
          return makeJsonResponse(200, {
            planId: planNarrow.id,
            canMerge: true,
            status: 'ready_to_merge',
            reasons: [],
            conflicts: [],
          });
        }
        if (url.endsWith(`/api/plans/${planNarrow.id}`)) {
          return makeJsonResponse(200, {
            plan: planNarrow,
            subtasks: [],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/diff')) {
          return makeJsonResponse(200, {
            workspaceId: sampleWs.id,
            workspaceKind: 'git',
            scope: 'all_plan',
            scopeLabel: 'Plan',
            totalAdditions: 1,
            totalDeletions: 0,
            files: [
              {
                filePath: 'src/a.ts',
                status: 'modified',
                oldPath: null,
                additions: 1,
                deletions: 0,
                hunks: [],
              },
            ],
            generatedAt: '2026-12-19T00:00:00.000Z',
            availableRoleCodes: [],
            truncated: false,
          });
        }
        if (url.includes('/drivers/models') || url.includes('/drivers-models')) {
          return makeJsonResponse(200, sampleDrivers);
        }
        if (url.includes('/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        if (url.includes('/api/channels/')) {
          const matched = [chA, chB].find((c) => url.endsWith(`/api/channels/${c.id}`)) ?? chA;
          return makeJsonResponse(200, { channel: matched, members: [], sessions: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      token: 'tok_wc',
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      driversModels: sampleDrivers,
      initialDataLoaded: true,
    });
    useInboxStore.setState({ firstRunActive: false });
    useChatStore.setState({
      channelsByWorkspace: { [sampleWs.id]: [chA, chB] },
      selectedChannelId: chB.id,
    });
    usePlanStore.setState({
      plansByWorkspace: { [sampleWs.id]: [planNarrow as never] },
      selectedPlanId: null,
      planDetailsById: {
        [planNarrow.id]: {
          plan: planNarrow as never,
          subtasks: [],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    // 1. 900x800 窄屏下从 chB 跨频道进入 chA 全宽审阅（preserveReviewTarget 分支）
    const domNarrow = await createDomCtx(900, 800);
    try {
      await domNarrow.render(createElement(App));
      await act(async () => {
        await useReviewStore.getState().openReview(planNarrow.id, sampleWs.id, chA.id, {
          maximize: true,
        });
        await flushMicrotasks(12);
      });
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(useAppStore.getState().splitActivePane, 'diff');
      assert.ok(domNarrow.container.querySelector('.app-shell.app-shell--review-full'));
      assert.equal(domNarrow.container.querySelector('#stage-header'), null);
      assert.equal(domNarrow.container.querySelector('#left-sidebar'), null);
      const centerPane = domNarrow.container.querySelector('#center-pane');
      assert.ok(centerPane);
      assert.equal(centerPane.hasAttribute('inert'), true);
      assert.equal(centerPane.getAttribute('aria-hidden'), 'true');
      const diffPane = domNarrow.container.querySelector('#diff-pane');
      assert.ok(diffPane);
      assert.equal(diffPane.classList.contains('is-maximized'), true);
      assert.equal(diffPane.classList.contains('is-collapsed'), false);

      // Esc 退出恢复到对话流（#center-pane 解除 inert/aria-hidden，diffPaneCollapsed=true）
      await domNarrow.key(domNarrow.window, 'Escape');
      await flushMicrotasks(10);
      assert.equal(useReviewStore.getState().open, false);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, false);
      assert.equal(useAppStore.getState().splitActivePane, 'stream');
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.equal(domNarrow.container.querySelector('.app-shell--review-full'), null);
      assert.equal(domNarrow.container.querySelector('#stage-header'), null);
      assert.equal(centerPane.hasAttribute('inert'), false);
      assert.equal(centerPane.getAttribute('aria-hidden'), null);
    } finally {
      await domNarrow.cleanup();
    }

    // 2. 1440x900 宽屏进入全宽审阅后缩窄至 900x800：保持全宽审阅与 #center-pane 隔离，Esc 正常恢复
    useAppStore.setState({
      authStatus: 'authenticated',
      token: 'tok_wc',
      activeView: 'workspaces',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      diffPaneCollapsed: true,
      splitActivePane: 'stream',
    });
    useChatStore.setState({
      channelsByWorkspace: { [sampleWs.id]: [chA, chB] },
      selectedChannelId: chA.id,
    });
    useReviewStore.getState().reset();
    useWorkbenchStore.setState({ workbenchMaximized: false, quickOpenPopoverOpen: false });

    const domResize = await createDomCtx(1440, 900);
    try {
      await domResize.render(createElement(App));
      await act(async () => {
        await useReviewStore.getState().openReview(planNarrow.id, sampleWs.id, chA.id, {
          maximize: true,
        });
        await flushMicrotasks(12);
      });
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      // 缩窄到 900x800
      await domResize.resize(900, 800);
      assert.equal(useReviewStore.getState().open, true);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(useAppStore.getState().splitActivePane, 'diff');
      assert.ok(domResize.container.querySelector('.app-shell.app-shell--review-full'));
      assert.equal(domResize.container.querySelector('#stage-header'), null);
      const centerPane = domResize.container.querySelector('#center-pane');
      assert.ok(centerPane);
      assert.equal(centerPane.hasAttribute('inert'), true);
      assert.equal(centerPane.getAttribute('aria-hidden'), 'true');

      // Esc 退出恢复
      await domResize.key(domResize.window, 'Escape');
      await flushMicrotasks(10);
      assert.equal(useReviewStore.getState().open, false);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, false);
      assert.equal(useAppStore.getState().splitActivePane, 'stream');
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.equal(domResize.container.querySelector('.app-shell--review-full'), null);
      assert.equal(centerPane.hasAttribute('inert'), false);
      assert.equal(centerPane.getAttribute('aria-hidden'), null);
    } finally {
      await domResize.cleanup();
    }

    // 3. CSS 静态核验：@media (max-width: 1023px) 下 .app-shell--review-full 强制显示 #diff-pane 且隐藏 #center-pane
    const workbenchCss = readFileSync(join(stylesDir, 'workbench.css'), 'utf8');
    assert.match(
      workbenchCss,
      /@media\s*\(max-width:\s*1023px\)[\s\S]*?\.app-shell\.app-shell--review-full\s+#diff-pane/,
    );
  });

  it('Post-review safety regressions: C1/C2/H1/H2/H3/H4/H5/H6/H7', async () => {
    resetStores();
    const now = '2026-12-20T00:00:00.000Z';
    const mkPlan = (
      id: string,
      workspaceId: string,
      plannerChannelId: string,
      status: ExecutionPlan['status'],
      overrides?: Partial<ExecutionPlan>,
    ): ExecutionPlan => ({
      id,
      workspaceId,
      plannerChannelId,
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: `Plan ${id}`,
      summary: 'summary',
      status,
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: `integration/${id}`,
      integrationWorktreePath: `/tmp/${id}`,
      deliverySummary: null,
      verificationNotes: null,
      prUrl: null,
      prNumber: null,
      approvedAt: now,
      mergedAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });
    const mkWs = (overrides: Partial<Workspace>): Workspace => ({
      ...sampleWs,
      ...overrides,
    });
    const mkCh = (
      id: string,
      workspaceId: string,
      overrides?: Partial<Extract<Channel, { type: 'planner' }>>,
    ): Channel => ({
      id,
      workspaceId,
      type: 'planner',
      title: `Channel ${id}`,
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });

    // C2: MergeReceiptDialog enables #btn-merge-confirm for folder plan (targetBranch='local', readinessKnown=false)
    const domFolder = await createDomCtx();
    try {
      await domFolder.render(
        createElement(MergeReceiptDialog, {
          open: true,
          applying: false,
          targetBranch: 'local',
          integrationBranch: 'local',
          subtaskCount: 1,
          totals: { add: 1, del: 0, accepted: 1, rejected: 0, pending: 0, all: 1 },
          conflictFiles: [],
          conflictCheckSupported: false,
          readinessKnown: false,
          verifyFailedCount: 0,
          forceMerge: false,
          bulkAccepted: false,
          bulkAck: false,
          onClose: () => {},
          onConfirm: () => {},
        }),
      );
      const confirmBtn = domFolder.container.querySelector('#btn-merge-confirm') as HTMLButtonElement | null;
      assert.ok(confirmBtn);
      assert.equal(confirmBtn.disabled, false, 'Folder plan must not be deadlocked by git conflict readiness');
    } finally {
      await domFolder.cleanup();
    }

    // M1: MergeReceiptDialog defaults bulkAck to false (never bulkAccepted)
    const domBulk = await createDomCtx();
    try {
      await domBulk.render(
        createElement(MergeReceiptDialog, {
          open: true,
          applying: false,
          targetBranch: 'main',
          integrationBranch: 'integration/p1',
          subtaskCount: 1,
          totals: { add: 1, del: 0, accepted: 1, rejected: 0, pending: 0, all: 1 },
          conflictFiles: [],
          conflictCheckSupported: true,
          readinessKnown: true,
          verifyFailedCount: 0,
          forceMerge: false,
          bulkAccepted: true,
          onClose: () => {},
          onConfirm: () => {},
        }),
      );
      const confirmBtn = domBulk.container.querySelector('#btn-merge-confirm') as HTMLButtonElement | null;
      assert.ok(confirmBtn);
      assert.equal(confirmBtn.disabled, true, 'Missing bulkAck must keep confirm disabled when bulkAccepted=true');
    } finally {
      await domBulk.cleanup();
    }

    // H1 + C1: prepare() never hijacks open review; confirmMerge fails closed when loadPlanDiff returns null;
    // acceptAllPending resets bulkAck=false and ignores applying=true.
    let planDiffNull = false;
    let mergePosts = 0;
    const planOpen = mkPlan('plan_open_b', 'ws_r', 'ch_b', 'ready_to_merge', {
      integrationWorktreePath: '/tmp/wt-b',
      integrationBranch: 'integration/plan_open_b',
    });
    const planOther = mkPlan('plan_other_a', 'ws_r', 'ch_a', 'ready_to_merge', {
      integrationWorktreePath: '/tmp/wt-a',
      integrationBranch: 'integration/plan_other_a',
    });
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/plans/plan_open_b')) {
            return makeJsonResponse(200, {
              plan: planOpen,
              subtasks: [],
              runs: [],
              integrationWorktree: null,
              subtaskWorktrees: [],
            });
          }
          if (url.includes('/api/plans/plan_open_b/diff')) {
            if (planDiffNull) return makeJsonResponse(404, { code: 'NOT_FOUND', message: 'missing' });
            return makeJsonResponse(200, {
              planId: 'plan_open_b',
              baseRef: 'HEAD',
              headRef: 'integration/plan_open_b',
              dirtySnapshotCommit: null,
              files: [],
              unifiedDiff: 'diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,1 +1,2 @@\n const b = 1;\n+const c = 2;\n',
              truncated: false,
            });
          }
          if (url.includes('/review')) {
            return makeJsonResponse(200, {
              planId: 'plan_open_b',
              decisions: [],
              bulkAccepted: false,
              mergeReadiness: { mainAhead: 0, conflictFiles: [], conflictCheckSupported: true, checkedAt: now },
            });
          }
          if (url.includes('/merge') && init?.method === 'POST') {
            mergePosts += 1;
          }
          return makeJsonResponse(200, {});
        },
      }),
    );
    usePlanStore.setState({ plansByWorkspace: { ws_r: [planOpen, planOther] } });
    useReviewStore.setState({
      open: true,
      openGeneration: 10,
      planId: 'plan_open_b',
      workspaceId: 'ws_r',
      channelId: 'ch_b',
      bulkAck: true,
      diff: {
        workspaceId: 'ws_r',
        workspaceKind: 'git',
        scope: 'all_plan',
        truncated: false,
        files: [
          {
            filePath: 'src/b.ts',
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
                hunkKey: 'hk_b_1',
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                header: '@@ -1,1 +1,2 @@',
                lines: [
                  { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'const b = 1;' },
                  { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'const c = 2;' },
                ],
                decision: null,
              },
            ],
          },
        ],
        totalAdditions: 1,
        totalDeletions: 0,
      } as unknown as ScopedDiffResponse,
      decisions: {},
    });
    await useReviewStore.getState().prepare('plan_other_a', 'ws_r', 'ch_a');
    assert.equal(useReviewStore.getState().planId, 'plan_open_b', 'Background prepare() must not hijack open review');

    // C1: confirmMerge must fail closed when loadPlanDiff returns null
    planDiffNull = true;
    await assert.rejects(() => useReviewStore.getState().confirmMerge());
    assert.equal(mergePosts, 0);

    // M3: setHunkDecision & acceptAllPending ignore writes while applying === true
    useReviewStore.setState({ applying: true, decisions: {} });
    await useReviewStore.getState().setHunkDecision('hk_b_1', 'accepted');
    await useReviewStore.getState().acceptAllPending();
    assert.equal(Object.keys(useReviewStore.getState().decisions).length, 0);

    // H3: syncAfterWorkspaceApply must NOT mark unrelated channel's ready_to_merge plan as merged
    usePlanStore.setState({
      plansByWorkspace: { ws_r: [planOpen] },
      selectedPlanId: 'plan_open_b',
    });
    usePlanStore.getState().syncAfterWorkspaceApply(
      {
        applied: true,
        workspaceId: 'ws_r',
        mode: 'merge_commit',
        targetBranch: 'main',
        mergedCommit: 'deadbeef',
        cleanedWorktreePaths: ['/tmp/standalone'],
        diff: {
          workspaceId: 'ws_r',
          workspaceKind: 'git',
          scope: 'working_tree',
          activePlanId: null,
          planStatus: null,
          files: [],
          truncated: false,
          totalAdditions: 0,
          totalDeletions: 0,
        } as unknown as ScopedDiffResponse,
      },
      { mode: 'merge_commit', channelId: 'ch_standalone', cleanupWorktrees: true },
    );
    assert.equal(
      usePlanStore.getState().plansByWorkspace.ws_r?.[0]?.status,
      'ready_to_merge',
      'Standalone apply on another channel must not mark unrelated plan as merged',
    );

    // H4: cancelPlan with unloaded planDetailsById classifies pre-approval cancel as cancelled_pre_approval
    const preApprovalPlan = mkPlan('plan_pre', 'ws_r', 'ch_pre', 'awaiting_approval', {
      approvedAt: null,
      integrationWorktreePath: null,
      integrationBranch: null,
    });
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/plans/plan_pre/cancel') && init?.method === 'POST') {
            return makeJsonResponse(200, {
              plan: { ...preApprovalPlan, status: 'cancelled' },
              subtasks: [],
              cleanedWorktreePaths: [],
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );
    usePlanStore.setState({
      plansByWorkspace: { ws_r: [preApprovalPlan] },
      planDetailsById: {},
    });
    await useInboxStore.getState().cancelPlan('plan_pre');
    assert.equal(
      usePlanStore.getState().deliveryReceiptsByPlanId.plan_pre?.kind,
      'cancelled_pre_approval',
    );
    const cancelToast = useAppStore.getState().notifications.find((n) => n.title === '计划已取消');
    assert.ok(cancelToast && cancelToast.message.includes('批准前已取消'));

    // H6: worktree.cleaned with subtaskId=null for a subtask path must NOT wipe retainedIntegrationWorktreePath
    const partialPlan = mkPlan('plan_partial', 'ws_r', 'ch_p', 'merged', {
      integrationWorktreePath: '/tmp/wt-retained-int',
      integrationBranch: 'integration/plan_partial',
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_r: [partialPlan] },
      deliveryReceiptsByPlanId: {
        plan_partial: {
          planId: 'plan_partial',
          kind: 'merged',
          targetBranch: 'main',
          integrationBranch: 'integration/plan_partial',
          rawTotals: null,
          plannedTotals: null,
          mergedCommit: 'abc1234',
          skippedHunkCount: 1,
          retainedIntegrationWorktreePath: '/tmp/wt-retained-int',
          cleanedWorktreePaths: ['/tmp/wt-sub-1'],
          subtaskCount: 1,
          worktreeCleanedAt: null,
        },
      },
      planDetailsById: {
        plan_partial: {
          plan: partialPlan,
          subtasks: [],
          runs: [],
          integrationWorktree: {
            planId: 'plan_partial',
            workspaceId: 'ws_r',
            repoPath: 'D:/repos/r',
            targetBranch: 'main',
            baseRef: 'HEAD',
            baselineMode: 'clean_head',
            dirtySnapshotCommit: null,
            branchName: 'integration/plan_partial',
            worktreePath: '/tmp/wt-retained-int',
            status: 'active',
            createdAt: now,
            cleanedAt: null,
          },
          subtaskWorktrees: [
            {
              subtaskId: 'st_1',
              planId: 'plan_partial',
              integrationBranch: 'integration/plan_partial',
              baseCommit: 'abc1234',
              branchName: 'sub/1',
              worktreePath: '/tmp/wt-sub-1',
              allowPaths: ['src/**'],
              status: 'active',
              createdAt: now,
              cleanedAt: null,
            },
          ],
        },
      },
      worktreeCleanedByPlanId: {},
    });
    usePlanStore.getState().handleDomainEvent({
      seq_id: 99,
      event_type: 'worktree.cleaned',
      workspace_id: 'ws_r',
      channel_id: 'ch_p',
      run_id: null,
      created_at: now,
      payload: { planId: 'plan_partial', subtaskId: null, worktreePath: '/tmp/wt-sub-1' },
    });
    assert.equal(
      usePlanStore.getState().planDetailsById.plan_partial?.integrationWorktree?.status,
      'active',
      'Subtask cleanup event with subtaskId=null must not wipe retained integration worktree',
    );
    assert.equal(
      usePlanStore.getState().planDetailsById.plan_partial?.subtaskWorktrees[0]?.status,
      'cleaned',
    );

    // H5: stale loadWorkspaceMemory GET resolving after saveWorkspaceMemory PUT must NOT overwrite newer content
    let releaseStaleMemGet!: () => void;
    const staleMemGetGate = new Promise<void>((r) => {
      releaseStaleMemGet = r;
    });
    const memStore = createAppStore({
      getApiClient: () =>
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_m',
          fetchImpl: async (url, init) => {
            if (url.endsWith('/api/workspaces/ws_mem/memory') && (!init?.method || init.method === 'GET')) {
              await staleMemGetGate;
              return makeJsonResponse(200, {
                memory: { workspaceId: 'ws_mem', contentMarkdown: 'STALE', filePath: '/m.md', updatedAt: now },
              });
            }
            if (url.endsWith('/api/workspaces/ws_mem/memory') && init?.method === 'PUT') {
              return makeJsonResponse(200, {
                memory: { workspaceId: 'ws_mem', contentMarkdown: 'FRESH', filePath: '/m.md', updatedAt: now },
              });
            }
            return makeJsonResponse(200, {});
          },
        }),
    });
    const getMemP = memStore.getState().loadWorkspaceMemory('ws_mem');
    await memStore.getState().saveWorkspaceMemory('ws_mem', { contentMarkdown: 'FRESH' });
    releaseStaleMemGet();
    await getMemP;
    assert.equal(
      memStore.getState().workspaceMemories.ws_mem?.contentMarkdown,
      'FRESH',
      'Stale GET /memory must not overwrite newer PUT /memory',
    );

    // H7: RosterView creating a role with memo PUT failure keeps partialMemoWarning & retry button visible
    resetStores();
    const createdAgent: RosterAgent = {
      ...makeAgent('ag_created_1', 'New Guard', 'codex', false),
      model: 'gpt-5',
      personaPrompt: 'Review carefully',
      specialtySummary: 'Guard',
      defaultTrustMode: 'strict',
    };
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_roster',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/roster-agents') && init?.method === 'POST') {
            return makeJsonResponse(201, { agent: createdAgent });
          }
          if (url.endsWith('/api/roster-agents/ag_created_1/memo') && init?.method === 'PUT') {
            return makeJsonResponse(500, { message: 'memo write failed' });
          }
          if (url.endsWith('/api/roster-agents/ag_created_1/memo')) {
            return makeJsonResponse(200, {
              memo: { rosterAgentId: 'ag_created_1', contentMarkdown: '', filePath: '/memo.md', updatedAt: now },
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );
    useAppStore.setState({
      rosterAgents: [],
      driversModels: {
        engines: [
          {
            adapterId: 'codex',
            displayName: 'Codex',
            installed: true,
            authenticated: true,
            models: ['gpt-5'],
            defaultModel: 'gpt-5',
            supportedEfforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
        ],
        scannedAt: now,
      } as unknown as DriversModelsResponse,
    });
    const domRoster = await createDomCtx();
    try {
      await domRoster.render(createElement(RosterView));
      const newBtn = Array.from(domRoster.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('新建角色'),
      );
      assert.ok(newBtn, 'RosterView must show 新建角色 button');
      await domRoster.click(newBtn);
      const nameInput = domRoster.container.querySelector('#roster-name-input') as HTMLInputElement | null;
      assert.ok(nameInput);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(domRoster.window.HTMLInputElement.prototype, 'value')!.set!;
        setter.call(nameInput, 'New Guard');
        nameInput.dispatchEvent(new domRoster.window.Event('input', { bubbles: true }) as unknown as Event);
        await flushMicrotasks(2);
      });
      const memoInput = domRoster.container.querySelector('#roster-memo-input') as HTMLTextAreaElement | null;
      if (memoInput !== null) {
        await act(async () => {
          const setter = Object.getOwnPropertyDescriptor(domRoster.window.HTMLTextAreaElement.prototype, 'value')!.set!;
          setter.call(memoInput, 'Remember boundary rules');
          memoInput.dispatchEvent(new domRoster.window.Event('input', { bubbles: true }) as unknown as Event);
          await flushMicrotasks(2);
        });
      }
      const saveBtn = domRoster.container.querySelector('#btn-roster-save') as HTMLButtonElement | null;
      assert.ok(saveBtn, '#btn-roster-save must exist');
      await domRoster.click(saveBtn);
      await flushMicrotasks(12);
      assert.ok(
        domRoster.container.querySelector('#btn-roster-retry-memo'),
        'Create-with-memo-failure must preserve partialMemoWarning and #btn-roster-retry-memo after switching out of creating mode',
      );
    } finally {
      await domRoster.cleanup();
    }

    // Review #2 #2: Docked non-plan 变更 must keep v6-ev-full (not v6-ev-compact) and omit .v6-compact-review-cta
    resetStores();
    const wsPlain = mkWs({ id: 'ws_plain', name: 'Plain Repo' });
    const chPlain = mkCh('ch_plain', 'ws_plain', { activePlanId: null });
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_plain',
        fetchImpl: async (url) => {
          if (url.includes('/diff')) {
            return makeJsonResponse(200, {
              workspaceId: 'ws_plain',
              workspaceKind: 'git',
              scope: 'working_tree',
              activePlanId: null,
              planStatus: null,
              truncated: false,
              totalAdditions: 1,
              totalDeletions: 0,
              files: [
                {
                  filePath: 'src/x.ts',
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
                      hunkKey: 'hk_x_1',
                      oldStart: 1,
                      oldLines: 1,
                      newStart: 1,
                      newLines: 2,
                      header: '@@ -1,1 +1,2 @@',
                      lines: [
                        { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'export const x = 1;' },
                        { kind: 'add', oldLineNo: null, newLineNo: 2, content: 'export const y = 2;' },
                      ],
                      decision: null,
                    },
                  ],
                },
              ],
            });
          }
          return makeJsonResponse(200, { files: [], directories: [] });
        },
      }),
    );
    useAppStore.setState({
      workspaces: [wsPlain],
      selectedWorkspaceId: 'ws_plain',
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_plain: [chPlain] },
      selectedChannelId: 'ch_plain',
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_plain');
    useWorkbenchStore.getState().setWorkbenchMaximized(false);
    const domPlain = await createDomCtx();
    try {
      await domPlain.render(createElement(RightWorkbench));
      await flushMicrotasks(12);
      assert.ok(domPlain.container.querySelector('.wb-all-changes-pane.v6-ev-full'));
      assert.equal(domPlain.container.querySelector('.wb-all-changes-pane.v6-ev-compact'), null);
      assert.equal(domPlain.container.querySelector('.v6-compact-review-cta'), null);
    } finally {
      await domPlain.cleanup();
    }

    // H1: PlanDeliveryCard ignores mismatched reviewStore state (does not leak another plan's diff totals)
    resetStores();
    const planCard = mkPlan('plan_card_own', 'ws_r', 'ch_own', 'ready_to_merge');
    useReviewStore.setState({
      open: true,
      planId: 'plan_other_foreign',
      workspaceId: 'ws_r',
      channelId: 'ch_foreign',
      diff: {
        workspaceId: 'ws_r',
        workspaceKind: 'git',
        scope: 'all_plan',
        truncated: false,
        totalAdditions: 99,
        totalDeletions: 88,
        files: [
          {
            filePath: 'src/foreign.ts',
            status: 'modified',
            oldPath: null,
            additions: 99,
            deletions: 88,
            isBinary: false,
            tooLarge: false,
            skippedReason: null,
            fileDecision: null,
            hunks: [
              {
                hunkKey: 'hk_foreign',
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 1,
                header: '@@ -1,1 +1,1 @@',
                lines: Array.from({ length: 99 }, () => ({
                  kind: 'add' as const,
                  oldLineNo: null,
                  newLineNo: 1,
                  content: 'x',
                })),
                decision: null,
              },
            ],
          },
        ],
      } as unknown as ScopedDiffResponse,
    });
    const domCard = await createDomCtx();
    try {
      await domCard.render(
        createElement(PlanDeliveryCard, {
          plan: planCard,
          detail: undefined,
          workspaceId: 'ws_r',
          channelId: 'ch_own',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      await flushMicrotasks(4);
      const cardText = domCard.container.textContent ?? '';
      assert.equal(cardText.includes('+99'), false, 'PlanDeliveryCard must not display another plan diff totals');
      assert.equal(cardText.includes('证据读取中'), true);
    } finally {
      await domCard.cleanup();
    }
  });
});
