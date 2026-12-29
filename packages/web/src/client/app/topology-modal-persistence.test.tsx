import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  DriversModelsResponse,
  EventEnvelope,
  Message,
  RosterAgent,
  TaskRoutingGroup,
  TaskRoutingReceipt,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, useState } from 'react';
import { ApiClient } from '../shared/api/api-client.js';
import { setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { Modal } from '../shared/ui/index.js';
import { TaskRoutingReceiptBar } from '../features/roster-library/index.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { AppTopologyModal } from './AppTopologyModal.js';
import { AppTopologySidebar } from './AppTopologySidebar.js';
import { CenterStream } from './CenterStream.js';

const NOW = '2026-12-29T14:00:00.000Z';
const DONE_AT = '2026-12-29T14:00:12.000Z';

const WS: Workspace = {
  id: 'ws_topo_modal',
  name: 'Topology Modal Repo',
  repoPath: 'D:/project/topology-modal',
  kind: 'git',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_topo_modal.md',
  linkedRepoDocPaths: [],
  createdAt: NOW,
  updatedAt: NOW,
};

const CHANNEL: Channel = {
  id: 'ch_topo_modal',
  workspaceId: WS.id,
  type: 'planner',
  title: '拓扑弹窗持久化测试',
  pinned: false,
  plannerAgentId: 'ag_fe',
  activePlanId: null,
  defaultRoleId: null,
  sessionAdapterOverride: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  isolationMode: 'local',
  autoApprovePlans: false,
  createdAt: NOW,
  updatedAt: NOW,
};

const AGENTS: readonly RosterAgent[] = [
  {
    id: 'ag_fe',
    displayName: '前端执行师',
    avatar: null,
    monogram: 'FE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: '前端页面实现',
    permissionMode: 'workspace_write',
    executionTarget: 'headless_cli',
    adapterId: 'codex',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    personaPrompt: 'frontend executor',
    skillIds: [],
    mcpRefs: [],
    memoPath: null,
    defaultTrustMode: 'sandbox_smart',
    defaultStance: 'neutral',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  },
  {
    id: 'ag_cr',
    displayName: '代码审核员',
    avatar: null,
    monogram: 'CR',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: '只读复核代码',
    permissionMode: 'readonly_review',
    executionTarget: 'headless_cli',
    adapterId: 'codex',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'high',
    personaPrompt: 'reviewer',
    skillIds: [],
    mcpRefs: [],
    memoPath: null,
    defaultTrustMode: 'sandbox_smart',
    defaultStance: 'neutral',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: NOW,
    updatedAt: NOW,
  },
];

const DRIVERS: DriversModelsResponse = {
  probedAt: NOW,
  cached: true,
  engines: [
    {
      adapterId: 'codex',
      displayName: 'Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '1.0.0',
      authStatus: 'authenticated',
      credentialSource: 'cli_login',
      supportsManualModel: true,
      probedAt: NOW,
      models: ['gpt-6.3-astra'],
      modelVariants: {},
      defaultModel: 'gpt-6.3-astra',
      defaultEffort: 'high',
      supportedEfforts: ['medium', 'high'],
      configSources: [],
      quota: null,
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

const GROUP: TaskRoutingGroup = {
  id: 'rg_topo_modal',
  workspaceId: null,
  name: '默认委派路由组',
  note: '',
  revision: 1,
  classifierConfig: { mode: 'auto_fast', model: null, confidenceThreshold: 0.6 },
  mainPlannerRoleId: 'ag_fe',
  fallbackPlannerRoleIds: [],
  candidateRolePoolIds: ['ag_fe', 'ag_cr'],
  rules: [
    {
      id: 'rule_fe',
      enabled: true,
      priority: 10,
      name: '前端改动',
      conditions: [{ kind: 'category', values: ['frontend'] }],
      targetRoleIds: ['ag_fe'],
      effortOverride: null,
      executionMode: 'direct_specialist',
      verifyReviewerRoleId: 'ag_cr',
    },
  ],
  updatedAt: NOW,
};

const RECEIPT_HIST: TaskRoutingReceipt = {
  routingGroupId: GROUP.id,
  tier: 'L1',
  matchedRuleId: 'rule_fe',
  matchedRuleIndex: 1,
  matchedRuleName: '历史前端改动',
  executionMode: 'direct_specialist',
  selectedRoleId: 'ag_fe',
  selectedRoleName: '前端执行师',
  selectedRoleMonogram: 'FE',
  selectedAdapterId: 'codex',
  selectedModel: 'gpt-6.3-astra',
  selectedEffort: 'high',
  readOnly: false,
  usedFallbackFromRoleId: null,
  usedFallbackReason: null,
  verifyReviewerRoleId: null,
  verifyReviewerRoleName: null,
  isVerificationTurn: false,
  difficulty: 'medium',
  category: 'frontend',
  isCrossDomainMultiStep: false,
  reason: '匹配历史前端规则',
  latencyMs: 3,
};

const RECEIPT_LIVE: TaskRoutingReceipt = {
  ...RECEIPT_HIST,
  matchedRuleName: '实时前端任务',
  reason: '匹配实时前端规则',
};

const RECEIPT_VERIFY: TaskRoutingReceipt = {
  ...RECEIPT_HIST,
  matchedRuleName: '独立复核任务',
  selectedRoleId: 'ag_cr',
  selectedRoleName: '代码审核员',
  selectedRoleMonogram: 'CR',
  readOnly: true,
  isVerificationTurn: true,
  category: 'code_review',
  reason: '独立只读复核',
};

const HIST_USER: Message = {
  id: 1,
  channelId: CHANNEL.id,
  senderType: 'user',
  senderAgentId: null,
  content: '先修一下按钮样式',
  metadata: {},
  createdAt: NOW,
};

const HIST_AGENT: Message = {
  id: 2,
  channelId: CHANNEL.id,
  senderType: 'agent',
  senderAgentId: 'ag_fe',
  content: '已修复按钮样式',
  metadata: { runId: 'run_hist', adapterId: 'codex', routingReceipt: RECEIPT_HIST },
  createdAt: NOW,
};

const CUR_USER: Message = {
  id: 3,
  channelId: CHANNEL.id,
  senderType: 'user',
  senderAgentId: null,
  content: '把拓扑弹窗上提到稳定层级',
  metadata: {},
  createdAt: NOW,
};

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly OPEN = 1;
  readyState = 0;
  addEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface DomCtx {
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  pressEscape(): Promise<void>;
  cleanup(): Promise<void>;
}

async function mountDom(): Promise<DomCtx> {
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
    'SVGElement',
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
    'fetch',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));

  const vals: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
    localStorage: win.localStorage,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    SVGElement: win.SVGElement,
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
    fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
  };
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });
  }

  setSharedApiClient(
    new ApiClient({ baseUrl: 'http://127.0.0.1:4123', getToken: () => 'tok_test' }),
  );
  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);
  const tick = () => new Promise<void>((r) => setTimeout(r, 0));

  return {
    container,
    async render(el) {
      await act(async () => {
        root.render(el);
        await tick();
        await tick();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await tick();
        await tick();
      });
    },
    async pressEscape() {
      await act(async () => {
        globalThis.document.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await tick();
        await tick();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await tick();
      });
      container.remove();
      await win.happyDOM.close();
      for (const k of keys) {
        const d = prev.get(k);
        if (d === undefined) delete (globalThis as Record<string, unknown>)[k];
        else Object.defineProperty(globalThis, k, d);
      }
    },
  };
}

