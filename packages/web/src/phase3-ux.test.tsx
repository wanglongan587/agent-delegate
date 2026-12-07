import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { DEFAULT_DRIVER_CAPABILITIES } from '@agent-delegate/shared';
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
import { HandoffModal } from './client/components/modals/HandoffModal.js';
import { SettingsView } from './client/components/views/SettingsView.js';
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
  kind: 'git',
  repoPath: '/repo/p3',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_p3.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-01T10:00:00.000Z',
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: '主规划师',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'DAG 架构规划',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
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
    avatar: null,
    monogram: 'BE',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Backend APIs',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'medium',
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
    avatar: null,
    monogram: 'SR',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Security review',
    adapterId: 'opencode',
    model: 'openai/gpt-5',
    reasoningEffort: 'high',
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

describe('Phase 3 v4: Empty State Onboarding, Channel Lifecycle & Room Members', () => {
  it('renders honest empty state in CenterStream when no workspaces exist, opening import dialog or engines settings', async () => {
    const doctorReport: DoctorReport = {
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

    useAppStore.setState({
      workspaces: [],
      selectedWorkspaceId: null,
      initialDataLoaded: true,
      doctorReport,
      workspaceImportOpen: false,
      activeView: 'workspaces',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const initialText = dom.container.textContent ?? '';
      assert.match(initialText, /导入本地项目或文档目录/);
      assert.match(initialText, /2 \/ 4 驱动就绪/);

      const importBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('导入本地项目或文档目录'),
      );
      assert.ok(importBtn);
      await dom.click(importBtn);
      assert.equal(useAppStore.getState().workspaceImportOpen, true);

      const enginesBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('检查本地引擎体检'),
      );
      assert.ok(enginesBtn);
      await dom.click(enginesBtn);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(useAppStore.getState().settingsSection, 'engines');
    } finally {
      await dom.cleanup();
    }
  });

  it('supports inline channel rename, pin toggle, and two-step delete confirmation in LeftSidebar', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_plan',
      workspaceId: 'ws_p3',
      type: 'planner',
      title: '旧规划室',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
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
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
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

      // 1. Inline rename planner channel
      const editBtn = dom.container.querySelector('button[aria-label="重命名对话 旧规划室"]');
      assert.ok(editBtn);
      await dom.click(editBtn);

      const titleInput = dom.container.querySelector(
        'input[aria-label="重命名对话 旧规划室"]',
      ) as HTMLInputElement | null;
      const saveBtn = dom.container.querySelector('button[aria-label="保存对话标题"]');
      assert.ok(titleInput && saveBtn);

      await dom.setInputValue(titleInput, '新主规划室');
      await dom.click(saveBtn);

      const patchCall = apiCalls.find(
        (c) => c.method === 'PATCH' && c.url.endsWith('/api/channels/ch_plan'),
      );
      assert.ok(patchCall);
      assert.deepEqual(patchCall.body, { title: '新主规划室' });
      assert.match(dom.container.textContent ?? '', /新主规划室/);

      // 2. Delete group channel requires two-step confirm
      const delBtn = dom.container.querySelector('button[aria-label="删除对话 旧群聊室"]');
      assert.ok(delBtn);
      await dom.click(delBtn);
      assert.equal(apiCalls.some((c) => c.method === 'DELETE'), false);

      const confirmDelBtn = dom.container.querySelector('button[aria-label="确认删除对话 旧群聊室"]');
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

  it('opens RoomMembersModal from group header member button and supports real-time member add, roleInRoom update, and removal', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const groupCh: Channel = {
      id: 'ch_grp_mem',
      workspaceId: 'ws_p3',
      type: 'group',
      title: '评审房间',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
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
      stanceRole: null,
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
              stanceRole: null,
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
      const membersTrigger = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('1 位成员'),
      );
      assert.ok(membersTrigger);
      await dom.click(membersTrigger);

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

      const addRoleInput = dom.container.querySelector(
        'input[aria-label="为 后端执行者 设置初始分工"]',
      ) as HTMLInputElement | null;
      assert.ok(addRoleInput);
      await dom.setInputValue(addRoleInput, '性能挑刺官');
      const addBtn = dom.container.querySelector('button[aria-label="添加成员 后端执行者"]');
      assert.ok(addBtn);
      await dom.click(addBtn);
      assert.equal((useChatStore.getState().channelMembers['ch_grp_mem'] ?? []).length, 2);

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

describe('Phase 3 v4: CenterStream Thinking Persistence, Subtask Isolation, Routing Status & Plan Controls', () => {
  it('accepts a draft in an unassigned planner channel, retries setup, and sends the original message', async () => {
    const channel = {
      id: 'ch_unassigned',
      workspaceId: sampleWs.id,
      type: 'planner',
      title: '主规划频道',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: null,
      createdAt: sampleWs.createdAt,
      updatedAt: sampleWs.updatedAt,
    } satisfies Channel;
    const legacyPlanner: RosterAgent = {
      ...sampleAgents[0]!,
      id: 'preset_main_planner',
      adapterId: 'pi',
      model: 'legacy-pi-model',
    };
    const report: DoctorReport = {
      ok: true,
      scannedAt: sampleWs.updatedAt,
      host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.22.0', isWsl: false },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: 'C:/state',
      git: { installed: true, executablePath: 'git', version: '2.43.0' },
      adapters: [
        {
          adapterId: 'pi',
          installed: true,
          executablePath: 'pi.cmd',
          version: '1.0.0',
          authStatus: 'authenticated',
          availableModels: [],
          capabilities: DEFAULT_DRIVER_CAPABILITIES.pi,
        },
      ],
    };
    let scans = 0;
    let messageId = 1;
    const requests: Array<{ method: string | undefined; path: string; body: unknown }> = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_p3',
        fetchImpl: async (url, init) => {
          const path = new URL(url).pathname;
          const body = JSON.parse(String(init?.body));
          requests.push({ method: init?.method, path, body });
          if (path === '/api/doctor/scan') {
            scans += 1;
            if (scans === 1) {
              return makeJsonResponse(200, report);
            }
            return makeJsonResponse(200, {
              ...report,
              adapters: [
                ...report.adapters,
                {
                  adapterId: 'codex',
                  installed: true,
                  executablePath: 'codex.cmd',
                  version: '0.172.0',
                  authStatus: 'authenticated',
                  availableModels: [],
                  capabilities: DEFAULT_DRIVER_CAPABILITIES.codex,
                },
              ],
            });
          }
          if (path === '/api/roster-agents') {
            return makeJsonResponse(201, {
              agent: {
                ...legacyPlanner,
                ...body,
                id: 'ag_new_planner',
                model: null,
                isBuiltinPreset: false,
              },
            });
          }
          if (path === '/api/channels/ch_unassigned') {
            return makeJsonResponse(200, { channel: { ...channel, ...body } });
          }
          assert.equal(path, '/api/channels/ch_unassigned/messages');
          return makeJsonResponse(201, {
            message: {
              id: ++messageId,
              channelId: channel.id,
              senderType: 'user',
              senderAgentId: null,
              content: body.content,
              metadata: {},
              createdAt: channel.updatedAt,
            },
            triggeredTurnLoop: true,
            mentionedAgentIds: [],
            autoTurnsRemaining: null,
          });
        },
      }),
    );
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: sampleWs.id,
      rosterAgents: [legacyPlanner],
    });
    useChatStore.setState({
      channelsByWorkspace: { [sampleWs.id]: [channel] },
      selectedChannelId: channel.id,
      messagesByChannel: {
        [channel.id]: [
          {
            id: 1,
            channelId: channel.id,
            senderType: 'user',
            senderAgentId: null,
            content: '你好',
            metadata: {},
            createdAt: channel.createdAt,
          },
        ],
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const composer = dom.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="消息输入框"]');
      const send = Array.from(dom.container.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) => b.textContent?.trim() === '发送',
      );
      assert.ok(composer && send);
      assert.equal(composer.disabled, false);

      const draft = '请先分析仓库结构';
      await dom.setInputValue(composer, draft);
      assert.equal(send.disabled, false);
      await act(async () => {
        composer.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', {
            key: 'Enter',
            bubbles: true,
            isComposing: true,
          }),
        );
      });
      assert.equal(requests.length, 0);

      await dom.click(send);
      assert.deepEqual(
        requests.map((request) => request.path),
        ['/api/doctor/scan'],
      );
      assert.match(dom.container.textContent ?? '', /未检测到已登录且支持 MCP 的 CLI/);
      assert.equal(composer.value, draft);

      await dom.click(send);
      assert.deepEqual(requests.slice(2), [
        {
          method: 'POST',
          path: '/api/roster-agents',
          body: {
            adapterId: 'codex',
            displayName: 'Main Planner (codex)',
            canDelegate: true,
            monogram: 'MP',
          },
        },
        {
          method: 'PATCH',
          path: '/api/channels/ch_unassigned',
          body: { plannerAgentId: 'ag_new_planner' },
        },
        {
          method: 'POST',
          path: '/api/channels/ch_unassigned/messages',
          body: { content: draft, senderType: 'user' },
        },
      ]);
      assert.equal(composer.value, '');
      assert.match(dom.container.textContent ?? '', /你好/);
      assert.match(dom.container.textContent ?? '', /请先分析仓库结构/);
      assert.equal(scans, 2);
    } finally {
      await dom.cleanup();
    }
  });

  it('isolates subtask streams from planner bubbles, renders persisted metadata.thinking in work-trace, plan deps, adjust, and cancel', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_plan_iso',
      workspaceId: 'ws_p3',
      type: 'planner',
      title: '主规划室',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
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
      diffPaneCollapsed: true,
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

      assert.equal(text.includes('SUBTASK_SECRET_STREAM_MUST_NOT_LEAK'), false);
      assert.match(text, /PLANNER_VISIBLE_DELTA/);
      assert.match(text, /1 个子任务执行中/);

      const jumpBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('查看右侧审阅'),
      );
      assert.ok(jumpBtn);
      await dom.click(jumpBtn);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      const workTrace = dom.container.querySelector('details.work-trace');
      assert.ok(workTrace);
      assert.match(workTrace.textContent ?? '', /这是持久化在 SQLite 中的思考过程/);

      const timeEl = dom.container.querySelector('.turn-header time');
      assert.ok(timeEl);
      assert.equal(timeEl.textContent, '刚刚');

      assert.match(text, /依赖: 搭建核心契约/);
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
      const confirmCancelBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '确认取消',
      );
      assert.ok(confirmCancelBtn);
      await dom.click(confirmCancelBtn);
      assert.ok(
        apiCalls.some((c) => c.method === 'POST' && c.url.endsWith('/api/plans/plan_iso/cancel')),
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('displays group routing tier/adapterId/latencyMs and HandoffModal extractionMode (llm vs fallback)', async () => {
    const groupCh: Channel = {
      id: 'ch_grp_route',
      workspaceId: 'ws_p3',
      type: 'group',
      title: '路由测试房',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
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

      const handoffQuickBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('提炼需求卡'),
      );
      assert.ok(handoffQuickBtn);
      await dom.click(handoffQuickBtn);
      assert.ok(dom.container.querySelector('[role="dialog"]'));

      const extractBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('从群聊房间提炼'),
      );
      assert.ok(extractBtn);
      await dom.click(extractBtn);
      assert.match(dom.container.textContent ?? '', /提炼方式：规则兜底/);

      await dom.click(extractBtn);
      assert.match(dom.container.textContent ?? '', /提炼方式：LLM 提炼/);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('Phase 3 v4: SettingsView Roster CRUD, Smart Auto-Collapse, Draft Preservation & Dialog A11y', () => {
  it('SettingsView edits existing RosterAgent (monogram, domain, canDelegate, reasoningEffort) and persists via PATCH', async () => {
    const patchCalls: Array<Record<string, unknown>> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p3',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/roster-agents/ag_backend') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchCalls.push(body);
          return makeJsonResponse(200, {
            agent: { ...sampleAgents[1]!, ...body },
          });
        }
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-01T10:00:00.000Z',
            cached: false,
            engines: [
              {
                adapterId: 'codex',
                displayName: 'OpenAI Codex',
                executable: true,
                installed: true,
                executablePath: 'codex.cmd',
                version: '0.172.0',
                authStatus: 'authenticated',
                credentialSource: null,
                models: ['gpt-5.3-codex'],
                defaultModel: 'gpt-5.3-codex',
                modelVariants: {},
                supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
                defaultEffort: 'medium',
                supportsManualModel: true,
                configSources: [],
                quota: null,
                probedAt: '2026-12-01T10:00:00.000Z',
                error: null,
              },
            ],
            readonlyIntegrations: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      activeView: 'settings',
      settingsSection: 'roster',
      rosterAgents: [...sampleAgents],
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(SettingsView));
      const backendBtn = Array.from(dom.container.querySelectorAll('button.session-row')).find((b) =>
        b.textContent?.includes('后端执行者'),
      );
      assert.ok(backendBtn);
      await dom.click(backendBtn);

      const effortSelect = dom.container.querySelector(
        '#roster-effort-select',
      ) as HTMLSelectElement | null;
      const monoInput = dom.container.querySelector(
        '#roster-monogram-input',
      ) as HTMLInputElement | null;
      assert.ok(effortSelect && monoInput);
      await dom.setSelectValue(effortSelect, 'xhigh');
      await dom.setInputValue(monoInput, 'BX');

      const saveBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '保存修改',
      );
      assert.ok(saveBtn);
      await dom.click(saveBtn);

      assert.equal(patchCalls.length, 1);
      assert.equal(patchCalls[0]?.['monogram'], 'BX');
      assert.equal(patchCalls[0]?.['reasoningEffort'], 'xhigh');
    } finally {
      await dom.cleanup();
    }
  });

  it('auto-collapses diff pane on group rooms, preserves composerDraft across Settings Esc exit, and traps Modal/Drawer focus', async () => {
    const groupCh: Channel = {
      id: 'ch_group_auto',
      workspaceId: 'ws_p3',
      type: 'group',
      title: '纯群聊房间',
      pinned: false,
      activeScenarioId: null,
      isolationMode: 'worktree',
      rfcRule: 'debate',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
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
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-12-02T01:00:00.000Z',
            cached: true,
            engines: [],
            readonlyIntegrations: [],
          });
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
          scenarios: [],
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
      diffPaneCollapsed: false,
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

      // Select group room -> diff pane auto-collapses
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_group_auto' });
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().diffPaneCollapsed, true);
      assert.ok(dom.container.querySelector('#diff-pane.is-collapsed'));

      // Type composer draft -> open Settings -> press Esc -> draft preserved
      const composer = dom.container.querySelector('#composer-input') as HTMLTextAreaElement | null;
      assert.ok(composer);
      await dom.setInputValue(composer, 'Preserved Studio Draft');
      assert.equal(useAppStore.getState().composerDraft, 'Preserved Studio Draft');

      const settingsBtn = dom.container.querySelector('button.sidebar-settings-trigger');
      assert.ok(settingsBtn);
      await dom.click(settingsBtn);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.ok(dom.container.querySelector('#view-workspaces.is-inactive'));

      await act(async () => {
        dom.window.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }));
        await flushMicrotasks();
      });
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useAppStore.getState().composerDraft, 'Preserved Studio Draft');
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement | null)?.value,
        'Preserved Studio Draft',
      );

      // Verify Modal focus trap & Escape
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

      const baseNow = new Date('2026-12-02T14:35:00.000Z');
      assert.equal(formatRelativeTime('2026-12-02T14:34:30.000Z', baseNow), '刚刚');
      assert.equal(formatRelativeTime('2026-12-02T14:25:00.000Z', baseNow), '10 分钟前');
      assert.match(formatFullTimestamp('2026-12-02T14:34:30.000Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    } finally {
      await dom.cleanup();
    }
  });
});
