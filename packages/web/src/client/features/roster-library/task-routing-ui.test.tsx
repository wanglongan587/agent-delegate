import { ModelTeamSetup } from './ModelTeamSetup.js';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  ActiveRoutingGroupResponse,
  DriversModelsResponse,
  PlannerChannel,
  RosterAgent,
  RoutingCompilationPreview,
  TaskRoutingGroupRevision,
  TaskRoutingReceipt,
  Workspace,
} from '@agent-delegate/contracts';
import { RoutingGroupEditor } from './RoutingGroupEditor.js';
import { reconcileDryRunReceiptWithDraftGroup } from './routing-group-helpers.js';
import { MemoryRulesView, TaskRoutingReceiptBar } from './index.js';
import { UnsavedChangesDialog } from '../../app/UnsavedChangesDialog.js';
import { UnifiedComposer } from '../composer/index.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from '../../shared/api/auth.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flush(ticks = 8): Promise<void> {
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
  addEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface DomCtx {
  readonly win: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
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
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));

  const vals: Record<(typeof keys)[number], unknown> = {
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
      value: vals[key],
      configurable: true,
      writable: true,
    });
  }

  const { createRoot } = await import('react-dom/client');
  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_routing');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    win,
    container,
    async render(el) {
      await act(async () => {
        root.render(el);
        await flush();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flush();
      });
    },
    async setInputValue(el, value) {
      const proto =
        el.tagName === 'TEXTAREA'
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (desc?.set !== undefined) desc.set.call(el, value);
        else el.value = value;
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flush();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flush(4);
      });
      container.remove();
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d === undefined) delete (globalThis as Record<string, unknown>)[key];
        else Object.defineProperty(globalThis, key, d);
      }
    },
  };
}

const now = '2026-12-24T00:00:00.000Z';

const sampleWs: Workspace = {
  id: 'ws_routing_ui',
  name: 'Routing Studio Repo',
  kind: 'git',
  repoPath: '/tmp/routing-repo',
  defaultBranch: 'main',
  currentBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/tmp/ws_routing_ui.md',
  linkedRepoDocPaths: [],
  createdAt: now,
  updatedAt: now,
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_mp',
    displayName: '主规划器',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: '跨模块拆解与统筹',
    permissionMode: 'workspace_write',
    executionTarget: 'headless_cli',
    adapterId: 'codex',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'xhigh',
    personaPrompt: 'Planner',
    skillIds: [],
    mcpRefs: [],
    memoPath: null,
    defaultTrustMode: 'sandbox_smart',
    defaultStance: 'neutral',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'ag_cr',
    displayName: '方案与代码审核员',
    avatar: null,
    monogram: 'CR',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: '方案设计、方案审核与代码审核',
    permissionMode: 'readonly_review',
    executionTarget: 'headless_cli',
    adapterId: 'codex',
    model: 'gpt-6.3-astra',
    reasoningEffort: 'ultra',
    personaPrompt: 'Reviewer',
    skillIds: [],
    mcpRefs: [],
    memoPath: null,
    defaultTrustMode: 'strict',
    defaultStance: 'neutral',
    isBuiltinPreset: false,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'ag_qk',
    displayName: '轻量快修助手',
    avatar: null,
    monogram: 'QK',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: '简单开发与轻量快修',
    permissionMode: 'workspace_write',
    executionTarget: 'headless_cli',
    adapterId: 'pi',
    model: 'magpie/blue/volcengine/deepseek-v4.1-flash',
    reasoningEffort: 'medium',
    personaPrompt: 'Quick',
    skillIds: [],
    mcpRefs: [],
    memoPath: null,
    defaultTrustMode: 'sandbox_smart',
    defaultStance: 'neutral',
    isBuiltinPreset: false,
    enabled: true,
    createdAt: now,
    updatedAt: now,
  },
];

