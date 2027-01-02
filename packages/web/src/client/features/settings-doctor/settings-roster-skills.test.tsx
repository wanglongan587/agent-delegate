import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  ChannelMember,
  DriversModelsResponse,
  RosterAgent,
  Skill,
  Workspace,
} from '@agent-delegate/contracts';
import { App } from '../../app/App.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from '../../shared/api/auth.js';
import { setSharedApiClient, useAppStore } from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { useInboxStore } from '../../app/inbox/inbox-store.js';
import { usePaletteStore } from '../../shared/state/palette-store.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useReviewStore } from '../diff-review/model.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flush(ticks = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  });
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
  readonly win: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  key(key: string, init?: KeyboardEventInit): Promise<void>;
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
  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_2c2');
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
    async setSelectValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (desc?.set !== undefined) desc.set.call(el, value);
        else el.value = value;
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flush();
      });
    },
    async key(key, init = {}) {
      await act(async () => {
        globalThis.window.dispatchEvent(
          new globalThis.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
            ...init,
          }),
        );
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

const sampleWs: Workspace = {
  id: 'ws_2c2',
  name: 'aurora-studio',
  kind: 'git',
  repoPath: '/tmp/aurora-studio',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  linkedRepoDocPaths: [],
  memoryPath: '/tmp/mem/ws_2c2.md',
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const sampleSkills: readonly Skill[] = [
  {
    id: 'sk_parser',
    name: 'parser-boundary-guard',
    description: 'Check empty and CRLF inputs',
    skillMdPath: '/tmp/skills/parser/SKILL.md',
    source: 'builtin',
    originPath: null,
    hasTemplates: false,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  {
    id: 'sk_diff',
    name: 'worktree-safe-diff',
    description: 'Require real hunkKey before revert',
    skillMdPath: '/tmp/skills/diff/SKILL.md',
    source: 'builtin',
    originPath: null,
    hasTemplates: false,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  {
    id: 'sk_strict',
    name: 'ts-strict-check',
    description: 'Run tsc clean checks',
    skillMdPath: '/tmp/skills/strict/SKILL.md',
    source: 'builtin',
    originPath: null,
    hasTemplates: false,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
];

const sampleRoles: readonly RosterAgent[] = [
  {
    id: 'ag_first',
    displayName: '主控架构师',
    avatar: null,
    monogram: null,
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: '负责需求拆解与架构评审。',
    specialtySummary: '负责需求拆解与架构评审。',
    canDelegate: true,
    defaultTrustMode: 'sandbox_smart',
    domain: 'engineering',
    skillIds: ['sk_parser'],
    mcpRefs: [],
    memoPath: null,
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  {
    id: 'ag_second',
    displayName: '后端执行者',
    avatar: null,
    monogram: null,
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    personaPrompt: '负责核心服务实现与测试。',
    specialtySummary: '负责核心服务实现与测试。',
    canDelegate: true,
    defaultTrustMode: 'strict',
    domain: 'engineering',
    skillIds: ['sk_parser'],
    mcpRefs: [],
    memoPath: null,
    isBuiltinPreset: false,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  {
    id: 'ag_third',
    displayName: '安全合规审阅',
    avatar: null,
    monogram: null,
    adapterId: 'opencode',
    model: null,
    reasoningEffort: 'medium',
    personaPrompt: '审查权限边界与外部调用。',
    specialtySummary: '审查权限边界与外部调用。',
    canDelegate: true,
    defaultTrustMode: 'strict',
    domain: 'engineering',
    skillIds: [],
    mcpRefs: [],
    memoPath: null,
    isBuiltinPreset: false,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
];

const chDirect: Channel = {
  id: 'ch_direct_2c2',
  workspaceId: 'ws_2c2',
  type: 'planner',
  title: '引擎故障排查会话',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: null,
  sessionAdapterOverride: 'codex',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_second',
  activePlanId: null,
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const chGroup: Channel = {
  id: 'ch_group_2c2',
  workspaceId: 'ws_2c2',
  type: 'group',
  title: '架构圆桌群聊',
  pinned: false,
  isolationMode: 'local',
  defaultResponderMode: 'auto',
  defaultResponderMemberId: null,
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const sampleGroupMembers: readonly ChannelMember[] = [
  {
    channelId: 'ch_group_2c2',
    rosterAgentId: 'ag_first',
    roleInRoom: '主持人',
    addedAt: '2026-12-14T00:00:00.000Z',
  },
  {
    channelId: 'ch_group_2c2',
    rosterAgentId: 'ag_second',
    roleInRoom: '后端实现',
    addedAt: '2026-12-14T00:00:00.000Z',
  },
];

const sampleDriversModels: DriversModelsResponse = {
  probedAt: '2026-12-14T00:00:00.000Z',
  cached: false,
  engines: [
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/claude',
      version: '2.1.0',
      authStatus: 'authenticated',
      credentialSource: 'keychain',
      models: ['claude-sonnet-4-5'],
      defaultModel: 'claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: {
        adapterId: 'claude-code',
        fetchedAt: '2026-12-14T00:00:00.000Z',
        primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: null },
        secondary: null,
      },
      probedAt: '2026-12-14T00:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'codex',
      displayName: 'OpenAI Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '0.172.0',
      authStatus: 'unauthenticated',
      credentialSource: null,
      models: ['gpt-5.3-codex'],
      defaultModel: 'gpt-5.3-codex',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-14T00:00:00.000Z',
      error: '请先执行 codex login 登录',
    },
    {
      adapterId: 'opencode',
      displayName: 'OpenCode',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/opencode',
      version: '1.0.0',
      authStatus: 'authenticated',
      credentialSource: null,
      models: [],
      defaultModel: null,
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-14T00:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

function resetStores(): void {
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useInboxStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
  useWorkbenchStore.getState().reset();
}

afterEach(() => {
  resetStores();
});

function baseFetchResponse(url: string, roles: readonly RosterAgent[] = sampleRoles): Response {
  if (url.endsWith('/api/health')) {
    return makeJsonResponse(200, {
      ok: true,
      pid: 1,
      version: '0.1.0',
      uptimeMs: 1000,
      sqliteWal: true,
      supervisorBackend: 'process_group',
      latestSeqId: 1,
      daemonInstanceId: 'inst_2c2',
    });
  }
  if (url.includes('/api/runtime/status')) {
    return makeJsonResponse(200, {
      activeRuns: 0,
      perAdapterActive: {},
      runningSubtasks: [],
      latestSeqId: 1,
    });
  }
  if (url.includes('/api/drivers/models')) {
    return makeJsonResponse(200, sampleDriversModels);
  }
  if (url.includes('/api/doctor')) {
    return makeJsonResponse(200, {
      ok: true,
      scannedAt: '2026-12-14T00:00:00.000Z',
      host: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0',
        nodeVersion: 'v22.0.0',
        isWsl: false,
      },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: '/tmp/state',
      git: { installed: true, executablePath: 'git', version: '2.43.0' },
      adapters: [],
      readyAdapterCount: 2,
      totalAdapterCount: 3,
    });
  }
  if (url.includes('/api/permissions')) {
    return makeJsonResponse(200, { requests: [] });
  }
  if (url.includes('/api/room-templates')) {
    return makeJsonResponse(200, { templates: [] });
  }
  if (url.includes('/api/scenarios')) {
    return makeJsonResponse(200, { scenarios: [] });
  }
  if (url.includes('/api/events')) {
    return makeJsonResponse(200, { events: [] });
  }
  if (url.includes('/api/workspaces/ws_2c2/channels')) {
    return makeJsonResponse(200, { channels: [chDirect, chGroup] });
  }
  if (url.includes('/api/workspaces/ws_2c2/plans')) {
    return makeJsonResponse(200, { plans: [] });
  }
  if (url.includes('/api/workspaces/ws_2c2/worktrees')) {
    return makeJsonResponse(200, {
      workspaceId: 'ws_2c2',
      maxSlots: 8,
      activeCount: 0,
      worktreeInclude: [],
      snapshots: [],
    });
  }
  if (url.includes('/api/workspaces/ws_2c2/diff')) {
    return makeJsonResponse(200, {
      workspaceId: 'ws_2c2',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: '所有更改',
      files: [],
      totalAdditions: 0,
      totalDeletions: 0,
      marks: [],
      generatedAt: '2026-12-14T00:00:00.000Z',
      targetPath: '/tmp/aurora-studio',
      targetBranch: 'main',
      availableRoleCodes: [],
      truncated: false,
    });
  }
  if (url.includes('/api/workspaces/ws_2c2/memory')) {
    return makeJsonResponse(200, {
      memory: {
        workspaceId: 'ws_2c2',
        contentMarkdown: '# Workspace rules\n',
        filePath: '/tmp/mem/ws_2c2.md',
        syncedRepoDocPath: null,
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
    });
  }
  if (url.includes('/api/workspaces')) {
    return makeJsonResponse(200, { workspaces: [sampleWs] });
  }
  if (url.includes('/memo')) {
    return makeJsonResponse(200, {
      memo: {
        agentId: 'ag_second',
        contentMarkdown: '',
        filePath: '/tmp/memo.md',
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
    });
  }
  if (url.includes('/api/roster-agents')) {
    return makeJsonResponse(200, { agents: roles });
  }
  if (url.includes('/api/skills')) {
    return makeJsonResponse(200, { skills: sampleSkills });
  }
  if (url.includes('/api/channels/') && url.includes('/messages')) {
    return makeJsonResponse(200, { messages: [] });
  }
  if (url.includes('/api/channels/ch_group_2c2')) {
    return makeJsonResponse(200, { channel: chGroup, members: sampleGroupMembers, sessions: [] });
  }
  return makeJsonResponse(200, {});
}

describe('2C-2 Settings, Roster, Skills Binding, Unsaved Guard, Engine Recovery & Group Members', () => {
  it('opens non-first role by exact role.id from Cmd+K, binds & unbinds skillIds, handles save failure + retry, persists on reload, and hides duplicate left settings nav', async () => {
    const persistedRoles = sampleRoles.map((r) => ({ ...r, skillIds: [...r.skillIds] }));
    let failNextPatch = true;
    const patchPayloads: Array<Record<string, unknown>> = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/roster-agents/ag_second') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchPayloads.push(body);
          if (failNextPatch) {
            failNextPatch = false;
            return makeJsonResponse(500, { message: '磁盘繁忙，保存失败' });
          }
          const target = persistedRoles.find((r) => r.id === 'ag_second')!;
          Object.assign(target, body);
          return makeJsonResponse(200, { agent: { ...target } });
        }
        return baseFetchResponse(url, persistedRoles);
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      token: 'tok_2c2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: persistedRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c2: [chDirect, chGroup] },
      selectedChannelId: 'ch_direct_2c2',
      messagesByChannel: { ch_direct_2c2: [], ch_group_2c2: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // Duplicate footer health trigger must be removed
      assert.equal(dom.container.querySelector('.sidebar-health-trigger'), null);

      // Open Cmd+K and select NON-FIRST role ag_second (后端执行者)
      await dom.key('k', { ctrlKey: true });
      const roleItem = dom.container.querySelector('[data-palette-id="role:ag_second"]');
      assert.ok(roleItem, 'Cmd+K must list non-first role by role:id');
      await dom.click(roleItem);
      await flush(10);

      // Must be in settings with NO duplicate left settings sidebar, top-row categories present, and ag_second selected!
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(
        dom.container.querySelector('#left-sidebar'),
        null,
        'Settings must not render a second left sidebar',
      );
      assert.ok(dom.container.querySelector('.settings-category-bar'));
      assert.equal(
        (dom.container.querySelector('#roster-name-input') as HTMLInputElement).value,
        '后端执行者',
        'Must select exact non-first role ag_second, NOT first role',
      );
      assert.equal(
        dom.container
          .querySelector('button[data-agent-id="ag_second"]')
          ?.getAttribute('aria-current'),
        'true',
      );

      // Bind sk_diff and unbind sk_parser via prototype toggle chips
      const bindDiffBtn = dom.container.querySelector('button[data-skill-id="sk_diff"]')!;
      assert.ok(bindDiffBtn);
      assert.equal(bindDiffBtn.getAttribute('aria-pressed'), 'false');
      await dom.click(bindDiffBtn);
      assert.ok(dom.container.querySelector('[data-bound-skill-id="sk_diff"]'));
      assert.equal(bindDiffBtn.getAttribute('aria-pressed'), 'true');

      const unbindParserBtn = dom.container.querySelector(
        'button[data-unbind-skill-id="sk_parser"]',
      )!;
      await dom.click(unbindParserBtn);
      assert.equal(dom.container.querySelector('[data-bound-skill-id="sk_parser"]'), null);
      assert.equal(
        dom.container
          .querySelector('button[data-skill-id="sk_parser"]')
          ?.getAttribute('aria-pressed'),
        'false',
      );
      assert.equal(
        dom.container
          .querySelector('[data-roster-save-status]')
          ?.getAttribute('data-roster-save-status'),
        'dirty',
      );

      // First save fails -> stays honest with alert + retry button, draft preserved
      await dom.click(dom.container.querySelector('#btn-roster-save')!);
      await flush(8);
      assert.equal(patchPayloads.length, 1);
      assert.deepEqual(patchPayloads[0]?.['skillIds'], ['sk_diff']);
      assert.ok(dom.container.querySelector('.roster-error-bar'));
      const retryBtn = dom.container.querySelector('#btn-roster-retry-save')!;
      assert.ok(retryBtn);

      // Retry succeeds -> shows saved feedback near bottom controls
      await dom.click(retryBtn);
      await flush(8);
      assert.equal(patchPayloads.length, 2);
      assert.equal(
        dom.container
          .querySelector('[data-roster-save-status]')
          ?.getAttribute('data-roster-save-status'),
        'saved',
      );
      assert.match(
        dom.container.querySelector('[data-roster-save-status]')?.textContent ?? '',
        /已绑定 1 项技能/,
      );

      // Return to original session via Esc -> restores ch_direct_2c2
      await dom.key('Escape');
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_direct_2c2');

      // Re-open ag_second after simulated reload -> persisted skillIds ['sk_diff'] hydrated!
      await act(async () => {
        useAppStore.getState().openSettings('roster', { roleId: 'ag_second' });
      });
      await flush(8);
      assert.ok(dom.container.querySelector('[data-bound-skill-id="sk_diff"]'));
      assert.equal(dom.container.querySelector('[data-bound-skill-id="sk_parser"]'), null);
    } finally {
      await dom.cleanup();
    }
  });

  it('blocks saving a delegating roster role on an engine without Planner MCP tools until delegation is turned off', async () => {
    const patchPayloads: Array<Record<string, unknown>> = [];
    const persistedRoles: RosterAgent[] = sampleRoles.map((r) => ({
      ...r,
      skillIds: [...r.skillIds],
    }));

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/roster-agents/ag_first') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchPayloads.push(body);
          const target = persistedRoles.find((r) => r.id === 'ag_first')!;
          Object.assign(target, body);
          return makeJsonResponse(200, { agent: { ...target } });
        }
        return baseFetchResponse(url, persistedRoles);
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      token: 'tok_2c2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: persistedRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c2: [chDirect, chGroup] },
      selectedChannelId: 'ch_direct_2c2',
      messagesByChannel: { ch_direct_2c2: [], ch_group_2c2: [] },
    });

    const dom = await createDomCtx();
    try {
      useAppStore.getState().openSettings('roster', { roleId: 'ag_first' });
      await dom.render(createElement(App));
      await flush(10);

      const adapterSelect = dom.container.querySelector(
        '#roster-adapter-select',
      ) as HTMLSelectElement;
      assert.ok(adapterSelect, 'adapter select must render');
      const delegateToggle = dom.container.querySelector(
        '#roster-can-delegate',
      ) as HTMLInputElement;
      assert.ok(delegateToggle, 'can-delegate toggle must render');
      assert.equal(delegateToggle.checked, true, 'ag_first is a delegating role');

      // Bind the delegating role to pi (no MCP transport) -> inline warning + save blocked.
      await dom.setSelectValue(adapterSelect, 'pi');
      await flush(6);
      const warning = dom.container.querySelector('#roster-planner-incompat-warning');
      assert.ok(warning, 'planner-incompatible adapter must surface an inline warning');
      assert.match(warning.textContent ?? '', /不支持 Planner MCP/);
      assert.equal(
        (dom.container.querySelector('#btn-roster-save') as HTMLButtonElement).disabled,
        true,
        'save must stay blocked while delegation is on with a planner-incompatible adapter',
      );
      await dom.click(dom.container.querySelector('#btn-roster-save')!);
      await flush(6);
      assert.equal(patchPayloads.length, 0, 'blocked save must not hit the API');

      // Turning delegation off makes pi legal (specialist role): warning clears and save persists canDelegate=false.
      await dom.click(delegateToggle);
      await flush(6);
      assert.equal(delegateToggle.checked, false);
      assert.equal(dom.container.querySelector('#roster-planner-incompat-warning') === null, true);
      assert.equal(
        (dom.container.querySelector('#btn-roster-save') as HTMLButtonElement).disabled,
        false,
      );
      await dom.click(dom.container.querySelector('#btn-roster-save')!);
      await flush(10);
      assert.equal(patchPayloads.length, 1);
      assert.equal(patchPayloads[0]?.['adapterId'], 'pi');
      assert.equal(patchPayloads[0]?.['canDelegate'], false);
    } finally {
      await dom.cleanup();
    }
  });

  it('allows saving a delegating pi role when doctorReport reports Pi built-in MCP support', async () => {
    const patchPayloads: Array<Record<string, unknown>> = [];
    const persistedRoles: RosterAgent[] = sampleRoles.map((r) => ({
      ...r,
      skillIds: [...r.skillIds],
    }));

    const piMcpDoctorReport = {
      ok: true,
      scannedAt: '2026-12-24T00:00:00.000Z',
      host: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0',
        nodeVersion: '22.19.0',
        isWsl: false,
      },
      supervisorBackend: 'process_group' as const,
      sqliteWal: true,
      stateDir: '/tmp/ad-state',
      git: { installed: true, executablePath: 'git', version: '2.47.0' },
      adapters: [
        {
          adapterId: 'pi' as const,
          installed: true,
          executablePath: 'pi',
          version: '1.11.0',
          authStatus: 'authenticated' as const,
          availableModels: ['magpie/group/dynamic'],
          capabilities: {
            interactiveApproval: true,
            mcpStreamableHttp: true,
            mcpStdio: true,
            persistentProcess: true,
          },
        },
      ],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/doctor')) {
          return makeJsonResponse(200, piMcpDoctorReport);
        }
        if (url.includes('/api/roster-agents/ag_first') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchPayloads.push(body);
          const target = persistedRoles.find((r) => r.id === 'ag_first')!;
          Object.assign(target, body);
          return makeJsonResponse(200, { agent: { ...target } });
        }
        return baseFetchResponse(url, persistedRoles);
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      token: 'tok_2c2',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: persistedRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
      doctorReport: piMcpDoctorReport,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c2: [chDirect, chGroup] },
      selectedChannelId: 'ch_direct_2c2',
      messagesByChannel: { ch_direct_2c2: [], ch_group_2c2: [] },
    });

    const dom = await createDomCtx();
    try {
      useAppStore.getState().openSettings('roster', { roleId: 'ag_first' });
      await dom.render(createElement(App));
      await flush(10);

      const adapterSelect = dom.container.querySelector(
        '#roster-adapter-select',
      ) as HTMLSelectElement;
      const delegateToggle = dom.container.querySelector(
        '#roster-can-delegate',
      ) as HTMLInputElement;
      assert.equal(delegateToggle.checked, true);

      await dom.setSelectValue(adapterSelect, 'pi');
      await flush(6);
      assert.equal(dom.container.querySelector('#roster-planner-incompat-warning') === null, true);
      assert.equal(
        (dom.container.querySelector('#btn-roster-save') as HTMLButtonElement).disabled,
        false,
      );

      await dom.click(dom.container.querySelector('#btn-roster-save')!);
      await flush(10);
      assert.equal(patchPayloads.length, 1);
      assert.equal(patchPayloads[0]?.['adapterId'], 'pi');
      assert.equal(patchPayloads[0]?.['canDelegate'], true);
    } finally {
      await dom.cleanup();
    }
  });

  it('guards unsaved Roster changes against silent loss on Esc and category switch, and clears stale saved status on trust edit', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url) => baseFetchResponse(url),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_guard',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'settings',
      settingsSection: 'roster',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: sampleRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c2: [chDirect] },
      selectedChannelId: 'ch_direct_2c2',
      messagesByChannel: { ch_direct_2c2: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // Make an unsaved edit (switch trust mode to full_trust)
      const fullTrustRadio = dom.container.querySelector(
        'input[name="roster-trust"][value="full_trust"]',
      )!;
      await dom.click(fullTrustRadio);
      assert.equal(useAppStore.getState().unsavedDraftSource, 'roster');
      assert.match(
        dom.container.querySelector('#roster-editor-subtitle')?.textContent ?? '',
        /草稿未保存/,
      );

      // Pressing Esc must NOT silently exit Settings — must open unsaved guard dialog
      await dom.key('Escape');
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));

      // Choosing "继续编辑" keeps user in Settings with unsaved trust selection intact
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(dom.container.querySelector('#unsaved-changes-dialog'), null);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(
        (
          dom.container.querySelector(
            'input[name="roster-trust"][value="full_trust"]',
          ) as HTMLInputElement
        ).checked,
        true,
      );

      // Switching top-row category ("引擎管理") also triggers guard dialog
      await dom.click(dom.container.querySelector('[data-settings-section="engines"]')!);
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      assert.equal(useAppStore.getState().settingsSection, 'roster');

      // Confirm discard -> switches to engines cleanly
      await dom.click(dom.container.querySelector('#btn-unsaved-discard')!);
      assert.equal(useAppStore.getState().settingsSection, 'engines');
      assert.equal(useAppStore.getState().unsavedDraftSource, null);
    } finally {
      await dom.cleanup();
    }
  });

  it('restores selected row and list scroll position on narrow <=1023px RosterView detail -> list return', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url) => baseFetchResponse(url),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_narrow',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'settings',
      settingsSection: 'roster',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: sampleRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
    });

    const dom = await createDomCtx(800, 720);
    try {
      await dom.render(createElement(App));
      const scroller = dom.container.querySelector('.roster-list-scroller') as HTMLElement;
      assert.ok(scroller, 'Narrow viewport starts in role list mode');
      scroller.scrollTop = 128;

      const thirdRow = dom.container.querySelector('button[data-agent-id="ag_third"]')!;
      await dom.click(thirdRow);
      await flush(6);
      assert.ok(
        dom.container.querySelector('#btn-roster-back-list'),
        'Must enter detail view on narrow',
      );
      assert.equal(
        (dom.container.querySelector('#roster-name-input') as HTMLInputElement).value,
        '安全合规审阅',
      );

      // Return to list -> restores scrollTop and aria-current on ag_third
      await dom.click(dom.container.querySelector('#btn-roster-back-list')!);
      await flush(6);
      const restoredScroller = dom.container.querySelector('.roster-list-scroller') as HTMLElement;
      assert.ok(restoredScroller);
      assert.equal(restoredScroller.scrollTop, 128);
      assert.equal(
        dom.container
          .querySelector('button[data-agent-id="ag_third"]')
          ?.getAttribute('aria-current'),
        'true',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('recovers from unavailable engine directly from composer to EnginesView and returns to original session + opens group members from Cmd+K', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url) => baseFetchResponse(url),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_eng',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: sampleRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c2: [chDirect, chGroup] },
      selectedChannelId: 'ch_direct_2c2',
      channelMembers: { ch_group_2c2: [...sampleGroupMembers] },
      messagesByChannel: { ch_direct_2c2: [], ch_group_2c2: [] },
      draftByChannelId: { ch_direct_2c2: '保留的故障排查草稿' },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // Composer shows engine unavailable recovery banner with direct "检查引擎" button even when fallback exists
      const openEnginesBtn = dom.container.querySelector('#btn-composer-open-engines')!;
      assert.ok(
        openEnginesBtn,
        'Composer must offer direct link to engine settings when unavailable',
      );
      await dom.click(openEnginesBtn);
      await flush(6);

      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(useAppStore.getState().settingsSection, 'engines');
      assert.ok(
        dom.container.querySelector('[data-engine-row="codex"].is-highlighted'),
        'EnginesView must highlight the unavailable codex engine row',
      );

      // Return via StageHeader back button -> restores original channel and draft!
      await dom.click(dom.container.querySelector('#btn-stage-back')!);
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_direct_2c2');
      assert.equal(useChatStore.getState().draftByChannelId['ch_direct_2c2'], '保留的故障排查草稿');

      // Switch to group channel and open RoomMembersModal via Cmd+K ("管理群成员与回复策略")
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_group_2c2' });
        await flush(4);
      });
      await dom.key('k', { ctrlKey: true });
      const roomMembersCmd = dom.container.querySelector('[data-palette-id="action:room-members"]');
      assert.ok(roomMembersCmd);
      await dom.click(roomMembersCmd);
      await flush(6);
      assert.match(dom.container.textContent ?? '', /群成员与默认回复 · 架构圆桌群聊/);
      // Zero blue-dot adapterId badges inside RoomMembersModal
      assert.equal(dom.container.querySelectorAll('.modal-dialog .badge-dot').length, 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('prevents zombie discarded drafts on Settings re-entry and guards Mod+2/3, Cmd+K, LeftSidebar, and MemoryRulesView doc switches', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url) => baseFetchResponse(url),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_guard_full',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'settings',
      settingsSection: 'roster',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: sampleRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c2: [chDirect, chGroup] },
      selectedChannelId: 'ch_direct_2c2',
      messagesByChannel: { ch_direct_2c2: [], ch_group_2c2: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // Dirty Roster form
      const nameInput = dom.container.querySelector('#roster-name-input') as HTMLInputElement;
      await dom.setInputValue(nameInput, '临时未保存角色名');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'roster');

      // Mod+3 while dirty must open UnsavedChangesDialog (not silently switch to assets)
      await dom.key('3', { ctrlKey: true });
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(dom.container.querySelector('#unsaved-changes-dialog'), null);

      // Mod+2 while dirty must also open UnsavedChangesDialog
      await dom.key('2', { ctrlKey: true });
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);

      // Cmd+K toggle-syslog while dirty must also open UnsavedChangesDialog
      await dom.key('k', { ctrlKey: true });
      const syslogItem = dom.container.querySelector('[data-palette-id="action:syslog"]');
      assert.ok(syslogItem);
      await dom.click(syslogItem);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));

      // Confirm discard via Esc exit -> re-enter Settings -> discarded edit must NOT reappear as zombie draft!
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      await dom.key('Escape');
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-discard')!);
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useAppStore.getState().unsavedDraftSource, null);

      await act(async () => {
        useAppStore.getState().openSettings('roster');
        await flush(6);
      });
      const freshInput = dom.container.querySelector('#roster-name-input') as HTMLInputElement;
      assert.equal(
        freshInput.value,
        '主控架构师',
        'Re-entering Settings after discard must hydrate persisted role, not zombie draft',
      );
      assert.equal(useAppStore.getState().unsavedDraftSource, null);

      // Switch to MemoryRulesView (assets) via Ctrl+4 shortcut -> edit doc 1 -> guard LeftSidebar channel click AND doc 2 edit click
      await dom.key('4', { ctrlKey: true });
      await dom.click(dom.container.querySelector('[data-act=manual-memory]')!);
      await flush(10);
      assert.equal(useAppStore.getState().activeView, 'assets');

      const wsEditBtn = dom.container.querySelector('button[data-edit-key="ws:ws_2c2"]');
      assert.ok(wsEditBtn, 'Workspace memory edit button should render');
      await dom.click(wsEditBtn);
      const wsEditor = dom.container.querySelector(
        '#assets-editor-ws-ws_2c2',
      ) as HTMLTextAreaElement;
      assert.ok(wsEditor);
      await dom.setInputValue(wsEditor, '# Unsaved memory draft\n');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      // Clicking a channel in LeftSidebar while MemoryRulesView is dirty must trigger guard
      const channelBtn = dom.container.querySelector('.thread-item');
      assert.ok(channelBtn);
      await dom.click(channelBtn);
      assert.equal(useAppStore.getState().activeView, 'assets');
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);

      // Clicking edit on a second doc (memo:ag_first) while doc 1 is dirty must trigger guard
      const memoEditBtn = dom.container.querySelector('button[data-edit-key="memo:ag_first"]');
      assert.ok(memoEditBtn);
      await dom.click(memoEditBtn);
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(
        (dom.container.querySelector('#assets-editor-ws-ws_2c2') as HTMLTextAreaElement).value,
        '# Unsaved memory draft\n',
        'Staying must preserve doc 1 unsaved draft',
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('guards TodoDrawer thread jumps over dirty RosterView and clears MemoryRulesView drafts across workspace switches', async () => {
    const sampleWsB: Workspace = {
      ...sampleWs,
      id: 'ws_2c2_b',
      name: 'aurora-api',
      repoPath: '/tmp/aurora-api',
    };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c2',
      fetchImpl: async (url) => {
        if (url.includes('/api/permissions')) {
          return makeJsonResponse(200, {
            requests: [
              {
                requestId: 'req_guard_1',
                id: 'req_guard_1',
                status: 'pending',
                toolName: 'run_command',
                workspaceId: 'ws_2c2',
                channelId: 'ch_group_2c2',
                planId: null,
                subtaskId: null,
                runId: null,
                rosterAgentId: 'ag_second',
                args: { command: 'npm test' },
                reason: '运行测试',
                createdAt: '2026-12-14T00:00:00.000Z',
                resolvedAt: null,
                decision: null,
              },
            ],
          });
        }
        if (url.endsWith('/api/workspaces')) {
          return makeJsonResponse(200, { workspaces: [sampleWs, sampleWsB] });
        }
        if (url.includes('/api/workspaces/ws_2c2_b/memory')) {
          return makeJsonResponse(200, {
            memory: {
              workspaceId: 'ws_2c2_b',
              filePath: '/tmp/aurora-api/MEMORY.md',
              contentMarkdown: '# Workspace B memory\n',
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/workspaces/ws_2c2_b/channels')) {
          return makeJsonResponse(200, { channels: [] });
        }
        if (url.includes('/api/workspaces/ws_2c2_b/plans')) {
          return makeJsonResponse(200, { plans: [] });
        }
        if (url.includes('/api/workspaces/ws_2c2_b/worktrees')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_2c2_b',
            maxSlots: 8,
            activeCount: 0,
            worktreeInclude: [],
            snapshots: [],
          });
        }
        if (url.includes('/api/workspaces/ws_2c2_b/diff')) {
          return makeJsonResponse(200, {
            workspaceId: 'ws_2c2_b',
            workspaceKind: 'git',
            scope: 'working_tree',
            scopeLabel: '所有更改',
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
            marks: [],
            generatedAt: '2026-12-14T00:00:00.000Z',
            targetPath: '/tmp/aurora-api',
            targetBranch: 'main',
            availableRoleCodes: [],
            truncated: false,
          });
        }
        return baseFetchResponse(url);
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      token: 'tok_todo_guard',
      authStatus: 'authenticated',
      initialDataLoaded: true,
      activeView: 'settings',
      settingsSection: 'roster',
      workspaces: [sampleWs, sampleWsB],
      selectedWorkspaceId: 'ws_2c2',
      rosterAgents: sampleRoles.map((r) => ({ ...r })),
      skills: [...sampleSkills],
      driversModels: sampleDriversModels,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c2: [chDirect, chGroup], ws_2c2_b: [] },
      selectedChannelId: 'ch_direct_2c2',
      messagesByChannel: { ch_direct_2c2: [], ch_group_2c2: [] },
    });
    const permCard = {
      id: 'perm:req_guard_1',
      kind: 'permission' as const,
      blocking: true,
      requestId: 'req_guard_1',
      toolName: 'run_command',
      categoryLabel: '命令执行',
      what: 'npm test',
      impact: '读取并执行测试',
      command: 'npm test',
      targetPaths: [] as readonly string[],
      allowPaths: null,
      blockedReason: null,
      trustModeLabel: null,
      planStatusWord: null,
      workspaceId: 'ws_2c2',
      channelId: 'ch_group_2c2',
      planId: null,
      subtaskId: null,
      threadTitle: '架构圆桌群聊',
      agentLabel: '后端执行者',
      createdAt: '2026-12-14T00:00:00.000Z',
    };
    useInboxStore.setState({
      drawerOpen: false,
      focusedCardId: null,
      model: {
        cards: [permCard],
        blocking: [permCard],
        later: [],
        running: [],
        presenceByChannelId: { ch_group_2c2: 'attend' },
        attentionCount: 1,
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(App));

      // Dirty RosterView form
      const nameInput = dom.container.querySelector('#roster-name-input') as HTMLInputElement;
      await dom.setInputValue(nameInput, '待办跳转前未保存角色');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'roster');

      // Open TodoDrawer via header-attend-pill (D1-A) and click "前往会话" -> drawer closes and UnsavedChangesDialog opens
      await dom.click(dom.container.querySelector('[data-testid="header-attend-pill"]')!);
      const openThreadBtn = dom.container.querySelector('[data-act="open-thread"]');
      assert.ok(openThreadBtn, 'TodoDrawer permission card must render open-thread action');
      await dom.click(openThreadBtn);
      assert.equal(useInboxStore.getState().drawerOpen, false);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));

      // Stay preserves dirty edit
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.equal(
        (dom.container.querySelector('#roster-name-input') as HTMLInputElement).value,
        '待办跳转前未保存角色',
      );

      // Retry TodoDrawer jump and confirm discard -> navigates to target thread cleanly
      await dom.click(dom.container.querySelector('[data-testid="header-attend-pill"]')!);
      await dom.click(dom.container.querySelector('[data-act="open-thread"]')!);
      await dom.click(dom.container.querySelector('#btn-unsaved-discard')!);
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_group_2c2');

      // Enter MemoryRulesView (assets), dirty Workspace A memory, discard to switch to Workspace B, then switch back to A
      await dom.key('4', { ctrlKey: true });
      await dom.click(dom.container.querySelector('[data-act=manual-memory]')!);
      await flush(10);
      assert.equal(useAppStore.getState().activeView, 'assets');

      await dom.click(dom.container.querySelector('button[data-edit-key="ws:ws_2c2"]')!);
      const wsEditor = dom.container.querySelector(
        '#assets-editor-ws-ws_2c2',
      ) as HTMLTextAreaElement;
      await dom.setInputValue(wsEditor, '# Discarded Workspace A draft\n');
      assert.equal(useAppStore.getState().unsavedDraftSource, 'assets');

      const wsHeaderButtons = dom.container.querySelectorAll('.ws-header');
      assert.ok(wsHeaderButtons.length >= 2, 'Both workspaces should render in LeftSidebar');
      await dom.click(wsHeaderButtons[1]!);
      assert.ok(dom.container.querySelector('#unsaved-changes-dialog'));
      await dom.click(dom.container.querySelector('#btn-unsaved-stay')!);
      assert.equal(useAppStore.getState().activeView, 'assets');

      // Switch selectedWorkspaceId while staying mounted in assets -> then switch back to A:
      // discarded draft must NOT resurrect as a zombie draft!
      await act(async () => {
        useAppStore.getState().selectWorkspace('ws_2c2_b');
        await flush(8);
      });
      assert.equal(useAppStore.getState().activeView, 'assets');
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_2c2_b');
      assert.equal(useAppStore.getState().unsavedDraftSource, null);

      await act(async () => {
        useAppStore.getState().selectWorkspace('ws_2c2');
        await flush(8);
      });
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_2c2');
      assert.equal(
        dom.container.querySelector('#assets-editor-ws-ws_2c2'),
        null,
        'Discarded workspace memory draft must not resurrect on switch-back',
      );
      assert.equal(useAppStore.getState().unsavedDraftSource, null);
    } finally {
      await dom.cleanup();
    }
  });
});
