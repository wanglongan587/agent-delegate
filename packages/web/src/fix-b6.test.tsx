import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  Channel,
  ChannelMember,
  DriversModelsResponse,
  RequirementCard,
  RosterAgent,
  Workspace,
} from '@agent-delegate/shared';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { RoomMembersModal } from './client/components/modals/RoomMembersModal.js';
import { RoomProductsPanel } from './client/components/room/RoomProductsPanel.js';
import {
  RoomCardErrorBanner,
  RoomHandoffCardStatus,
  RoomRequirementCard,
} from './client/components/room/RoomRequirementCard.js';
import { RoomRoutingSpine } from './client/components/room/RoomRoutingSpine.js';
import { UnifiedComposer } from './client/components/stream/UnifiedComposer.js';
import { ApiClient } from './client/lib/api-client.js';
import {
  deriveNextSpeaker,
  derivePickedAgentFromDraft,
  formatRoomMentionToken,
  replaceOrRemoveAutoMentionToken,
  type RoomMemberLike,
} from './client/lib/room-model.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useRoomCardsStore } from './client/stores/room-store.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

const testDir = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = existsSync(path.resolve(testDir, '../src/client/styles'))
  ? path.resolve(testDir, '../src/client/styles')
  : path.resolve(testDir, './client/styles');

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

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly render: (el: ReactElement) => Promise<void>;
  readonly click: (el: Element) => Promise<void>;
  readonly setInputValue: (
    el: HTMLInputElement | HTMLTextAreaElement,
    value: string,
  ) => Promise<void>;
  readonly key: (
    target: { dispatchEvent(ev: unknown): boolean },
    key: string,
  ) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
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
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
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
    PointerEvent: (win as unknown as Record<string, unknown>)['PointerEvent'] ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
  };

  for (const k of keys) {
    Object.defineProperty(globalThis, k, {
      value: values[k],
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

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    window: win,
    container: container as unknown as HTMLElement,
    async render(el) {
      await act(async () => {
        if (root === null) {
          root = createRoot(container as unknown as Element);
        }
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async setInputValue(el, value) {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(
          el instanceof win.HTMLTextAreaElement
            ? win.HTMLTextAreaElement.prototype
            : win.HTMLInputElement.prototype,
          'value',
        )?.set;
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
    async key(target, key) {
      await act(async () => {
        const ev = new win.KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
        });
        target.dispatchEvent(ev);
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
        // ignore
      }
      container.replaceChildren();
      win.document.body.replaceChildren();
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
  try {
    getSharedWsClient().dispose();
  } catch {
    // ignore
  }
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  useRoomCardsStore.getState().reset();
}

function makeAgent(
  id: string,
  displayName: string,
  adapterId: RosterAgent['adapterId'] = 'codex',
  overrides: Partial<RosterAgent> = {},
): RosterAgent {
  return {
    id,
    displayName,
    avatar: null,
    monogram: null,
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: '',
    adapterId,
    model: null,
    reasoningEffort: null,
    personaPrompt: '',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: false,
    enabled: true,
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makeCard(overrides: Partial<RequirementCard> = {}): RequirementCard {
  return {
    id: 'card_b6_1',
    workspaceId: 'ws_b6',
    sourceGroupRoomId: 'ch_room_b6',
    targetPlannerChannelId: null,
    sourceMessageIds: [1, 2],
    title: '认证链路收敛',
    backgroundGoal: '统一鉴权与错误提示边界',
    agreedDecisions: [],
    excludedScope: [],
    unresolved: [],
    relatedCodePaths: [],
    status: 'draft',
    createdAt: '2026-12-19T00:00:00.000Z',
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

const sampleWs: Workspace = {
  id: 'ws_b6',
  name: 'Repo B6',
  kind: 'git',
  repoPath: '/repos/b6',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
};

const groupChannel: Channel = {
  id: 'ch_room_b6',
  workspaceId: 'ws_b6',
  type: 'group',
  title: '架构讨论室',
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

const plannerChannel: Channel = {
  id: 'ch_planner_b6',
  workspaceId: 'ws_b6',
  type: 'planner',
  title: '主规划室 · 认证链路收敛',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'ag_mp',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_mp',
  activePlanId: null,
  createdAt: '2026-12-19T00:01:00.000Z',
  updatedAt: '2026-12-19T00:01:00.000Z',
};

afterEach(() => {
  resetStores();
});

describe('Wave B6 · 圆桌产物面板、需求卡、路由条与成员弹窗修复', () => {
  it('M14-005 / M14-012: RoomProductsPanel 严格区分 loading / error(可重试) / empty(含收敛提炼入口) / ready(已转交跳转)', async () => {
    resetStores();
    let resolveLoad!: (res: Response) => void;
    let loadMode: 'hang' | 'fail' | 'empty' = 'hang';
    let listCalls = 0;
    let createCalls = 0;
    const openedTargets: string[] = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b6',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/channels/ch_room_b6/requirement-cards') && (!init?.method || init.method === 'GET')) {
          listCalls += 1;
          if (loadMode === 'hang') {
            return new Promise<Response>((resolve) => {
              resolveLoad = resolve;
            });
          }
          if (loadMode === 'fail') {
            return makeJsonResponse(500, { message: '需求卡服务不可用' });
          }
          return makeJsonResponse(200, { cards: [] });
        }
        if (url.endsWith('/api/channels/ch_room_b6/requirement-cards') && init?.method === 'POST') {
          createCalls += 1;
          return makeJsonResponse(201, { card: makeCard({ id: 'card_created_1' }) });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomCtx();
    try {
      // 1. Loading state: must show 正在读取需求卡… and NEVER 需求卡（未生成）
      await dom.render(
        createElement(RoomProductsPanel, {
          channelId: 'ch_room_b6',
          onOpenTargetChannel: (id) => openedTargets.push(id),
        }),
      );
      assert.ok(dom.container.querySelector('#room-products-loading'), '加载态应渲染 #room-products-loading');
      assert.match(dom.container.textContent ?? '', /正在读取需求卡/);
      assert.equal(dom.container.querySelector('#room-products-empty'), null, '加载态不得渲染需求卡（未生成）');

      // 2. Error state: must show error + retry button, and NEVER 需求卡（未生成）
      loadMode = 'fail';
      await act(async () => {
        resolveLoad(makeJsonResponse(500, { message: '读取需求卡失败' }));
        await flushMicrotasks(12);
      });
      assert.ok(dom.container.querySelector('#room-products-error'), '失败态应渲染 #room-products-error');
      assert.equal(dom.container.querySelector('#room-products-empty'), null, '失败态不得渲染需求卡（未生成）');
      const retryBtn = dom.container.querySelector('#room-products-retry') as HTMLButtonElement | null;
      assert.ok(retryBtn, '失败态必须提供重试按钮');

      // 3. Retry recovers into true empty state with discoverable 收敛提炼 trigger
      loadMode = 'empty';
      await dom.click(retryBtn);
      assert.equal(listCalls, 2);
      assert.ok(dom.container.querySelector('#room-products-empty'), '确认空态应渲染 #room-products-empty');
      assert.match(dom.container.textContent ?? '', /需求卡（未生成）/);
      const createBtn = dom.container.querySelector('#room-products-create') as HTMLButtonElement | null;
      assert.ok(createBtn, '空态应提供可发现的「收敛提炼」入口');

      // 4. Click 收敛提炼 creates card and displays it
      await dom.click(createBtn);
      assert.equal(createCalls, 1);
      assert.ok(dom.container.querySelector('#room-products-card'));
      assert.match(dom.container.textContent ?? '', /需求卡：认证链路收敛/);

      // 5. Handed-off card exposes target channel navigation
      await act(async () => {
        useRoomCardsStore.setState({
          cardsByChannelId: {
            ch_room_b6: [makeCard({ status: 'handed_off', targetPlannerChannelId: 'ch_planner_b6' })],
          },
        });
        await flushMicrotasks();
      });
      const openTargetBtn = dom.container.querySelector('#room-products-open-target') as HTMLButtonElement | null;
      assert.ok(openTargetBtn);
      await dom.click(openTargetBtn);
      assert.deepEqual(openedTargets, ['ch_planner_b6']);
    } finally {
      await dom.cleanup();
    }
  });

  it('M14-003 / M14-007 / M14-020 / M14-024 / M14-027 / A12: 需求卡错误横幅、交接兜底态、双击锁、空决策诚实留空与双向回链', async () => {
    resetStores();
    let handoffCalls = 0;
    let resolveHandoff!: (res: Response) => void;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b6',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/requirement-cards/card_b6_1/handoff') && init?.method === 'POST') {
          handoffCalls += 1;
          return new Promise<Response>((resolve) => {
            resolveHandoff = resolve;
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useChatStore.setState({ channelsByWorkspace: { ws_b6: [groupChannel] } });
    useRoomCardsStore.setState({
      cardsByChannelId: { ch_room_b6: [makeCard({ status: 'confirmed' })] },
    });

    // Double-click lock on store handoffCard + A12 upsertChannelRecord + in-place update
    const p1 = useRoomCardsStore.getState().handoffCard('card_b6_1');
    const p2 = useRoomCardsStore.getState().handoffCard('card_b6_1');
    assert.equal(handoffCalls, 1, '并发/双击 handoffCard 只能发出 1 次请求');
    resolveHandoff(
      makeJsonResponse(200, {
        card: makeCard({ status: 'handed_off', targetPlannerChannelId: 'ch_planner_b6' }),
        channel: plannerChannel,
      }),
    );
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(r1 !== null);
    assert.equal(r2, null);
    assert.ok(
      (useChatStore.getState().channelsByWorkspace['ws_b6'] ?? []).some((c) => c.id === 'ch_planner_b6'),
      'A12: handoff 必须将新规划频道写入 channelsByWorkspace',
    );
    assert.equal(
      useRoomCardsStore.getState().cardsByChannelId['ch_room_b6']?.[0]?.status,
      'handed_off',
    );

    const dom = await createDomCtx();
    try {
      // M14-020: empty agreedDecisions / excludedScope stay honest, never fabricated
      const backCalls: string[] = [];
      await dom.render(
        createElement(RoomRequirementCard, {
          card: makeCard({
            status: 'handed_off',
            targetPlannerChannelId: 'ch_planner_b6',
            agreedDecisions: [],
            excludedScope: [],
          }),
          variant: 'handoff',
          onBackToRoom: () => backCalls.push('back'),
        }),
      );
      const dds = Array.from(dom.container.querySelectorAll('.room-card__field dd')).map(
        (el) => el.textContent?.trim(),
      );
      assert.equal(dds[1], '本轮未能从对话中确定');
      assert.equal(dds[2], '本轮未能从对话中确定');
      await dom.click(dom.container.querySelector('#handoff-back-to-room')!);
      assert.deepEqual(backCalls, ['back']);

      // M14-024: Error banner uses semantic .room-card-error (not muted .room-card__note)
      let retried = 0;
      await dom.render(
        createElement(RoomCardErrorBanner, {
          error: '至少需要一条用户消息才能提炼需求卡',
          onRetry: () => {
            retried += 1;
          },
        }),
      );
      const errBanner = dom.container.querySelector('#room-card-error');
      assert.ok(errBanner);
      assert.equal(errBanner.classList.contains('room-card-error'), true);
      assert.equal(errBanner.classList.contains('room-card__note'), false);
      await dom.click(errBanner.querySelector('button')!);
      assert.equal(retried, 1);

      // M14-003 / M14-007: Handoff channel loading / error / missing fallback
      await dom.render(
        createElement(RoomHandoffCardStatus, {
          loading: true,
          error: null,
          onRetry: () => {},
        }),
      );
      assert.ok(dom.container.querySelector('#handoff-req-card-loading'));

      await dom.render(
        createElement(RoomHandoffCardStatus, {
          loading: false,
          error: '读取失败',
          onRetry: () => {
            retried += 1;
          },
        }),
      );
      assert.ok(dom.container.querySelector('#handoff-req-card-error'));
      await dom.click(dom.container.querySelector('#handoff-req-card-error button')!);
      assert.equal(retried, 2);

      await dom.render(
        createElement(RoomHandoffCardStatus, {
          loading: false,
          error: null,
          fallbackContent: '需求卡交接摘要原文',
          onRetry: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /需求卡交接摘要原文/);
    } finally {
      await dom.cleanup();
    }
  });

  it('M14-006 / M14-017 / M14-018 / M14-030 / M14-039 / M14-059: RoomRoutingSpine 分离路由事实与预测、禁用不可用点名并支持 Esc 关闭', async () => {
    const members: RoomMemberLike[] = [
      { id: 'ag_mp', displayName: 'Main Planner', enabled: true, available: true },
      { id: 'ag_ar', displayName: 'Architect', enabled: true, available: true },
      { id: 'ag_off', displayName: 'Claude Reviewer', enabled: true, available: false, unavailableLabel: '未登录' },
    ];
    const next = deriveNextSpeaker({
      members,
      messages: [
        {
          id: 1,
          channelId: 'ch_room_b6',
          senderType: 'agent',
          senderAgentId: 'ag_ar',
          content: '我先给出模块边界建议。',
          metadata: {},
          createdAt: '2026-12-19T00:00:00.000Z',
        },
      ],
    });
    assert.ok(next !== null);
    assert.equal(next.agentId, 'ag_mp');
    assert.notEqual(next.agentId, 'ag_ar');

    const dom = await createDomCtx();
    let pickOpen = false;
    let toggled = 0;
    let closed = 0;
    try {
      const renderSpine = (opts?: { loading?: boolean; membersList?: readonly RoomMemberLike[] }) =>
        createElement(RoomRoutingSpine, {
          lastRealRouting: {
            speakerId: 'ag_ar',
            reasonCode: 'lead_fallback',
            reason: 'Router unavailable or uncertain; falling back to group Lead.',
          },
          next,
          membersLoading: opts?.loading ?? false,
          members: opts?.membersList ?? members,
          pickedAgentId: null,
          pickOpen,
          onTogglePick: () => {
            toggled += 1;
            pickOpen = !pickOpen;
          },
          onPick: () => {},
          onCancelPick: () => {
            pickOpen = false;
          },
          onClosePick: () => {
            closed += 1;
            pickOpen = false;
          },
        });

      await dom.render(renderSpine());
      const routingEl = dom.container.querySelector('#room-routing')!;
      assert.ok(routingEl);
      assert.match(routingEl.textContent ?? '', /路由器不可用或不确定，回退给房间第一位成员/);
      assert.equal(routingEl.querySelector('.room-routing-sep'), null, '不得渲染末尾孤立 · 分隔符');

      // Raw English router rationale stays collapsed in <details> until expanded
      const details = routingEl.querySelector('details.room-routing__details') as HTMLDetailsElement | null;
      assert.ok(details);
      assert.equal(details.open, false);
      assert.match(details.textContent ?? '', /原话：Router unavailable or uncertain/);

      // Prediction badge + CJK-English spaced rationale
      assert.match(dom.container.querySelector('#room-next-prediction')?.textContent ?? '', /预测/);
      assert.match(dom.container.querySelector('#room-next-reason')?.textContent ?? '', /轮到 Main Planner 补充/);

      // #room-pick-open ARIA + open/Esc focus restoration
      const pickBtn = dom.container.querySelector('#room-pick-open') as HTMLButtonElement;
      assert.equal(pickBtn.disabled, false);
      assert.equal(pickBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(pickBtn.getAttribute('aria-controls'), 'room-pick-bar');

      await dom.click(pickBtn);
      assert.equal(toggled, 1);
      await dom.render(renderSpine());
      assert.equal((dom.container.querySelector('#room-pick-open') as HTMLButtonElement).getAttribute('aria-expanded'), 'true');
      const unavailBtn = dom.container.querySelector('#room-pick-bar button[data-pick-agent="ag_off"]') as HTMLButtonElement;
      assert.ok(unavailBtn);
      assert.equal(unavailBtn.disabled, true, '引擎不可用成员在点名栏中应禁用');
      assert.match(unavailBtn.textContent ?? '', /未登录/);

      await dom.key(dom.window.document, 'Escape');
      assert.equal(closed, 1);
      assert.equal(dom.window.document.activeElement?.id, 'room-pick-open', 'Esc 关闭后焦点应归还 #room-pick-open');

      // Disabled when loading or no available members
      await dom.render(renderSpine({ loading: true }));
      assert.equal((dom.container.querySelector('#room-pick-open') as HTMLButtonElement).disabled, true);
      await dom.render(
        renderSpine({
          loading: false,
          membersList: [{ id: 'ag_off', displayName: 'Claude Reviewer', enabled: true, available: false }],
        }),
      );
      assert.equal((dom.container.querySelector('#room-pick-open') as HTMLButtonElement).disabled, true);
    } finally {
      await dom.cleanup();
    }
  });

  it('M14-011 / M14-013 / M14-023: RoomMembersModal 区分空花名册与加载态、刷新保留未保存草稿、重置策略失败不吞错且可重试', async () => {
    resetStores();
    let strategyFail = true;
    const patchChannelCalls: unknown[] = [];

    const agentA = makeAgent('ag_a', 'Main Planner', 'codex', { canDelegate: true });
    const agentB = makeAgent('ag_b', 'Architect', 'codex');
    const agentC = makeAgent('ag_c', 'Security Reviewer', 'claude-code');

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b6',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/channels/ch_room_b6/members/ag_a') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as { roleInRoom: string | null };
          return makeJsonResponse(200, {
            member: {
              channelId: 'ch_room_b6',
              rosterAgentId: 'ag_a',
              roleInRoom: body.roleInRoom,
              addedAt: '2026-12-19T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/channels/ch_room_b6/members/ag_b') && init?.method === 'DELETE') {
          return makeJsonResponse(200, { removed: true });
        }
        if (url.endsWith('/api/channels/ch_room_b6') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
          patchChannelCalls.push(body);
          if (strategyFail) {
            return makeJsonResponse(500, { message: '策略接口暂时不可用' });
          }
          return makeJsonResponse(200, {
            channel: { ...groupChannel, ...body },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomCtx();
    try {
      // 1. M14-011: initialDataLoaded=true + empty roster must NOT get stuck on loading copy
      useAppStore.setState({ initialDataLoaded: true, rosterAgents: [] });
      useChatStore.setState({
        channelsByWorkspace: { ws_b6: [groupChannel] },
        channelMembers: { ch_room_b6: [] },
      });
      await dom.render(
        createElement(RoomMembersModal, {
          open: true,
          onClose: () => {},
          channelId: 'ch_room_b6',
          channelTitle: '架构讨论室',
        }),
      );
      assert.match(dom.container.textContent ?? '', /花名册里还没有智能体角色/);
      assert.equal((dom.container.textContent ?? '').includes('正在读取角色花名册'), false);

      // 2. M14-013: saving ag_a preserves unsaved draft for ag_b and candidate ag_c
      const membersList: ChannelMember[] = [
        { channelId: 'ch_room_b6', rosterAgentId: 'ag_a', roleInRoom: '规划', addedAt: '2026-12-19T00:00:00.000Z' },
        { channelId: 'ch_room_b6', rosterAgentId: 'ag_b', roleInRoom: '架构', addedAt: '2026-12-19T00:00:01.000Z' },
      ];
      await act(async () => {
        useAppStore.setState({ rosterAgents: [agentA, agentB, agentC] });
        useChatStore.setState({
          channelsByWorkspace: {
            ws_b6: [{ ...groupChannel, defaultResponderMode: 'member', defaultResponderMemberId: 'ag_b' }],
          },
          channelMembers: { ch_room_b6: membersList },
        });
        await flushMicrotasks();
      });

      const inputA = dom.container.querySelector('input[aria-label="Main Planner 群内分工"]') as HTMLInputElement;
      const inputB = dom.container.querySelector('input[aria-label="Architect 群内分工"]') as HTMLInputElement;
      const inputC = dom.container.querySelector('input[aria-label="为 Security Reviewer 设置初始分工"]') as HTMLInputElement;
      await dom.setInputValue(inputA, '总规划');
      await dom.setInputValue(inputB, '未保存架构草稿');
      await dom.setInputValue(inputC, '未保存新成员分工');

      const saveButtons = Array.from(dom.container.querySelectorAll('button')).filter(
        (b) => b.textContent?.trim() === '保存分工',
      );
      await dom.click(saveButtons[0]!);
      assert.equal(
        (dom.container.querySelector('input[aria-label="Architect 群内分工"]') as HTMLInputElement).value,
        '未保存架构草稿',
        '刷新 members 时不得覆盖其他成员未保存的分工草稿',
      );
      assert.equal(
        (dom.container.querySelector('input[aria-label="为 Security Reviewer 设置初始分工"]') as HTMLInputElement).value,
        '未保存新成员分工',
        '刷新 members 时不得清空待添加成员的初始分工草稿',
      );

      // 3. M14-023: removing defaultResponderMemberId when strategy reset fails surfaces alert + retry
      const removeBBtn = dom.container.querySelector('button[aria-label="移除成员 Architect"]')!;
      await dom.click(removeBBtn);
      assert.equal(patchChannelCalls.length, 1);
      const errAlert = dom.container.querySelector('[role="alert"].form-error');
      assert.ok(errAlert, '策略重置失败不得静默吞掉，必须展示告警');
      assert.match(errAlert.textContent ?? '', /重置默认回复策略失败/);
      const retryResetBtn = dom.container.querySelector('#btn-retry-reset-strategy') as HTMLButtonElement | null;
      assert.ok(retryResetBtn);

      strategyFail = false;
      await dom.click(retryResetBtn);
      assert.equal(patchChannelCalls.length, 2);
      assert.equal(dom.container.querySelector('#btn-retry-reset-strategy'), null);
      assert.equal(
        (useChatStore.getState().channelsByWorkspace['ws_b6']?.[0] as Extract<Channel, { type: 'group' }>)
          .defaultResponderMode,
        'auto',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('A14 setRoomMentionDraft + room-model: 含空格成员名通过 setRoomMentionDraft 保留前后草稿并支持切换/取消', async () => {
    resetStores();
    const mp = makeAgent('ag_mp', 'Main Planner', 'codex', { canDelegate: true });
    const ar = makeAgent('ag_ar', 'Architect', 'codex');
    const drivers: DriversModelsResponse = {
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
      ],
      readonlyIntegrations: [],
    };
    useAppStore.setState({ workspaces: [sampleWs], selectedWorkspaceId: sampleWs.id, rosterAgents: [mp, ar] });
    useChatStore.setState({ channelsByWorkspace: { ws_b6: [groupChannel] }, selectedChannelId: groupChannel.id });

    let draft = '请先确认一下 ';
    const dom = await createDomCtx();
    try {
      const renderComp = () =>
        createElement(UnifiedComposer, {
          channel: groupChannel,
          activeRole: mp,
          rosterAgents: [mp, ar],
          members: [
            { channelId: groupChannel.id, rosterAgentId: 'ag_mp', roleInRoom: null, addedAt: '2026-12-19T00:00:00.000Z' },
            { channelId: groupChannel.id, rosterAgentId: 'ag_ar', roleInRoom: null, addedAt: '2026-12-19T00:00:01.000Z' },
          ],
          skills: [],
          driversModels: drivers,
          draft,
          hasActiveRun: false,
          submitting: false,
          composerError: null,
          composerRef: { current: null },
          onChangeDraft: (v) => {
            draft = v;
          },
          onUpdateChannel: async () => {},
          onOpenSettings: () => {},
          onSendMessage: async () => ({ ok: true }),
          onQueue: async () => ({ ok: true }),
          onSteer: async () => ({ ok: true }),
          onAbort: async () => true,
        });

      await dom.render(renderComp());
      const token = formatRoomMentionToken('Main Planner');
      assert.equal(token, '@"Main Planner"');

      await act(async () => {
        useChatStore.getState().setRoomMentionDraft(groupChannel.id, token);
        await flushMicrotasks();
      });
      await dom.render(renderComp());
      assert.equal(draft, '@"Main Planner" 请先确认一下 ');
      assert.equal(
        derivePickedAgentFromDraft(draft, [
          { id: 'ag_mp', displayName: 'Main Planner', enabled: true },
          { id: 'ag_ar', displayName: 'Architect', enabled: true },
        ]),
        'ag_mp',
      );

      // Switching pick replaces ONLY the auto-inserted token, keeping surrounding draft intact
      const switched = replaceOrRemoveAutoMentionToken(draft, token, formatRoomMentionToken('Architect'));
      assert.equal(switched.nextDraft, '@Architect 请先确认一下 ');
      const cancelled = replaceOrRemoveAutoMentionToken(switched.nextDraft, '@Architect', null);
      assert.equal(cancelled.nextDraft, '请先确认一下 ');
    } finally {
      await dom.cleanup();
    }
  });

  it('RoomRequirementCard 在降级提炼时诚实显示原因，正常/无元信息时不渲染降级提示', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(RoomRequirementCard, {
          card: makeCard({
            agreedDecisions: [],
            excludedScope: [],
            extraction: {
              mode: 'fallback',
              adapterId: 'claude-code',
              reasonCode: 'timeout',
              error: '需求卡提取超过 5000ms 超时上限。',
              extractedAt: '2026-12-21T10:00:00.000Z',
            },
          }),
          variant: 'room',
        }),
      );
      const fallbackNote = dom.container.querySelector('#room-card-extraction-fallback');
      assert.ok(fallbackNote, 'fallback 模式应显示诚实降级说明');
      assert.match(fallbackNote.textContent ?? '', /提取超时/);

      await dom.render(
        createElement(RoomRequirementCard, {
          card: makeCard({
            agreedDecisions: ['采用 Zod 校验'],
            excludedScope: ['不改 UI 样式'],
            extraction: {
              mode: 'llm',
              adapterId: 'claude-code',
              extractedAt: '2026-12-21T10:00:00.000Z',
            },
          }),
          variant: 'room',
        }),
      );
      assert.equal(dom.container.querySelector('#room-card-extraction-fallback'), null);
    } finally {
      await dom.cleanup();
    }
  });

  it('CSS 纪律校验: room.css 保持 Grid 单轴布局、理由不截断、不使用 --sig-attend 且通过字号/圆角校验', () => {
    const roomCss = readFileSync(path.join(stylesDir, 'room.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.match(roomCss, /grid-template-columns\s*:/);
    assert.match(roomCss, /\.room-queue__actions\s*\{[\s\S]*flex-shrink\s*:\s*0/);
    assert.match(roomCss, /\.room-queue__why[\s\S]*white-space\s*:\s*normal/);
    assert.match(roomCss, /\.room-queue__why[\s\S]*overflow\s*:\s*visible/);
    assert.equal(/--sig-attend|--semantic-warn/.test(roomCss), false);
    assert.equal(/font-size:\s*(?:[0-9]|1[0-2])px/.test(roomCss), false);
  });
});