const sampleDriversModels: DriversModelsResponse = {
  probedAt: now,
  cached: false,
  engines: [
    {
      adapterId: 'codex',
      displayName: 'OpenAI Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '1.0.0',
      authStatus: 'authenticated',
      credentialSource: 'codex_auth',
      models: ['gpt-6.3-astra'],
      defaultModel: 'gpt-6.3-astra',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'ultra'],
      defaultEffort: 'xhigh',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: now,
      error: null,
    },
    {
      adapterId: 'pi',
      displayName: 'Pi Coding Agent',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/pi',
      version: '1.0.0',
      authStatus: 'authenticated',
      credentialSource: 'pi_auth',
      models: ['magpie/blue/volcengine/deepseek-v4.1-flash'],
      defaultModel: 'magpie/blue/volcengine/deepseek-v4.1-flash',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: now,
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

const activeRoutingResp: ActiveRoutingGroupResponse = {
  inheritedFromGlobal: false,
  persisted: true,
  group: {
    id: 'rg_ui_1',
    workspaceId: sampleWs.id,
    name: '高低搭配智能路由组',
    note: '设计审核(GPT) · 简单任务(Pi)',
    mainPlannerRoleId: 'ag_mp',
    fallbackPlannerRoleIds: [],
    classifierConfig: { mode: 'auto_fast', model: null, confidenceThreshold: 0.45 },
    candidateRolePoolIds: ['ag_cr', 'ag_qk'],
    rules: [
      {
        id: 'rule_ui_review',
        enabled: true,
        priority: 10,
        name: '高难方案设计与代码审核',
        conditions: [
          { kind: 'difficulty', values: ['hard'] },
          { kind: 'category', values: ['solution_design', 'plan_review', 'code_review'] },
        ],
        targetRoleIds: ['ag_cr'],
        effortOverride: 'xhigh',
        executionMode: 'direct_specialist',
        verifyReviewerRoleId: null,
      },
      {
        id: 'rule_ui_simple',
        enabled: true,
        priority: 20,
        name: '简单任务与轻量快修',
        conditions: [
          { kind: 'difficulty', values: ['simple'] },
          { kind: 'category', values: ['quick_edit', 'docs_ops'] },
        ],
        targetRoleIds: ['ag_qk'],
        effortOverride: 'medium',
        executionMode: 'direct_specialist',
        verifyReviewerRoleId: null,
      },
    ],
    revision: 2,
    updatedAt: now,
  },
};

afterEach(() => {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
});

describe('M4 Task Routing Workbench, QuickRoleDrawer, Composer Auto-Routing & TaskRoutingReceiptBar', () => {
  it('previews two model groups without creating roles and saves only the confirmed sources', async () => {
    const original = useAppStore.getState();
    const created: RosterAgent[] = [];
    const saved: Parameters<typeof original.saveRoutingTeam>[0][] = [];
    useAppStore.setState({
      driversModels: {
        ...sampleDriversModels,
        engines: [
          {
            ...sampleDriversModels.engines[0]!,
            adapterId: 'claude-code',
            models: [
              'magpie/auto/deepseek-v4-flash',
              'MiniMax-M4',
              'claude-opus-4-1',
              ...Array.from({ length: 12 }, (_, i) => 'model-' + i),
            ],
          },
          ...sampleDriversModels.engines,
        ],
      },
      rosterAgents: [],
      createRosterAgent: async (input) => {
        const a = { ...sampleAgents[0]!, ...input, id: 'created_' + created.length } as RosterAgent;
        created.push(a);
        return a;
      },
      saveRoutingTeam: async (input) => {
        saved.push(input);
        return activeRoutingResp;
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(ModelTeamSetup, { workspaceId: sampleWs.id, group: null, onSaved: () => {} }),
      );
      const select = (name: string) =>
        dom.container.querySelector<HTMLSelectElement>(`select[aria-label="${name}"]`)!;
      assert.match(select('设计、诊断、复核首选').value, /codex/);
      assert.match(select('开发、测试、快修首选').value, /deepseek/);
      assert.equal(select('独立复核备选').value, '');
      await dom.setInputValue(
        dom.container.querySelector<HTMLInputElement>('input[type=search]')!,
        'Pi DeepSeek',
      );
      assert.equal(select('开发、测试、快修首选').options.length, 2);
      assert.match(select('设计、诊断、复核首选').value, /codex/);
      assert.equal(created.length, 0);
      await dom.click(dom.container.querySelector('button')!);
      await flush();
      assert.equal(saved.length, 1);
      assert.equal(saved[0]?.workspaceId, sampleWs.id);
      assert.equal(created.length, 0, '角色须由服务端在保存分工事务中创建');
      assert.deepEqual(saved[0]?.test, saved[0]?.execute);
      assert.equal(saved[0]?.review[0]?.adapterId, 'codex');
      assert.equal(saved[0]?.expectedRevision, 0);
      assert.equal(saved[0]?.classifyWithSubscription, false);
      const consent = dom.container.querySelector<HTMLInputElement>('input[type=checkbox]')!;
      assert.equal(consent.checked, false);
      await dom.click(consent);
      assert.equal(consent.checked, true);
      await dom.setInputValue(
        dom.container.querySelector<HTMLInputElement>('input[type=search]')!,
        '',
      );
      await selectField(dom, '开发、测试、快修首选', JSON.stringify(['codex', 'gpt-6.3-astra']));
      assert.equal(consent.checked, false);
      assert.equal(consent.disabled, true);
    } finally {
      await dom.cleanup();
      useAppStore.setState(original);
    }
  });

  it('keeps confirmed GLM channels visible and scopes provider refusals to the exact selection', async () => {
    const original = useAppStore.getState();
    const denied = 'bluezone/glm-5.3',
      working = 'magpie/auto/glm-5.4';
    const group = {
      ...activeRoutingResp.group,
      mainPlannerRoleId: 'planner',
      fallbackPlannerRoleIds: [],
      candidateRolePoolIds: ['executor'],
      classifierConfig: {
        ...activeRoutingResp.group.classifierConfig,
        sources: [
          { roleId: 'planner', adapterId: 'codex' as const, model: 'gpt-6.3-astra' },
          {
            roleId: 'executor',
            adapterId: 'pi' as const,
            model: sampleDriversModels.engines[1]!.models[0]!,
          },
          { roleId: 'tester', adapterId: 'opencode' as const, model: working },
        ],
      },
      rules: [{ ...activeRoutingResp.group.rules[0]!, id: 'team_test', targetRoleIds: ['tester'] }],
    };
    useAppStore.setState({
      driversModels: {
        ...sampleDriversModels,
        engines: [
          ...sampleDriversModels.engines,
          { ...sampleDriversModels.engines[1]!, adapterId: 'opencode', models: [denied, working] },
        ],
      },
      rosterAgents: [],
    });
    const r = { selectedAdapterId: 'opencode', selectedModel: denied } as TaskRoutingReceipt;
    useChatStore.setState({
      channelsByWorkspace: {
        [sampleWs.id]: [
          { id: 'demo', workspaceId: sampleWs.id, type: 'planner' } as PlannerChannel,
        ],
      },
      messagesByChannel: {
        demo: [
          {
            id: 123,
            channelId: 'demo',
            senderType: 'system',
            senderAgentId: null,
            createdAt: now,
            metadata: { routingReceipt: r },
            content: 'Forbidden: Consumer is forbidden.',
          },
        ],
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(ModelTeamSetup, { workspaceId: sampleWs.id, group, onSaved: () => {} }),
      );
      const select = dom.container.querySelector<HTMLSelectElement>(
        'select[aria-label="测试首选"]',
      )!;
      assert.equal(select.value, JSON.stringify(['opencode', working]));
      assert.match(
        dom.container.querySelector('[aria-label="单独调整的职责"]')?.textContent ?? '',
        /OpenCode.*glm-5.4/,
      );
      assert.match(select.textContent ?? '', /上次无权调用 · OpenCode · bluezone/);
      assert.doesNotMatch(select.textContent ?? '', /上次无权调用 · OpenCode · magpie/);
      assert.ok(dom.container.querySelector('button')?.disabled);
    } finally {
      await dom.cleanup();
      useAppStore.setState(original);
    }
  });

  it('supports NL smart edit preview/apply, dry-run highlight, revision history rollback, and 3-field QuickRoleDrawer creation', async () => {
    const createdPayloads: Array<Record<string, unknown>> = [];
    let appliedCount = 0;
    let rolledBackTo: number | null = null;

    const previewResp: RoutingCompilationPreview = {
      instruction: '前端页面开发交给 Antigravity，简单任务交给 Pi',
      proposedName: '高低搭配智能路由组',
      proposedNote: '前端(Antigravity) · 简单任务(Pi)',
      proposedMainPlannerRoleId: 'ag_mp',
      proposedCandidateRolePoolIds: ['ag_cr', 'ag_qk', 'draft_fe'],
      proposedRolesToCreate: [
        {
          tempKey: 'draft_fe',
          displayName: '前端页面开发',
          monogram: 'FE',
          specialtySummary: '页面布局与交互组件',
          adapterId: 'opencode',
          model: 'magpie/antigravity/gemini-2.5-pro',
          reasoningEffort: 'high',
          permissionMode: 'workspace_write',
          executionTarget: 'headless_cli',
          personaPrompt: 'FE',
          skillIds: [],
        },
      ],
      proposedRules: activeRoutingResp.group.rules,
      diffSummary: ['新增专职角色「前端页面开发 (FE)」', '更新派工规则 2 条'],
      compilerTier: 'heuristic',
    };

    const dryReceipt: TaskRoutingReceipt = {
      routingGroupId: 'rg_ui_1',
      tier: 'L1',
      matchedRuleId: 'rule_ui_simple',
      matchedRuleIndex: 2,
      matchedRuleName: '简单任务与轻量快修',
      executionMode: 'direct_specialist',
      selectedRoleId: 'ag_qk',
      selectedRoleName: '轻量快修助手',
      selectedRoleMonogram: 'QK',
      selectedAdapterId: 'pi',
      selectedModel: 'magpie/blue/volcengine/deepseek-v4.1-flash',
      selectedEffort: 'medium',
      readOnly: false,
      usedFallbackFromRoleId: null,
      usedFallbackReason: null,
      verifyReviewerRoleId: null,
      verifyReviewerRoleName: null,
      isVerificationTurn: false,
      difficulty: 'simple',
      category: 'docs_ops',
      isCrossDomainMultiStep: false,
      reason: '短范围文档单点调整 → 命中规则 #2',
      latencyMs: 3,
    };

    const revRecord: TaskRoutingGroupRevision = {
      id: 'rgrev_1',
      routingGroupId: 'rg_ui_1',
      revision: 1,
      source: 'manual',
      summary: '初版配置',
      snapshot: { ...activeRoutingResp.group, revision: 1 },
      createdAt: now,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_routing',
      fetchImpl: async (url, init) => {
        if (
          url.includes('/api/routing-groups/active') &&
          (!init?.method || init.method === 'GET')
        ) {
          return makeJsonResponse(200, activeRoutingResp);
        }
        if (url.includes('/api/routing-groups/compile-nl')) {
          return makeJsonResponse(200, previewResp);
        }
        if (url.includes('/api/routing-groups/apply-compiled')) {
          appliedCount += 1;
          return makeJsonResponse(200, {
            group: { ...activeRoutingResp.group, revision: 3 },
            createdRoles: [],
            revision: { ...revRecord, revision: 3 },
          });
        }
        if (url.includes('/api/routing-groups/dry-run')) {
          return makeJsonResponse(200, { receipt: dryReceipt });
        }
        if (url.includes('/revisions')) {
          return makeJsonResponse(200, { revisions: [revRecord] });
        }
        if (url.includes('/rollback')) {
          const body = JSON.parse(String(init?.body)) as { targetRevision: number };
          rolledBackTo = body.targetRevision;
          return makeJsonResponse(200, {
            group: { ...activeRoutingResp.group, revision: 4 },
            revision: { ...revRecord, revision: 4, source: 'rollback' },
          });
        }
        if (url.includes('/api/roster-agents') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          createdPayloads.push(body);
          return makeJsonResponse(201, {
            agent: {
              ...sampleAgents[2]!,
              id: 'ag_created_quick',
              displayName: String(body['displayName']),
              canDelegate: Boolean(body['canDelegate']),
              permissionMode: body['permissionMode'] ?? 'workspace_write',
            },
          });
        }
        return makeJsonResponse(404, { code: 'NOT_FOUND', message: url });
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [...sampleAgents],
      driversModels: sampleDriversModels,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RoutingGroupEditor, { workspaceId: sampleWs.id }));
      await flush(10);

      assert.match(dom.container.textContent ?? '', /动态派工路由组/);
      const rule1Input = dom.container.querySelector(
        '[data-rule-id="rule_ui_review"] input.routing-rule-name-input',
      ) as HTMLInputElement | null;
      const rule2Input = dom.container.querySelector(
        '[data-rule-id="rule_ui_simple"] input.routing-rule-name-input',
      ) as HTMLInputElement | null;
      assert.equal(rule1Input?.value, '高难方案设计与代码审核');
      assert.equal(rule2Input?.value, '简单任务与轻量快修');

      // 1. NL Smart Edit modal
      await dom.click(dom.container.querySelector('[data-act="routing-nl-open"]')!);
      const nlTextarea = dom.container.querySelector('#routing-nl-input') as HTMLTextAreaElement;
      assert.ok(nlTextarea);
      await dom.setInputValue(nlTextarea, '前端页面开发交给 Antigravity，简单任务交给 Pi');
      await dom.click(dom.container.querySelector('[data-act="routing-nl-compile"]')!);
      await flush(8);
      assert.ok(dom.container.querySelector('[data-testid="routing-nl-preview"]'));
      await dom.click(dom.container.querySelector('[data-act="routing-nl-apply"]')!);
      await flush(8);
      assert.equal(appliedCount, 1);

      // 2. Dry-Run modal highlights matched rule row and renders TaskRoutingReceiptBar
      await dom.click(dom.container.querySelector('[data-act="routing-dry-run-open"]')!);
      const dryInput = dom.container.querySelector('#routing-dry-run-input') as HTMLTextAreaElement;
      await dom.setInputValue(dryInput, '把 README 里的端口号示例改成 4310');
      await dom.click(dom.container.querySelector('[data-act="routing-dry-run-submit"]')!);
      await flush(8);
      assert.ok(dom.container.querySelector('[data-testid="task-routing-receipt"]'));
      const matchedRow = dom.container.querySelector('[data-rule-id="rule_ui_simple"]');
      assert.ok(matchedRow?.classList.contains('is-highlighted'));

      // Close Dry-Run modal
      const closeDryBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '关闭',
      );
      if (closeDryBtn) await dom.click(closeDryBtn);

      // 3. Revision History & Rollback modal
      await dom.click(dom.container.querySelector('[data-act="routing-history-open"]')!);
      await flush(8);
      const rbBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('回滚至此版本'),
      );
      assert.ok(rbBtn);
      await dom.click(rbBtn);
      await flush(8);
      assert.equal(rolledBackTo, 1);

      // 4. QuickRoleDrawer creates specialist role with canDelegate: false
      await dom.click(dom.container.querySelector('[data-act="routing-quick-add-role"]')!);
      await flush(8);
      const tplBtn = Array.from(
        dom.container.querySelectorAll('.quick-role-templates button'),
      ).find((b) => b.textContent?.includes('轻量快修助手'));
      assert.ok(tplBtn);
      await dom.click(tplBtn);
      const submitBtn = Array.from(dom.container.querySelectorAll('button[type="submit"]')).find(
        (b) => b.textContent?.includes('创建并加入角色池'),
      );
      assert.ok(submitBtn);
      await dom.click(submitBtn);
      await flush(8);
      assert.equal(createdPayloads.length, 1);
      assert.equal(createdPayloads[0]?.['canDelegate'], false);
      assert.equal(createdPayloads[0]?.['permissionMode'], 'workspace_write');
    } finally {
      await dom.cleanup();
    }
  });

  it('UnifiedComposer distinguishes Auto-Routing from Single-Agent lock without overwriting plannerAgentId and displays @mention handoff strip', async () => {
    const channelPatches: Array<Record<string, unknown>> = [];
    const plannerChannel: PlannerChannel = {
      id: 'ch_auto_ui',
      workspaceId: sampleWs.id,
      type: 'planner',
      title: 'Auto Routing Thread',
      plannerAgentId: 'ag_mp',
      activePlanId: null,
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionAdapterOverride: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      createdAt: now,
      updatedAt: now,
    };

    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [...sampleAgents],
      driversModels: sampleDriversModels,
      activeRoutingGroupByScope: { [sampleWs.id]: activeRoutingResp },
    });

    const dom = await createDomCtx();
    try {
      const composerRef = { current: null };
      const renderThread = (channel: PlannerChannel) =>
        dom.render(
          createElement(UnifiedComposer, {
            channel,
            activeRole: sampleAgents[0],
            rosterAgents: sampleAgents,
            members: [],
            skills: [],
            driversModels: sampleDriversModels,
            draft: '@方案与代码审核员 审查并发锁',
            hasActiveRun: false,
            queuedCount: 0,
            submitting: false,
            composerError: null,
            composerRef,
            onChangeDraft: () => {},
            onSendMessage: async () => ({ ok: true }),
            onQueue: async () => ({ ok: true }),
            onSteer: async () => ({ ok: true }),
            onAbort: async () => {},
            onUpdateChannel: async (patch) => {
              channelPatches.push(patch as Record<string, unknown>);
            },
            onOpenSettings: () => {},
          }),
        );
      await renderThread(plannerChannel);
      await flush(8);

      // Capsule shows Auto-Routing mode
      const capsule = dom.container.querySelector('button.composer-role-trigger');
      assert.ok(capsule);
      assert.match(capsule.textContent ?? '', /自动派工/);

      // Mention confirmation strip shows target role & read-only badge
      const mentionConfirm = dom.container.querySelector(
        '[data-testid="composer-mention-confirm"]',
      );
      assert.ok(mentionConfirm);
      assert.match(mentionConfirm.textContent ?? '', /方案与代码审核员/);
      assert.match(mentionConfirm.textContent ?? '', /只读/);

      // Selecting a specialist role in popover roles sub-view MUST only update defaultRoleId, NEVER overwrite plannerAgentId!
      await dom.click(capsule);
      const qkBtn = Array.from(dom.container.querySelectorAll('button.pop-item')).find((b) =>
        b.textContent?.includes('轻量快修助手'),
      );
      assert.ok(qkBtn);
      await dom.click(qkBtn);
      assert.equal(channelPatches.length, 0);
      await dom.click(dom.container.querySelector('[aria-label="固定角色"]')!);
      assert.equal(channelPatches.length, 1);
      assert.equal(channelPatches[0]?.['defaultRoleId'], 'ag_qk');
      assert.equal('plannerAgentId' in channelPatches[0]!, false);

      const pendingLead = {
        roleId: 'ag_mp',
        groupId: 'rg_ui_1',
        revision: 1,
        timing: 'after_step' as const,
        requestedAt: now,
      };
      await renderThread({ ...plannerChannel, pendingLead });
      await flush(8);
      const trigger = dom.container.querySelector('button.composer-role-trigger')!;
      assert.match(trigger.textContent ?? '', /等待交接/);
      await dom.click(trigger);
      const clickAction = async (label: string) => {
        const button = Array.from(dom.container.querySelectorAll('button')).find(
          (b) => b.textContent === label,
        );
        assert.ok(button, label);
        await dom.click(button);
        await flush(8);
      };
      await clickAction('立即接管');
      assert.equal(channelPatches.at(-1)?.['handoff'], 'now');
      if (!dom.container.textContent?.includes('取消交接')) await dom.click(trigger);
      await clickAction('取消交接');
      assert.equal(channelPatches.at(-1)?.['handoff'], 'cancel');
      await renderThread({ ...plannerChannel, recoveryHold: '文件版本已变化' });
      await flush(8);
      if (!dom.container.textContent?.includes('确认已核对现场')) await dom.click(trigger);
      await clickAction('确认已核对现场');
      assert.equal(channelPatches.at(-1)?.['acknowledgeRecovery'], true);

      // Verify TaskRoutingReceiptBar renders and expands details
      const verifyReceipt: TaskRoutingReceipt = {
        routingGroupId: 'rg_ui_1',
        tier: 'L1',
        matchedRuleId: 'rule_ui_review',
        matchedRuleIndex: 1,
        matchedRuleName: '高难方案设计与代码审核',
        executionMode: 'direct_specialist',
        selectedRoleId: 'ag_cr',
        selectedRoleName: '方案与代码审核员',
        selectedRoleMonogram: 'CR',
        selectedAdapterId: 'codex',
        selectedModel: 'gpt-6.3-astra',
        selectedEffort: 'ultra',
        readOnly: true,
        usedFallbackFromRoleId: null,
        usedFallbackReason: null,
        verifyReviewerRoleId: null,
        verifyReviewerRoleName: null,
        isVerificationTurn: true,
        difficulty: 'hard',
        category: 'code_review',
        isCrossDomainMultiStep: false,
        reason: '独立只读代码审核',
        latencyMs: 2,
      };
      await dom.render(createElement(TaskRoutingReceiptBar, { receipt: verifyReceipt }));
      const bar = dom.container.querySelector('.task-routing-receipt__bar')!;
      assert.match(bar.textContent ?? '', /独立代码审核/);
      assert.match(bar.textContent ?? '', /CR 方案与代码审核员/);
      await dom.click(bar);
      assert.match(dom.container.textContent ?? '', /独立只读代码审核/);
      await dom.render(
        createElement(TaskRoutingReceiptBar, {
          turnStatus: 'failed',
          receipt: {
            ...verifyReceipt,
            matchedRuleId: 'team_execute',
            reviewState: 'pending',
            selectedRoleName: '独立复核 · Codex · gpt-6.3-astra',
          },
        }),
      );
      const summary = dom.container.querySelector('.task-routing-receipt__bar')?.textContent ?? '';
      assert.match(summary, /复核未完成/);
      assert.doesNotMatch(summary, /等待/);
      assert.equal(summary.split('gpt-6.3-astra').length, 2);
      await dom.render(
        createElement(TaskRoutingReceiptBar, {
          receipt: {
            ...verifyReceipt,
            isVerificationTurn: false,
            matchedRuleId: 'team_execute',
            matchedRuleName: '开发与快修',
            selectedRoleName: '开发与快修 · Pi · glm',
            category: 'quick_edit',
            reason: '只读解释',
          },
        }),
      );
      assert.equal(
        dom.container.querySelector('.task-routing-receipt__pattern')?.textContent,
        '只读分析',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('merges same-kind condition chips (OR within chip), edits fallback planners, syncs global routing updates to inherited workspaces, and clears live receipt on agent message', async () => {
    let savedBody: Record<string, unknown> | null;
    const wsA: Workspace = { ...sampleWs, id: 'ws_a', name: 'Workspace A' };
    const wsB: Workspace = { ...sampleWs, id: 'ws_b', name: 'Workspace B' };

    const globalV1: ActiveRoutingGroupResponse = {
      inheritedFromGlobal: false,
      persisted: true,
      group: {
        ...activeRoutingResp.group,
        id: 'rg_global_default',
        workspaceId: null,
        name: '全局路由组 v1',
        revision: 1,
      },
    };
    const globalV2: ActiveRoutingGroupResponse = {
      inheritedFromGlobal: false,
      persisted: true,
      group: {
        ...globalV1.group,
        name: '全局路由组 v2',
        revision: 2,
      },
    };
    const wsBOwn: ActiveRoutingGroupResponse = {
      inheritedFromGlobal: false,
      persisted: true,
      group: {
        ...activeRoutingResp.group,
        id: 'rg_ws_b',
        workspaceId: wsB.id,
        name: '工作区 B 专属路由组',
        revision: 1,
      },
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_routing',
      fetchImpl: async (url, init) => {
        if (
          url.includes('/api/routing-groups/active') &&
          (!init?.method || init.method === 'GET')
        ) {
          if (url.includes('workspaceId=ws_b')) {
            return makeJsonResponse(200, wsBOwn);
          }
          if (url.includes('workspaceId=ws_a')) {
            return makeJsonResponse(200, { ...globalV1, inheritedFromGlobal: true });
          }
          return makeJsonResponse(200, globalV1);
        }
        if (url.includes('/api/routing-groups/active') && init?.method === 'PUT') {
          savedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse(200, globalV2);
        }
        return makeJsonResponse(404, {});
      },
    });
    setSharedApiClient(api);

    const mp2: RosterAgent = {
      ...sampleAgents[0]!,
      id: 'ag_mp_backup',
      displayName: '备选规划器',
      monogram: 'PB',
      adapterId: 'claude-code',
      model: 'claude-sonnet-4-5',
    };
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [wsA, wsB],
      selectedWorkspaceId: wsA.id,
      rosterAgents: [...sampleAgents, mp2],
      driversModels: sampleDriversModels,
      activeRoutingGroupByScope: {
        __global__: globalV1,
        [wsA.id]: { ...globalV1, inheritedFromGlobal: true },
      },
    });

    // 1. selectWorkspace auto-loads wsB's own routing group
    useAppStore.getState().selectWorkspace(wsB.id);
    await flush(10);
    assert.equal(
      useAppStore.getState().activeRoutingGroupByScope[wsB.id]?.group.name,
      '工作区 B 专属路由组',
    );

    // 2. Global routing group update propagates to inherited wsA, without clobbering wsB's override
    await useAppStore.getState().saveActiveRoutingGroup({
      workspaceId: null,
      name: '全局路由组 v2',
      note: '',
      mainPlannerRoleId: 'ag_mp',
      fallbackPlannerRoleIds: ['ag_mp_backup'],
      candidateRolePoolIds: ['ag_cr', 'ag_qk'],
      rules: globalV1.group.rules,
    });
    assert.equal(
      useAppStore.getState().activeRoutingGroupByScope[wsA.id]?.group.name,
      '全局路由组 v2',
    );
    assert.equal(
      useAppStore.getState().activeRoutingGroupByScope[wsB.id]?.group.name,
      '工作区 B 专属路由组',
    );

    // 3. WS routing.decided sets live receipt, and subsequent agent message.created clears it
    const receipt: TaskRoutingReceipt = {
      routingGroupId: 'rg_global_default',
      tier: 'L1',
      matchedRuleId: 'rule_ui_simple',
      matchedRuleIndex: 2,
      matchedRuleName: '简单任务与轻量快修',
      executionMode: 'direct_specialist',
      selectedRoleId: 'ag_qk',
      selectedRoleName: '轻量快修助手',
      selectedRoleMonogram: 'QK',
      selectedAdapterId: 'pi',
      selectedModel: 'magpie/blue/volcengine/deepseek-v4.1-flash',
      selectedEffort: 'medium',
      readOnly: false,
      usedFallbackFromRoleId: null,
      usedFallbackReason: null,
      verifyReviewerRoleId: null,
      verifyReviewerRoleName: null,
      isVerificationTurn: false,
      difficulty: 'simple',
      category: 'quick_edit',
      isCrossDomainMultiStep: false,
      reason: 'test',
      latencyMs: 1,
    };
    useAppStore.getState().handleDomainEvent({
      seq_id: 1,
      event_type: 'routing.decided',
      workspace_id: wsA.id,
      channel_id: 'ch_1',
      run_id: null,
      created_at: now,
      payload: { workspaceId: wsA.id, channelId: 'ch_1', messageId: 1, receipt },
    });
    assert.equal(
      useAppStore.getState().latestRoutingReceiptByChannelId['ch_1']?.selectedRoleId,
      'ag_qk',
    );
    useAppStore.getState().handleDomainEvent({
      seq_id: 2,
      event_type: 'message.created',
      workspace_id: wsA.id,
      channel_id: 'ch_1',
      run_id: null,
      created_at: now,
      payload: { message: { id: 2, channelId: 'ch_1', senderType: 'agent' } },
    });
    assert.equal(useAppStore.getState().latestRoutingReceiptByChannelId['ch_1'], undefined);

    // 4. RoutingGroupEditor merges a second category chip into existing category chip (no impossible AND duplicate!)
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RoutingGroupEditor, { workspaceId: null }));
      await flush(10);

      // Select fallback planner
      const fbSelect = dom.container.querySelector(
        '#routing-fallback-planner',
      ) as HTMLSelectElement;
      assert.ok(fbSelect);
      await act(async () => {
        fbSelect.value = 'ag_mp_backup';
        fbSelect.dispatchEvent(new dom.win.Event('change', { bubbles: true }) as unknown as Event);
        await flush();
      });

      // Click "+ 条件" on rule #2 (already has category: ['quick_edit', 'docs_ops']) and add category: 'frontend'
      const rule2 = dom.container.querySelector('[data-rule-id="rule_ui_simple"]')!;
      const addCondBtn = rule2.querySelector('button[aria-label="添加触发条件"]')!;
      await dom.click(addCondBtn);
      const confirmAddBtn = Array.from(
        rule2.querySelectorAll('.routing-condition-adder button'),
      ).find((b) => b.textContent?.includes('添加'))!;
      await dom.click(confirmAddBtn);

      // Save and inspect payload: rule #2 must have ONLY ONE category chip containing quick_edit, docs_ops, AND frontend
      savedBody = null;
      await dom.click(dom.container.querySelector('[data-act="routing-save"]')!);
      await flush(8);
      assert.ok(savedBody !== null);
      const savedRules = (
        savedBody as {
          rules: Array<{ id: string; conditions: Array<{ kind: string; values?: string[] }> }>;
        }
      ).rules;
      const savedRule2 = savedRules.find((r) => r.id === 'rule_ui_simple')!;
      const categoryChips = savedRule2.conditions.filter((c) => c.kind === 'category');
      assert.equal(
        categoryChips.length,
        1,
        'Adding another category must merge into existing category chip instead of creating contradictory AND chips',
      );
      assert.deepEqual(categoryChips[0]?.values, ['quick_edit', 'docs_ops', 'frontend']);
      assert.deepEqual((savedBody as { fallbackPlannerRoleIds: string[] }).fallbackPlannerRoleIds, [
        'ag_mp_backup',
      ]);
    } finally {
      await dom.cleanup();
    }
  });

  it('guards unsaved RoutingGroupEditor drafts across tab switches and navigation without clobbering MemoryRulesView dirty state', async () => {
    let memoRequests = 0;
    let persistedGroup = activeRoutingResp.group;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_routing',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/memo')) memoRequests++;
        if (
          url.includes('/api/routing-groups/active') &&
          (!init?.method || init.method === 'GET')
        ) {
          return makeJsonResponse(200, {
            inheritedFromGlobal: false,
            persisted: true,
            group: persistedGroup,
          });
        }
        if (url.includes('/api/routing-groups/active') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as {
            name: string;
            note: string;
            mainPlannerRoleId: string;
            fallbackPlannerRoleIds?: string[];
            candidateRolePoolIds: string[];
            rules: typeof persistedGroup.rules;
          };
          persistedGroup = {
            ...persistedGroup,
            name: body.name,
            note: body.note,
            mainPlannerRoleId: body.mainPlannerRoleId,
            fallbackPlannerRoleIds: body.fallbackPlannerRoleIds ?? [],
            candidateRolePoolIds: body.candidateRolePoolIds,
            rules: body.rules,
            revision: persistedGroup.revision + 1,
          };
          return makeJsonResponse(200, {
            inheritedFromGlobal: false,
            persisted: true,
            group: persistedGroup,
          });
        }
        if (url.includes('/api/routing-groups/dry-run')) {
          return makeJsonResponse(200, {
            receipt: {
              routingGroupId: persistedGroup.id,
              tier: 'L1',
              matchedRuleId: 'rule_ui_simple',
              matchedRuleIndex: 2,
              matchedRuleName: '简单任务与轻量快修',
              executionMode: 'direct_specialist',
              selectedRoleId: 'ag_qk',
              selectedRoleName: '轻量快修助手',
              selectedRoleMonogram: 'QK',
              selectedAdapterId: 'pi',
              selectedModel: 'magpie/blue/volcengine/deepseek-v4.1-flash',
              selectedEffort: 'medium',
              readOnly: false,
              usedFallbackFromRoleId: null,
              usedFallbackReason: null,
              verifyReviewerRoleId: null,
              verifyReviewerRoleName: null,
              isVerificationTurn: false,
              difficulty: 'simple',
              category: 'docs_ops',
              isCrossDomainMultiStep: false,
              reason: '短范围文档调整',
              latencyMs: 2,
            } satisfies TaskRoutingReceipt,
          });
        }
        if (url.includes(`/api/workspaces/${sampleWs.id}/memory`)) {
          return makeJsonResponse(200, {
            memory: {
              workspaceId: sampleWs.id,
              filePath: '/tmp/routing-repo/MEMORY.md',
              contentMarkdown: '# Persisted workspace memory\n',
              updatedAt: now,
            },
          });
        }
        if (url.includes('/memo')) {
          const agentId = url.split('/api/roster-agents/')[1]?.split('/memo')[0] ?? 'ag_mp';
          return makeJsonResponse(200, {
            memo: {
              agentId,
              filePath: `/tmp/memos/${agentId}.md`,
              contentMarkdown: '',
              updatedAt: now,
            },
          });
        }
        return makeJsonResponse(404, { code: 'NOT_FOUND', message: url });
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'assets',
      assetsInitialTab: 'routing',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [...sampleAgents],
      driversModels: sampleDriversModels,
      activeRoutingGroupByScope: { [sampleWs.id]: activeRoutingResp },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(MemoryRulesView),
          createElement(UnsavedChangesDialog),
        ),
      );
      await flush(10);

      assert.equal(memoRequests, 0, '委派入口不得加载角色备忘');
      assert.equal(dom.container.querySelector('#routing-group-name'), null, '高级编辑器按需打开');
      const findTab = (label: string): HTMLButtonElement => {
        const btn = Array.from(dom.container.querySelectorAll('button[role="tab"]')).find(
          (el) => el.textContent?.trim() === label,
        ) as HTMLButtonElement | undefined;
        assert.ok(btn, `Expected tab button "${label}"`);
        return btn;
      };

      assert.deepEqual(
        Array.from(dom.container.querySelectorAll('[role=tab]'), (el) => el.textContent),
        ['委派', '记忆'],
      );
      const advanced = async () =>
        dom.click(dom.container.querySelector('[data-act=advanced-routing]')!);
      await advanced();
      // 1. Editing RoutingGroupEditor sets unsavedDraftSource = 'assets'
      assert.equal(useAppStore.getState().unsavedDraftSource, null);
      const nameInput = dom.container.querySelector('#routing-group-name') as HTMLInputElement;
      assert.ok(nameInput);
      await dom.setInputValue(nameInput, '未保存的新路由组名');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      // 2. Switching from "委派路由组" to "记忆与备忘" triggers UnsavedChangesDialog; staying keeps draft
      await dom.click(findTab('记忆'));
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      assert.equal(useAppStore.getState().assetsInitialTab, 'routing');
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(dom.container.querySelector('#unsaved-changes-dialog'), null);
      assert.equal(useAppStore.getState().assetsInitialTab, 'routing');
      assert.equal(
        (dom.container.querySelector('#routing-group-name') as HTMLInputElement).value,
        '未保存的新路由组名',
      );
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      // 3. Navigating away via requestGuardedAction is also blocked while routing rules are dirty
      let navigatedAway = false;
      await act(async () => {
        useAppStore.getState().requestGuardedAction(() => {
          navigatedAway = true;
        });
        await flush();
      });
      assert.equal(navigatedAway, false);
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);

      // 4. Confirming discard when switching to "记忆与备忘" clears draft and unmounts cleanly (no zombie draft on return)
      await dom.click(findTab('记忆'));
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-discard')!);
      assert.equal(useAppStore.getState().assetsInitialTab, 'memory');
      assert.equal(useAppStore.getState().unsavedDraftSource, null);
      assert.equal(dom.container.querySelector('#routing-group-editor'), null);

      await dom.click(findTab('委派'));
      await advanced();
      await flush(8);
      assert.equal(
        (dom.container.querySelector('#routing-group-name') as HTMLInputElement).value,
        '高低搭配智能路由组',
      );
      assert.equal(useAppStore.getState().unsavedDraftSource, null);

      await dom.click(findTab('记忆'));
      assert.equal(memoRequests, 0);
      await dom.click(dom.container.querySelector('[data-act=manual-memory]')!);
      await flush(8);
      assert.equal(memoRequests, sampleAgents.length);
      const wsEditBtn = dom.container.querySelector(
        `button[data-edit-key="ws:${sampleWs.id}"]`,
      ) as HTMLButtonElement | null;
      assert.ok(wsEditBtn);
      await dom.click(wsEditBtn);
      const wsEditor = dom.container.querySelector(
        `#assets-editor-ws-${sampleWs.id}`,
      ) as HTMLTextAreaElement;
      assert.ok(wsEditor);
      await dom.setInputValue(wsEditor, '# Unsaved memory draft alongside routing\n');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      // 6. Switching "记忆与备忘" -> "委派路由组" while memory draft is dirty is also guarded and clears draft on discard
      await dom.click(findTab('委派'));
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-discard')!);
      assert.equal(useAppStore.getState().assetsInitialTab, 'routing');
      assert.equal(useAppStore.getState().unsavedDraftSource, null);

      await dom.click(findTab('记忆'));
      await dom.click(dom.container.querySelector('[data-act=manual-memory]')!);
      await flush(8);
      assert.equal(
        dom.container.querySelector(`#assets-editor-ws-${sampleWs.id}`),
        null,
        'Discarded memory draft must not resurrect when returning to memory tab',
      );
      assert.equal(useAppStore.getState().unsavedDraftSource, null);

      // 7. Reverting a routing edit back to the saved value clears dirty & unsavedDraftSource
      await dom.click(findTab('委派'));
      await advanced();
      await flush(8);
      const revertInput = dom.container.querySelector('#routing-group-name') as HTMLInputElement;
      await dom.setInputValue(revertInput, '临时改动后撤回');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');
      await dom.setInputValue(revertInput, persistedGroup.name);
      assert.equal(
        useAppStore.getState().unsavedDraftSource,
        null,
        'Reverting RoutingGroupEditor fields back to saved baseline must clear unsavedDraftSource',
      );
      await dom.click(findTab('记忆'));
      assert.equal(dom.container.querySelector('#unsaved-changes-dialog'), null);
      assert.equal(useAppStore.getState().assetsInitialTab, 'memory');

      // 8. Dry-Run receipt "微调规则" & openRoutingStudio() on assets+routing MUST NOT pop discard dialog or desync guard
      await dom.click(findTab('委派'));
      await advanced();
      await flush(8);
      await dom.setInputValue(
        dom.container.querySelector('#routing-group-name') as HTMLInputElement,
        '试算时未保存的名称',
      );
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      await dom.click(dom.container.querySelector('[data-act="routing-dry-run-open"]')!);
      await dom.setInputValue(
        dom.container.querySelector('#routing-dry-run-input') as HTMLTextAreaElement,
        '把 README 里的端口号改成 4310',
      );
      await dom.click(dom.container.querySelector('[data-act="routing-dry-run-submit"]')!);
      await flush(8);
      const receiptBar = dom.container.querySelector('.task-routing-receipt__bar');
      assert.ok(receiptBar);
      await dom.click(receiptBar);
      const editRulesBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('微调规则'),
      );
      assert.ok(editRulesBtn);
      await dom.click(editRulesBtn);
      await flush(6);
      assert.equal(
        dom.container.querySelector('#routing-dry-run-input'),
        null,
        'Clicking 微调规则 inside Dry-Run modal should close the Dry-Run modal',
      );
      assert.equal(
        dom.container.querySelector('#unsaved-changes-dialog'),
        null,
        'Dry-Run 微调规则 must not open a spurious UnsavedChangesDialog',
      );
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      await act(async () => {
        useAppStore.getState().openRoutingStudio();
        await flush();
      });
      assert.equal(dom.container.querySelector('#unsaved-changes-dialog'), null);
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      // 9. Non-unmounting guarded action (e.g. opening import modal then staying on assets) must NOT desync guard
      let nonUnmountingRan = false;
      await act(async () => {
        useAppStore.getState().requestGuardedAction(() => {
          nonUnmountingRan = true;
        });
        await flush();
      });
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-discard')!);
      await flush(6);
      assert.equal(nonUnmountingRan, true);
      assert.equal(
        useAppStore.getState().unsavedDraftSource,
        'assets',
        'Still-mounted dirty RoutingGroupEditor must re-sync unsavedDraftSource instead of silently losing guard',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('reconciles dry-run receipt with draft rule edits (verifyReviewer, executionMode, targetRoleIds, effort, order, name, and guards)', () => {
    const baseReceipt: TaskRoutingReceipt = {
      routingGroupId: 'rg_ui_1',
      tier: 'L1',
      matchedRuleId: 'rule_ui_simple',
      matchedRuleIndex: 2,
      matchedRuleName: '简单任务与轻量快修',
      executionMode: 'direct_specialist',
      selectedRoleId: 'ag_qk',
      selectedRoleName: '轻量快修助手',
      selectedRoleMonogram: 'QK',
      selectedAdapterId: 'pi',
      selectedModel: 'magpie/blue/volcengine/deepseek-v4.1-flash',
      selectedEffort: 'medium',
      readOnly: false,
      usedFallbackFromRoleId: null,
      usedFallbackReason: null,
      verifyReviewerRoleId: null,
      verifyReviewerRoleName: null,
      isVerificationTurn: false,
      difficulty: 'simple',
      category: 'docs_ops',
      isCrossDomainMultiStep: false,
      reason: '命中简单快修规则',
      latencyMs: 2,
    };

    const withReviewer = reconcileDryRunReceiptWithDraftGroup(
      baseReceipt,
      {
        ...activeRoutingResp.group,
        rules: activeRoutingResp.group.rules.map((r) =>
          r.id === 'rule_ui_simple'
            ? {
                ...r,
                name: '简单快修（含复核）',
                priority: 5,
                effortOverride: 'high',
                verifyReviewerRoleId: 'ag_cr',
              }
            : r,
        ),
      },
      sampleAgents,
      null,
      sampleDriversModels,
    );
    assert.equal(withReviewer?.matchedRuleIndex, 1);
    assert.equal(withReviewer?.matchedRuleName, '简单快修（含复核）');
    assert.equal(withReviewer?.selectedEffort, 'high');
    assert.equal(withReviewer?.verifyReviewerRoleId, 'ag_cr');
    assert.equal(withReviewer?.verifyReviewerRoleName, '方案与代码审核员');

    const clearedReviewer = reconcileDryRunReceiptWithDraftGroup(
      withReviewer,
      activeRoutingResp.group,
      sampleAgents,
      null,
      sampleDriversModels,
    );
    assert.equal(clearedReviewer?.verifyReviewerRoleId, null);
    assert.equal(clearedReviewer?.verifyReviewerRoleName, null);

    // Self-review guard
    const selfReview = reconcileDryRunReceiptWithDraftGroup(
      baseReceipt,
      {
        ...activeRoutingResp.group,
        rules: activeRoutingResp.group.rules.map((r) =>
          r.id === 'rule_ui_simple' ? { ...r, verifyReviewerRoleId: 'ag_qk' } : r,
        ),
      },
      sampleAgents,
      null,
      sampleDriversModels,
    );
    assert.equal(selfReview?.verifyReviewerRoleId, null);

    // Disabled reviewer guard
    const disabledAgents = sampleAgents.map((a) =>
      a.id === 'ag_cr' ? { ...a, enabled: false } : a,
    );
    const disabledReview = reconcileDryRunReceiptWithDraftGroup(
      baseReceipt,
      {
        ...activeRoutingResp.group,
        rules: activeRoutingResp.group.rules.map((r) =>
          r.id === 'rule_ui_simple' ? { ...r, verifyReviewerRoleId: 'ag_cr' } : r,
        ),
      },
      disabledAgents,
      null,
      sampleDriversModels,
    );
    assert.equal(disabledReview?.verifyReviewerRoleId, null);

    // Changing targetRoleIds to readonly_review suppresses post-verify
    const readonlyTarget = reconcileDryRunReceiptWithDraftGroup(
      baseReceipt,
      {
        ...activeRoutingResp.group,
        rules: activeRoutingResp.group.rules.map((r) =>
          r.id === 'rule_ui_simple'
            ? { ...r, targetRoleIds: ['ag_cr'], verifyReviewerRoleId: 'ag_cr' }
            : r,
        ),
      },
      sampleAgents,
      null,
      sampleDriversModels,
    );
    assert.equal(readonlyTarget?.selectedRoleId, 'ag_cr');
    assert.equal(readonlyTarget?.readOnly, true);
    assert.equal(readonlyTarget?.selectedModel, 'gpt-6.3-astra');
    assert.equal(readonlyTarget?.verifyReviewerRoleId, null);

    // Switching executionMode to planner_dag routes to main planner with post-verify
    const dagTarget = reconcileDryRunReceiptWithDraftGroup(
      baseReceipt,
      {
        ...activeRoutingResp.group,
        rules: activeRoutingResp.group.rules.map((r) =>
          r.id === 'rule_ui_simple'
            ? { ...r, executionMode: 'planner_dag', verifyReviewerRoleId: 'ag_cr' }
            : r,
        ),
      },
      sampleAgents,
      null,
      sampleDriversModels,
    );
    assert.equal(dagTarget?.executionMode, 'planner_dag');
    assert.equal(dagTarget?.selectedRoleId, 'ag_mp');
    assert.equal(dagTarget?.readOnly, true);
    assert.equal(dagTarget?.verifyReviewerRoleId, 'ag_cr');
  });

  it('shows added code review node immediately in embedded canvas, 查看拓扑 modal, dirty dry-run request, and after saving', async () => {
    let persistedGroup = structuredClone(activeRoutingResp.group);
    const dryRunBodies: Array<Record<string, unknown>> = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_routing',
      fetchImpl: async (url, init) => {
        if (
          url.includes('/api/routing-groups/active') &&
          (!init?.method || init.method === 'GET')
        ) {
          return makeJsonResponse(200, {
            inheritedFromGlobal: false,
            persisted: true,
            group: persistedGroup,
          });
        }
        if (url.includes('/api/routing-groups/active') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as {
            name: string;
            note: string;
            mainPlannerRoleId: string;
            fallbackPlannerRoleIds: string[];
            candidateRolePoolIds: string[];
            rules: typeof persistedGroup.rules;
          };
          persistedGroup = {
            ...persistedGroup,
            name: body.name,
            note: body.note,
            mainPlannerRoleId: body.mainPlannerRoleId,
            fallbackPlannerRoleIds: body.fallbackPlannerRoleIds,
            candidateRolePoolIds: body.candidateRolePoolIds,
            rules: body.rules,
            revision: persistedGroup.revision + 1,
          };
          return makeJsonResponse(200, {
            inheritedFromGlobal: false,
            persisted: true,
            group: persistedGroup,
          });
        }
        if (url.includes('/api/routing-groups/dry-run')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as {
            draftGroup?: { rules?: typeof persistedGroup.rules };
          };
          dryRunBodies.push(body as Record<string, unknown>);
          const srcRules = body.draftGroup?.rules ?? persistedGroup.rules;
          const simpleRule = srcRules.find((r) => r.id === 'rule_ui_simple');
          const reviewer = simpleRule?.verifyReviewerRoleId
            ? sampleAgents.find((a) => a.id === simpleRule.verifyReviewerRoleId)
            : undefined;
          const receipt: TaskRoutingReceipt = {
            routingGroupId: persistedGroup.id,
            tier: 'L1',
            matchedRuleId: 'rule_ui_simple',
            matchedRuleIndex: 2,
            matchedRuleName: simpleRule?.name ?? '简单任务与轻量快修',
            executionMode: 'direct_specialist',
            selectedRoleId: 'ag_qk',
            selectedRoleName: '轻量快修助手',
            selectedRoleMonogram: 'QK',
            selectedAdapterId: 'pi',
            selectedModel: 'magpie/blue/volcengine/deepseek-v4.1-flash',
            selectedEffort: 'medium',
            readOnly: false,
            usedFallbackFromRoleId: null,
            usedFallbackReason: null,
            verifyReviewerRoleId: reviewer?.id ?? null,
            verifyReviewerRoleName: reviewer?.displayName ?? null,
            isVerificationTurn: false,
            difficulty: 'simple',
            category: 'docs_ops',
            isCrossDomainMultiStep: false,
            reason: '短范围文档单点调整',
            latencyMs: 1,
          };
          return makeJsonResponse(200, { receipt });
        }
        return makeJsonResponse(404, { code: 'NOT_FOUND', message: url });
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [...sampleAgents],
      driversModels: sampleDriversModels,
      activeRoutingGroupByScope: {},
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RoutingGroupEditor, { workspaceId: sampleWs.id }));
      await flush(10);

      // 1. Click 简单快修 chip -> matches rule_ui_simple with no verify reviewer
      const simpleChip = Array.from(dom.container.querySelectorAll('.df-sample-chip')).find(
        (b) => b.textContent?.trim() === '简单快修',
      );
      assert.ok(simpleChip);
      await dom.click(simpleChip);
      await flush(10);

      const embeddedCanvas = dom.container.querySelector('[data-testid="delegation-flow-canvas"]')!;
      assert.equal(embeddedCanvas.querySelector('[data-node-id="cr"].is-review'), null);
      const receiptBar = dom.container.querySelector('[data-testid="task-routing-receipt"]')!;
      assert.match(receiptBar.textContent ?? '', /专职直派/);
      assert.equal(dryRunBodies.length, 1);
      assert.equal('draftGroup' in dryRunBodies[0]!, false);

      // 2. Attach Code Reviewer to rule_ui_simple WITHOUT saving or re-running dry-run
      const verifySelect = dom.container.querySelector(
        '[data-rule-id="rule_ui_simple"] select[aria-label="完工后独立代码审核"]',
      ) as HTMLSelectElement;
      assert.ok(verifySelect);
      await act(async () => {
        Object.getOwnPropertyDescriptor(globalThis.HTMLSelectElement.prototype, 'value')?.set?.call(
          verifySelect,
          'ag_cr',
        );
        verifySelect.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flush(8);
      });

      // 3. Embedded canvas and receipt bar immediately reflect the review node & edge
      const crNode = embeddedCanvas.querySelector('[data-node-id="cr"].is-review');
      assert.ok(crNode, 'Expected cr node with .is-review in embedded canvas');
      assert.equal(crNode.classList.contains('is-focus-hidden'), false);
      assert.match(crNode.textContent ?? '', /完工复核/);
      assert.ok(embeddedCanvas.querySelector('[data-edge-id="dr-cr"]'));
      assert.match(receiptBar.textContent ?? '', /直派 \+ 复核/);

      // 4. Clicking 查看拓扑 opens theater modal with review node, edge, and inspector entry
      await dom.click(dom.container.querySelector('[data-act="receipt-open-topology"]')!);
      await flush(10);
      const modal = globalThis.document.querySelector('.df-theater-modal');
      assert.ok(modal);
      const modalCr = modal.querySelector('[data-node-id="cr"].is-review');
      assert.ok(modalCr, 'Expected cr node with .is-review inside 查看拓扑 modal');
      assert.equal(modalCr.classList.contains('is-focus-hidden'), false);
      assert.match(modalCr.textContent ?? '', /方案与代码审核员/);
      assert.ok(modal.querySelector('[data-edge-id="dr-cr"]'));
      assert.match(modal.querySelector('.df-inspector')?.textContent ?? '', /完工复核/);

      // Close modal
      await act(async () => {
        globalThis.document.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        await flush(6);
      });
      assert.equal(globalThis.document.querySelector('.df-theater-modal'), null);

      // 5. Re-click 简单快修 while dirty -> sends draftGroup with updated verifyReviewerRoleId
      await dom.click(simpleChip);
      await flush(10);
      assert.equal(dryRunBodies.length, 2);
      const sentDraft = dryRunBodies[1]?.['draftGroup'] as
        { rules?: Array<{ id: string; verifyReviewerRoleId: string | null }> } | undefined;
      assert.ok(sentDraft !== undefined, 'Expected dirty dry-run request to include draftGroup');
      assert.equal(
        sentDraft.rules?.find((r) => r.id === 'rule_ui_simple')?.verifyReviewerRoleId,
        'ag_cr',
      );

      // 6. Save changes -> 查看拓扑 still displays cr review node
      await dom.click(dom.container.querySelector('[data-act="routing-save"]')!);
      await flush(10);
      assert.equal(
        persistedGroup.rules.find((r) => r.id === 'rule_ui_simple')?.verifyReviewerRoleId,
        'ag_cr',
      );
      await dom.click(dom.container.querySelector('[data-act="receipt-open-topology"]')!);
      await flush(10);
      const modalAfterSave = globalThis.document.querySelector('.df-theater-modal');
      assert.ok(modalAfterSave?.querySelector('[data-node-id="cr"].is-review'));
    } finally {
      await dom.cleanup();
    }
  });
});