function dispatchDomainEvent(ev: EventEnvelope): void {
  useAppStore.getState().handleDomainEvent(ev);
  useChatStore.getState().handleDomainEvent(ev);
}

function seedBaseChannel(): void {
  useAppStore.setState({
    workspaces: [WS],
    selectedWorkspaceId: WS.id,
    rosterAgents: [...AGENTS],
    driversModels: DRIVERS,
    activeRoutingGroupByScope: {
      __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
    },
    latestRoutingReceiptByChannelId: {},
    topologySidebarOpen: false,
    pinnedTopologySelection: null,
    topologyModalState: null,
  });
  useChatStore.setState({
    channelsByWorkspace: { [WS.id]: [CHANNEL] },
    selectedChannelId: CHANNEL.id,
    messagesByChannel: { [CHANNEL.id]: [HIST_USER, HIST_AGENT, CUR_USER] },
    liveStreamsByRunId: {},
    activeRunIdsByChannel: {},
  });
}

let dom: DomCtx | null = null;
afterEach(async () => {
  if (dom !== null) {
    await dom.cleanup();
    dom = null;
  }
  useAppStore.setState({
    latestRoutingReceiptByChannelId: {},
    topologySidebarOpen: false,
    pinnedTopologySelection: null,
    topologyModalState: null,
  });
  useChatStore.setState({
    liveStreamsByRunId: {},
    activeRunIdsByChannel: {},
    messagesByChannel: {},
    channelsByWorkspace: {},
    selectedChannelId: null,
  });
});

