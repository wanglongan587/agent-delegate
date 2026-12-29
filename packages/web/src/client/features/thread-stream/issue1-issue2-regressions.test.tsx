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
import { act, createElement } from 'react';
import { CenterStream } from '../../app/CenterStream.js';
import { pruneFinishedRunFromModel } from '../../app/inbox/inbox-storage-and-derivation.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { presentExecutionFailure } from '../../shared/lib/engine-availability.js';
import { setSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from './model.js';

const NOW = '2026-12-27T05:00:00.000Z';

const WS: Workspace = {
  id: 'ws_reg',
  name: 'agent-delegate',
  repoPath: 'D:/project/agent-delegate',
  kind: 'git',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_reg.md',
  linkedRepoDocPaths: [],
  createdAt: NOW,
  updatedAt: NOW,
};

const AGENTS: readonly RosterAgent[] = [
  {
    id: 'ag_mp',
    displayName: 'MP 主规划器',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: '统筹规划',
    permissionMode: 'readonly_review',
    executionTarget: 'headless_cli',
    adapterId: 'codex',
    model: 'gpt-5.6-sol',
    reasoningEffort: 'xhigh',
    personaPrompt: 'planner',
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
      executablePath: '/bin/codex',
      version: '0.1.0',
      authStatus: 'authenticated',
      credentialSource: 'cli_login',
      supportsManualModel: true,
      probedAt: NOW,
      models: ['gpt-5.6-sol', 'gpt-6.3-astra'],
      modelVariants: {},
      defaultModel: 'gpt-5.6-sol',
      defaultEffort: 'xhigh',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      configSources: [],
      quota: null,
      error: null,
    },
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/bin/claude',
      version: '1.0.0',
      authStatus: 'authenticated',
      credentialSource: 'cli_login',
      supportsManualModel: true,
      probedAt: NOW,
      models: ['claude-sonnet-4-6'],
      modelVariants: {},
      defaultModel: 'claude-sonnet-4-6',
      defaultEffort: 'high',
      supportedEfforts: ['low', 'medium', 'high'],
      configSources: [],
      quota: null,
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

const GROUP: TaskRoutingGroup = {
  id: 'rg_reg',
  workspaceId: null,
  name: '高低搭配智能路由组',
  note: '',
  revision: 1,
  classifierConfig: { mode: 'auto_fast', model: null, confidenceThreshold: 0.6 },
  mainPlannerRoleId: 'ag_mp',
  fallbackPlannerRoleIds: [],
  candidateRolePoolIds: ['ag_mp'],
  rules: [
    {
      id: 'rule_1',
      enabled: true,
      priority: 10,
      name: '默认规则',
      conditions: [],
      targetRoleIds: ['ag_mp'],
      effortOverride: null,
      executionMode: 'direct_specialist',
      verifyReviewerRoleId: null,
    },
  ],
  updatedAt: NOW,
};

const AUTO_CHANNEL: Channel = {
  id: 'ch_auto_1',
  workspaceId: WS.id,
  type: 'planner',
  title: '自动路由修复对话',
  pinned: false,
  plannerAgentId: 'ag_mp',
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

const SAMPLE_RECEIPT: TaskRoutingReceipt = {
  routingGroupId: GROUP.id,
  tier: 'L1',
  matchedRuleId: 'rule_1',
  matchedRuleIndex: 1,
  matchedRuleName: '默认规则',
  executionMode: 'direct_specialist',
  selectedRoleId: 'ag_mp',
  selectedRoleName: 'MP 主规划器',
  selectedRoleMonogram: 'MP',
  selectedAdapterId: 'codex',
  selectedModel: 'gpt-6.3-astra',
  selectedEffort: 'xhigh',
  manualOverride: true,
  readOnly: false,
  usedFallbackFromRoleId: null,
  usedFallbackReason: null,
  verifyReviewerRoleId: null,
  verifyReviewerRoleName: null,
  isVerificationTurn: false,
  difficulty: 'medium',
  category: 'backend',
  isCrossDomainMultiStep: false,
  reason: '命中默认规则；已按本轮手选覆盖为 Codex (gpt-6.3-astra)',
  latencyMs: 5,
};

async function createDom() {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'location',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>(
    keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
  );
  const stubRo = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const vals: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    ResizeObserver: stubRo,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });
  }
  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);
  const tick = async () => {
    await new Promise((r) => setTimeout(r, 0));
  };
  return {
    container,
    async render(el: ReturnType<typeof createElement>) {
      await act(async () => {
        root.render(el);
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
        if (d) Object.defineProperty(globalThis, k, d);
        else Reflect.deleteProperty(globalThis, k);
      }
    },
  };
}