async function selectField(dom: DomCtx, label: string, value: string) {
  const field = dom.container.querySelector<HTMLSelectElement>(
    'select[aria-label="' + label + '"]',
  );
  assert.ok(field, label);
  await act(async () => {
    field.value = value;
    field.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
    await flush();
  });
}

async function clickButton(dom: DomCtx, label: string) {
  const button = Array.from(dom.container.querySelectorAll('button')).find(
    (el) => el.textContent?.trim() === label,
  );
  assert.ok(button, label);
  assert.equal(button.disabled, false, label);
  await dom.click(button);
}

describe('委派与自动记忆', () => {
  it('只提交所选项目的一个场景，保留第三个备选和来源顺序，支持恢复跟随', async () => {
    const group = {
      ...activeRoutingResp.group,
      workspaceId: null,
      classifierConfig: {
        ...activeRoutingResp.group.classifierConfig,
        sources: [
          { roleId: 'one', adapterId: 'pi' as const, model: 'a' },
          { roleId: 'two', adapterId: 'pi' as const, model: 'b' },
          { roleId: 'three', adapterId: 'pi' as const, model: 'c' },
          { roleId: 'four', adapterId: 'pi' as const, model: 'd' },
        ],
      },
      rules: [
        {
          ...activeRoutingResp.group.rules[0]!,
          id: 'team_test',
          name: '执行测试',
          targetRoleIds: ['one', 'two', 'three', 'four'],
        },
      ],
    };
    const library = {
      groups: [group, { ...group, id: 'other', name: '节省额度' }],
      selectedId: null,
      defaultId: group.id,
      version: 3,
      overrides: [] as string[],
      affectedWorkspaceIds: [sampleWs.id],
    };
    const snapshot = () => ({ group, library, inheritedFromGlobal: true, persisted: true });
    const posted: unknown[] = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'test',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/selection')) {
            const input = JSON.parse(String(init?.body));
            posted.push(input);
            library.version++;
            library.overrides = input.sources ? ['team_test'] : [];
            return makeJsonResponse(200, snapshot());
          }
          if (url.endsWith('/roster-agents')) return makeJsonResponse(200, { agents: [] });
          return makeJsonResponse(200, snapshot());
        },
      }),
    );
    useAppStore.setState({
      activeView: 'assets',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      driversModels: {
        ...sampleDriversModels,
        engines: [{ ...sampleDriversModels.engines[1]!, models: ['a', 'b', 'c', 'd', 'e'] }],
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(MemoryRulesView));
      await flush();
      assert.equal(dom.container.querySelector('#routing-group-editor'), null);
      await dom.click(dom.container.querySelector('.scheme-rule')!);
      await selectField(dom, '执行测试首选', JSON.stringify(['pi', 'e']));
      await clickButton(dom, '仅为本项目保存');
      assert.deepEqual(posted[0], {
        action: 'override',
        workspaceId: sampleWs.id,
        expectedRevision: 2,
        expectedVersion: 3,
        ruleId: 'team_test',
        sources: ['e', 'b', 'c', 'd'].map((model) => ({ adapterId: 'pi', model })),
      });
      assert.match(dom.container.querySelector('.scheme-rule')?.textContent ?? '', /仅此项目/);
      await dom.click(dom.container.querySelector('.scheme-rule')!);
      await clickButton(dom, '恢复跟随方案');
      assert.deepEqual(posted[1], {
        action: 'override',
        workspaceId: sampleWs.id,
        expectedRevision: 2,
        expectedVersion: 4,
        ruleId: 'team_test',
        targetRoleIds: null,
      });
      await selectField(dom, '新任务方案', 'other');
      assert.deepEqual(posted[2], {
        action: 'select',
        workspaceId: sampleWs.id,
        expectedRevision: 2,
        expectedVersion: 5,
        groupId: 'other',
      });
    } finally {
      await dom.cleanup();
    }
  });
  it('纠正和撤销记忆时核对版本，更换整理来源时清空计费确认和付费许可', async () => {
    const source = {
      roleId: 'worker',
      adapterId: 'pi',
      connectionId: 'connection1',
      model: 'test',
      billing: 'unknown',
      authorized: false,
      available: true,
    };
    const settings = {
      version: 1,
      enabled: true,
      time: '03:00',
      timeZone: 'Asia/Shanghai',
      roleId: null,
      billing: 'unknown',
      allowPaid: false,
    };
    const entry = {
      id: 'rule1',
      version: 4,
      content: '先给结论',
      scope: 'global',
      source: '用户纠正',
      deleted: false,
      canUndo: false,
      updatedAt: now,
      conflict: '先解释原理',
    };
    const posted: unknown[] = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'test',
        fetchImpl: async (url, init) => {
          assert.ok(url.endsWith('/automatic-memory'));
          if (init?.method === 'POST') {
            const input = JSON.parse(String(init.body));
            posted.push(input);
            if (input.action === 'edit') {
              entry.scope = input.scope;
              entry.canUndo = true;
              entry.version++;
            }
            if (input.action === 'undo') {
              entry.scope = 'global';
              entry.canUndo = false;
              entry.version++;
            }
          }
          return makeJsonResponse(200, {
            entries: [entry],
            settings,
            sources: [source],
            lastRun: null,
            nextRunAt: null,
          });
        },
      }),
    );
    useAppStore.setState({
      activeView: 'assets',
      assetsInitialTab: 'memory',
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(MemoryRulesView));
      await flush();
      assert.match(dom.container.textContent ?? '', /与现有记忆冲突/);
      await clickButton(dom, '纠正');
      await selectField(dom, '适用范围', 'workspace');
      await clickButton(dom, '保存');
      assert.deepEqual(posted[0], {
        action: 'edit',
        id: 'rule1',
        scope: 'workspace',
        expectedVersion: 4,
        content: '先给结论',
      });
      await clickButton(dom, '撤销');
      assert.deepEqual(posted[1], { action: 'undo', id: 'rule1', expectedVersion: 5 });
      await clickButton(dom, '调整时间与模型');
      await selectField(dom, '整理模型', 'worker');
      await selectField(dom, '确认计费方式', 'metered');
      const permit = dom.container.querySelector<HTMLInputElement>('input[type=checkbox]')!;
      assert.equal(permit.checked, false);
      await dom.click(permit);
      await selectField(dom, '整理模型', '');
      await selectField(dom, '整理模型', 'worker');
      assert.equal(dom.container.querySelector('input[type=checkbox]'), null);
      await selectField(dom, '确认计费方式', 'subscription');
      await clickButton(dom, '保存');
      assert.deepEqual(posted[2], {
        action: 'settings',
        settings: { ...settings, roleId: 'worker', billing: 'subscription' },
        source,
      });
    } finally {
      await dom.cleanup();
    }
  });
  it('即使复核通过，测试没有证据时一行进度仍待验证，切换、纠正均绑定原任务版本', async () => {
    const data = {
      tasks: [
        {
          taskId: 1,
          title: '订单',
          groupId: 'daily',
          groupName: '日常开发',
          revision: 2,
          version: 1,
        },
        {
          taskId: 2,
          title: '导出',
          groupId: 'daily',
          groupName: '日常开发',
          revision: 2,
          version: 1,
        },
      ],
      corrections: [],
    };
    const posted: unknown[] = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'test',
        fetchImpl: async (url, init) => {
          assert.ok(url.endsWith('/channels/demo/tasks'));
          posted.push(JSON.parse(String(init?.body)));
          return makeJsonResponse(200, {
            ...data,
            tasks: data.tasks.map((t) => ({ ...t, version: t.version + posted.length })),
          });
        },
      }),
    );
    useChatStore.setState({
      channelTasks: { demo: data },
      messagesByChannel: {
        demo: [
          {
            id: 1,
            channelId: 'demo',
            senderType: 'user',
            senderAgentId: null,
            createdAt: now,
            content: '订单',
            metadata: {},
          },
        ],
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(TaskRoutingReceiptBar, {
          channelId: 'demo',
          turnStatus: 'completed',
          receipt: {
            taskMessageId: 1,
            selectedAdapterId: 'pi',
            selectedModel: 'eco',
            selectedRoleName: '执行',
            requiresTests: true,
            verification: 'unknown',
            reviewState: 'approved',
            handoffRunId: 'prior',
            evidenceIds: [1],
          } as TaskRoutingReceipt,
        }),
      );
      const bar = dom.container.querySelector('.task-routing-receipt__bar')!;
      assert.match(bar.textContent ?? '', /订单.*测试尚未确认.*切换备选/);
      assert.doesNotMatch(bar.textContent ?? '', /通过/);
      await dom.click(bar);
      assert.match(dom.container.textContent ?? '', /接续运行 · prior/);
      await clickButton(dom, '本任务也切换');
      await selectField(dom, '纠正目标', '2');
      await clickButton(dom, '纠正归属');
      assert.deepEqual(posted, [
        { action: 'switch', taskId: 1, expectedVersion: 1 },
        { action: 'correct', taskId: 1, messageId: 1, targetTaskId: 2, expectedVersion: 2 },
      ]);
    } finally {
      await dom.cleanup();
    }
  });
});
