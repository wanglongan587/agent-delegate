import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  ChannelMember,
  DriversModelsResponse,
  Message,
  RosterAgent,
  Workspace,
} from '@agent-delegate/contracts';
import { CenterStream } from './CenterStream.js';
import { LeftSidebar } from './LeftSidebar.js';
import { RoomMembersModal } from '../features/rfc-room/index.js';
import { FirstRunView } from './FirstRunView.js';
import { ApiClient } from '../shared/api/api-client.js';
import { setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { createRoomChannel } from './channel-actions.js';
import { useChatStore } from '../features/thread-stream/model.js';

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
  onclose: ((ev: { readonly code?: string; readonly reason?: string }) => void) | null = null;
  addEventListener(): void {}
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

interface DomCtx {
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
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
    async submitForm(form) {
      await act(async () => {
        form.dispatchEvent(new globalThis.Event('submit', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flushMicrotasks(2);
      });
      container.remove();
      await win.close();
      for (const [key, desc] of prev) {
        if (desc === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    },
  };
}

const WS: Workspace = {
  id: 'ws_p1',
  name: 'P1 Workspace',
  kind: 'folder',
  repoPath: 'D:/tmp/p1',
  defaultBranch: null,
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: '2026-12-16T00:00:00.000Z',
  updatedAt: '2026-12-16T00:00:00.000Z',
};

function makeAgent(
  id: string,
  displayName: string,
  adapterId: RosterAgent['adapterId'],
  enabled = true,
): RosterAgent {
  return {
    id,
    displayName,
    avatar: null,
    monogram: null,
    domain: 'engineering',
    canDelegate: true,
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
    enabled,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
  } as RosterAgent;
}

function engineEntry(
  adapterId: RosterAgent['adapterId'],
  displayName: string,
  authStatus: 'authenticated' | 'unauthenticated',
  blocked: boolean,
): DriversModelsResponse['engines'][number] {
  return {
    adapterId,
    displayName,
    executable: true,
    installed: true,
    executablePath: `/bin/${adapterId}`,
    version: '1.0.0',
    authStatus,
    credentialSource: null,
    models: [`${adapterId}-model`],
    defaultModel: `${adapterId}-model`,
    modelVariants: {},
    supportedEfforts: ['medium'],
    defaultEffort: 'medium',
    supportsManualModel: false,
    configSources: [],
    quota: blocked
      ? {
          adapterId,
          fetchedAt: '2026-12-16T00:00:00.000Z',
          primary: null,
          secondary: null,
          blocked: true,
        }
      : null,
    probedAt: '2026-12-16T00:00:00.000Z',
    error: null,
  };
}

const MODELS: DriversModelsResponse = {
  probedAt: '2026-12-16T00:00:00.000Z',
  cached: false,
  engines: [
    engineEntry('claude-code', 'Claude Code', 'authenticated', false),
    engineEntry('codex', 'Codex', 'authenticated', true),
    engineEntry('opencode', 'OpenCode', 'unauthenticated', false),
    engineEntry('pi', 'Pi', 'authenticated', false),
  ],
  readonlyIntegrations: [],
};

const EMPTY_DOCTOR = {
  ok: true,
  scannedAt: '2026-12-16T00:00:00.000Z',
  host: {
    platform: 'win32',
    arch: 'x64',
    release: '10.0.0',
    nodeVersion: '22.0.0',
    isWsl: false,
  },
  supervisorBackend: 'process_group',
  sqliteWal: true,
  stateDir: 'D:/tmp/p1-state',
  git: { installed: true, executablePath: null, version: null },
  adapters: [],
  readyAdapterCount: 0,
  totalAdapterCount: 0,
};

function stubApi(): void {
  const api = new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_p1',
    fetchImpl: async (url) => {
      if (String(url).includes('/health')) {
        return new Response(JSON.stringify({ ok: true, daemonInstanceId: 'd1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  setSharedApiClient(api);
}

describe('P1 backlog web surfaces', { timeout: 60_000 }, () => {
  afterEach(() => {
    useChatStore.setState({
      channelsByWorkspace: {},
      selectedChannelId: null,
      channelMembers: {},
      messagesByChannel: {},
      liveStreamsByRunId: {},
    });
  });

  it('renders classified failure diagnostics for a persisted failed turn', async () => {
    stubApi();
    const channel: Channel = {
      id: 'ch_p1_fail',
      workspaceId: WS.id,
      type: 'planner',
      title: '失败诊断',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    } as Channel;
    const failure: Message = {
      id: 2,
      channelId: channel.id,
      senderType: 'system',
      senderAgentId: null,
      content: 'Error: 401 Unauthorized — not logged in',
      metadata: { adapterId: 'claude-code' },
      createdAt: '2026-12-16T00:00:02.000Z',
    } as Message;
    const quotaFailure: Message = {
      id: 3,
      channelId: channel.id,
      senderType: 'system',
      senderAgentId: null,
      content: 'Driver reported a failed turn.',
      metadata: { adapterId: 'codex', failureReason: 'rate_limited' },
      createdAt: '2026-12-16T00:00:03.000Z',
    } as Message;
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [makeAgent('ag_p1', 'Planner', 'claude-code')],
      driversModels: MODELS,
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [channel] },
      selectedChannelId: channel.id,
      messagesByChannel: { [channel.id]: [failure, quotaFailure] },
      liveStreamsByRunId: {},
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const card = dom.container.querySelector('[data-failure-category="auth"]');
      assert.ok(card !== null, 'failure card should expose auth category');
      assert.match(card!.textContent ?? '', /Claude Code 登录已失效或未登录/);
      assert.match(card!.textContent ?? '', /重新登录/);
      assert.match(card!.textContent ?? '', /查看原始错误/);
      const quotaCard = dom.container.querySelector('[data-failure-category="quota"]');
      assert.ok(quotaCard !== null, 'persisted explicit failureReason should classify as quota');
      assert.match(quotaCard!.textContent ?? '', /Codex 额度已用完或触发限流/);
    } finally {
      await dom.cleanup();
    }
  });

  it('renders classified failure diagnostics for a live failed stream', async () => {
    stubApi();
    const channel: Channel = {
      id: 'ch_p1_live_fail',
      workspaceId: WS.id,
      type: 'planner',
      title: '实时失败诊断',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    } as Channel;
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [makeAgent('ag_p1', 'Planner', 'pi')],
      driversModels: MODELS,
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [channel] },
      selectedChannelId: channel.id,
      messagesByChannel: { [channel.id]: [] },
      liveStreamsByRunId: {
        run_timeout_1: {
          runId: 'run_timeout_1',
          sessionId: 'sess_timeout_1',
          adapterId: 'pi',
          channelId: channel.id,
          workspaceId: WS.id,
          status: 'failed',
          text: '',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          usage: null,
          errorMessage: 'Driver run timed out after 120000ms.',
          failureReason: 'timed_out',
          startedAt: '2026-12-16T00:00:00.000Z',
          finishedAt: '2026-12-16T00:00:05.000Z',
        },
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const card = dom.container.querySelector('[data-failure-category="timeout"]');
      assert.ok(card !== null, 'live failure card should expose timeout category');
      assert.match(card!.textContent ?? '', /Pi 执行超时/);
      assert.match(card!.textContent ?? '', /查看原始错误/);
    } finally {
      await dom.cleanup();
    }
  });

  it('createRoomChannel uses only available roles and warns when fewer than two are available', async () => {
    const createBodies: Array<Record<string, unknown>> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p1',
      fetchImpl: async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        if (method === 'POST' && u.endsWith('/api/workspaces/ws_p1/channels')) {
          createBodies.push(body ?? {});
          const channel = {
            id: 'ch_quick_new',
            workspaceId: WS.id,
            type: 'group' as const,
            title: String(body?.['title'] ?? '新圆桌'),
            pinned: false,
            isolationMode: 'local' as const,
            defaultRoleId: null,
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            defaultResponderMode: 'auto' as const,
            defaultResponderMemberId: null,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          };
          return new Response(JSON.stringify({ channel }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.includes('/api/channels/ch_quick_new') && u.includes('/messages')) {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith('/api/channels/ch_quick_new')) {
          const channel = {
            id: 'ch_quick_new',
            workspaceId: WS.id,
            type: 'group' as const,
            title: '新圆桌',
            pinned: false,
            isolationMode: 'local' as const,
            defaultRoleId: null,
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            defaultResponderMode: 'auto' as const,
            defaultResponderMemberId: null,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          };
          return new Response(JSON.stringify({ channel, members: [], sessions: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    setSharedApiClient(api);
    useChatStore.setState({
      channelsByWorkspace: {},
      selectedChannelId: null,
      channelMembers: {},
      messagesByChannel: {},
    });
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [
        makeAgent('ag_room_claude', 'Room Claude', 'claude-code'),
        makeAgent('ag_room_codex', 'Room Codex', 'codex'),
        makeAgent('ag_room_opencode', 'Room OpenCode', 'opencode'),
        makeAgent('ag_room_pi', 'Room Pi', 'pi'),
      ],
      driversModels: MODELS,
      notifications: [],
    });
    await createRoomChannel(WS.id);
    assert.equal(createBodies.length, 1);
    const members = (createBodies[0]!['members'] ?? []) as Array<{ rosterAgentId: string }>;
    assert.deepEqual(
      members.map((m) => m.rosterAgentId),
      ['ag_room_claude', 'ag_room_pi'],
      'quota-blocked Codex and unauthenticated OpenCode must be excluded from quick room creation',
    );

    {
      const onlyOne = {
        ...MODELS,
        engines: [
          engineEntry('claude-code', 'Claude Code', 'authenticated', false),
          engineEntry('codex', 'Codex', 'authenticated', true),
          engineEntry('opencode', 'OpenCode', 'unauthenticated', false),
          engineEntry('pi', 'Pi', 'unauthenticated', false),
        ],
      };
      createBodies.length = 0;
      useAppStore.setState({
        workspaces: [WS],
        selectedWorkspaceId: WS.id,
        rosterAgents: [
          makeAgent('ag_room_claude', 'Room Claude', 'claude-code'),
          makeAgent('ag_room_codex', 'Room Codex', 'codex'),
        ],
        driversModels: onlyOne,
        notifications: [],
      });
      await createRoomChannel(WS.id);
      assert.equal(
        createBodies.length,
        0,
        'must not create a room with fewer than two available roles',
      );
      const notes = useAppStore.getState().notifications;
      assert.ok(notes.some((n) => n.level === 'warning' && /不可用/.test(n.message)));
    }
  });

  it('FirstRunView review intent creates a room using only available roles', async () => {
    const createBodies: Array<Record<string, unknown>> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p1',
      fetchImpl: async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : undefined;
        if (method === 'POST' && u.endsWith('/api/workspaces/ws_p1/channels')) {
          createBodies.push(body ?? {});
          const channel = {
            id: 'ch_firstrun_new',
            workspaceId: WS.id,
            type: 'group' as const,
            title: '新圆桌',
            pinned: false,
            isolationMode: 'local' as const,
            defaultRoleId: null,
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            defaultResponderMode: 'auto' as const,
            defaultResponderMemberId: null,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          };
          return new Response(JSON.stringify({ channel }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.includes('/api/doctor')) {
          return new Response(JSON.stringify(EMPTY_DOCTOR), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.includes('/api/channels/ch_firstrun_new') && u.includes('/messages')) {
          return new Response(JSON.stringify({ messages: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith('/api/channels/ch_firstrun_new')) {
          const channel = {
            id: 'ch_firstrun_new',
            workspaceId: WS.id,
            type: 'group' as const,
            title: '新圆桌',
            pinned: false,
            isolationMode: 'local' as const,
            defaultRoleId: null,
            sessionModelOverride: null,
            sessionEffortOverride: null,
            autoApprovePlans: false,
            defaultResponderMode: 'auto' as const,
            defaultResponderMemberId: null,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          };
          return new Response(JSON.stringify({ channel, members: [], sessions: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    setSharedApiClient(api);
    useChatStore.setState({
      channelsByWorkspace: {},
      selectedChannelId: null,
      channelMembers: {},
      messagesByChannel: {},
    });
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [
        makeAgent('ag_fr_claude', 'FR Claude', 'claude-code'),
        makeAgent('ag_fr_codex', 'FR Codex', 'codex'),
        makeAgent('ag_fr_pi', 'FR Pi', 'pi'),
      ],
      driversModels: MODELS,
      notifications: [],
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(FirstRunView));
      const reviewBtn = dom.container.querySelector('[data-intent="review"]');
      assert.ok(reviewBtn !== null);
      await dom.click(reviewBtn!);
      assert.equal(createBodies.length, 1);
      const members = (createBodies[0]!['members'] ?? []) as Array<{ rosterAgentId: string }>;
      assert.deepEqual(
        members.map((m) => m.rosterAgentId),
        ['ag_fr_claude', 'ag_fr_pi'],
        'FirstRunView review room must exclude quota-blocked Codex',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('renders one classified failure card for a failed live stream that already produced partial output', async () => {
    stubApi();
    const channel: Channel = {
      id: 'ch_p1_live_partial_fail',
      workspaceId: WS.id,
      type: 'planner',
      title: '部分输出失败诊断',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: null,
      activePlanId: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    } as Channel;
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [makeAgent('ag_p1', 'Planner', 'claude-code')],
      driversModels: MODELS,
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [channel] },
      selectedChannelId: channel.id,
      messagesByChannel: { [channel.id]: [] },
      liveStreamsByRunId: {
        run_partial_fail_1: {
          runId: 'run_partial_fail_1',
          sessionId: 'sess_partial_fail_1',
          adapterId: 'claude-code',
          channelId: channel.id,
          workspaceId: WS.id,
          status: 'failed',
          text: 'partial answer before failure',
          thinking: '',
          toolCalls: [],
          inspectedFiles: [],
          usage: null,
          errorMessage: '401 Unauthorized: not logged in',
          failureReason: null,
          startedAt: '2026-12-16T00:00:00.000Z',
          finishedAt: '2026-12-16T00:00:05.000Z',
        },
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterStream));
      const cards = dom.container.querySelectorAll('[data-failure-category="auth"]');
      assert.equal(cards.length, 1, 'exactly one classified failure card should render');
      assert.match(cards[0]!.textContent ?? '', /Claude Code 登录已失效或未登录/);
      assert.match(cards[0]!.textContent ?? '', /查看原始错误/);
      assert.match(dom.container.textContent ?? '', /partial answer before failure/);
    } finally {
      await dom.cleanup();
    }
  });

  it('warns about and disables unavailable members in the new group chat modal', async () => {
    stubApi();
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [
        makeAgent('ag_ready', 'Ready Claude', 'claude-code'),
        makeAgent('ag_blocked', 'Blocked Codex', 'codex'),
      ],
      driversModels: MODELS,
      activeView: 'workspaces',
    });
    useChatStore.setState({
      channelsByWorkspace: {},
      selectedChannelId: null,
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(LeftSidebar));
      const addBtn = dom.container.querySelector('[data-ws-add-for="ws_p1"]');
      assert.ok(addBtn !== null);
      await dom.click(addBtn!);
      const groupMenuItem = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('新建群聊'),
      );
      assert.ok(groupMenuItem !== undefined);
      await dom.click(groupMenuItem!);
      const warning = dom.container.querySelector('[data-group-availability-warning="true"]');
      assert.ok(warning !== null, 'unavailable-members warning should render');
      assert.match(warning!.textContent ?? '', /Blocked Codex（额度耗尽）/);
      const checkboxes = Array.from(
        dom.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
      );
      const blocked = checkboxes.find((el) =>
        el.closest('label')?.textContent?.includes('Blocked Codex'),
      );
      const ready = checkboxes.find((el) =>
        el.closest('label')?.textContent?.includes('Ready Claude'),
      );
      assert.equal(blocked?.disabled, true);
      assert.equal(ready?.disabled, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('re-checks availability at submit time so an unavailable member cannot satisfy the 2-member quota', async () => {
    const apiCalls: string[] = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p1',
      fetchImpl: async (url) => {
        const u = String(url);
        apiCalls.push(u);
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    setSharedApiClient(api);
    const allReadyModels: DriversModelsResponse = {
      ...MODELS,
      engines: [
        engineEntry('claude-code', 'Claude Code', 'authenticated', false),
        engineEntry('codex', 'Codex', 'authenticated', false),
        engineEntry('opencode', 'OpenCode', 'authenticated', false),
        engineEntry('pi', 'Pi', 'authenticated', false),
      ],
    };
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [
        makeAgent('ag_ready', 'Ready Claude', 'claude-code'),
        makeAgent('ag_blocked', 'Blocked Codex', 'codex'),
      ],
      driversModels: allReadyModels,
      activeView: 'workspaces',
    });
    useChatStore.setState({ channelsByWorkspace: {}, selectedChannelId: null });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(LeftSidebar));
      const addBtn = dom.container.querySelector('[data-ws-add-for="ws_p1"]');
      assert.ok(addBtn !== null);
      await dom.click(addBtn!);
      const groupMenuItem = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('新建群聊'),
      );
      assert.ok(groupMenuItem !== undefined);
      await dom.click(groupMenuItem!);
      const checkboxes = Array.from(
        dom.container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
      );
      assert.equal(checkboxes.length, 2);
      await dom.click(checkboxes[0]!);
      await dom.click(checkboxes[1]!);
      // Availability changes after selection but before submit: codex becomes quota-blocked.
      await act(async () => {
        useAppStore.setState({ driversModels: MODELS });
        await flushMicrotasks();
      });
      const form = dom.container.querySelector<HTMLFormElement>('#sidebar-create-group-form');
      assert.ok(form !== null);
      await dom.submitForm(form!);
      const channelPosts = apiCalls.filter(
        (url) => url.includes('/api/workspaces/ws_p1/channels') && url.endsWith('/channels'),
      );
      assert.equal(
        channelPosts.length,
        0,
        'submitting with only 1 available member must not create a room',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('marks an unavailable Lead and blocks adding an unavailable candidate in RoomMembersModal', async () => {
    stubApi();
    const channel: Channel = {
      id: 'ch_p1_group',
      workspaceId: WS.id,
      type: 'group',
      title: '治理房间',
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    } as Channel;
    const lead: ChannelMember = {
      channelId: channel.id,
      rosterAgentId: 'ag_lead',
      roleInRoom: null,
      addedAt: '2026-12-16T00:00:00.000Z',
    };
    const bob: ChannelMember = {
      channelId: channel.id,
      rosterAgentId: 'ag_bob',
      roleInRoom: null,
      addedAt: '2026-12-16T00:00:01.000Z',
    };
    useAppStore.setState({
      workspaces: [WS],
      selectedWorkspaceId: WS.id,
      rosterAgents: [
        makeAgent('ag_lead', 'Lead Codex', 'codex'),
        makeAgent('ag_bob', 'Bob Claude', 'claude-code'),
        makeAgent('ag_carol', 'Carol Codex', 'codex'),
        makeAgent('ag_dave', 'Dave Claude', 'claude-code'),
      ],
      driversModels: MODELS,
    });
    useChatStore.setState({
      channelsByWorkspace: { [WS.id]: [channel] },
      selectedChannelId: channel.id,
      channelMembers: { [channel.id]: [lead, bob] },
      messagesByChannel: { [channel.id]: [] },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(RoomMembersModal, {
          open: true,
          onClose: () => {},
          channelId: channel.id,
          channelTitle: channel.title,
        }),
      );
      const text = dom.container.textContent ?? '';
      assert.match(
        text,
        /当前 Lead：Lead Codex（当前不可用：额度耗尽；发言前将自动降级到首位可用成员）/,
      );
      const addCarol = dom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="添加成员 Carol Codex"]',
      );
      assert.ok(addCarol !== null);
      assert.equal(addCarol!.disabled, true);
      const addDave = dom.container.querySelector<HTMLButtonElement>(
        'button[aria-label="添加成员 Dave Claude"]',
      );
      assert.ok(addDave !== null, 'available candidate add button should exist');
      assert.equal(addDave!.disabled, false);
    } finally {
      await dom.cleanup();
    }
  });
});
