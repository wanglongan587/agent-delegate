import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  ContextDeliveryReceipt,
  DriversModelsResponse,
  EventEnvelope,
  RosterAgent,
  ScenarioProfile,
  Skill,
  Workspace,
} from '@agent-delegate/shared';
import { ApiClient } from '../../lib/api-client.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../../stores/app-store.js';
import { useAssetScenarioStore } from '../../stores/asset-scenario-store.js';
import { useChatStore } from '../../stores/chat-store.js';
import { usePlanStore } from '../../stores/plan-store.js';
import { UnifiedComposer } from './UnifiedComposer.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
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
  cleanup(): Promise<void>;
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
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
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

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
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const descriptor = prev.get(key);
        if (descriptor !== undefined) {
          Object.defineProperty(globalThis, key, descriptor);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function resetAllStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useAssetScenarioStore.getState().reset();
}

const sampleWorkspace: Workspace = {
  id: 'ws_rec',
  name: 'Receipt Repo',
  kind: 'git',
  repoPath: '/repo/receipt',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_rec.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const sampleRole: RosterAgent = {
  id: 'ag_exec',
  displayName: 'Code Specialist',
  avatar: null,
  monogram: 'CS',
  domain: 'engineering',
  canDelegate: false,
  specialtySummary: 'Implementation',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
  reasoningEffort: 'medium',
  personaPrompt: 'Implement cleanly.',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const sampleSkill: Skill = {
  id: 'sk_tdd',
  name: 'tdd',
  description: 'Test-driven development',
  skillMdPath: '/state/skills/tdd/SKILL.md',
  source: 'builtin',
  originPath: null,
  hasTemplates: false,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const sampleScenario: ScenarioProfile = {
  id: 'sc_audit',
  name: '安全审计与修复',
  description: 'Audit and test workflow',
  workspaceId: null,
  preferredDomain: 'engineering',
  defaultRoleId: 'ag_exec',
  memoryBlockIds: ['mem_1'],
  mcpMounts: [
    {
      mcpServerId: 'mcp_1',
      name: 'demo_docs',
      enabledTools: ['search_docs', 'read_doc'],
      allowedToolsMode: 'allowlist',
    },
  ],
  roleSkillGrants: [{ roleId: 'ag_exec', skillIds: ['sk_tdd'] }],
  isolationMode: 'worktree',
  modelOverride: null,
  effortOverride: null,
  autoApprovePlans: false,
  isBuiltin: true,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const sampleDriversModels: DriversModelsResponse = {
  probedAt: '2026-12-06T00:00:00.000Z',
  cached: true,
  engines: [],
  readonlyIntegrations: [],
};

const mountedReceipt: ContextDeliveryReceipt = {
  runId: 'run_rec_1',
  workspaceId: 'ws_rec',
  channelId: 'ch_rec',
  roleId: 'ag_exec',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
  effort: 'medium',
  isolationMode: 'worktree',
  overlayDir: '/state/sessions/sess_1',
  claudeConfigDir: '/state/sessions/sess_1/claude-config',
  scenarioProfileId: 'sc_audit',
  memoryBlocks: [
    {
      blockId: 'mem_1',
      name: 'api-standards',
      title: 'API 规范记忆',
      bytes: 2048,
      status: 'injected',
    },
  ],
  skills: [
    {
      skillId: 'sk_tdd',
      name: 'tdd',
      status: 'mounted',
      verifiedAt: null,
    },
  ],
  mcps: [
    {
      mcpServerId: 'mcp_1',
      name: 'demo_docs',
      enabledTools: ['search_docs', 'read_doc'],
      status: 'mounted',
      verifiedAt: null,
    },
  ],
  worktreePath: '/state/worktrees/wt_audit_1',
  snapshotId: 'snap_1',
  warnings: [],
  generatedAt: '2026-12-06T01:00:00.000Z',
  updatedAt: '2026-12-06T01:00:00.000Z',
};

const verifiedReceipt: ContextDeliveryReceipt = {
  ...mountedReceipt,
  skills: [
    {
      skillId: 'sk_tdd',
      name: 'tdd',
      status: 'verified_used',
      verifiedAt: '2026-12-06T01:00:05.000Z',
    },
  ],
  mcps: [
    {
      mcpServerId: 'mcp_1',
      name: 'demo_docs',
      enabledTools: ['search_docs', 'read_doc'],
      status: 'verified_used',
      verifiedAt: '2026-12-06T01:00:08.000Z',
    },
  ],
  warnings: ['Pi 引擎不支持 MCP 协议，已跳过 Hub MCP 挂载。'],
  updatedAt: '2026-12-06T01:00:08.000Z',
};

afterEach(() => {
  resetAllStores();
});

describe('M5 ScenarioReceiptRail, ReceiptPopover, live WS updates & hydration', () => {
  it('hydrates contextReceipt from /api/driver-runs/:runId/receipt on channel load, reacts to WS context.receipt_updated, and promotes skill via ReceiptPopover', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const channel: Channel = {
      id: 'ch_rec',
      workspaceId: 'ws_rec',
      type: 'planner',
      title: 'Audit Thread',
      pinned: false,
      activeScenarioId: 'sc_audit',
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: 'ag_exec',
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: null,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_rec',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.endsWith('/api/driver-runs/run_rec_1/receipt')) {
          return makeJsonResponse(200, {
            runId: 'run_rec_1',
            processRunId: 'pr_1',
            receipt: mountedReceipt,
          });
        }
        if (url.endsWith('/api/scenarios/sc_audit/promote-skill') && method === 'POST') {
          return makeJsonResponse(200, {
            role: { ...sampleRole, skillIds: ['sk_tdd'] },
            scenario: sampleScenario,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_rec',
      rosterAgents: [sampleRole],
      skills: [sampleSkill],
      scenarios: [sampleScenario],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_rec: [channel] },
      selectedChannelId: 'ch_rec',
      messagesByChannel: {
        ch_rec: [
          {
            id: 10,
            channelId: 'ch_rec',
            senderType: 'agent',
            senderAgentId: 'ag_exec',
            content: 'Running audit checks.',
            metadata: { runId: 'run_rec_1', adapterId: 'claude-code' },
            createdAt: '2026-12-06T01:00:01.000Z',
          },
        ],
      },
    });

    const dom = await createDomCtx(900, 800);
    try {
      await dom.render(
        createElement(UnifiedComposer, {
          channel,
          workspace: sampleWorkspace,
          activeRole: sampleRole,
          activeScenario: sampleScenario,
          rosterAgents: [sampleRole],
          members: [],
          skills: [sampleSkill],
          scenarios: [sampleScenario],
          driversModels: sampleDriversModels,
          draft: '',
          anchors: [],
          hasActiveRun: false,
          submitting: false,
          composerError: null,
          directorMode: false,
          composerRef: { current: null },
          onChangeDraft: () => undefined,
          onRemoveAnchor: () => undefined,
          onSetDirectorMode: () => undefined,
          onSelectScenario: () => undefined,
          onUpdateChannel: async () => undefined,
          onOpenSettings: () => undefined,
          onSendMessage: async () => undefined,
          onSendDirector: async () => undefined,
          onSteer: async () => undefined,
          onQueue: async () => undefined,
          onAbort: async () => undefined,
        }),
      );

      // Hydration called /api/driver-runs/run_rec_1/receipt automatically
      assert.ok(calls.some((c) => c.url.endsWith('/api/driver-runs/run_rec_1/receipt')));
      const railTextBefore = dom.container.querySelector('.scenario-rail')?.textContent ?? '';
      assert.match(railTextBefore, /安全审计与修复/);
      assert.match(railTextBefore, /记忆 1 块 \(2\.0 KB · 已注入\)/);
      assert.match(railTextBefore, /技能 0\/1/);
      assert.match(railTextBefore, /MCP 0\/1 · 2 白名单/);
      assert.match(railTextBefore, /工作区隔离配置: wt_audit_1/);
      assert.match(railTextBefore, /回执 0\/2 已验证/);
      assert.equal(railTextBefore.includes('沙箱'), false);

      // Push authentic WS context.receipt_updated -> updates rail to 2/2 verified
      const wsEvent: EventEnvelope = {
        seq_id: 25,
        event_type: 'context.receipt_updated',
        workspace_id: 'ws_rec',
        channel_id: 'ch_rec',
        run_id: 'run_rec_1',
        created_at: '2026-12-06T01:00:08.000Z',
        payload: {
          workspaceId: 'ws_rec',
          channelId: 'ch_rec',
          runId: 'run_rec_1',
          receipt: verifiedReceipt,
        },
      };
      await act(async () => {
        useAppStore.getState().handleDomainEvent(wsEvent);
        await flushMicrotasks();
      });

      const railTextAfter = dom.container.querySelector('.scenario-rail')?.textContent ?? '';
      assert.match(railTextAfter, /技能 1\/1 \(1 已调用 · 1 已挂载\)/);
      assert.match(railTextAfter, /MCP 1\/1/);
      assert.match(railTextAfter, /回执 2\/2 已验证/);
      assert.match(railTextAfter, /能力提示/);

      // Open ReceiptPopover & promote skill
      const receiptBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('回执 2/2 已验证'),
      );
      assert.ok(receiptBtn);
      await dom.click(receiptBtn);

      const popover = dom.container.querySelector('#pop-receipt');
      assert.ok(popover);
      const popText = popover.textContent ?? '';
      assert.match(popText, /API 规范记忆/);
      assert.match(popText, /已注入 \(injected\)/);
      assert.match(popText, /已调用验证/);
      assert.match(popText, /Pi 引擎不支持 MCP 协议/);
      assert.match(popText, /工作区隔离配置/);
      assert.equal(popText.includes('沙箱'), false);

      const promoteBtn = Array.from(popover.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('提升为角色长期技能'),
      );
      assert.ok(promoteBtn);
      await dom.click(promoteBtn);

      assert.ok(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith('/api/scenarios/sc_audit/promote-skill') &&
            (c.body as { roleId?: string; skillId?: string })?.roleId === 'ag_exec' &&
            (c.body as { skillId?: string })?.skillId === 'sk_tdd',
        ),
      );
      assert.ok(useAppStore.getState().rosterAgents[0]?.skillIds.includes('sk_tdd'));
    } finally {
      await dom.cleanup();
    }
  });

  it('routes asset.sync_status_changed WS event to assetScenarioStore refresh when mounted or marks stale when unmounted', async () => {
    let matrixCalls = 0;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_rec',
      fetchImpl: async (url) => {
        if (url.endsWith('/api/assets/skills/matrix')) {
          matrixCalls += 1;
          return makeJsonResponse(200, {
            rows: [],
            settings: [],
            guardrails: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    // Unmounted -> sets syncStale = true without fetching
    useAssetScenarioStore.getState().setAssetsMounted(false);
    useAppStore.getState().handleDomainEvent({
      seq_id: 30,
      event_type: 'asset.sync_status_changed',
      workspace_id: null,
      channel_id: null,
      run_id: null,
      created_at: '2026-12-06T01:01:00.000Z',
      payload: {
        assetKind: 'skill',
        assetId: 'sk_tdd',
        targetCli: 'codex',
        status: 'synced',
      },
    });
    assert.equal(useAssetScenarioStore.getState().syncStale, true);
    assert.equal(matrixCalls, 0);

    // Mounted -> refreshes matching matrix immediately
    useAssetScenarioStore.getState().setAssetsMounted(true);
    useAppStore.getState().handleDomainEvent({
      seq_id: 31,
      event_type: 'asset.sync_status_changed',
      workspace_id: null,
      channel_id: null,
      run_id: null,
      created_at: '2026-12-06T01:01:01.000Z',
      payload: {
        assetKind: 'skill',
        assetId: 'sk_tdd',
        targetCli: 'codex',
        status: 'synced',
      },
    });
    await flushMicrotasks();
    assert.equal(matrixCalls, 1);
  });
});