describe('Conversation topology modal persistence across stream settlement', () => {
  it('keeps the modal open on the same DOM node, preserves overview toggle, transitions running -> completed, ignores follow-up verification turns, and pins the persisted messageId', async () => {
    dom = await mountDom();
    await act(async () => {
      seedBaseChannel();
    });

    await dom.render(
      createElement(
        'div',
        null,
        createElement(CenterStream),
        createElement(AppTopologySidebar),
        createElement(AppTopologyModal),
      ),
    );

    await act(async () => {
      dispatchDomainEvent({
        seq_id: 1,
        event_type: 'routing.decided',
        workspace_id: WS.id,
        channel_id: CHANNEL.id,
        run_id: null,
        created_at: NOW,
        payload: {
          workspaceId: WS.id,
          channelId: CHANNEL.id,
          messageId: CUR_USER.id,
          receipt: RECEIPT_LIVE,
        },
      });
      dispatchDomainEvent({
        seq_id: 2,
        event_type: 'run.starting',
        workspace_id: WS.id,
        channel_id: CHANNEL.id,
        run_id: 'run_live_1',
        created_at: NOW,
        payload: { runId: 'run_live_1', sessionId: 'sess_1', adapterId: 'codex' },
      });
    });

    const liveArticle = dom.container.querySelector('[aria-label="实时输出流 run_live_1"]');
    assert.ok(liveArticle, 'Live stream article should be mounted');
    const liveOpenBtn = liveArticle.querySelector<HTMLButtonElement>(
      '[data-act="receipt-open-topology"]',
    )!;
    liveOpenBtn.focus();
    await dom.click(liveOpenBtn);

    const modal = globalThis.document.querySelector<HTMLElement>('.df-theater-modal');
    assert.ok(modal, 'Topology modal should open from the live stream card');
    assert.ok(modal.textContent?.includes('实时前端任务'));
    assert.ok(
      modal.querySelector('[data-lane="roles"] .df-node.is-active'),
      'Running turn should highlight active role node',
    );
    assert.ok(
      modal.querySelector('[data-node-id="diff"]')?.classList.contains('is-pending'),
      'Running turn should keep delivery node pending',
    );

    const overviewTab = Array.from(modal.querySelectorAll<HTMLButtonElement>('button')).find(
      (btn) => btn.textContent?.trim() === '完整路由图',
    )!;
    assert.ok(overviewTab, 'Overview toggle tab should exist in modal header');
    await dom.click(overviewTab);
    assert.equal(overviewTab.getAttribute('aria-selected'), 'true');

    const persistedAgent: Message = {
      id: 4,
      channelId: CHANNEL.id,
      senderType: 'agent',
      senderAgentId: 'ag_fe',
      content: '已上提拓扑弹窗状态',
      metadata: {
        runId: 'run_live_1',
        adapterId: 'codex',
        routingReceipt: RECEIPT_LIVE,
      },
      createdAt: DONE_AT,
    };

    await act(async () => {
      dispatchDomainEvent({
        seq_id: 3,
        event_type: 'message.created',
        workspace_id: WS.id,
        channel_id: CHANNEL.id,
        run_id: 'run_live_1',
        created_at: DONE_AT,
        payload: { message: persistedAgent },
      });
    });

    assert.equal(dom.container.querySelector('[aria-label="实时输出流 run_live_1"]'), null);
    assert.ok(
      globalThis.document.querySelector('.df-theater-modal') === modal,
      'Modal must remain open on the exact same DOM node after stream settles',
    );
    assert.equal(
      overviewTab.getAttribute('aria-selected'),
      'true',
      'User canvasMode toggle must not snap back when receipt reference updates on settlement',
    );
    assert.ok(
      modal.querySelector('[data-lane="roles"] .df-node.is-add'),
      'Settled completed turn should transition role node to completed tone',
    );
    assert.ok(
      modal.querySelector('[data-node-id="diff"]')?.classList.contains('is-add'),
      'Settled completed turn should transition delivery node to completed tone',
    );

    // Follow-up verification turn starts; open modal stays locked on the settled turn #4.
    await act(async () => {
      dispatchDomainEvent({
        seq_id: 4,
        event_type: 'routing.decided',
        workspace_id: WS.id,
        channel_id: CHANNEL.id,
        run_id: null,
        created_at: DONE_AT,
        payload: {
          workspaceId: WS.id,
          channelId: CHANNEL.id,
          messageId: persistedAgent.id,
          receipt: RECEIPT_VERIFY,
        },
      });
    });
    assert.ok(modal.textContent?.includes('实时前端任务'));
    assert.ok(!modal.textContent?.includes('独立复核任务'));

    await dom.click(modal.querySelector<HTMLButtonElement>('[data-act="df-modal-pin-sidebar"]')!);
    assert.equal(globalThis.document.querySelector('.df-theater-modal'), null);
    assert.equal(useAppStore.getState().pinnedTopologySelection?.messageId, persistedAgent.id);
    assert.equal(useAppStore.getState().pinnedTopologySelection?.turnStatus, 'completed');
    assert.ok(dom.container.querySelector('[data-testid="delegation-live-sidebar"]'));
  });

  it('survives receipt-cleared sync gap from pending dispatch card and transitions to failed when a system failure message persists without runId', async () => {
    dom = await mountDom();
    await act(async () => {
      seedBaseChannel();
    });

    await dom.render(
      createElement(
        'div',
        null,
        createElement(CenterStream),
        createElement(AppTopologySidebar),
        createElement(AppTopologyModal),
      ),
    );

    await act(async () => {
      dispatchDomainEvent({
        seq_id: 1,
        event_type: 'routing.decided',
        workspace_id: WS.id,
        channel_id: CHANNEL.id,
        run_id: null,
        created_at: NOW,
        payload: {
          workspaceId: WS.id,
          channelId: CHANNEL.id,
          messageId: CUR_USER.id,
          receipt: RECEIPT_LIVE,
        },
      });
    });

    const pendingCard = dom.container.querySelector('[data-testid="live-dispatch-pending-card"]');
    assert.ok(pendingCard, 'Pending dispatch card should render before run.starting');
    await dom.click(
      pendingCard.querySelector<HTMLButtonElement>('[data-act="receipt-open-topology"]')!,
    );

    const modal = globalThis.document.querySelector<HTMLElement>('.df-theater-modal');
    assert.ok(modal, 'Modal should open from pending dispatch card');
    assert.ok(modal.querySelector('[data-lane="roles"] .df-node.is-active'));

    // Simulate intermediate gap where app store clears live receipt before chat store inserts message.
    await act(async () => {
      useAppStore.getState().clearChannelRoutingReceipt(CHANNEL.id);
    });
    assert.ok(
      globalThis.document.querySelector('.df-theater-modal') === modal,
      'Modal must stay open during intermediate receipt-clear gap',
    );
    assert.ok(
      modal.textContent?.includes('实时前端任务'),
      'Modal must not jump back to historical message during intermediate gap',
    );
    assert.ok(modal.querySelector('[data-lane="roles"] .df-node.is-active'));

    const failedSysMsg: Message = {
      id: 4,
      channelId: CHANNEL.id,
      senderType: 'system',
      senderAgentId: null,
      content: '[system] 前端执行师 (codex) failed: Failed to prepare direct channel worktree',
      metadata: {
        adapterId: 'codex',
        routingReceipt: RECEIPT_LIVE,
      },
      createdAt: DONE_AT,
    };
    await act(async () => {
      useChatStore.getState().handleDomainEvent({
        seq_id: 2,
        event_type: 'message.created',
        workspace_id: WS.id,
        channel_id: CHANNEL.id,
        run_id: null,
        created_at: DONE_AT,
        payload: { message: failedSysMsg },
      });
    });

    assert.ok(
      globalThis.document.querySelector('.df-theater-modal') === modal,
      'Modal must remain open on same DOM node when system failure persists',
    );
    assert.ok(
      modal.querySelector('[data-lane="roles"] .df-node.is-del'),
      'Failed turn should transition role node to error tone',
    );
    assert.ok(
      modal.querySelector('[data-node-id="diff"]')?.classList.contains('is-blocked'),
      'Failed turn should transition delivery node to blocked tone',
    );

    // Trigger button was unmounted; Esc must still close and restore focus to a connected control (not body).
    await dom.pressEscape();
    assert.equal(globalThis.document.querySelector('.df-theater-modal'), null);
    assert.ok(
      globalThis.document.activeElement !== null &&
        globalThis.document.activeElement !== globalThis.document.body &&
        globalThis.document.activeElement.isConnected,
      'Esc after unmounted live trigger must restore focus to a connected fallback element',
    );
  });

  it('keeps historical message topology Esc focus return and respects LIFO overlay stack', async () => {
    dom = await mountDom();
    await act(async () => {
      seedBaseChannel();
    });

    function OverlayHarness() {
      const [upperOpen, setUpperOpen] = useState(false);
      return createElement(
        'div',
        null,
        createElement(CenterStream),
        createElement(AppTopologyModal),
        createElement(
          'button',
          {
            type: 'button',
            'data-act': 'open-upper-modal',
            onClick: () => setUpperOpen(true),
          },
          '打开上层弹窗',
        ),
        createElement(Modal, {
          open: upperOpen,
          onClose: () => setUpperOpen(false),
          title: '上层临时弹窗',
        }),
      );
    }

    await dom.render(createElement(OverlayHarness));
    const histBtn = dom.container.querySelector<HTMLButtonElement>(
      '[data-act="receipt-open-topology"]',
    )!;
    assert.ok(histBtn);
    histBtn.focus();
    await dom.click(histBtn);

    const topoModal = globalThis.document.querySelector<HTMLElement>('.df-theater-modal');
    assert.ok(topoModal);
    assert.ok(topoModal.textContent?.includes('历史前端改动'));

    await dom.click(
      dom.container.querySelector<HTMLButtonElement>('[data-act="open-upper-modal"]')!,
    );
    assert.equal(globalThis.document.querySelectorAll('.modal-dialog').length, 2);

    await dom.pressEscape();
    assert.equal(
      globalThis.document.querySelectorAll('.modal-dialog').length,
      1,
      'First Esc must only dismiss topmost overlay (LIFO)',
    );
    assert.ok(globalThis.document.querySelector('.df-theater-modal') === topoModal);

    await dom.pressEscape();
    assert.equal(globalThis.document.querySelector('.df-theater-modal'), null);
    assert.ok(
      globalThis.document.activeElement === histBtn,
      'Second Esc must restore focus to the historical trigger button',
    );
  });

  it('opens dry-run receipts in studio mode with the supplied group through AppTopologyModal', async () => {
    dom = await mountDom();
    await act(async () => {
      seedBaseChannel();
    });

    await dom.render(
      createElement(
        'div',
        null,
        createElement(TaskRoutingReceiptBar, {
          receipt: RECEIPT_LIVE,
          group: GROUP,
          turnStatus: 'dryrun',
          hidePinAction: true,
        }),
        createElement(AppTopologyModal),
      ),
    );

    await dom.click(
      dom.container.querySelector<HTMLButtonElement>('[data-act="receipt-open-topology"]')!,
    );
    const modal = globalThis.document.querySelector<HTMLElement>('.df-theater-modal');
    assert.ok(modal, 'Dry-run receipt should open the hoisted modal');
    assert.ok(modal.textContent?.includes('委派路由拓扑预览'));
    assert.equal(modal.querySelector('[data-act="df-modal-pin-sidebar"]'), null);
    assert.equal(
      modal.querySelector('[data-testid="delegation-flow-panel"]')?.getAttribute('data-flow-mode'),
      'studio',
    );
    await dom.pressEscape();
    assert.equal(globalThis.document.querySelector('.df-theater-modal'), null);
  });
});
