import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type {
  AgentMemo,
  Channel,
  ChannelMember,
  DoctorReport,
  ExecutionPlan,
  Message,
  PermissionRequestRecord,
  PlanDetailResponse,
  RosterAgent,
  RuntimeStatusResponse,
  Skill,
  SkillDetail,
  Subtask,
  Workspace,
  WorkspaceMemory,
} from '@agent-delegate/contracts';
import { TokenGate } from './client/components/auth/TokenGate.js';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { LeftSidebar } from './client/components/layout/LeftSidebar.js';
import { StageHeader } from './client/components/layout/StageHeader.js';
import { WorkspaceImportDialog } from './client/components/layout/WorkspaceImportDialog.js';
import {
  Badge,
  Button,
  Drawer,
  EmptyState,
  isSafeMarkdownHref,
  MarkdownView,
  Modal,
} from './client/shared/ui/index.js';
import { SettingsView } from './client/components/views/SettingsView.js';
import { ApiClient } from './client/shared/api/api-client.js';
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

interface DomTestContext {
  readonly window: Window;
  readonly container: HTMLElement;
  render(element: ReturnType<typeof createElement>): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  submitForm(form: HTMLFormElement): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomTestContext(): Promise<DomTestContext> {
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
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;

  const prevDescriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const nextValues: Record<(typeof keys)[number], unknown> = {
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
    IS_REACT_ACT_ENVIRONMENT: true,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: nextValues[key],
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
    async render(element) {
      await act(async () => {
        root.render(element);
      });
      await flushMicrotasks();
    },
    async setInputValue(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (descriptor?.set !== undefined) {
          descriptor.set.call(el, value);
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
      const descriptor = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (descriptor?.set !== undefined) {
          descriptor.set.call(el, value);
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
      await win.close();
      for (const key of keys) {
        const prev = prevDescriptors.get(key);
        if (prev !== undefined) {
          Object.defineProperty(globalThis, key, prev);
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
}

const sampleWorkspace: Workspace = {
  id: 'ws_1',
  name: 'Core Repo',
  kind: 'git',
  repoPath: '/repo/core',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: 'pnpm install --offline',
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_1.md',
  linkedRepoDocPaths: ['AGENTS.md', 'GLOSSARY.md'],
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
};

const sampleOfficeWorkspace: Workspace = {
  id: 'ws_office',
  name: 'Q4-PRD',
  kind: 'folder',
  repoPath: '/docs/q4-prd',
  defaultBranch: null,
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/memories/workspaces/ws_office.md',
  linkedRepoDocPaths: ['CLAUDE.md'],
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: 'Lead Planner',
    avatar: null,
    monogram: 'MP',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: 'Architecture & DAG planning',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    personaPrompt: 'Coordinate tasks cleanly.',
    skillIds: ['sk_review'],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_planner.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
  {
    id: 'ag_reviewer',
    displayName: 'Red Reviewer',
    avatar: null,
    monogram: 'SR',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Adversarial edge-case review',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    personaPrompt: 'Challenge weak assumptions.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: '/state/memories/agents/ag_reviewer.md',
    isBuiltinPreset: true,
    enabled: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
  {
    id: 'ag_pi',
    displayName: 'Pi Explorer',
    avatar: null,
    monogram: 'PI',
    domain: 'engineering',
    canDelegate: false,
    specialtySummary: 'Fast local reading',
    adapterId: 'pi',
    model: 'claude-3-5-haiku',
    reasoningEffort: 'low',
    personaPrompt: 'Read-only explorer.',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'strict',
    memoPath: null,
    isBuiltinPreset: false,
    enabled: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
];

const sampleSkills: readonly Skill[] = [
  {
    id: 'sk_review',
    name: 'code-review',
    description: 'Two-axis standards & spec review',
    skillMdPath: '/state/skills/code-review/SKILL.md',
    source: 'builtin',
    originPath: null,
    hasTemplates: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
  {
    id: 'sk_tdd',
    name: 'tdd',
    description: 'Red-green-refactor workflow',
    skillMdPath: '/state/skills/tdd/SKILL.md',
    source: 'builtin',
    originPath: null,
    hasTemplates: false,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
];

const sampleTemplates = [
  {
    id: 'tpl_tech_review',
    title: 'Technical Design Review',
    description: 'Consensus architecture & implementation review.',
    roomMode: 'consensus',
    scenarioPrompt: 'Align on API contracts, error handling, and verification.',
    maxAutoTurns: 5,
    recommendedRoleSlots: [],
  },
];

const sampleScenarios = [
  {
    id: 'scenario_code_audit_fix',
    name: '代码审计与修复',
    description: '围绕代码漏洞与测试修复开展协作。',
    workspaceId: null,
    preferredDomain: 'engineering',
    defaultRoleId: 'ag_planner',
    modelOverride: null,
    effortOverride: null,
    isolationMode: 'worktree',
    autoApprovePlans: false,
    roleSkillGrants: [{ roleId: 'ALL', skillIds: ['sk_review', 'sk_tdd'] }],
    memoryBlockIds: [],
    mcpMounts: [],
    isBuiltin: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
  },
];

const sampleRuntimeStatus: RuntimeStatusResponse = {
  activeRuns: 2,
  globalMaxParallel: 4,
  perAdapterActive: { 'claude-code': 1, codex: 1, opencode: 0, pi: 0, antigravity: 0 },
  codexQuota: {
    adapterId: 'codex',
    fetchedAt: '2026-11-30T00:00:00.000Z',
    primary: {
      usedPercent: 74,
      windowDurationMins: 300,
      resetsAt: '2026-11-30T04:00:00.000Z',
    },
    secondary: null,
    recommendedMaxParallel: 2,
    blocked: false,
    blockedReason: null,
  },
  usage: {
    inputTokens: 3000,
    outputTokens: 1200,
    totalTokens: 4200,
    turns: 9,
  },
  latestSeqId: 42,
  activePlanRuns: 1,
};

afterEach(() => {
  resetAllStores();
});

describe('UI primitives and XSS-safe MarkdownView', () => {
  it('renders Badge, Button, Modal, Drawer, EmptyState and sanitizes MarkdownView safely', async () => {
    assert.equal(isSafeMarkdownHref('https://example.com/docs'), true);
    assert.equal(isSafeMarkdownHref('/local/path'), true);
    assert.equal(isSafeMarkdownHref('javascript:alert(1)'), false);
    assert.equal(isSafeMarkdownHref('DATA:text/html,<script>'), false);
    assert.equal(isSafeMarkdownHref('//evil.com'), false);
    assert.equal(isSafeMarkdownHref('/\\evil.com'), false);
    assert.equal(isSafeMarkdownHref('\\evil.com'), false);
    assert.equal(isSafeMarkdownHref('\\\\evil.com'), false);

    const mdSample = [
      '# Heading One',
      '',
      'Paragraph with **bold**, *italic*, `inlineCode`, [safe](https://example.com), [evil](javascript:alert(1)), and [redirect](/\\evil.com).',
      '',
      '<script>alert("xss")</script>',
      '',
      '> Quoted note',
      '',
      '- Item A',
      '- Item B',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');

    const html = renderToStaticMarkup(
      createElement(
        'div',
        null,
        createElement(Badge, { variant: 'success', adapterId: 'codex' }, 'Codex Ready'),
        createElement(Button, { variant: 'primary', size: 'sm' }, 'Click'),
        createElement(EmptyState, { title: 'Empty', description: 'Nothing here' }),
        createElement(MarkdownView, { content: mdSample }),
      ),
    );

    assert.match(html, /Codex Ready/);
    assert.match(html, /<h1[^>]*>Heading One<\/h1>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /href="https:\/\/example\.com"/);
    assert.doesNotMatch(html, /javascript:alert/);
    assert.doesNotMatch(html, /evil\.com/);
    assert.match(html, /<span>redirect<\/span>/);
    assert.doesNotMatch(html, /<script>/i);
    assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);

    const boundarySample = [
      'Identifiers: snake_case, foo_bar_baz, foo__bar__baz, a_b_c.',
      'Valid: _italic_, _hello_world_, __bold__, __hello_world__, **bold snake_case**, `code_var`.',
    ].join('\n');
    const boundaryHtml = renderToStaticMarkup(createElement(MarkdownView, { content: boundarySample }));
    assert.match(boundaryHtml, /snake_case/);
    assert.match(boundaryHtml, /foo_bar_baz/);
    assert.match(boundaryHtml, /foo__bar__baz/);
    assert.doesNotMatch(boundaryHtml, /<em>bar<\/em>/);
    assert.doesNotMatch(boundaryHtml, /<strong>bar<\/strong>/);
    assert.doesNotMatch(boundaryHtml, /<em>b<\/em>/);
    assert.match(boundaryHtml, /<em>italic<\/em>/);
    assert.match(boundaryHtml, /<em>hello_world<\/em>/);
    assert.match(boundaryHtml, /<strong>bold<\/strong>/);
    assert.match(boundaryHtml, /<strong>hello_world<\/strong>/);
    assert.match(boundaryHtml, /<strong>bold snake_case<\/strong>/);
    assert.match(boundaryHtml, /<code[^>]*>code_var<\/code>/);

    const dom = await createDomTestContext();
    try {
      let modalClosed = 0;
      let drawerClosed = 0;
      await dom.render(
        createElement(
          'div',
          null,
          createElement(
            Modal,
            { open: true, onClose: () => { modalClosed += 1; }, title: 'Test Modal' },
            createElement('span', null, 'Modal Content'),
          ),
          createElement(
            Drawer,
            { open: true, onClose: () => { drawerClosed += 1; }, title: 'Test Drawer' },
            createElement('span', null, 'Drawer Content'),
          ),
        ),
      );
      assert.ok(dom.container.textContent?.includes('Modal Content'));
      assert.ok(dom.container.textContent?.includes('Drawer Content'));

      const closeModalBtn = dom.container.querySelector('button[aria-label="关闭弹窗"]');
      const closeDrawerBtn = dom.container.querySelector('button[aria-label="关闭抽屉"]');
      assert.ok(closeModalBtn);
      assert.ok(closeDrawerBtn);
      await dom.click(closeModalBtn);
      await dom.click(closeDrawerBtn);
      assert.equal(modalClosed, 1);
      assert.equal(drawerClosed, 1);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('TokenGate authentication gate', () => {
  it('shows #token= & agent-delegate ui hints, surfaces 401 errors, and authenticates via appStore', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => useAppStore.getState().token,
      fetchImpl: async (_url, init) => {
        const auth = new Headers(init?.headers).get('Authorization');
        if (auth === 'Bearer valid_daemon_token') {
          return makeJsonResponse(200, {
            ok: true,
            pid: 99,
            version: '0.1.0',
            uptimeMs: 1200,
            sqliteWal: true,
            supervisorBackend: 'process_group',
            latestSeqId: 7,
          });
        }
        return makeJsonResponse(401, { code: 'UNAUTHORIZED', message: '401 Invalid daemon token' });
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'invalid_token',
      authError: 'Session unauthorized (401). Please re-enter daemon token.',
    });

    const dom = await createDomTestContext();
    try {
      let authedCallbacks = 0;
      await dom.render(createElement(TokenGate, { onAuthenticated: () => { authedCallbacks += 1; } }));

      const text = dom.container.textContent ?? '';
      assert.match(text, /#token=/);
      assert.match(text, /agent-delegate ui/);
      assert.match(text, /401/);

      const input = dom.container.querySelector('#daemon-token-input') as HTMLInputElement | null;
      const form = dom.container.querySelector('form') as HTMLFormElement | null;
      assert.ok(input);
      assert.ok(form);

      await dom.setInputValue(input, 'wrong_tok');
      await dom.submitForm(form);
      assert.equal(useAppStore.getState().authStatus, 'invalid_token');
      assert.match(dom.container.textContent ?? '', /401 Invalid daemon token/);

      await dom.setInputValue(input, 'valid_daemon_token');
      await dom.submitForm(form);
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(authedCallbacks, 1);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('v4 Studio Topbar & Two-Tier LeftSidebar navigation', () => {
  it('renders workspaces, pinned/regular channels, inline rename/delete, two-tier Settings nav, and office-mode Topbar WT hiding', async () => {
    const requestedUrls: Array<{ method: string; url: string; body?: unknown }> = [];
    const plannerCh: Channel = {
      id: 'ch_plan_1',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Main Planner',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_planner',
      activePlanId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const groupCh: Channel = {
      id: 'ch_group_1',
      workspaceId: 'ws_1',
      type: 'group',
      title: 'Architecture Review',
      pinned: false,
      isolationMode: 'worktree',
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        requestedUrls.push({ method: init?.method ?? 'GET', url, body });
        if (url.endsWith('/api/channels/ch_group_1') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, { channel: groupCh, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_group_1/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        if (url.endsWith('/api/channels/ch_group_1') && init?.method === 'PATCH') {
          return makeJsonResponse(200, { channel: { ...groupCh, ...body } });
        }
        if (url.endsWith('/api/channels/ch_plan_1') && init?.method === 'PATCH') {
          return makeJsonResponse(200, { channel: { ...plannerCh, ...body } });
        }
        if (url.endsWith('/api/channels/ch_plan_1') && init?.method === 'DELETE') {
          return makeJsonResponse(200, { id: 'ch_plan_1', deleted: true });
        }
        if (url.endsWith('/api/workspaces/ws_1/channels') && init?.method === 'POST') {
          const reqBody = body as Record<string, unknown>;
          if (reqBody['type'] === 'group') {
            return makeJsonResponse(201, {
              channel: {
                ...groupCh,
                id: 'ch_new_group',
                type: 'group',
                title: String(reqBody['title'] ?? '群聊'),
                isolationMode: 'local',
                defaultResponderMode: 'auto',
                defaultResponderMemberId: null,
              },
            });
          }
          const iso = reqBody['isolationMode'] === 'worktree' ? 'worktree' : 'local';
          return makeJsonResponse(201, {
            channel: {
              ...plannerCh,
              id: iso === 'worktree' ? 'ch_new_wt' : 'ch_new_local',
              type: 'planner',
              title: String(reqBody['title'] ?? (iso === 'worktree' ? '工作树对话' : '新对话')),
              isolationMode: iso,
            },
          });
        }
        if (url.endsWith('/api/channels/ch_new_local') || url.endsWith('/api/channels/ch_new_wt')) {
          const isWt = url.endsWith('/api/channels/ch_new_wt');
          return makeJsonResponse(200, {
            channel: {
              ...plannerCh,
              id: isWt ? 'ch_new_wt' : 'ch_new_local',
              title: isWt ? '工作树对话' : '新对话',
              isolationMode: isWt ? 'worktree' : 'local',
            },
            members: [],
            sessions: [],
          });
        }
        if (url.endsWith('/api/channels/ch_new_group')) {
          return makeJsonResponse(200, {
            channel: {
              ...groupCh,
              id: 'ch_new_group',
              title: '架构评审群',
              isolationMode: 'local',
              defaultResponderMode: 'auto',
              defaultResponderMemberId: null,
            },
            members: [],
            sessions: [],
          });
        }
        if (url.includes('/api/channels/ch_new_') && url.includes('/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        if (url.endsWith('/channels')) {
          return makeJsonResponse(200, { channels: [] });
        }
        if (url.endsWith('/plans')) {
          return makeJsonResponse(200, { plans: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      wsStatus: 'LIVE',
      workspaces: [sampleWorkspace, sampleOfficeWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: sampleAgents,
      runtimeStatus: sampleRuntimeStatus,
      doctorReport: {
        ok: true,
        scannedAt: '2026-11-30T00:00:00.000Z',
        host: { platform: 'win32', arch: 'x64', release: '10.0', nodeVersion: 'v22.22.0', isWsl: false },
        supervisorBackend: 'process_group',
        sqliteWal: true,
        stateDir: 'C:/state',
        git: { installed: true, executablePath: 'git', version: '2.43.0' },
        adapters: [],
        readyAdapterCount: 2,
        totalAdapterCount: 4,
      },
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [plannerCh, groupCh], ws_office: [] },
      selectedChannelId: 'ch_plan_1',
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(StageHeader),
          createElement(LeftSidebar),
          createElement(SettingsView),
        ),
      );
      const text = dom.container.textContent ?? '';

      assert.match(text, /Core Repo/);
      assert.match(text, /Main Planner/);
      assert.match(text, /Architecture Review/);
      // 2C-2: duplicate footer health trigger removed; single ⚙ 设置 entry opens SettingsView with top-row category tabs
      assert.equal(dom.container.querySelector('.sidebar-health-trigger'), null);
      // #btn-cmd-palette & #btn-worktree-gc removed; #btn-toggle-diff hidden when no changes
      assert.equal(dom.container.querySelector('#btn-cmd-palette'), null);
      assert.equal(dom.container.querySelector('#btn-worktree-gc'), null);
      assert.equal(dom.container.querySelector('#btn-toggle-diff'), null);
      // Worktree thread shows GitBranch icon in LeftSidebar
      assert.ok(dom.container.querySelector('svg[aria-label="工作树对话"]'));

      // Pin Architecture Review -> calls toggleChannelPin -> updates channel in chatStore
      const pinBtn = dom.container.querySelector('button[aria-label="置顶 Architecture Review"]');
      assert.ok(pinBtn);
      await dom.click(pinBtn);
      assert.ok(
        requestedUrls.some(
          (r) => r.method === 'PATCH' && r.url.endsWith('/api/channels/ch_group_1') && (r.body as { pinned?: boolean })?.pinned === true,
        ),
      );
      // Sync updated channel into chatStore as App wires onChannelUpdated
      await act(async () => {
        useChatStore.setState({
          channelsByWorkspace: {
            ws_1: [plannerCh, { ...groupCh, pinned: true }],
            ws_office: [],
          },
        });
      });
      assert.match(dom.container.textContent ?? '', /置顶/);

      // Inline rename Main Planner -> Main Planner v4
      const renameBtn = dom.container.querySelector('button[aria-label="重命名对话 Main Planner"]');
      assert.ok(renameBtn);
      await dom.click(renameBtn);
      const renameInput = dom.container.querySelector(
        'input[aria-label="重命名对话 Main Planner"]',
      ) as HTMLInputElement | null;
      assert.ok(renameInput);
      await dom.setInputValue(renameInput, 'Main Planner v4');
      const saveBtn = dom.container.querySelector('button[aria-label="保存对话标题"]');
      assert.ok(saveBtn);
      await dom.click(saveBtn);
      assert.equal(
        useChatStore.getState().channelsByWorkspace['ws_1']?.find((c) => c.id === 'ch_plan_1')?.title,
        'Main Planner v4',
      );

      // Two-step delete Main Planner v4
      const delBtn = dom.container.querySelector('button[aria-label="删除对话 Main Planner v4"]');
      assert.ok(delBtn);
      await dom.click(delBtn);
      assert.equal(requestedUrls.some((r) => r.method === 'DELETE'), false);
      const confirmDelBtn = dom.container.querySelector(
        'button[aria-label="确认删除对话 Main Planner v4"]',
      );
      assert.ok(confirmDelBtn);
      await dom.click(confirmDelBtn);
      assert.ok(requestedUrls.some((r) => r.method === 'DELETE' && r.url.endsWith('/api/channels/ch_plan_1')));

      // Switch to Folder workspace -> Topbar shows unified envMeta '本地目录'
      const officeBtn = Array.from(dom.container.querySelectorAll('button.ws-header')).find((b) =>
        b.textContent?.includes('Q4-PRD'),
      );
      assert.ok(officeBtn);
      await dom.click(officeBtn);
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_office');
      assert.match(dom.container.querySelector('#topbar-breadcrumb')?.textContent ?? '', /本地目录/);

      // Click ⚙ 设置 -> opens SettingsView with top-row category bar (no duplicate left settings sidebar); click 返回工作区 -> returns
      assert.equal(dom.container.querySelector('button.sidebar-assets-trigger'), null);
      const settingsBtn = dom.container.querySelector('button.sidebar-settings-trigger');
      assert.ok(settingsBtn);
      await dom.click(settingsBtn);
      assert.equal(useAppStore.getState().activeView, 'settings');
      assert.ok(dom.container.querySelector('.settings-category-bar'));
      assert.match(dom.container.textContent ?? '', /引擎/);
      assert.match(dom.container.textContent ?? '', /角色工坊/);
      assert.match(dom.container.textContent ?? '', /通用/);
      assert.equal(dom.container.querySelectorAll('.settings-category-tab').length, 3);

      const backBtn = dom.container.querySelector('#btn-stage-back');
      assert.ok(backBtn);
      await dom.click(backBtn);
      assert.equal(useAppStore.getState().activeView, 'workspaces');
      assert.ok(dom.container.querySelector('aside[aria-label="主导航与工作空间列表"]'));

      // 07 §8.2 #10：主题切换不再占顶栏；主题入口在 设置·通用（GeneralView 的 DOM 断言见 m4-polish-ui.test.tsx）。
      assert.equal(dom.container.querySelector('#btn-toggle-theme'), null);
      const settingsBtn2 = dom.container.querySelector('button.sidebar-settings-trigger');
      assert.ok(settingsBtn2);
      await dom.click(settingsBtn2);
      const generalNav = dom.container.querySelector('[data-settings-section="general"]');
      assert.ok(generalNav);
      await dom.click(generalNav);
      assert.equal(useAppStore.getState().settingsSection, 'general');
    } finally {
      await dom.cleanup();
    }
  });

  it('Sidebar + 3-in-1 menu creates local direct chat (zero modal), git-only worktree chat (branch icon + Worktree header badge), and >=2 member group chat', async () => {
    const postCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const baseWsChannels: Record<string, Channel[]> = { ws_1: [], ws_office: [] };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_plus',
      fetchImpl: async (url, init) => {
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        if (init?.method === 'POST' && url.includes('/channels')) {
          postCalls.push({ url, body });
          if (body['type'] === 'group') {
            return makeJsonResponse(201, {
              channel: {
                id: 'ch_plus_grp',
                workspaceId: 'ws_1',
                type: 'group',
                title: String(body['title'] ?? '群聊'),
                pinned: false,
                isolationMode: 'local',
                defaultResponderMode: 'auto',
                defaultResponderMemberId: null,
                defaultRoleId: null,
                sessionModelOverride: null,
                sessionEffortOverride: null,
                autoApprovePlans: false,
                createdAt: '2026-12-07T00:00:00.000Z',
                updatedAt: '2026-12-07T00:00:00.000Z',
              },
            });
          }
          const iso = body['isolationMode'] === 'worktree' ? 'worktree' : 'local';
          return makeJsonResponse(201, {
            channel: {
              id: iso === 'worktree' ? 'ch_plus_wt' : 'ch_plus_local',
              workspaceId: 'ws_1',
              type: 'planner',
              title: String(body['title'] ?? (iso === 'worktree' ? '工作树对话' : '新对话')),
              pinned: false,
              isolationMode: iso,
              defaultRoleId: null,
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: String(body['plannerAgentId'] ?? 'ag_planner'),
              activePlanId: null,
              createdAt: '2026-12-07T00:00:00.000Z',
              updatedAt: '2026-12-07T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/channels/ch_plus_local')) {
          return makeJsonResponse(200, {
            channel: {
              id: 'ch_plus_local',
              workspaceId: 'ws_1',
              type: 'planner',
              title: '新对话',
              pinned: false,
              isolationMode: 'local',
              defaultRoleId: null,
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: 'ag_planner',
              activePlanId: null,
              createdAt: '2026-12-07T00:00:00.000Z',
              updatedAt: '2026-12-07T00:00:00.000Z',
            },
            members: [],
            sessions: [],
          });
        }
        if (url.endsWith('/api/channels/ch_plus_wt')) {
          return makeJsonResponse(200, {
            channel: {
              id: 'ch_plus_wt',
              workspaceId: 'ws_1',
              type: 'planner',
              title: '工作树对话',
              pinned: false,
              isolationMode: 'worktree',
              defaultRoleId: null,
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              plannerAgentId: 'ag_planner',
              activePlanId: null,
              createdAt: '2026-12-07T00:00:00.000Z',
              updatedAt: '2026-12-07T00:00:00.000Z',
            },
            members: [],
            sessions: [],
          });
        }
        if (url.endsWith('/api/channels/ch_plus_grp')) {
          return makeJsonResponse(200, {
            channel: {
              id: 'ch_plus_grp',
              workspaceId: 'ws_1',
              type: 'group',
              title: '群聊',
              pinned: false,
              isolationMode: 'local',
              defaultResponderMode: 'auto',
              defaultResponderMemberId: null,
              defaultRoleId: null,
              sessionModelOverride: null,
              sessionEffortOverride: null,
              autoApprovePlans: false,
              createdAt: '2026-12-07T00:00:00.000Z',
              updatedAt: '2026-12-07T00:00:00.000Z',
            },
            members: [
              { channelId: 'ch_plus_grp', rosterAgentId: 'ag_planner', roleInRoom: null, addedAt: '2026-12-07T00:00:00.000Z' },
              { channelId: 'ch_plus_grp', rosterAgentId: 'ag_reviewer', roleInRoom: null, addedAt: '2026-12-07T00:00:01.000Z' },
            ],
            sessions: [],
          });
        }
        if (url.includes('/messages') || url.includes('/diff') || url.includes('/plans')) {
          return makeJsonResponse(200, {
            messages: [],
            plans: [],
            workspaceId: 'ws_1',
            workspaceKind: 'git',
            scope: 'working_tree',
            scopeLabel: 'Working Tree',
            totalAdditions: 0,
            totalDeletions: 0,
            files: [],
            generatedAt: '2026-12-07T00:00:00.000Z',
            availableRoleCodes: [],
            truncated: false,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      wsStatus: 'LIVE',
      workspaces: [sampleWorkspace, sampleOfficeWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: sampleAgents,
    });
    useChatStore.setState({
      channelsByWorkspace: baseWsChannels,
      selectedChannelId: null,
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement('div', null, createElement(LeftSidebar), createElement(CenterStream)),
      );

      // 1. Folder workspace + menu hides 新建工作树
      const folderPlusBtn = dom.container.querySelector('button[aria-label="新建 Q4-PRD 协作"]');
      assert.ok(folderPlusBtn);
      await dom.click(folderPlusBtn);
      const folderMenu = dom.container.querySelector('[role="menu"][aria-label="Q4-PRD 新建菜单"]');
      assert.ok(folderMenu);
      const folderItems = Array.from(folderMenu.querySelectorAll('[role="menuitem"]')).map((el) =>
        el.textContent?.trim(),
      );
      assert.deepEqual(folderItems, ['新建对话', '新建群聊']);

      // 2. Git workspace + menu shows 新建对话, 新建工作树, 新建群聊
      const gitPlusBtn = dom.container.querySelector('button[aria-label="新建 Core Repo 协作"]');
      assert.ok(gitPlusBtn);
      await dom.click(gitPlusBtn);
      const gitMenu = dom.container.querySelector('[role="menu"][aria-label="Core Repo 新建菜单"]');
      assert.ok(gitMenu);
      const gitItems = Array.from(gitMenu.querySelectorAll('[role="menuitem"]'));
      assert.deepEqual(
        gitItems.map((el) => el.textContent?.trim()),
        ['新建对话', '新建工作树', '新建群聊'],
      );

      // 2a. Click 新建对话 -> zero modal, creates local planner channel and selects it
      await dom.click(gitItems[0]!);
      assert.equal(dom.container.querySelector('[role="dialog"]'), null);
      assert.equal(postCalls[0]?.body['type'], 'planner');
      assert.equal(postCalls[0]?.body['isolationMode'], 'local');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_plus_local');
      assert.equal(dom.container.querySelector('#center-header')?.textContent?.includes('Worktree'), false);

      // 2b. Click 新建工作树 -> zero modal, creates worktree channel, shows branch icon + Worktree header badge
      await dom.click(dom.container.querySelector('button[aria-label="新建 Core Repo 协作"]')!);
      const wtMenuItem = Array.from(
        dom.container.querySelectorAll('[role="menu"][aria-label="Core Repo 新建菜单"] [role="menuitem"]'),
      ).find((el) => el.textContent?.includes('新建工作树'));
      assert.ok(wtMenuItem);
      await dom.click(wtMenuItem);
      assert.equal(dom.container.querySelector('[role="dialog"]'), null);
      assert.equal(postCalls[1]?.body['type'], 'planner');
      assert.equal(postCalls[1]?.body['isolationMode'], 'worktree');
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_plus_wt');
      assert.ok(dom.container.querySelector('svg[aria-label="工作树对话"]'));
      // M0 状态中文化（07 P5 / §8.2 #8）：页头徽标不再上屏英文标识符 Worktree
      assert.match(dom.container.querySelector('#center-header')?.textContent ?? '', /工作树/);

      // 2c. Click 新建群聊 -> opens member checklist modal, <2 disabled, >=2 creates group with defaultResponderMode: 'auto'
      await dom.click(dom.container.querySelector('button[aria-label="新建 Core Repo 协作"]')!);
      const grpMenuItem = Array.from(
        dom.container.querySelectorAll('[role="menu"][aria-label="Core Repo 新建菜单"] [role="menuitem"]'),
      ).find((el) => el.textContent?.includes('新建群聊'));
      assert.ok(grpMenuItem);
      await dom.click(grpMenuItem);
      const modal = dom.container.querySelector('[role="dialog"][aria-modal="true"]');
      assert.ok(modal);
      const confirmBtn = Array.from(modal.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('创建群聊'),
      ) as HTMLButtonElement | undefined;
      assert.ok(confirmBtn);
      assert.equal(confirmBtn.disabled, true);

      const checkboxes = Array.from(modal.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
      assert.ok(checkboxes.length >= 2);
      await dom.click(checkboxes[0]!);
      assert.equal(confirmBtn.disabled, true, 'Confirm must remain disabled with only 1 member');
      await dom.click(checkboxes[1]!);
      assert.equal(confirmBtn.disabled, false, 'Confirm enabled with >= 2 members');

      await dom.click(confirmBtn);
      assert.equal(postCalls[2]?.body['type'], 'group');
      assert.equal(postCalls[2]?.body['defaultResponderMode'], 'auto');
      assert.equal((postCalls[2]?.body['members'] as unknown[]).length, 2);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_plus_grp');
    } finally {
      await dom.cleanup();
    }
  });
});

describe('CenterStream message stream, approval cards & composer', () => {
  it('renders OpenMaus GroupRoom stream, live deltas, permission card, @mention + @所有人, and /skill', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const groupCh: Channel = {
      id: 'ch_g1',
      workspaceId: 'ws_1',
      type: 'group',
      title: 'Design Room',
      pinned: false,
      isolationMode: 'local',
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const members: readonly ChannelMember[] = [
      {
        channelId: 'ch_g1',
        rosterAgentId: 'ag_reviewer',
        roleInRoom: 'Critic',
        addedAt: '2026-11-30T00:00:00.000Z',
      },
    ];
    const messages: readonly Message[] = [
      {
        id: 1,
        channelId: 'ch_g1',
        senderType: 'user',
        senderAgentId: null,
        content: 'Please review auth flow.',
        metadata: {},
        createdAt: '2026-11-30T00:00:01.000Z',
      },
      {
        id: 2,
        channelId: 'ch_g1',
        senderType: 'agent',
        senderAgentId: 'ag_reviewer',
        content: '<thinking>Checking token scrubbing</thinking>Auth uses Bearer headers.',
        metadata: {
          adapterId: 'codex',
          model: 'gpt-5.3-codex',
          inspectedFiles: ['packages/web/src/client/lib/auth.ts', 'SPEC.md'],
        },
        createdAt: '2026-11-30T00:00:02.000Z',
      },
      {
        id: 3,
        channelId: 'ch_g1',
        senderType: 'system',
        senderAgentId: null,
        content: 'Turn completed.',
        metadata: {},
        createdAt: '2026-11-30T00:00:04.000Z',
      },
    ];
    const pendingPerm: PermissionRequestRecord = {
      requestId: 'perm_99',
      runId: 'run_perm',
      sessionId: 'sess_perm',
      adapterId: 'codex',
      workspaceId: 'ws_1',
      channelId: 'ch_g1',
      subtaskId: 'st_auth',
      agentId: 'ag_reviewer',
      toolName: 'bash',
      category: 'bash',
      description: 'Run test outside allow_paths',
      targetPaths: ['packages/web/src/left-center.test.tsx'],
      command: 'pnpm test',
      status: 'pending',
      decision: null,
      createdAt: '2026-11-30T00:00:05.000Z',
      resolvedAt: null,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        const parsedBody =
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        apiCalls.push({ method: init?.method ?? 'GET', url, body: parsedBody });
        if (url.endsWith('/api/permissions/perm_99/resolve')) {
          return makeJsonResponse(200, {
            requestId: 'perm_99',
            decision: 'allow_once',
            status: 'approved',
          });
        }
        if (url.endsWith('/api/channels/ch_g1/messages')) {
          return makeJsonResponse(201, {
            message: {
              id: 5,
              channelId: 'ch_g1',
              senderType: 'user',
              senderAgentId: null,
              content: (parsedBody as { content: string }).content,
              metadata: {},
              createdAt: '2026-11-30T00:00:06.000Z',
            },
            triggeredTurnLoop: true,
            mentionedAgentIds: ['ag_reviewer'],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: sampleAgents,
      skills: sampleSkills,
      pendingPermissions: [pendingPerm],
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [groupCh] },
      selectedChannelId: 'ch_g1',
      channelMembers: { ch_g1: members },
      messagesByChannel: { ch_g1: messages },
      liveStreamsByRunId: {
        run_live_1: {
          runId: 'run_live_1',
          sessionId: 'sess_live_1',
          adapterId: 'codex',
          channelId: 'ch_g1',
          workspaceId: 'ws_1',
          status: 'running',
          text: 'Partial live stream delta...',
          thinking: 'Live reasoning step',
          toolCalls: [],
          inspectedFiles: ['SPEC.md'],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-11-30T00:00:05.000Z',
          finishedAt: null,
        },
      },
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(CenterStream));
      const text = dom.container.textContent ?? '';

      assert.ok(dom.container.querySelector('.turn-entry--user'));
      assert.match(text, /Red Reviewer/);
      assert.match(text, /系统通知/);
      assert.match(text, /已读取 2 个文件/);
      const thinkingToggle = dom.container.querySelector('button.turn-thinking-header');
      assert.ok(thinkingToggle);
      assert.equal(thinkingToggle.getAttribute('aria-expanded'), 'false');
      await dom.click(thinkingToggle);
      assert.match(dom.container.textContent ?? '', /Checking token scrubbing/);
      assert.match(text, /Partial live stream delta\.\.\./);
      assert.match(text, /需要权限审批：bash/);
      assert.match(text, /群聊 \(1\)/);
      // M3 A2（07 §8.4）：Auto 胶囊移除，默认回复策略收进成员管理弹窗。
      const centerHeaderText = dom.container.querySelector('#center-header')?.textContent ?? '';
      assert.equal(/Auto/.test(centerHeaderText), false, centerHeaderText);

      // Removed legacy RFC/director controls must be absent
      assert.equal(dom.container.querySelector('[aria-label="评审室模式"]'), null);
      assert.equal(text.includes('导演指令'), false);
      assert.equal(text.includes('剩余自动轮数'), false);

      // Resolve Permission (Allow Once)
      const allowOnceBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('仅允许本次'),
      );
      assert.ok(allowOnceBtn);
      await dom.click(allowOnceBtn);
      assert.equal(useAppStore.getState().pendingPermissions.length, 0);

      // Complete live stream run so UnifiedComposer transitions back to idle 发送
      await act(async () => {
        useChatStore.getState().handleDomainEvent({
          seq_id: 99,
          event_type: 'agent.turn_completed',
          workspace_id: 'ws_1',
          channel_id: 'ch_g1',
          run_id: 'run_live_1',
          created_at: '2026-11-30T00:00:05.500Z',
          payload: {
            type: 'turn_completed',
            runId: 'run_live_1',
            sessionId: 'sess_live_1',
            timestamp: '2026-11-30T00:00:05.500Z',
          },
        });
        await flushMicrotasks();
      });

      // @ mention autocomplete includes @所有人 and members
      const textarea = dom.container.querySelector('textarea[aria-label="消息输入框"]') as HTMLTextAreaElement | null;
      assert.ok(textarea);
      await dom.setInputValue(textarea, '@');
      const allOptions = Array.from(dom.container.querySelectorAll('.mention-popover [role="option"]'));
      assert.ok(allOptions.some((o) => o.textContent?.includes('@所有人')));
      assert.ok(allOptions.some((o) => o.textContent?.includes('Red Reviewer')));

      await dom.setInputValue(textarea, '@Red');
      const mentionOption = dom.container.querySelector('.mention-popover [role="option"]');
      assert.ok(mentionOption);
      assert.match(mentionOption.textContent ?? '', /Red Reviewer/);
      await dom.click(mentionOption);
      assert.match(textarea.value, /^@Red Reviewer /);

      // /skill autocomplete
      await dom.setInputValue(textarea, '@Red Reviewer /tdd');
      const skillOption = dom.container.querySelector('.mention-popover [role="option"]');
      assert.ok(skillOption);
      assert.match(skillOption.textContent ?? '', /\/tdd/);
      await dom.click(skillOption);
      assert.match(textarea.value, /\/tdd /);

      const sendBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      );
      assert.ok(sendBtn);
      await dom.click(sendBtn);
      const msgCall = apiCalls.find((c) => c.url.endsWith('/api/channels/ch_g1/messages'));
      assert.ok(msgCall);
      assert.deepEqual((msgCall.body as { mentionedAgentIds: string[] }).mentionedAgentIds, [
        'ag_reviewer',
      ]);

      // Gate 2 regression: selecting @所有人 then deleting it must NOT send stale mentionedAgentIds
      await dom.setInputValue(textarea, '@');
      const everyoneOpt = Array.from(
        dom.container.querySelectorAll('.mention-popover [role="option"]'),
      ).find((o) => o.textContent?.includes('@所有人'));
      assert.ok(everyoneOpt);
      await dom.click(everyoneOpt);
      assert.match(textarea.value, /^@所有人 /);

      await dom.setInputValue(textarea, 'hello');
      await dom.click(sendBtn);
      const msgCallsAfterClear = apiCalls.filter((c) => c.url.endsWith('/api/channels/ch_g1/messages'));
      assert.equal(msgCallsAfterClear.length, 2);
      assert.equal(
        (msgCallsAfterClear[1]?.body as { mentionedAgentIds?: string[] }).mentionedAgentIds,
        undefined,
      );

      // Gate 2 regression: CJK adjacent @所有人怎么看 resolves all group member IDs
      await dom.setInputValue(textarea, '@所有人怎么看');
      await dom.click(sendBtn);
      const msgCallsCjk = apiCalls.filter((c) => c.url.endsWith('/api/channels/ch_g1/messages'));
      assert.equal(msgCallsCjk.length, 3);
      assert.deepEqual(
        (msgCallsCjk[2]?.body as { mentionedAgentIds?: string[] }).mentionedAgentIds,
        ['ag_reviewer'],
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('renders inline ExecutionPlan approval card and handles 409 DIRTY_WORKING_TREE clean_head vs dirty_snapshot choice', async () => {
    const approveBodies: Array<Record<string, unknown>> = [];
    const plannerCh: Channel = {
      id: 'ch_p1',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner Room',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_1',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const plan: ExecutionPlan = {
      id: 'plan_1',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_p1',
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: 'Implement Left/Center UI',
      summary: 'Deliver UI components and tests.',
      status: 'awaiting_approval',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: null,
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: null,
      mergedAt: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const subtask: Subtask = {
      id: 'st_1',
      planId: 'plan_1',
      title: 'Build components',
      prompt: 'Build UI',
      dependsOn: [],
      assigneeRosterId: 'ag_reviewer',
      ephemeralSpec: null,
      allowPaths: ['packages/web/src/client/'],
      verifyCommand: 'pnpm --filter @agent-delegate/web test',
      optional: false,
      status: 'pending',
      baseCommit: null,
      subtaskBranch: null,
      subtaskWorktreePath: null,
      cliSessionId: null,
      sandboxPath: null,
      latestSummary: null,
      latestReviewFeedback: null,
      mergedCommit: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const detail: PlanDetailResponse = {
      plan,
      subtasks: [subtask],
      runs: [],
      integrationWorktree: null,
      subtaskWorktrees: [],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/plans/plan_1') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, detail);
        }
        if (url.endsWith('/api/plans/plan_1/approve')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          approveBodies.push(body);
          if (!body['baselineMode']) {
            return makeJsonResponse(409, {
              code: 'DIRTY_WORKING_TREE',
              message: 'Working tree has uncommitted changes.',
            });
          }
          return makeJsonResponse(200, {
            plan: {
              ...plan,
              status: 'running',
              baselineMode: 'dirty_snapshot',
              dirtySnapshotCommit: 'snap_123',
            },
            integrationWorktree: {
              planId: 'plan_1',
              workspaceId: 'ws_1',
              repoPath: '/repo/core',
              targetBranch: 'main',
              baseRef: 'HEAD',
              baselineMode: 'dirty_snapshot',
              dirtySnapshotCommit: 'snap_123',
              branchName: 'integration/plan_1',
              worktreePath: '/wt/int',
              status: 'active',
              createdAt: '2026-11-30T00:00:01.000Z',
              cleanedAt: null,
            },
            dispatchedSubtaskIds: ['st_1'],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: sampleAgents,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [plannerCh] },
      selectedChannelId: 'ch_p1',
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [plan] },
      planDetailsById: { plan_1: detail },
      selectedPlanId: 'plan_1',
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(CenterStream));
      const text = dom.container.textContent ?? '';
      assert.match(text, /执行计划：Implement Left\/Center UI/);
      assert.match(text, /Build components/);

      const approveBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('批准执行计划'),
      );
      assert.ok(approveBtn);
      await dom.click(approveBtn);

      assert.equal(usePlanStore.getState().dirtyTreeConflictPlanId, 'plan_1');
      assert.match(dom.container.textContent ?? '', /工作区存在未提交改动/);

      const dirtyBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('使用当前改动快照基线'),
      );
      assert.ok(dirtyBtn);
      await dom.click(dirtyBtn);

      assert.equal(approveBodies.length, 2);
      assert.equal(approveBodies[1]?.['baselineMode'], 'dirty_snapshot');
      assert.equal(usePlanStore.getState().dirtyTreeConflictPlanId, null);
    } finally {
      await dom.cleanup();
    }
  });

  it('auto-scrolls dirty tree & permission cards without disturbing composer typing', async () => {
    const plannerCh: Channel = {
      id: 'ch_plan_dest',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Implementation Planner',
      pinned: false,
      isolationMode: 'worktree',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_scroll',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const plannerMsgs: readonly Message[] = [
      {
        id: 3,
        channelId: 'ch_plan_dest',
        senderType: 'system',
        senderAgentId: null,
        content: 'Ready for plan approval.',
        metadata: {},
        createdAt: '2026-11-30T00:00:03.000Z',
      },
    ];
    const awaitingPlan: ExecutionPlan = {
      id: 'plan_scroll',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_plan_dest',
      requirementCardId: null,
      plannerAgentId: 'ag_planner',
      title: 'Scroll Test Plan',
      summary: 'Check auto-scroll',
      status: 'awaiting_approval',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: null,
      dirtySnapshotCommit: null,
      integrationBranch: null,
      integrationWorktreePath: null,
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: null,
      mergedAt: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url) => {
        if (url.endsWith('/api/plans/plan_scroll')) {
          return makeJsonResponse(200, {
            plan: awaitingPlan,
            subtasks: [],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: sampleAgents,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [plannerCh] },
      selectedChannelId: 'ch_plan_dest',
      messagesByChannel: { ch_plan_dest: plannerMsgs },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_1: [awaitingPlan] },
      planDetailsById: {
        plan_scroll: {
          plan: awaitingPlan,
          subtasks: [],
          runs: [],
          integrationWorktree: null,
          subtaskWorktrees: [],
        },
      },
    });

    const dom = await createDomTestContext();
    const scrollCalls: Array<{ tag: string; role: string | null; className: string; arg: unknown }> = [];
    const origScrollIntoView = dom.window.Element.prototype.scrollIntoView;
    dom.window.Element.prototype.scrollIntoView = function (
      this: Element,
      arg?: boolean | ScrollIntoViewOptions,
    ): void {
      scrollCalls.push({
        tag: this.tagName,
        role: this.getAttribute('role'),
        className: this.className,
        arg,
      });
    };

    try {
      await dom.render(createElement(CenterStream));

      const beforeTypingCount = scrollCalls.length;
      const textarea = dom.container.querySelector('textarea[aria-label="消息输入框"]') as HTMLTextAreaElement | null;
      assert.ok(textarea);
      await dom.setInputValue(textarea, 'Drafting notes...');
      assert.equal(scrollCalls.length, beforeTypingCount);

      await act(async () => {
        usePlanStore.setState({ dirtyTreeConflictPlanId: 'plan_scroll' });
        await flushMicrotasks();
      });
      assert.ok(
        scrollCalls.some((c) => c.role === 'alert' && (c.arg as ScrollIntoViewOptions)?.block === 'nearest'),
      );

      const beforePermCount = scrollCalls.length;
      await act(async () => {
        useAppStore.setState({
          pendingPermissions: [
            {
              requestId: 'perm_scroll_1',
              runId: 'run_1',
              sessionId: 'sess_1',
              workspaceId: 'ws_1',
              channelId: 'ch_plan_dest',
              toolName: 'write_file',
              category: 'edit',
              description: 'Write outside allow_paths',
              status: 'pending',
              decision: null,
              createdAt: '2026-11-30T00:00:05.000Z',
              resolvedAt: null,
            },
          ],
        });
        await flushMicrotasks();
      });
      const permCalls = scrollCalls.slice(beforePermCount);
      assert.ok(
        permCalls.some(
          (c) =>
            c.className.includes('perm-surface') &&
            (c.arg as ScrollIntoViewOptions)?.block === 'nearest',
        ),
      );
    } finally {
      dom.window.Element.prototype.scrollIntoView = origScrollIntoView;
      await dom.cleanup();
    }
  });
});

describe('v4 Studio Dialogs, CommandPalette, SettingsView & MemoryDrawer', () => {
  it('WorkspaceImportDialog supports zero-config local path import, Tauri folder picker, and virtual space creation', async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/workspaces') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          createdBodies.push(body);
          if (body['kind'] === 'virtual') {
            return makeJsonResponse(201, {
              workspace: {
                ...sampleWorkspace,
                id: 'ws_virtual',
                name: String(body['name']),
                kind: 'virtual',
                repoPath: null,
                defaultBranch: null,
                linkedRepoDocPaths: [],
              },
            });
          }
          return makeJsonResponse(201, {
            workspace: {
              ...sampleOfficeWorkspace,
              id: 'ws_imported_folder',
              repoPath: String(body['path']),
            },
          });
        }
        if (url.includes('/channels') || url.includes('/plans') || url.includes('/requirement-cards')) {
          return makeJsonResponse(200, { channels: [], plans: [], cards: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomTestContext();
    (dom.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string) => (cmd === 'pick_local_folder' ? '/docs/q4-prd' : null),
    };
    useAppStore.setState({ workspaceImportOpen: true });

    try {
      await dom.render(createElement(WorkspaceImportDialog));
      const pickBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('选择目录'),
      );
      assert.ok(pickBtn);
      await dom.click(pickBtn);

      const pathInput = dom.container.querySelector('#input-import-path') as HTMLInputElement | null;
      assert.equal(pathInput?.value, '/docs/q4-prd');

      const form = dom.container.querySelector('#workspace-import-form') as HTMLFormElement | null;
      assert.ok(form);
      await dom.submitForm(form);
      assert.equal(createdBodies[0]?.['path'], '/docs/q4-prd');
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_imported_folder');

      // Re-open and create virtual space
      await act(async () => {
        useAppStore.setState({ workspaceImportOpen: true });
      });
      const virtualToggle = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('新建无目录自由空间'),
      );
      assert.ok(virtualToggle);
      await dom.click(virtualToggle);

      const virtualInput = dom.container.querySelector('#input-virtual-name') as HTMLInputElement | null;
      assert.ok(virtualInput);
      await dom.setInputValue(virtualInput, 'Free Discussion');
      const form2 = dom.container.querySelector('#workspace-import-form') as HTMLFormElement | null;
      assert.ok(form2);
      await dom.submitForm(form2);
      assert.equal(createdBodies[1]?.['kind'], 'virtual');
      assert.equal(createdBodies[1]?.['name'], 'Free Discussion');
    } finally {
      await dom.cleanup();
    }
  });

  it('SettingsView supports Roster CRUD (toggle, delete) and Engines Doctor scan', async () => {
    let doctorIncludeQuota: boolean | undefined;
    const skillDetail: SkillDetail = {
      ...sampleSkills[0]!,
      contentMarkdown: '# Review Steps\n1. Check types',
      templateFiles: ['checklist.md'],
    };
    const doctorReport: DoctorReport = {
      ok: true,
      scannedAt: '2026-11-30T00:00:00.000Z',
      host: {
        platform: 'win32',
        arch: 'x64',
        release: '10.0',
        nodeVersion: 'v22.22.1',
        isWsl: false,
      },
      supervisorBackend: 'process_group',
      sqliteWal: true,
      stateDir: 'C:/state',
      git: { installed: true, executablePath: 'git', version: '2.43.0' },
      adapters: [
        {
          adapterId: 'codex',
          installed: true,
          executablePath: 'codex.cmd',
          version: '0.1.0',
          authStatus: 'authenticated',
          availableModels: ['gpt-5.3-codex'],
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
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/roster-agents') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse(201, {
            agent: {
              ...sampleAgents[0]!,
              id: 'ag_created',
              displayName: String(body['displayName']),
              monogram: String(body['monogram'] ?? 'QA'),
              domain: (body['domain'] as 'engineering' | 'office') ?? 'office',
              canDelegate: Boolean(body['canDelegate']),
            },
          });
        }
        if (url.endsWith('/api/roster-agents/ag_created') && init?.method === 'PATCH') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse(200, {
            agent: {
              ...sampleAgents[0]!,
              id: 'ag_created',
              displayName: 'QA Specialist',
              enabled: Boolean(body['enabled'] ?? false),
            },
          });
        }
        if (url.endsWith('/api/roster-agents/ag_created') && init?.method === 'DELETE') {
          return makeJsonResponse(200, { id: 'ag_created', deleted: true });
        }
        if (url.endsWith('/api/skills/sk_review')) {
          return makeJsonResponse(200, { skill: skillDetail });
        }
        if (url.endsWith('/api/skills/scan')) {
          return makeJsonResponse(200, {
            rootsScanned: ['/home/user/.claude/skills'],
            candidates: [
              {
                name: 'grilling',
                safeNameCandidate: 'grilling',
                description: 'Stress-test plans',
                skillMdPath: '/home/user/.claude/skills/grilling/SKILL.md',
                sourceDir: '/home/user/.claude/skills/grilling',
                rootLabel: '.claude/skills',
                hasTemplates: false,
                alreadyImported: false,
                conflictingSkillId: null,
                valid: true,
                validationError: null,
              },
            ],
          });
        }
        if (url.endsWith('/api/skills/import')) {
          return makeJsonResponse(201, {
            imported: [
              {
                id: 'sk_grilling',
                name: 'grilling',
                description: 'Stress-test plans',
                skillMdPath: '/state/skills/grilling/SKILL.md',
                source: 'imported',
                originPath: '/home/user/.claude/skills/grilling',
                hasTemplates: false,
                createdAt: '2026-11-30T00:00:00.000Z',
                updatedAt: '2026-11-30T00:00:00.000Z',
              },
            ],
          });
        }
        if (url.endsWith('/api/doctor/scan')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { includeQuota?: boolean };
          doctorIncludeQuota = body.includeQuota;
          return makeJsonResponse(200, doctorReport);
        }
        if (url.includes('/api/drivers/models')) {
          return makeJsonResponse(200, {
            probedAt: '2026-11-30T00:00:00.000Z',
            cached: false,
            engines: [
              {
                adapterId: 'codex',
                displayName: 'OpenAI Codex',
                executable: true,
                installed: true,
                executablePath: 'codex.cmd',
                version: '0.1.0',
                authStatus: 'authenticated',
                credentialSource: '~/.codex/auth.json',
                models: ['gpt-5.3-codex'],
                defaultModel: 'gpt-5.3-codex',
                modelVariants: {},
                supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
                defaultEffort: 'medium',
                supportsManualModel: true,
                configSources: [],
                quota: null,
                probedAt: '2026-11-30T00:00:00.000Z',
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
      rosterAgents: [sampleAgents[0]!],
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(SettingsView));

      // Roster section CRUD
      const newBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('新建角色'),
      );
      assert.ok(newBtn);
      await dom.click(newBtn);

      const nameInput = dom.container.querySelector('#roster-name-input') as HTMLInputElement;
      assert.ok(nameInput);
      await dom.setInputValue(nameInput, 'QA Specialist');

      const createBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '创建角色',
      );
      assert.ok(createBtn);
      await dom.click(createBtn);
      assert.equal(useAppStore.getState().rosterAgents.length, 2);

      const toggleBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '停用角色',
      );
      assert.ok(toggleBtn);
      await dom.click(toggleBtn);
      assert.equal(
        useAppStore.getState().rosterAgents.find((a) => a.id === 'ag_created')?.enabled,
        false,
      );

      const delBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '删除角色',
      );
      assert.ok(delBtn);
      await dom.click(delBtn);
      const confirmDelBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '确认删除',
      );
      assert.ok(confirmDelBtn);
      await dom.click(confirmDelBtn);
      assert.equal(useAppStore.getState().rosterAgents.length, 1);

      // Engines section: Doctor scan with includeQuota=true
      await act(async () => {
        useAppStore.getState().setSettingsSection('engines');
      });
      const rescanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('重新扫描本地环境'),
      );
      assert.ok(rescanBtn);
      await dom.click(rescanBtn);
      assert.equal(doctorIncludeQuota, true);
      assert.match(dom.container.textContent ?? '', /OpenAI Codex/);
    } finally {
      await dom.cleanup();
    }
  });

  it('enforces v4 Studio CSS breakpoints and ClearType typography without -webkit-font-smoothing: antialiased', () => {
    const cssDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'src',
      'client',
      'styles',
    );
    const workbenchCss = readFileSync(path.join(cssDir, 'workbench.css'), 'utf8');
    const tokensCss = readFileSync(path.join(cssDir, 'tokens.css'), 'utf8');

    assert.match(workbenchCss, /@media \(max-width:\s*1319px\)/);
    assert.match(workbenchCss, /@media \(max-width:\s*1023px\)/);
    assert.match(workbenchCss, /@container composer/);
    assert.equal(workbenchCss.includes('-webkit-font-smoothing: antialiased'), false);
    assert.equal(tokensCss.includes('-webkit-font-smoothing: antialiased'), false);
  });
});