let dom: Awaited<ReturnType<typeof createDom>> | null = null;
afterEach(async () => {
  if (dom) {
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
    composerErrorByChannelId: {},
    composerNoticeByChannelId: {},
    messagesByChannel: {},
  });
});

describe('Issue 1 & Issue 2 regressions: zero empty composer banner, immediate dispatch feedback, workspace_guard diagnostics, failed receipt & A4 manual override', () => {
  it('Issue 2: omits .ui-composer-shell__banner when no banners exist and mounts it when an error appears', async () => {
    dom = await createDom();
    await act(async () => {
      useAppStore.setState({
        workspaces: [WS],
        selectedWorkspaceId: WS.id,
        rosterAgents: [...AGENTS],
        driversModels: DRIVERS,
        activeRoutingGroupByScope: {
          __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
        },
        latestRoutingReceiptByChannelId: {},
      });
      useChatStore.setState({
        channelsByWorkspace: { [WS.id]: [AUTO_CHANNEL] },
        selectedChannelId: AUTO_CHANNEL.id,
        messagesByChannel: { [AUTO_CHANNEL.id]: [] },
        liveStreamsByRunId: {},
        activeRunIdsByChannel: {},
        composerErrorByChannelId: {},
        composerNoticeByChannelId: {},
      });
    });

    await dom.render(createElement(CenterStream));
    assert.equal(
      dom.container.querySelector('.ui-composer-shell__banner'),
      null,
      'Idle healthy composer must NOT render an empty .ui-composer-shell__banner bar',
    );

    await act(async () => {
      useChatStore.setState({
        composerErrorByChannelId: { [AUTO_CHANNEL.id]: '发送失败：网络波动' },
      });
    });
    assert.ok(
      dom.container.querySelector('.ui-composer-shell__banner'),
      'Composer banner container MUST mount when an actual error banner is present',
    );
  });

  it('Issue 1: classifies workspace_guard failures honestly, seeds live stream on run.starting, renders pending dispatch card, and preserves receipt on failed system message without misleading engine switch CTA', async () => {
    const diag = presentExecutionFailure(
      'Allow-paths verification failed: git_metadata_protected (.git/FETCH_HEAD)',
      'codex',
      'out_of_scope',
    );
    assert.equal(diag.category, 'workspace_guard');
    assert.match(diag.title, /工作区保护拦截/);
    assert.match(diag.guidance, /Git 保护路径/);

    dom = await createDom();
    const userMsg: Message = {
      id: 1,
      channelId: AUTO_CHANNEL.id,
      senderType: 'user',
      senderAgentId: null,
      content: '分析架构并回答',
      metadata: {},
      createdAt: NOW,
    };
    const failedSysMsg: Message = {
      id: 2,
      channelId: AUTO_CHANNEL.id,
      senderType: 'system',
      senderAgentId: null,
      content: 'Allow-paths verification failed: out-of-scope paths: .git/FETCH_HEAD',
      metadata: {
        adapterId: 'codex',
        failureReason: 'error',
        routingReceipt: SAMPLE_RECEIPT,
      },
      createdAt: NOW,
    };

    await act(async () => {
      useAppStore.setState({
        workspaces: [WS],
        selectedWorkspaceId: WS.id,
        rosterAgents: [...AGENTS],
        driversModels: DRIVERS,
        activeRoutingGroupByScope: {
          __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
        },
        latestRoutingReceiptByChannelId: { [AUTO_CHANNEL.id]: SAMPLE_RECEIPT },
      });
      useChatStore.setState({
        channelsByWorkspace: { [WS.id]: [AUTO_CHANNEL] },
        selectedChannelId: AUTO_CHANNEL.id,
        messagesByChannel: { [AUTO_CHANNEL.id]: [userMsg, failedSysMsg] },
        liveStreamsByRunId: {},
        activeRunIdsByChannel: {},
      });
    });

    await dom.render(createElement(CenterStream));

    // Immediate live dispatch pending card appears before agent.turn_started!
    const pendingCard = dom.container.querySelector('[data-testid="live-dispatch-pending-card"]');
    assert.ok(pendingCard, 'Pending dispatch card must render immediately upon routing.decided');
    assert.ok(pendingCard!.textContent?.includes('正在启动引擎并准备上下文'));

    // Persisted system failure message preserves TaskRoutingReceiptBar & suppresses misleading engine-switch CTA
    const receipts = dom.container.querySelectorAll('[data-testid="task-routing-receipt"]');
    assert.ok(
      receipts.length >= 2,
      'Both persisted failed turn and live pending card must show topology receipt',
    );
    assert.equal(
      Array.from(dom.container.querySelectorAll('button')).some((b) =>
        b.textContent?.includes('使用 Claude Code 重试'),
      ),
      false,
      'workspace_guard failure must NOT show misleading "使用 Claude Code 重试" engine switch CTA',
    );
    assert.ok(
      Array.from(dom.container.querySelectorAll('button')).some(
        (b) => b.textContent?.trim() === '重试',
      ),
      'Plain Retry button must remain available',
    );

    // run.starting immediately seeds a live running stream before agent.turn_started
    const runStartingEv: EventEnvelope = {
      seq_id: 10,
      event_type: 'run.starting',
      workspace_id: WS.id,
      channel_id: AUTO_CHANNEL.id,
      run_id: 'run_fast_start',
      created_at: NOW,
      payload: { runId: 'run_fast_start', sessionId: 'sess_1', adapterId: 'codex' },
    };
    await act(async () => {
      useChatStore.getState().handleDomainEvent(runStartingEv);
    });
    assert.equal(useChatStore.getState().liveStreamsByRunId['run_fast_start']?.status, 'running');
    assert.ok(
      useChatStore.getState().activeRunIdsByChannel[AUTO_CHANNEL.id]?.includes('run_fast_start'),
    );
  });

  it('applies a role and cross-engine model for one turn, then resumes the pinned overrides', async () => {
    const postedBodies: Array<Record<string, unknown>> = [];
    const patchedBodies: Array<Record<string, unknown>> = [];
    const overriddenChannel: Channel = {
      ...AUTO_CHANNEL,
      sessionAdapterOverride: 'codex',
      sessionModelOverride: 'gpt-6.3-astra',
      sessionEffortOverride: 'xhigh',
    };

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_a4',
        fetchImpl: async (url, init) => {
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (url.endsWith('/messages')) {
            postedBodies.push(body);
            return new Response(
              JSON.stringify({
                message: {
                  id: 100 + postedBodies.length,
                  channelId: AUTO_CHANNEL.id,
                  senderType: 'user',
                  senderAgentId: null,
                  content: String(body['content'] ?? ''),
                  metadata: {},
                  createdAt: NOW,
                },
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } },
            );
          }
          if (init?.method === 'PATCH' && url.includes(`/api/channels/${AUTO_CHANNEL.id}`)) {
            patchedBodies.push(body);
            return new Response(JSON.stringify({ channel: { ...overriddenChannel, ...body } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response('{}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }),
    );

    dom = await createDom();
    await act(async () => {
      useAppStore.setState({
        workspaces: [WS],
        selectedWorkspaceId: WS.id,
        rosterAgents: [...AGENTS],
        driversModels: DRIVERS,
        activeRoutingGroupByScope: {
          __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
        },
        latestRoutingReceiptByChannelId: {},
      });
      useChatStore.setState({
        channelsByWorkspace: { [WS.id]: [overriddenChannel] },
        selectedChannelId: overriddenChannel.id,
        messagesByChannel: { [overriddenChannel.id]: [] },
        liveStreamsByRunId: {},
        activeRunIdsByChannel: {},
        draftByChannelId: { [overriddenChannel.id]: '用我手选的模型检查代码' },
      });
    });

    await dom.render(createElement(CenterStream));
    assert.ok(
      dom.container.textContent?.includes('Codex · gpt-6.3-astra'),
      'Composer pill must explicitly display manual engine/model override in auto-routing mode',
    );

    const sendBtn = Array.from(dom.container.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '发送',
    )!;
    const click = async (selector: string) => {
      const button = globalThis.document.querySelector<HTMLButtonElement>(selector);
      assert.ok(button, selector);
      await act(async () => button.click());
    };
    await click('.composer-role-trigger');
    await click('[data-role-id="ag_mp"]');
    await click('.composer-role-trigger');
    await click('[data-picker-target="models"]');
    await click('[data-model-id="claude-sonnet-4-6"]');
    await act(async () => sendBtn.click());
    assert.deepEqual(postedBodies[0]!['mentionedAgentIds'], ['ag_mp']);
    assert.equal(postedBodies[0]!['adapterOverride'], 'claude-code');
    assert.equal(postedBodies[0]!['modelOverride'], 'claude-sonnet-4-6');
    assert.equal(postedBodies[0]!['effortOverride'], undefined);
    assert.equal(dom.container.querySelector('.composer-turn-tag'), null);

    await act(async () => {
      useChatStore.setState({ draftByChannelId: { [overriddenChannel.id]: '继续检查' } });
    });
    await act(async () => sendBtn.click());
    assert.equal(postedBodies.length, 2);
    assert.equal(postedBodies[1]!['mentionedAgentIds'], undefined);
    assert.equal(postedBodies[1]!['adapterOverride'], 'codex');
    assert.equal(postedBodies[1]!['modelOverride'], 'gpt-6.3-astra');
    assert.equal(postedBodies[1]!['effortOverride'], 'xhigh');
    assert.equal(patchedBodies.length, 0, 'A pinned channel model survives a successful send');
  });

  it('A4 + Issue 1 lifecycle: picking a model in auto-routing binds sessionAdapterOverride, run.completed prunes inbox running state immediately, and run.aborted clears live pending receipt', async () => {
    const patches: Array<Record<string, unknown>> = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_a4_model',
        fetchImpl: async (url, init) => {
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          if (init?.method === 'PATCH' && url.includes(`/api/channels/${AUTO_CHANNEL.id}`)) {
            patches.push(body);
            return new Response(JSON.stringify({ channel: { ...AUTO_CHANNEL, ...body } }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          return new Response('{}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      }),
    );

    dom = await createDom();
    await act(async () => {
      useAppStore.setState({
        workspaces: [WS],
        selectedWorkspaceId: WS.id,
        rosterAgents: [...AGENTS],
        driversModels: DRIVERS,
        activeRoutingGroupByScope: {
          __global__: { persisted: true, inheritedFromGlobal: false, group: GROUP },
        },
        latestRoutingReceiptByChannelId: {},
      });
      useChatStore.setState({
        channelsByWorkspace: { [WS.id]: [AUTO_CHANNEL] },
        selectedChannelId: AUTO_CHANNEL.id,
        messagesByChannel: { [AUTO_CHANNEL.id]: [] },
        liveStreamsByRunId: {},
        activeRunIdsByChannel: {},
      });
    });

    await dom.render(createElement(CenterStream));
    const triggerBtn =
      dom.container.querySelector<HTMLButtonElement>('[data-testid="composer-role-chip"]') ??
      Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('自动派工'),
      )!;
    assert.ok(triggerBtn, 'Composer auto-routing trigger button must exist');
    await act(async () => {
      triggerBtn.dispatchEvent(
        new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 10));
    });

    await act(async () => {
      globalThis.document
        .querySelector<HTMLButtonElement>('[data-picker-target="models"]')!
        .click();
    });
    const astraBtn = globalThis.document.querySelector<HTMLButtonElement>(
      '[data-model-id="gpt-6.3-astra"]',
    )!;
    assert.ok(astraBtn, 'Model picker must list gpt-6.3-astra');
    await act(async () => {
      astraBtn.dispatchEvent(
        new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(patches.length, 0);
    await act(async () => {
      globalThis.document.querySelector<HTMLButtonElement>('[aria-label="固定模型"]')!.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(patches.length, 1);
    assert.equal(
      patches[0]!['sessionAdapterOverride'],
      'codex',
      'Selecting a model in auto-routing must also bind sessionAdapterOverride so another engine never receives an incompatible model ID',
    );
    assert.equal(patches[0]!['sessionModelOverride'], 'gpt-6.3-astra');

    // Inbox running state prunes immediately when a run finishes (eliminating 1.2s header "进行中" lag)
    const pruned = pruneFinishedRunFromModel(
      {
        cards: [],
        blocking: [],
        later: [],
        running: [
          {
            id: 'run:run_done_1',
            runId: 'run_done_1',
            channelId: AUTO_CHANNEL.id,
            planId: null,
            subtaskId: null,
            agentLabel: 'QK',
            threadTitle: AUTO_CHANNEL.title,
            verb: '执行中',
            startedAt: NOW,
            elapsedMs: 1000,
            stalled: false,
            idleMinutes: 0,
          },
        ],
        presenceByChannelId: { [AUTO_CHANNEL.id]: 'run' },
        attentionCount: 0,
      },
      'run_done_1',
    );
    assert.equal(pruned.running.length, 0);
    assert.equal(pruned.presenceByChannelId[AUTO_CHANNEL.id], undefined);

    // run.aborted clears latestRoutingReceiptByChannelId so pending dispatch card never gets stuck
    await act(async () => {
      useAppStore.setState({
        latestRoutingReceiptByChannelId: { [AUTO_CHANNEL.id]: SAMPLE_RECEIPT },
      });
      useAppStore.getState().handleDomainEvent({
        seq_id: 99,
        event_type: 'run.aborted',
        workspace_id: WS.id,
        channel_id: AUTO_CHANNEL.id,
        run_id: 'run_aborted_1',
        created_at: NOW,
        payload: { runId: 'run_aborted_1', channelId: AUTO_CHANNEL.id },
      });
    });
    assert.equal(
      useAppStore.getState().latestRoutingReceiptByChannelId[AUTO_CHANNEL.id],
      undefined,
    );
  });
});
