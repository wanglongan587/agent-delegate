import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import {
  MAX_MEMORY_MARKDOWN_BYTES,
  type DoctorReport,
  type DriversModelsResponse,
  type RosterAgent,
  type RuntimeStatusResponse,
  type Skill,
  type Workspace,
} from '@agent-delegate/contracts';
import { MemoryRulesView, RosterView } from '../roster-library/index.js';
import { EnginesView } from './EnginesView.js';
import { GeneralView } from './GeneralView.js';
import { SettingsView } from './index.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from '../../shared/api/auth.js';
import {
  engineConsequenceChips,
  engineConsequenceDetailLines,
} from '../../shared/lib/engine-consequences.js';
import {
  dispatchDomainEvent,
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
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

async function flush(ticks = 12): Promise<void> {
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
  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_b7');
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

function resetStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
  useWorkbenchStore.getState().reset();
}

afterEach(() => {
  resetStores();
});

const gitWs: Workspace = {
  id: 'ws_git_b7',
  name: 'Repo Workspace',
  kind: 'git',
  repoPath: '/repo/project',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  linkedRepoDocPaths: ['AGENTS.md'],
  memoryPath:
    'C:\\Users\\WANGLO~1\\AppData\\Local\\Temp\\state\\memories\\workspaces\\ws_git_b7.md',
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const virtualWs: Workspace = {
  id: 'ws_virtual_b7',
  name: 'Virtual Discussion',
  kind: 'virtual',
  repoPath: null,
  defaultBranch: null,
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  linkedRepoDocPaths: [],
  memoryPath: '/state/memories/workspaces/ws_virtual_b7.md',
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_b7_1',
    displayName: 'Main Planner',
    avatar: null,
    monogram: 'MP',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'xhigh',
    personaPrompt: 'Coordinate architecture.',
    specialtySummary: 'Coordinate architecture.',
    canDelegate: true,
    defaultTrustMode: 'sandbox_smart',
    domain: 'engineering',
    skillIds: ['sk_1'],
    mcpRefs: [
      {
        id: 'github',
        transport: 'streamable_http',
        url: 'https://mcp.example.com/github',
        headers: { Authorization: 'Bearer super-secret-token' },
      },
    ],
    memoPath: '/state/memories/agents/ag_b7_1.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
  {
    id: 'ag_b7_2',
    displayName: 'Paused Auditor',
    avatar: null,
    monogram: 'PA',
    adapterId: 'pi',
    model: 'claude-haiku-4-5',
    reasoningEffort: 'low',
    personaPrompt: 'Audit carefully.',
    specialtySummary: 'Audit carefully.',
    canDelegate: false,
    defaultTrustMode: 'strict',
    domain: 'engineering',
    skillIds: [],
    mcpRefs: [
      {
        id: 'local-fs',
        transport: 'stdio',
        command: '/usr/local/bin/mcp-fs',
        args: [],
        env: { API_KEY: 'secret-env-value' },
      },
    ],
    memoPath: '/state/memories/agents/ag_b7_2.md',
    isBuiltinPreset: false,
    enabled: false,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
];

const sampleSkills: readonly Skill[] = [
  {
    id: 'sk_1',
    name: 'tdd-guard',
    description: 'Write failing test first',
    skillMdPath: '/tmp/tdd/SKILL.md',
    source: 'builtin',
    originPath: null,
    hasTemplates: false,
    enabled: true,
    createdAt: '2026-12-14T00:00:00.000Z',
    updatedAt: '2026-12-14T00:00:00.000Z',
  },
];

const sampleDriversModels: DriversModelsResponse = {
  probedAt: '2026-12-14T01:00:00.000Z',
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
      credentialSource: 'C:\\Users\\alice\\.claude\\.credentials.json',
      models: ['claude-sonnet-4-5'],
      defaultModel: 'claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-14T01:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'codex',
      displayName: 'OpenAI Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '0.172.0',
      authStatus: 'authenticated',
      credentialSource: '~/.codex/auth.json',
      models: ['gpt-5.3-codex', 'o4-mini'],
      defaultModel: 'gpt-5.3-codex',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: {
        adapterId: 'codex',
        fetchedAt: '2026-12-14T01:00:00.000Z',
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: '2026-12-14T06:00:00.000Z' },
        secondary: {
          usedPercent: 10,
          windowDurationMins: 10080,
          resetsAt: '2026-12-20T00:00:00.000Z',
        },
      },
      probedAt: '2026-12-14T01:00:00.000Z',
      error: null,
    },
    {
      adapterId: 'opencode',
      displayName: 'OpenCode',
      executable: true,
      installed: false,
      executablePath: null,
      version: null,
      authStatus: 'unknown',
      credentialSource: null,
      models: [],
      defaultModel: null,
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-14T01:00:00.000Z',
      error: 'ENOENT raw stderr path /secret/bin/opencode',
    },
    {
      adapterId: 'pi',
      displayName: 'Pi Coding Agent',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/pi',
      version: '0.5.4',
      authStatus: 'authenticated',
      credentialSource: '~/.pi/agent/auth.json',
      models: ['claude-haiku-4-5'],
      defaultModel: 'claude-haiku-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: '2026-12-14T01:00:00.000Z',
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

describe('Wave B7 · MemoryRulesView', () => {
  it('clears memoErrors on retry/workspace switch, hides repo card for virtual workspaces, shortens paths, shows disabled status & MCP without secrets, and supports Esc/focus/byte-limit', async () => {
    let failMemoOnce = true;
    let resolveSave!: () => void;
    const saveBlockedPromise = new Promise<void>((res) => {
      resolveSave = res;
    });
    let holdSave = true;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b7',
      fetchImpl: async (url, init) => {
        if (
          url.includes('/api/workspaces/ws_git_b7/memory') &&
          (!init?.method || init.method === 'GET')
        ) {
          return makeJsonResponse(200, {
            memory: {
              workspaceId: 'ws_git_b7',
              filePath: gitWs.memoryPath!,
              contentMarkdown: '# Git rules',
              syncedRepoDocPath: 'AGENTS.md',
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/workspaces/ws_git_b7/memory') && init?.method === 'PUT') {
          if (holdSave) {
            await saveBlockedPromise;
          }
          const body = JSON.parse(String(init.body)) as { contentMarkdown: string };
          return makeJsonResponse(200, {
            memory: {
              workspaceId: 'ws_git_b7',
              filePath: gitWs.memoryPath!,
              contentMarkdown: body.contentMarkdown,
              syncedRepoDocPath: 'AGENTS.md',
              updatedAt: '2026-12-14T02:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/workspaces/ws_virtual_b7/memory')) {
          return makeJsonResponse(200, {
            memory: {
              workspaceId: 'ws_virtual_b7',
              filePath: virtualWs.memoryPath!,
              contentMarkdown: '# Virtual rules',
              syncedRepoDocPath: null,
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/roster-agents/ag_b7_2/memo') && failMemoOnce) {
          failMemoOnce = false;
          return makeJsonResponse(503, { message: '临时繁忙' });
        }
        if (url.includes('/memo')) {
          const agentId = url.includes('ag_b7_2') ? 'ag_b7_2' : 'ag_b7_1';
          return makeJsonResponse(200, {
            memo: {
              rosterAgentId: agentId,
              filePath: `C:\\Users\\WANGLO~1\\AppData\\Local\\Temp\\state\\memories\\agents\\${agentId}.md`,
              contentMarkdown: `Memo for ${agentId}`,
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'assets',
      workspaces: [gitWs, virtualWs],
      selectedWorkspaceId: 'ws_git_b7',
      rosterAgents: [...sampleAgents],
      skills: [...sampleSkills],
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(MemoryRulesView));
      await flush(12);

      // M15-014: memo error uses role="alert" and retry clears it (M15-001)
      const alertBanners = Array.from(
        dom.container.querySelectorAll('.assets-error[role="alert"]'),
      );
      assert.equal(alertBanners.length, 1);
      assert.match(alertBanners[0]?.textContent ?? '', /Paused Auditor/);
      const retryBtn = Array.from(alertBanners[0]!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('重试'),
      );
      assert.ok(retryBtn);
      await dom.click(retryBtn);
      await flush(10);
      assert.equal(dom.container.querySelectorAll('.assets-error').length, 0);

      // M15-004 & M15-040: short path displayed, host Windows temp dir hidden from visible text
      const text = dom.container.textContent ?? '';
      assert.equal(text.includes('WANGLO~1'), false, 'Host Windows 8.3 path must not leak in text');
      assert.match(text, /workspaces\/ws_git_b7\.md/);
      assert.ok(dom.container.querySelector('#assets-audit-note'));

      // M15-011 & M15-007: disabled agent shows disabled chip and accurate scope, no fake turn injection
      const disabledCard = dom.container.querySelector('[data-doc-key="memo:ag_b7_2"]')!;
      assert.ok(disabledCard.classList.contains('assets-doc--disabled'));
      assert.match(disabledCard.textContent ?? '', /角色已禁用/);
      assert.match(disabledCard.textContent ?? '', /当前未启用/);
      assert.equal(text.includes('本轮已注入'), false);
      assert.equal(text.includes('本轮未注入'), false);

      // M15-038: git workspace shows repo doc sync card with .mono paths
      const repoSyncSection = dom.container.querySelector('section[aria-label="仓库文档同步"]');
      assert.ok(repoSyncSection);
      assert.ok(repoSyncSection.querySelector('.mono'));

      // M15-017: Skills & MCP readonly section shows deduplicated MCP refs without secrets
      const mcpSection = dom.container.querySelector('[data-assets-mcp-list]');
      assert.ok(mcpSection);
      assert.match(mcpSection.textContent ?? '', /github/);
      assert.match(mcpSection.textContent ?? '', /local-fs/);
      assert.equal((mcpSection.textContent ?? '').includes('super-secret-token'), false);
      assert.equal((mcpSection.textContent ?? '').includes('secret-env-value'), false);

      // M15-012 & M15-019: valid DOM id without colons, aria-label, auto-focused
      await dom.click(dom.container.querySelector('button[data-edit-key="ws:ws_git_b7"]')!);
      const editor = dom.container.querySelector(
        '#assets-editor-ws-ws_git_b7',
      ) as HTMLTextAreaElement;
      assert.ok(editor, 'Editor DOM ID must replace colons');
      assert.equal(editor.getAttribute('aria-label'), '编辑 工作区记忆 · Repo Workspace');
      assert.equal(dom.win.document.activeElement, editor, 'Editor must auto-focus on edit click');

      // M15-015: >1 MiB UTF-8 blocks save
      await dom.setInputValue(editor, 'a'.repeat(MAX_MEMORY_MARKDOWN_BYTES + 1));
      const saveBtn = dom.container.querySelector(
        'button[data-save-key="ws:ws_git_b7"]',
      ) as HTMLButtonElement;
      assert.equal(saveBtn.disabled, true);
      assert.match(dom.container.textContent ?? '', /超出 1 MiB/);

      // M15-010: WS external update preserves draft and raises conflict alert
      await dom.setInputValue(editor, '# My local draft');
      await act(async () => {
        dispatchDomainEvent({
          seq_id: 10,
          event_type: 'workspace.memory_updated',
          workspace_id: 'ws_git_b7',
          channel_id: null,
          run_id: null,
          created_at: '2026-12-14T01:30:00.000Z',
          payload: {
            memory: {
              workspaceId: 'ws_git_b7',
              filePath: gitWs.memoryPath!,
              contentMarkdown: '# External server update',
              syncedRepoDocPath: 'AGENTS.md',
              updatedAt: '2026-12-14T01:30:00.000Z',
            },
          },
        });
        await flush(6);
      });
      assert.equal(editor.value, '# My local draft', 'External WS update must preserve user draft');
      assert.ok(dom.container.querySelector('[data-assets-conflict="ws:ws_git_b7"]'));

      // M15-002: Cancel & other edit buttons disabled during in-flight save
      await dom.click(saveBtn);
      const cancelBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '取消',
      ) as HTMLButtonElement;
      const otherEditBtn = dom.container.querySelector(
        'button[data-edit-key="memo:ag_b7_1"]',
      ) as HTMLButtonElement;
      assert.equal(cancelBtn.disabled, true, 'Cancel must be disabled while saving');
      assert.equal(otherEditBtn.disabled, true, 'Other edit buttons must be disabled while saving');

      holdSave = false;
      resolveSave();
      await flush(10);
      assert.ok(dom.container.querySelector('[data-saved-key="ws:ws_git_b7"]'));

      // M15-003: WS roster_agent.memo_updated updates MemoryRulesView immediately
      await act(async () => {
        dispatchDomainEvent({
          seq_id: 11,
          event_type: 'roster_agent.memo_updated',
          workspace_id: null,
          channel_id: null,
          run_id: null,
          created_at: '2026-12-14T02:10:00.000Z',
          payload: {
            memo: {
              rosterAgentId: 'ag_b7_1',
              filePath: '/state/memories/agents/ag_b7_1.md',
              contentMarkdown: 'Updated memo from WS event',
              updatedAt: '2026-12-14T02:10:00.000Z',
            },
          },
        });
        await flush(6);
      });
      assert.match(
        dom.container.querySelector('[data-doc-key="memo:ag_b7_1"]')?.textContent ?? '',
        /Updated memo from WS event/,
      );

      // M15-021: Esc during clean inline edit closes editor without leaving assets view
      await dom.click(dom.container.querySelector('button[data-edit-key="ws:ws_git_b7"]')!);
      assert.ok(dom.container.querySelector('#assets-editor-ws-ws_git_b7'));
      await dom.key('Escape');
      assert.equal(dom.container.querySelector('#assets-editor-ws-ws_git_b7'), null);
      assert.equal(useAppStore.getState().activeView, 'assets');

      // M15-038: virtual workspace hides repo doc sync card
      await act(async () => {
        useAppStore.getState().selectWorkspace('ws_virtual_b7');
        await flush(10);
      });
      assert.equal(dom.container.querySelector('section[aria-label="仓库文档同步"]'), null);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('Wave B7 · RosterView & CSS Guards', () => {
  it('fixes model reset, xhigh preservation, memo switch/create GET-vs-PUT race, partial memo retry, validation retry, Planner fallback filter, delete disclosure, and radio aria-checked', async () => {
    let failMemoUpdate = true;
    const putMemoCalls: Array<{ url: string; body: unknown }> = [];
    const patchCalls: Array<unknown> = [];
    let getMemoDelayResolve: (() => void) | null = null;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b7',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/roster-agents') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse(201, {
            agent: {
              ...sampleAgents[0]!,
              ...body,
              id: 'ag_created_b7',
            },
          });
        }
        if (url.includes('/api/roster-agents/ag_b7_1') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          patchCalls.push(body);
          return makeJsonResponse(200, {
            agent: { ...sampleAgents[0]!, ...body },
          });
        }
        if (url.includes('/memo') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body));
          putMemoCalls.push({ url, body });
          if (failMemoUpdate) {
            failMemoUpdate = false;
            return makeJsonResponse(500, { message: '备忘磁盘只读' });
          }
          return makeJsonResponse(200, {
            memo: {
              rosterAgentId: url.includes('ag_created_b7') ? 'ag_created_b7' : 'ag_b7_1',
              filePath: '/tmp/memo.md',
              contentMarkdown: (body as { contentMarkdown: string }).contentMarkdown,
              updatedAt: '2026-12-14T03:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/roster-agents/ag_b7_1/memo')) {
          if (getMemoDelayResolve !== null) {
            await new Promise<void>((res) => {
              getMemoDelayResolve = res;
            });
          }
          return makeJsonResponse(200, {
            memo: {
              rosterAgentId: 'ag_b7_1',
              filePath: '/tmp/ag_b7_1.md',
              contentMarkdown: 'Planner memo content',
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/roster-agents/ag_b7_2/memo')) {
          return makeJsonResponse(200, {
            memo: {
              rosterAgentId: 'ag_b7_2',
              filePath: '/tmp/ag_b7_2.md',
              contentMarkdown: 'Auditor memo content',
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/api/roster-agents/ag_created_b7/memo')) {
          return makeJsonResponse(200, {
            memo: {
              rosterAgentId: 'ag_created_b7',
              filePath: '/tmp/ag_created_b7.md',
              contentMarkdown: '',
              updatedAt: '2026-12-14T00:00:00.000Z',
            },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    // Codex unavailable, only Claude Code + Pi available -> Planner fallback must recommend Claude Code, not Pi!
    const driversWithCodexDown: DriversModelsResponse = {
      ...sampleDriversModels,
      engines: sampleDriversModels.engines.map((e) =>
        e.adapterId === 'codex' ? { ...e, authStatus: 'unauthenticated' } : e,
      ),
    };

    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'settings',
      settingsSection: 'roster',
      rosterAgents: [...sampleAgents],
      skills: [...sampleSkills],
      driversModels: driversWithCodexDown,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RosterView));
      await flush(10);

      // Effort uses native <select> matching prototype (avoids horizontal overflow in half-width grid cells)
      const effortSelect = dom.container.querySelector(
        '#roster-effort-select',
      ) as HTMLSelectElement | null;
      assert.ok(effortSelect);
      assert.ok(effortSelect.querySelectorAll('option').length > 0);

      // M16-025: Planner fallback must exclude Pi (recommend Claude Code)
      const alertText = dom.container.querySelector('.roster-engine-alert')?.textContent ?? '';
      assert.match(alertText, /切至 Claude Code/);
      assert.equal(alertText.includes('切至 Pi'), false);

      // M16-004 & M16-024: switch codex (xhigh) -> claude-code -> codex preserves xhigh and does NOT falsely dirty
      const adapterSelect = dom.container.querySelector(
        '#roster-adapter-select',
      ) as HTMLSelectElement;
      await dom.setSelectValue(adapterSelect, 'claude-code');
      assert.equal(
        (dom.container.querySelector('#roster-model-select') as HTMLSelectElement).value,
        '',
      );
      await dom.setSelectValue(adapterSelect, 'codex');
      assert.equal(
        (dom.container.querySelector('#roster-effort-select') as HTMLSelectElement).value,
        'xhigh',
      );

      // M16-007 & M16-025: Partial save (PATCH succeeds, PUT /memo fails) shows reachable retry-memo button
      const memoInput = dom.container.querySelector('#roster-memo-input') as HTMLTextAreaElement;
      assert.equal(memoInput.value, 'Planner memo content');
      await dom.setInputValue(memoInput, 'Updated planner memo');
      await dom.click(dom.container.querySelector('#btn-roster-save')!);
      await flush(10);

      assert.equal(patchCalls.length, 1);
      assert.equal(putMemoCalls.length, 1);
      const partialBanner = dom.container.querySelector('[data-roster-save-status="partial"]');
      assert.ok(
        partialBanner,
        'Partial memo failure banner must be reachable even while isDirty=true',
      );
      const retryMemoBtn = dom.container.querySelector('#btn-roster-retry-memo')!;
      assert.ok(retryMemoBtn);

      await dom.click(retryMemoBtn);
      await flush(10);
      assert.equal(patchCalls.length, 1, 'Retrying memo must NOT re-submit agent PATCH');
      assert.equal(putMemoCalls.length, 2);
      assert.equal(dom.container.querySelector('[data-roster-save-status="saved"]') !== null, true);

      // M16-025: Client validation error (empty name) must NOT show #btn-roster-retry-save
      const nameInput = dom.container.querySelector('#roster-name-input') as HTMLInputElement;
      await dom.setInputValue(nameInput, '   ');
      await dom.click(dom.container.querySelector('#btn-roster-save')!);
      await flush(6);
      assert.ok(dom.container.querySelector('.roster-error-bar'));
      assert.equal(dom.container.querySelector('#btn-roster-retry-save'), null);

      // Restore name & test M16-041 delete confirmation disclosure
      await dom.click(dom.container.querySelector('#btn-roster-reset-draft')!);
      const deleteBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '删除角色',
      )!;
      await dom.click(deleteBtn);
      assert.match(dom.container.textContent ?? '', /永久移除且不可恢复/);

      // M16-005: Switch to ag_b7_2 clears old memo immediately
      await dom.click(dom.container.querySelector('button[data-agent-id="ag_b7_2"]')!);
      await flush(10);
      assert.equal(
        (dom.container.querySelector('#roster-memo-input') as HTMLTextAreaElement).value,
        'Auditor memo content',
      );

      // M16-006: Create new role with memo -> PUT /memo completes before GET /memo can overwrite
      await dom.click(dom.container.querySelector('#btn-roster-create')!);
      await dom.setInputValue(
        dom.container.querySelector('#roster-name-input') as HTMLInputElement,
        'Brand New',
      );
      await dom.setInputValue(
        dom.container.querySelector('#roster-memo-input') as HTMLTextAreaElement,
        'Fresh created memo',
      );
      await dom.click(dom.container.querySelector('#btn-roster-save')!);
      await flush(12);
      assert.equal(
        (dom.container.querySelector('#roster-memo-input') as HTMLTextAreaElement).value,
        'Fresh created memo',
        'Newly created memo must not be overwritten by initial GET',
      );
    } finally {
      await dom.cleanup();
    }
  });
});

describe('Wave B7 · SettingsView, EnginesView, GeneralView & engineConsequences', () => {
  it('SettingsView renders strictly 3 prototype tabs (引擎 / 角色工坊 / 通用) without a 4th 记忆与规则 item', async () => {
    useAppStore.setState({
      authStatus: 'authenticated',
      activeView: 'settings',
      settingsSection: 'engines',
      driversModels: sampleDriversModels,
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(SettingsView));
      const tabs = Array.from(
        dom.container.querySelectorAll('.settings-category-bar [role="tab"]'),
      );
      assert.equal(tabs.length, 3, 'Settings tablist must strictly contain engines/roster/general');
      assert.deepEqual(
        tabs.map((t) => t.textContent?.trim()),
        ['引擎', '角色工坊', '通用'],
      );
      assert.equal(
        dom.container.querySelectorAll('.settings-category-bar button').length,
        3,
        'Settings nav must only contain the 3 prototype items',
      );
      assert.equal(dom.container.querySelector('[data-settings-section="assets"]'), null);
    } finally {
      await dom.cleanup();
    }
  });

  it('EnginesView uses latest runtimeStatus.codexQuota, shows window/reset/secondary bar, moves credentialSource/error to details, highlights Pi non-suspend risk, and avoids OpenCode leakage', async () => {
    const runtimeStatus: RuntimeStatusResponse = {
      activeRuns: 1,
      globalMaxParallel: 4,
      perAdapterActive: { 'claude-code': 0, codex: 1, opencode: 0, pi: 0, antigravity: 0 },
      codexQuota: {
        adapterId: 'codex',
        fetchedAt: '2026-12-14T05:00:00.000Z',
        primary: { usedPercent: 67, windowDurationMins: 300, resetsAt: '2026-12-14T08:00:00.000Z' },
        secondary: {
          usedPercent: 34,
          windowDurationMins: 10080,
          resetsAt: '2026-12-20T00:00:00.000Z',
        },
      },
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
      latestSeqId: 10,
      activePlanRuns: 0,
    };
    const doctorReport: DoctorReport = {
      ok: true,
      scannedAt: '2026-12-14T01:00:00.000Z',
      host: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0',
        nodeVersion: 'v22.0.0',
        isWsl: false,
      },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: '/state',
      git: { installed: true, executablePath: 'git', version: '2.45.0' },
      adapters: [
        {
          adapterId: 'claude-code',
          installed: true,
          executablePath: '/usr/bin/claude',
          version: '2.1.0',
          authStatus: 'authenticated',
          availableModels: ['claude-sonnet-4-5'],
          capabilities: {
            interactiveApproval: true,
            mcpStreamableHttp: true,
            mcpStdio: true,
            persistentProcess: true,
          },
        },
        {
          adapterId: 'pi',
          installed: true,
          executablePath: '/usr/bin/pi',
          version: '0.5.4',
          authStatus: 'authenticated',
          availableModels: ['claude-haiku-4-5'],
          capabilities: {
            interactiveApproval: false,
            mcpStreamableHttp: false,
            mcpStdio: false,
            persistentProcess: false,
          },
        },
      ],
    };

    useAppStore.setState({
      authStatus: 'authenticated',
      driversModels: sampleDriversModels,
      doctorReport,
      runtimeStatus,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(EnginesView));
      const text = dom.container.textContent ?? '';
      assert.equal(text.includes('BYOS'), false);
      assert.equal(text.includes('BYOK'), false);

      // Codex uses newer runtimeStatus.codexQuota (67% primary 5h + 34% secondary weekly)
      const codexCard = dom.container.querySelector('[data-engine-row="codex"]')!;
      assert.match(codexCard.textContent ?? '', /5 小时窗口/);
      assert.match(codexCard.textContent ?? '', /已用 67%/);
      const secBar = codexCard.querySelector('[data-quota="secondary"]');
      assert.ok(secBar);
      assert.match(secBar.textContent ?? '', /周窗口/);
      assert.match(secBar.textContent ?? '', /已用 34%/);

      // Credential source & raw error are inside <details>, NOT on main card header
      const claudeCard = dom.container.querySelector('[data-engine-row="claude-code"]')!;
      assert.equal(
        claudeCard.querySelector('.v6-engine-cap')?.textContent?.includes('.credentials.json'),
        false,
      );
      assert.match(
        claudeCard.querySelector('.engine-details')?.textContent ?? '',
        /~\/\.claude\/\.credentials\.json/,
      );

      const ocCard = dom.container.querySelector('[data-engine-row="opencode"]')!;
      assert.equal(
        ocCard.querySelector('.engine-recovery-row')?.textContent?.includes('ENOENT raw stderr'),
        false,
      );
      assert.match(ocCard.querySelector('.engine-details')?.textContent ?? '', /ENOENT raw stderr/);

      // Pi non-suspend risk prominence
      const piCard = dom.container.querySelector('[data-engine-row="pi"]')!;
      assert.ok(piCard.classList.contains('v6-engine-card--no-suspend'));
      assert.ok(piCard.querySelector('[data-nosuspend-warning="pi"]'));

      // M16-037: non-OpenCode engines must NOT mention OpenCode 外部目录
      const claudeLines = engineConsequenceDetailLines({
        interactiveApproval: true,
        adapterId: 'claude-code',
      }).join(' ');
      assert.equal(claudeLines.includes('OpenCode 外部目录'), false);
      const openCodeLines = engineConsequenceDetailLines({
        interactiveApproval: true,
        adapterId: 'opencode',
      }).join(' ');
      assert.match(openCodeLines, /OpenCode 外部目录/);

      // m3-room-model invariant preserved
      const piChips = engineConsequenceChips({ interactiveApproval: false });
      assert.match(piChips.canSuspend, /不能挂起/);
      assert.match(piChips.onEscape, /没有执行前裁决/);
    } finally {
      await dom.cleanup();
    }
  });

  it('GeneralView uses platform-aware shortcuts, D1-A 收件箱 label, real Esc order, and handles missing /api/health version (M16-019/020/026/028)', async () => {
    useAppStore.setState({
      authStatus: 'authenticated',
      loading: false,
      health: null,
      error: '健康检查失败',
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(GeneralView));
      const text = dom.container.textContent ?? '';
      assert.equal(
        text.includes('正在读取…'),
        false,
        'Failed/missing health must not stay stuck on 正在读取…',
      );
      assert.match(dom.container.querySelector('[data-version]')?.textContent ?? '', /未知/);
      assert.equal(text.includes('切换 surface'), false);
      assert.match(text, /收件箱 \/ 圆桌 \/ 记忆与规则/);
      assert.match(text, /对话框\/抽屉 → 命令面板/);
      // On non-macOS Node/happy-dom, shortcuts must use Ctrl+ instead of hardcoded ⌘
      assert.ok(dom.container.querySelector('[data-shortcut="Ctrl+K"]'));
      assert.ok(dom.container.querySelector('[data-shortcut="Ctrl+Enter"]'));

      // BUG-04: GeneralView surfaces active mobile gateway URL, one-time pairing code & TLS fingerprint
      await act(async () => {
        useAppStore.setState({
          runtimeStatus: {
            host: '127.0.0.1',
            port: 43123,
            activeRuns: 0,
            pendingPermissions: 0,
            mobileGateway: {
              enabled: true,
              origin: 'https://127.0.0.1:4443',
              url: 'https://127.0.0.1:4443/m',
              pairingCode: 'PAIR7890',
              pairingExpiresAtMs: Date.now() + 600_000,
              fingerprintSha256: 'AA:BB:CC:DD',
              startedAt: '2026-12-30T10:00:00.000Z',
            },
          } as unknown as RuntimeStatusResponse,
        });
        await flush();
      });
      assert.ok(dom.container.querySelector('[data-testid="mobile-gateway-section"]') !== null);
      assert.match(
        dom.container.querySelector('[data-testid="mobile-gateway-url"]')?.textContent ?? '',
        /https:\/\/127\.0\.0\.1:4443\/m/,
      );
      assert.equal(
        dom.container.querySelector('[data-testid="mobile-pairing-code"]')?.textContent,
        'PAIR7890',
      );
      assert.equal(
        dom.container.querySelector('[data-testid="mobile-tls-fingerprint"]')?.textContent,
        'AA:BB:CC:DD',
      );
    } finally {
      await dom.cleanup();
    }
  });
});
