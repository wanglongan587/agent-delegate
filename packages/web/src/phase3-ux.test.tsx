import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  ChannelMember,
  DoctorReport,
  ExecutionPlan,
  Message,
  PlanDetailResponse,
  RequirementCard,
  RosterAgent,
  Subtask,
  Workspace,
} from '@agent-delegate/shared';
import { App } from './client/App.js';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { LeftSidebar } from './client/components/layout/LeftSidebar.js';
import { OnboardingGuide } from './client/components/layout/OnboardingGuide.js';
import { HandoffModal } from './client/components/modals/HandoffModal.js';
import { RosterModal } from './client/components/modals/RosterModal.js';
import { PlanDagTab } from './client/components/right/PlanDagTab.js';
import { TotalDiffTab } from './client/components/right/TotalDiffTab.js';
import { Button, Drawer, Modal } from './client/components/ui/index.js';
import { ApiClient } from './client/lib/api-client.js';
import { formatFullTimestamp, formatRelativeTime } from './client/lib/format-time.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { usePlanStore } from './client/stores/plan-store.js';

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
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  submitForm(form: HTMLFormElement): Promise<void>;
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
  const prevCanvasGetContext = Object.getOwnPropertyDescriptor(
    win.HTMLCanvasElement.prototype,
    'getContext',
  );
  Object.defineProperty(win.HTMLCanvasElement.prototype, 'getContext', {
    value: () => ({
      font: '',
      measureText: (text: string) => ({ width: text.length * 7 }),
    }),
    configurable: true,
    writable: true,
  });

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    history: win.history,
    sessionStorage: win.sessionStorage,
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
    async setInputValue(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.selectionStart = value.length;
        el.selectionEnd = value.length;
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async setSelectValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
      });
      await flushMicrotasks();
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async submitForm(form) {
      await act(async () => {
        form.dispatchEvent(new globalThis.Event('submit', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      if (prevCanvasGetContext !== undefined) {
        Object.defineProperty(win.HTMLCanvasElement.prototype, 'getContext', prevCanvasGetContext);
      }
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

function resetStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
}

const sampleWs: Workspace = {
  id: 'ws_p3',
  name: 'Phase 3 Repo',
  repoPath: '/repo/p3',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  memoryPath: '/state/memories/workspaces/ws_p3.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: '主规划师',
    avatar: '🧭',
    specialtySummary: 'DAG 架构规划',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    personaPrompt: 'Plan carefully.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_planner.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  },
  {
    id: 'ag_backend',
    displayName: '后端执行者',
    avatar: '⚙️',
    specialtySummary: 'Backend APIs',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    personaPrompt: 'Write clean backend code.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_backend.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  },
  {
    id: 'ag_reviewer',
    displayName: '代码审查官',
    avatar: '🛡️',
    specialtySummary: 'Security review',
    adapterId: 'opencode',
    model: 'openai/gpt-5',
    personaPrompt: 'Review critically.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_reviewer.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
  },
];

afterEach(() => {
  resetStores();
});

describe('Phase 3: Onboarding, Channel Lifecycle & Room Members', () => {
  it('renders OnboardingGuide when no workspace/enabled agents exist and triggers Doctor scan & rebindDisabledPresets', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const doctorAfterScan: DoctorReport = {
      ok: true,
      scannedAt: '2026-12-02T01:00:00.000Z',
      host: { platform: 'linux', arch: 'x64', release: '6.6', nodeVersion: 'v22.22.0', isWsl: false },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: '/state',
      git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
      adapters: [],
      readyAdapterCount: 2,
      totalAdapterCount: 4,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ method: init?.method ?? 'GET', url, body });
        if (url.endsWith('/api/doctor/scan')) {
          return makeJsonResponse(200, doctorAfterScan);
        }
        if (url.endsWith('/api/presets/init')) {
          return makeJsonResponse(200, {
            initialized: true,
            createdSkillIds: [],
            createdAgentIds: [],
            updatedAgentIds: ['ag_planner'],
            skippedAgentIds: [],
            skills: [],
            agents: [sampleAgents[0]!],
            roomTemplates: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [],
      selectedWorkspaceId: null,
      rosterAgents: [{ ...sampleAgents[0]!, enabled: false }],
      doctorReport: {
        ...doctorAfterScan,
        ok: false,
        readyAdapterCount: 0,
        totalAdapterCount: 4,
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(OnboardingGuide));
      const initialText = dom.container.textContent ?? '';
      assert.match(initialText, /欢迎使用 Agent Delegate/);
      assert.match(initialText, /可用 CLI：0 \/ 4/);
      assert.match(initialText, /1 个内置角色待重新绑定/);

      // Step 1: Click doctor scan
      const doctorBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('一键环境体检'),
      );
      assert.ok(doctorBtn);
      await dom.click(doctorBtn);
      assert.ok(calls.some((c) => c.url.endsWith('/api/doctor/scan') && c.method === 'POST'));
      assert.match(dom.container.textContent ?? '', /可用 CLI：2 \/ 4/);

      // Step 2: Click rebind disabled presets
      const rebindBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('一键启用/重新绑定预置角色'),
      );
      assert.ok(rebindBtn);
      await dom.click(rebindBtn);
      const initCall = calls.find((c) => c.url.endsWith('/api/presets/init'));
      assert.ok(initCall);
      assert.deepEqual(initCall.body, {
        forceRefreshAdapters: true,
        rebindDisabledPresets: true,
      });
      assert.equal(useAppStore.getState().rosterAgents[0]?.enabled, true);
    } finally {
      await dom.cleanup();
    }
  });

  it('supports channel edit (planner rename + plannerAgentId & group room config) and two-step delete confirmation in LeftSidebar', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_plan',
      workspaceId: 'ws_p3',
      type: 'planner',
      title: '旧规划室',
      plannerAgentId: 'ag_planner',
      activePlanId: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const groupCh: Channel = {
      id: 'ch_grp',
      workspaceId: 'ws_p3',
      type: 'group',
      title: '旧群聊室',
      roomMode: 'consensus',
      scenarioPrompt: 'old prompt',
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        apiCalls.push({ method: init?.method ?? 'GET', url, body });
        if (url.endsWith('/api/channels/ch_plan') && init?.method === 'PATCH') {
          return makeJsonResponse(200, {
            channel: { ...plannerCh, ...(body as Record<string, unknown>) },
          });
        }
        if (url.endsWith('/api/channels/ch_grp') && init?.method === 'DELETE') {
          return makeJsonResponse(200, { id: 'ch_grp', deleted: true });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_p3',
      rosterAgents: [...sampleAgents],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_p3: [plannerCh, groupCh] },
      selectedChannelId: 'ch_plan',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(LeftSidebar));

      // 1. Edit planner channel
      const editBtn = dom.container.querySelector('button[aria-label="编辑频道 旧规划室"]');
      assert.ok(editBtn);
      await dom.click(editBtn);

      const titleInput = dom.container.querySelector('#ch-title-input') as HTMLInputElement | null;
      const agentSelect = dom.container.querySelector('#ch-planner-agent-select') as HTMLSelectElement | null;
      const form = dom.container.querySelector('#channel-modal-form') as HTMLFormElement | null;
      assert.ok(titleInput && agentSelect && form);

      await dom.setInputValue(titleInput, '新主规划室');
      await dom.setSelectValue(agentSelect, 'ag_backend');
      await dom.submitForm(form);

      const patchCall = apiCalls.find(
        (c) => c.method === 'PATCH' && c.url.endsWith('/api/channels/ch_plan'),
      );
      assert.ok(patchCall);
      assert.deepEqual(patchCall.body, {
        title: '新主规划室',
        plannerAgentId: 'ag_backend',
      });
      assert.match(dom.container.textContent ?? '', /新主规划室/);

      // 2. Delete group channel requires two-step confirm
      const delBtn = dom.container.querySelector('button[aria-label="删除频道 旧群聊室"]');
      assert.ok(delBtn);
      await dom.click(delBtn);
      // Must NOT have called DELETE yet
      assert.equal(apiCalls.some((c) => c.method === 'DELETE'), false);

      const confirmDelBtn = dom.container.querySelector('button[aria-label="确认删除频道 旧群聊室"]');
      assert.ok(confirmDelBtn);
      await dom.click(confirmDelBtn);

      assert.ok(
        apiCalls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/channels/ch_grp')),
      );
      assert.equal(
        (useChatStore.getState().channelsByWorkspace['ws_p3'] ?? []).some((c) => c.id === 'ch_grp'),
        false,
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('opens RoomMembersModal from group header badge and supports real-time member add, roleInRoom update, and removal', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const groupCh: Channel = {
      id: 'ch_grp_mem',
      workspaceId: 'ws_p3',
      type: 'group',
      title: '评审房间',
      roomMode: 'debate',
      scenarioPrompt: null,
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const initialMember: ChannelMember = {
      channelId: 'ch_grp_mem',
      rosterAgentId: 'ag_planner',
      roleInRoom: '主持架构师',
      addedAt: '2026-12-01T10:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        apiCalls.push({ method: init?.method ?? 'GET', url, body });
        if (url.endsWith('/api/channels/ch_grp_mem/members') && init?.method === 'POST') {
          const b = body as { rosterAgentId: string; roleInRoom: string | null };
          return makeJsonResponse(201, {
            member: {
              channelId: 'ch_grp_mem',
              rosterAgentId: b.rosterAgentId,
              roleInRoom: b.roleInRoom,
              addedAt: '2026-12-02T01:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/channels/ch_grp_mem/members/ag_planner') && init?.method === 'PATCH') {
          const b = body as { roleInRoom: string | null };
          return makeJsonResponse(200, {
            member: { ...initialMember, roleInRoom: b.roleInRoom },
          });
        }
        if (url.endsWith('/api/channels/ch_grp_mem/members/ag_planner') && init?.method === 'DELETE') {
          return makeJsonResponse(200, {
            channelId: 'ch_grp_mem',
            rosterAgentId: 'ag_planner',
            removed: true,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_p3',
      rosterAgents: [...sampleAgents],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_p3: [groupCh] },
      selectedChannelId: 'ch_grp_mem',
      channelMembers: { ch_grp_mem: [initialMember] },
      messagesByChannel: { ch_grp_mem: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const membersTrigger = dom.container.querySelector('button[aria-label="管理房间成员"]');
      assert.ok(membersTrigger);
      assert.match(membersTrigger.textContent ?? '', /1 位成员/);
      await dom.click(membersTrigger);

      // Update existing member's roleInRoom
      const roleInput = dom.container.querySelector(
        'input[aria-label="主规划师 房内分工"]',
      ) as HTMLInputElement | null;
      assert.ok(roleInput);
      await dom.setInputValue(roleInput, '首席架构评审');
      const saveRoleBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '保存分工',
      );
      assert.ok(saveRoleBtn);
      await dom.click(saveRoleBtn);
      assert.ok(
        apiCalls.some(
          (c) =>
            c.method === 'PATCH' &&
            c.url.endsWith('/api/channels/ch_grp_mem/members/ag_planner') &&
            (c.body as { roleInRoom: string }).roleInRoom === '首席架构评审',
        ),
      );

      // Add backend member
      const addRoleInput = dom.container.querySelector(
        'input[aria-label="为 后端执行者 设置初始分工"]',
      ) as HTMLInputElement | null;
      assert.ok(addRoleInput);
      await dom.setInputValue(addRoleInput, '性能挑刺官');
      const addBtn = dom.container.querySelector('button[aria-label="添加成员 后端执行者"]');
      assert.ok(addBtn);
      await dom.click(addBtn);
      assert.equal((useChatStore.getState().channelMembers['ch_grp_mem'] ?? []).length, 2);

      // Remove planner member
      const removeBtn = dom.container.querySelector('button[aria-label="移除成员 主规划师"]');
      assert.ok(removeBtn);
      await dom.click(removeBtn);
      assert.equal((useChatStore.getState().channelMembers['ch_grp_mem'] ?? []).length, 1);
      assert.equal(useChatStore.getState().channelMembers['ch_grp_mem']?.[0]?.rosterAgentId, 'ag_backend');
    } finally {
      await dom.cleanup();
    }
  });
});

describe('Phase 3: CenterStream Thinking Persistence, Subtask Isolation, Routing Status, Plan Controls & ExtractionMode', () => {
  it('isolates subtask streams from planner bubbles, renders persisted metadata.thinking, plan deps/adjust/cancel, and hides raw runId in details', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_plan_iso',
      workspaceId: 'ws_p3',
      type: 'planner',
      title: '主规划室',
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_iso',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const plan: ExecutionPlan = {
      id: 'plan_iso',
      workspaceId: 'ws_p3',
      plannerChannelId: 'ch_plan_iso',
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: 'Phase 3 Plan',
      summary: 'Execute layered subtasks',
      status: 'awaiting_approval',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      prUrl: null,
      prNumber: null,
      approvedAt: null,
      mergedAt: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const st1: Subtask = {
      id: 'st_base',
      planId: 'plan_iso',
      title: '搭建核心契约',
      prompt: 'Build contracts',
      assigneeRosterId: 'ag_backend',
      ephemeralSpec: null,
      dependsOn: [],
      allowPaths: ['packages/shared/**'],
      verifyCommand: 'pnpm test',
      optional: false,
      status: 'running',
      baseCommit: null,
      subtaskBranch: null,
      subtaskWorktreePath: null,
      cliSessionId: null,
      sandboxPath: null,
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const st2: Subtask = {
      ...st1,
      id: 'st_ui',
      title: '对接前端界面',
      dependsOn: ['st_base'],
      status: 'pending',
    };
    const planDetail: PlanDetailResponse = {
      plan,
      subtasks: [st1, st2],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };
    const persistedMsg: Message = {
      id: 1,
      channelId: 'ch_plan_iso',
      senderType: 'agent',
      senderAgentId: 'ag_planner',
      content: '这是规划师正式回复正文。',
      metadata: {
        adapterId: 'claude-code',
        thinking: '这是持久化在 SQLite 中的思考过程',
        runId: 'run_uuid_secret_123',
      },
      createdAt: new Date().toISOString(),
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        apiCalls.push({ method: init?.method ?? 'GET', url, body });
        if (url.endsWith('/api/plans/plan_iso') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, planDetail);
        }
        if (url.endsWith('/api/plans/plan_iso/cancel') && init?.method === 'POST') {
          return makeJsonResponse(200, {
            plan: { ...plan, status: 'cancelled' },
            subtasks: [st1, st2],
            abortedSubtaskIds: [],
            cleanedWorktrees: true,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_p3',
      rosterAgents: [...sampleAgents],
      rightPanelOpen: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_p3: [plannerCh] },
      selectedChannelId: 'ch_plan_iso',
      messagesByChannel: { ch_plan_iso: [persistedMsg] },
      liveStreamsByRunId: {},
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_p3: [plan] },
      selectedPlanId: 'plan_iso',
      planDetailsById: { plan_iso: planDetail },
    });

    // Simulate both a subtask stream and a planner stream arriving via WS events
    useChatStore.getState().handleDomainEvent({
      seq_id: 1,
      event_type: 'subtask_run.output',
      workspace_id: 'ws_p3',
      channel_id: 'ch_plan_iso',
      run_id: 'run_subtask_driver_1',
      created_at: '2026-12-02T01:00:00.000Z',
      payload: {
        planId: 'plan_iso',
        subtaskId: 'st_base',
        runId: 'srun_1',
        event: {
          type: 'text_delta',
          runId: 'run_subtask_driver_1',
          sessionId: 'sub_plan_iso_st_base',
          timestamp: '2026-12-02T01:00:00.000Z',
          delta: 'SUBTASK_SECRET_STREAM_MUST_NOT_LEAK',
        },
      },
    });
    useChatStore.getState().handleDomainEvent({
      seq_id: 2,
      event_type: 'agent.text_delta',
      workspace_id: 'ws_p3',
      channel_id: 'ch_plan_iso',
      run_id: 'run_subtask_driver_1',
      created_at: '2026-12-02T01:00:00.000Z',
      payload: {
        type: 'text_delta',
        runId: 'run_subtask_driver_1',
        sessionId: 'sub_plan_iso_st_base',
        timestamp: '2026-12-02T01:00:00.000Z',
        delta: 'SUBTASK_SECRET_STREAM_MUST_NOT_LEAK',
      },
    });
    useChatStore.getState().handleDomainEvent({
      seq_id: 3,
      event_type: 'agent.text_delta',
      workspace_id: 'ws_p3',
      channel_id: 'ch_plan_iso',
      run_id: 'run_planner_1',
      created_at: '2026-12-02T01:00:01.000Z',
      payload: {
        type: 'text_delta',
        runId: 'run_planner_1',
        sessionId: 'pln_ch_plan_iso_ag_planner',
        timestamp: '2026-12-02T01:00:01.000Z',
        delta: 'PLANNER_VISIBLE_DELTA',
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const text = dom.container.textContent ?? '';

      // 1. Subtask stream isolated; planner stream visible; top redirect banner rendered
      assert.equal(text.includes('SUBTASK_SECRET_STREAM_MUST_NOT_LEAK'), false);
      assert.match(text, /PLANNER_VISIBLE_DELTA/);
      assert.match(text, /1 个子任务执行中 → 查看右栏/);

      // Clicking banner opens RightWorkbench on 'dag' tab
      const jumpBtn = dom.container.querySelector('button[aria-label="查看正在执行的子任务"]');
      assert.ok(jumpBtn);
      await dom.click(jumpBtn);
      assert.equal(useAppStore.getState().rightPanelOpen, true);
      assert.equal(useAppStore.getState().rightTab, 'dag');

      // 2. Persisted metadata.thinking rendered in collapsible thinking-fold
      const thinkingFold = dom.container.querySelector('details.thinking-fold');
      assert.ok(thinkingFold);
      assert.match(thinkingFold.textContent ?? '', /这是持久化在 SQLite 中的思考过程/);

      // 3. Human-readable time ('刚刚') + runId tucked in details.meta-details
      const timeEl = dom.container.querySelector('time.message-time');
      assert.ok(timeEl);
      assert.equal(timeEl.textContent, '刚刚');
      assert.ok((timeEl.getAttribute('title') ?? '').length >= 16);
      const metaDetails = dom.container.querySelector('details.meta-details');
      assert.ok(metaDetails);
      assert.equal(metaDetails.hasAttribute('open'), false);
      assert.match(metaDetails.textContent ?? '', /run_uuid_secret_123/);

      // 4. Plan approval card displays dependsOn + Adjust pre-fills composer + Cancel requires confirm
      assert.match(text, /↳ 搭建核心契约/);
      const adjustBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('要求调整'),
      );
      assert.ok(adjustBtn);
      await dom.click(adjustBtn);
      const composer = dom.container.querySelector('textarea[aria-label="消息输入框"]') as HTMLTextAreaElement | null;
      assert.ok(composer);
      assert.match(composer.value, /请调整执行计划「Phase 3 Plan」/);

      const cancelPlanBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '取消计划',
      );
      assert.ok(cancelPlanBtn);
      await dom.click(cancelPlanBtn);
      const confirmCancelBtn = dom.container.querySelector('button[aria-label="确认取消执行计划"]');
      assert.ok(confirmCancelBtn);
      await dom.click(confirmCancelBtn);
      assert.ok(
        apiCalls.some((c) => c.method === 'POST' && c.url.endsWith('/api/plans/plan_iso/cancel')),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('displays group routing tier/adapterId/latencyMs, safety valve quick actions, and HandoffModal extractionMode (llm vs fallback)', async () => {
    const groupCh: Channel = {
      id: 'ch_grp_route',
      workspaceId: 'ws_p3',
      type: 'group',
      title: '路由测试房',
      roomMode: 'consensus',
      scenarioPrompt: null,
      maxAutoTurns: 5,
      autoTurnsRemaining: 0,
      isPausedForUser: true,
      templateId: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const card: RequirementCard = {
      id: 'card_fb',
      workspaceId: 'ws_p3',
      sourceGroupRoomId: 'ch_grp_route',
      targetPlannerChannelId: null,
      title: '兜底提炼卡',
      backgroundGoal: '背景说明',
      agreedDecisions: ['决定 A'],
      excludedScope: [],
      relatedCodePaths: [],
      sourceMessageIds: [1],
      status: 'draft',
      createdAt: '2026-12-02T01:00:00.000Z',
      updatedAt: '2026-12-02T01:00:00.000Z',
    };

    let extractCount = 0;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/channels/ch_grp_route/extract-requirement') && init?.method === 'POST') {
          extractCount += 1;
          return makeJsonResponse(201, {
            card: { ...card, id: extractCount === 1 ? 'card_fb' : 'card_llm' },
            extractionMode: extractCount === 1 ? 'fallback' : 'llm',
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_p3',
      rosterAgents: [...sampleAgents],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_p3: [groupCh] },
      selectedChannelId: 'ch_grp_route',
      messagesByChannel: { ch_grp_route: [] },
      routingStatusByChannel: {
        ch_grp_route: {
          lastDecision: {
            channelId: 'ch_grp_route',
            tier: 'L1',
            decision: {
              nextSpeakerIds: ['ag_backend'],
              shouldPauseForUser: false,
              reason: '需要后端评估数据库迁移',
            },
            autoTurnsRemaining: 3,
            adapterId: 'claude-code',
            latencyMs: 185,
          },
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const text = dom.container.textContent ?? '';
      assert.match(text, /L1 预热路由/);
      assert.match(text, /claude-code/);
      assert.match(text, /185ms/);
      assert.match(text, /需要后端评估数据库迁移/);

      // Safety valve quick actions: 插话引导 & 提炼共识并转交规划
      const handoffQuickBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('提炼共识并转交规划'),
      );
      assert.ok(handoffQuickBtn);
      await dom.click(handoffQuickBtn);
      assert.ok(dom.container.querySelector('[role="dialog"]'));

      // Extract #1 -> fallback mode indicator
      const extractBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('从群聊房间提炼'),
      );
      assert.ok(extractBtn);
      await dom.click(extractBtn);
      assert.match(dom.container.textContent ?? '', /提炼方式：规则兜底/);

      // Extract #2 -> llm mode indicator
      await dom.click(extractBtn);
      assert.match(dom.container.textContent ?? '', /提炼方式：LLM 提炼/);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('Phase 3: Topological Layered DAG, Persisted PR URL, Roster stdio/http MCP & Dialog A11y', () => {
  it('renders topological Layer 0 / Layer 1 bands in PlanDagTab and persisted plan.prUrl in TotalDiffTab after GC', async () => {
    const plan: ExecutionPlan = {
      id: 'plan_dag_p3',
      workspaceId: 'ws_p3',
      plannerChannelId: 'ch_p',
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: 'Layered DAG Plan',
      summary: 'Ready to merge with persisted PR',
      status: 'ready_to_merge',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: 'All tests green',
      verificationNotes: 'CI ok',
      prUrl: 'https://github.com/wanglongan587/agent-delegate/pull/88',
      prNumber: 88,
      approvedAt: '2026-12-01T10:00:00.000Z',
      mergedAt: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:05:00.000Z',
    };
    const st0: Subtask = {
      id: 'st_l0',
      planId: 'plan_dag_p3',
      title: '底层 Schema',
      prompt: 'Layer 0 task',
      assigneeRosterId: 'ag_backend',
      ephemeralSpec: null,
      dependsOn: [],
      allowPaths: ['packages/shared/**'],
      verifyCommand: null,
      optional: false,
      status: 'merged',
      baseCommit: null,
      subtaskBranch: null,
      subtaskWorktreePath: null,
      cliSessionId: null,
      sandboxPath: null,
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };
    const st1: Subtask = {
      ...st0,
      id: 'st_l1',
      title: '前端工作台',
      dependsOn: ['st_l0'],
      status: 'running',
    };

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_p3',
      rosterAgents: [...sampleAgents],
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_p3: [plan] },
      selectedPlanId: 'plan_dag_p3',
      planDetailsById: {
        plan_dag_p3: {
          plan,
          subtasks: [st0, st1],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(PlanDagTab));
      const layer0 = dom.container.querySelector('[data-dag-layer="0"]');
      const layer1 = dom.container.querySelector('[data-dag-layer="1"]');
      assert.ok(layer0, 'Expected Layer 0 band');
      assert.ok(layer1, 'Expected Layer 1 band');
      assert.match(layer0.textContent ?? '', /底层 Schema/);
      assert.match(layer1.textContent ?? '', /前端工作台/);
      assert.match(layer1.textContent ?? '', /↳ 底层 Schema/);
      assert.match(dom.container.textContent ?? '', /PR #88/);

      // Render TotalDiffTab in post-GC state -> persisted plan.prUrl link must still render!
      await dom.render(createElement(TotalDiffTab));
      const prLink = dom.container.querySelector(
        'a[href="https://github.com/wanglongan587/agent-delegate/pull/88"]',
      );
      assert.ok(prLink, 'Expected persisted plan.prUrl anchor in TotalDiffTab');
      assert.match(dom.container.textContent ?? '', /#88/);
    } finally {
      await dom.cleanup();
    }
  });

  it('RosterModal configures both stdio and streamable_http MCP refs and requires two-step confirmation for deletion', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        apiCalls.push({ method: init?.method ?? 'GET', url, body });
        if (url.endsWith('/api/roster-agents') && init?.method === 'POST') {
          const b = body as Record<string, unknown>;
          return makeJsonResponse(201, {
            agent: {
              ...sampleAgents[0]!,
              id: 'ag_mcp_new',
              displayName: String(b['displayName']),
              mcpRefs: b['mcpRefs'],
            },
          });
        }
        if (url.endsWith('/api/roster-agents/ag_planner') && init?.method === 'DELETE') {
          return makeJsonResponse(200, { id: 'ag_planner', deleted: true });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ rosterAgents: [sampleAgents[0]!], skills: [] });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RosterModal, { open: true, onClose: () => undefined }));

      // Add streamable_http MCP
      const idInput = dom.container.querySelector('input[aria-label="MCP 服务 ID"]') as HTMLInputElement;
      const urlInput = dom.container.querySelector(
        'input[aria-label="MCP Streamable HTTP 地址"]',
      ) as HTMLInputElement;
      const addMcpBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '添加 MCP',
      )!;
      await dom.setInputValue(idInput, 'mcp_http');
      await dom.setInputValue(urlInput, 'http://127.0.0.1:8080/mcp');
      await dom.click(addMcpBtn);

      // Switch to stdio MCP and add it
      const transportSelect = dom.container.querySelector(
        'select[aria-label="MCP 传输协议"]',
      ) as HTMLSelectElement;
      await dom.setSelectValue(transportSelect, 'stdio');
      const idInputStdio = dom.container.querySelector('input[aria-label="MCP 服务 ID"]') as HTMLInputElement;
      const cmdInput = dom.container.querySelector('input[aria-label="MCP Stdio 命令"]') as HTMLInputElement;
      const argsInput = dom.container.querySelector('input[aria-label="MCP Stdio 参数"]') as HTMLInputElement;
      const envInput = dom.container.querySelector(
        'textarea[aria-label="MCP Stdio 环境变量"]',
      ) as HTMLTextAreaElement;
      await dom.setInputValue(idInputStdio, 'mcp_fs');
      await dom.setInputValue(cmdInput, 'npx');
      await dom.setInputValue(argsInput, '-y @modelcontextprotocol/server-filesystem /tmp');
      await dom.setInputValue(envInput, 'NODE_ENV=production');
      const addStdioBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '添加 MCP',
      )!;
      await dom.click(addStdioBtn);

      // Submit agent creation with both MCP refs
      const nameInput = dom.container.querySelector('#roster-name-input') as HTMLInputElement;
      const form = dom.container.querySelector('#roster-agent-form') as HTMLFormElement;
      await dom.setInputValue(nameInput, 'MCP 全能角色');
      await dom.submitForm(form);

      const postCall = apiCalls.find((c) => c.method === 'POST' && c.url.endsWith('/api/roster-agents'));
      assert.ok(postCall);
      const postedMcpRefs = (postCall.body as { mcpRefs: unknown[] }).mcpRefs;
      assert.deepEqual(postedMcpRefs, [
        { id: 'mcp_http', transport: 'streamable_http', url: 'http://127.0.0.1:8080/mcp' },
        {
          id: 'mcp_fs',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'],
          env: { NODE_ENV: 'production' },
        },
      ]);

      // Delete roster agent requires two-step confirm
      const delBtn = dom.container.querySelector('button[aria-label="删除角色 主规划师"]');
      assert.ok(delBtn);
      await dom.click(delBtn);
      assert.equal(apiCalls.some((c) => c.method === 'DELETE'), false);

      const confirmDelBtn = dom.container.querySelector(
        'button[aria-label="确认删除角色 主规划师"]',
      );
      assert.ok(confirmDelBtn);
      await dom.click(confirmDelBtn);
      assert.ok(
        apiCalls.some(
          (c) => c.method === 'DELETE' && c.url.endsWith('/api/roster-agents/ag_planner'),
        ),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('auto-collapses RightWorkbench when selecting a pure group room in App and traps focus inside Modal/Drawer', async () => {
    const groupCh: Channel = {
      id: 'ch_group_auto',
      workspaceId: 'ws_p3',
      type: 'group',
      title: '纯群聊房间',
      roomMode: 'roleplay',
      scenarioPrompt: null,
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url) => {
        if (url.endsWith('/api/channels/ch_group_auto')) {
          return makeJsonResponse(200, { channel: groupCh, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_group_auto/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        return makeJsonResponse(200, {
          ok: true,
          pid: 1,
          version: '0.1.0',
          uptimeMs: 1,
          sqliteWal: true,
          supervisorBackend: 'process_group',
          latestSeqId: 1,
          activeRuns: 0,
          globalMaxParallel: 4,
          perAdapterActive: { 'claude-code': 0, codex: 0, opencode: 0, pi: 0 },
          codexQuota: null,
          usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
          adapters: [],
          readyAdapterCount: 1,
          totalAdapterCount: 4,
          git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
          host: { platform: 'linux', arch: 'x64', release: '6.6', nodeVersion: 'v22.22.0', isWsl: false },
          stateDir: '/state',
          scannedAt: '2026-12-02T01:00:00.000Z',
          workspaces: [sampleWs],
          agents: [...sampleAgents],
          skills: [],
          templates: [],
          requests: [],
          channels: [groupCh],
          plans: [],
          cards: [],
        });
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_p3',
      authStatus: 'authenticated',
      rightPanelOpen: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_p3',
      rosterAgents: [...sampleAgents],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_p3: [groupCh] },
      selectedChannelId: null,
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_p3: [] },
    });

    const dom = await createDomCtx();
    try {
      dom.window.sessionStorage.setItem('agent_delegate_daemon_token', 'tok_p3');
      await dom.render(createElement(App));
      await act(async () => {
        await flushMicrotasks(10);
      });
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(useAppStore.getState().rightPanelOpen, true);

      // Select group room -> RightWorkbench auto-collapses
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_group_auto' });
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().rightPanelOpen, false);
      assert.equal(dom.container.querySelector('.right-workbench'), null);

      // Verify Modal focus trap (Tab wraps from last button to first button) & Escape closes
      let closed = false;
      await dom.render(
        createElement(
          Modal,
          {
            open: true,
            onClose: () => {
              closed = true;
            },
            title: 'A11y Modal',
          },
          createElement(Button, { id: 'first-action' }, '第一个按钮'),
          createElement(Button, { id: 'last-action' }, '最后一个按钮'),
        ),
      );
      const lastBtn = dom.container.querySelector('#last-action') as HTMLButtonElement;
      const closeBtn = dom.container.querySelector('button[aria-label="关闭弹窗"]') as HTMLButtonElement;
      assert.ok(lastBtn && closeBtn);
      lastBtn.focus();
      await act(async () => {
        dom.window.document.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }),
        );
      });
      assert.equal(dom.window.document.activeElement, closeBtn);

      await act(async () => {
        dom.window.document.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      assert.equal(closed, true);

      // Verify Drawer Escape & role="dialog"
      let drawerClosed = false;
      await dom.render(
        createElement(
          Drawer,
          {
            open: true,
            onClose: () => {
              drawerClosed = true;
            },
            title: 'A11y Drawer',
          },
          createElement(Button, null, '抽屉操作'),
        ),
      );
      assert.ok(dom.container.querySelector('aside[role="dialog"][aria-modal="true"]'));
      await act(async () => {
        dom.window.document.dispatchEvent(
          new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
        );
      });
      assert.equal(drawerClosed, true);

      // Verify formatRelativeTime & formatFullTimestamp helpers
      const baseNow = new Date('2026-12-02T14:35:00.000Z');
      assert.equal(formatRelativeTime('2026-12-02T14:34:30.000Z', baseNow), '刚刚');
      assert.equal(formatRelativeTime('2026-12-02T14:25:00.000Z', baseNow), '10 分钟前');
      assert.match(formatFullTimestamp('2026-12-02T14:34:30.000Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    } finally {
      await dom.cleanup();
    }
  });
});
