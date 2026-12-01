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
  RequirementCard,
  RoomTemplate,
  RosterAgent,
  RuntimeStatusResponse,
  Skill,
  SkillDetail,
  Subtask,
  Workspace,
  WorkspaceMemory,
} from '@agent-delegate/shared';
import { TokenGate } from './client/components/auth/TokenGate.js';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { LeftSidebar } from './client/components/layout/LeftSidebar.js';
import { ChannelModal } from './client/components/modals/ChannelModal.js';
import { HandoffModal } from './client/components/modals/HandoffModal.js';
import { MemoryDrawer } from './client/components/modals/MemoryDrawer.js';
import { RosterModal } from './client/components/modals/RosterModal.js';
import { SkillsDoctorModal } from './client/components/modals/SkillsDoctorModal.js';
import { WorkspaceModal } from './client/components/modals/WorkspaceModal.js';
import {
  Badge,
  Button,
  Drawer,
  EmptyState,
  isSafeMarkdownHref,
  MarkdownView,
  Modal,
} from './client/components/ui/index.js';
import { ApiClient } from './client/lib/api-client.js';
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
  const win = new Window({ url: 'http://127.0.0.1:4123/' });
  const keys = [
    'window',
    'document',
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
  repoPath: '/repo/core',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: 'pnpm install --offline',
  memoryPath: '/state/memories/workspaces/ws_1.md',
  linkedRepoDocPaths: ['AGENTS.md', 'GLOSSARY.md'],
  createdAt: '2026-11-30T00:00:00.000Z',
  updatedAt: '2026-11-30T00:00:00.000Z',
};

const sampleAgents: readonly RosterAgent[] = [
  {
    id: 'ag_planner',
    displayName: 'Lead Planner',
    avatar: '🧭',
    specialtySummary: 'Architecture & DAG planning',
    adapterId: 'claude-code',
    model: 'claude-sonnet-4-5',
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
    avatar: '🛡️',
    specialtySummary: 'Adversarial edge-case review',
    adapterId: 'codex',
    model: 'gpt-5.3-codex',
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
    avatar: '🔬',
    specialtySummary: 'Fast local reading',
    adapterId: 'pi',
    model: 'claude-3-5-haiku',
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

const sampleTemplates: readonly RoomTemplate[] = [
  {
    id: 'tpl_tech_review',
    title: 'Technical Design Review',
    description: 'Consensus architecture & implementation review.',
    roomMode: 'consensus',
    scenarioPrompt: 'Align on API contracts, error handling, and verification.',
    maxAutoTurns: 5,
    recommendedRoleSlots: [
      { roleKey: 'architect', label: 'Architect', roleInRoom: 'Architect', specialtyHint: 'Design' },
      { roleKey: 'reviewer', label: 'Reviewer', roleInRoom: 'Reviewer', specialtyHint: 'Risk' },
    ],
  },
  {
    id: 'tpl_red_blue',
    title: 'Red vs Blue Debate',
    description: 'Adversarial stress test.',
    roomMode: 'debate',
    scenarioPrompt: 'Attack failure modes before writing code.',
    maxAutoTurns: 6,
    recommendedRoleSlots: [],
  },
  {
    id: 'tpl_roleplay',
    title: 'User Interview Roleplay',
    description: 'Immersive customer interview simulation.',
    roomMode: 'roleplay',
    scenarioPrompt: 'Stay strictly in persona.',
    maxAutoTurns: 8,
    recommendedRoleSlots: [],
  },
];

const sampleRuntimeStatus: RuntimeStatusResponse = {
  activeRuns: 2,
  globalMaxParallel: 4,
  perAdapterActive: { 'claude-code': 1, codex: 1, opencode: 0, pi: 0 },
  codexQuota: {
    adapterId: 'codex',
    fetchedAt: '2026-11-30T00:00:00.000Z',
    primary: {
      usedPercent: 74,
      windowDurationMins: 300,
      resetsAt: '2026-11-30T04:00:00.000Z',
    },
    secondary: {
      usedPercent: 32,
      windowDurationMins: 10080,
      resetsAt: '2026-12-06T00:00:00.000Z',
    },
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

    // AUD-P2-04: CommonMark word boundary rules for _..._ and __...__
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

      // Failed attempt keeps invalid_token and shows server 401 error
      await dom.setInputValue(input, 'wrong_tok');
      await dom.submitForm(form);
      assert.equal(useAppStore.getState().authStatus, 'invalid_token');
      assert.match(dom.container.textContent ?? '', /401 Invalid daemon token/);

      // Valid token authenticates
      await dom.setInputValue(input, 'valid_daemon_token');
      await dom.submitForm(form);
      assert.equal(useAppStore.getState().authStatus, 'authenticated');
      assert.equal(authedCallbacks, 1);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('LeftSidebar navigation & runtime status bar', () => {
  it('renders workspaces, planner/group channels, assets triggers, and StatusBar with quota refresh', async () => {
    const requestedUrls: string[] = [];
    const plannerCh: Channel = {
      id: 'ch_plan_1',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Main Planner',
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
      roomMode: 'debate',
      scenarioPrompt: 'Debate edges',
      maxAutoTurns: 5,
      autoTurnsRemaining: 0,
      isPausedForUser: true,
      templateId: 'tpl_red_blue',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        requestedUrls.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes('/api/runtime/status')) {
          return makeJsonResponse(200, {
            ...sampleRuntimeStatus,
            codexQuota: {
              ...sampleRuntimeStatus.codexQuota!,
              primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: null },
            },
          });
        }
        if (url.endsWith('/api/presets/init')) {
          return makeJsonResponse(200, {
            initialized: true,
            createdSkillIds: [],
            createdAgentIds: [],
            updatedAgentIds: [],
            skippedAgentIds: [],
            skills: [...sampleSkills],
            agents: [...sampleAgents],
            roomTemplates: [...sampleTemplates],
          });
        }
        if (url.endsWith('/api/channels/ch_group_1')) {
          return makeJsonResponse(200, { channel: groupCh, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_group_1/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        if (url.endsWith('/api/workspaces/ws_2/channels')) {
          return makeJsonResponse(200, { channels: [] });
        }
        if (url.endsWith('/api/workspaces/ws_2/plans')) {
          return makeJsonResponse(200, { plans: [] });
        }
        if (url.endsWith('/api/workspaces/ws_2/requirement-cards')) {
          return makeJsonResponse(200, { cards: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const secondWorkspace: Workspace = {
      ...sampleWorkspace,
      id: 'ws_2',
      name: 'Free Discussion Space',
      repoPath: null,
      defaultBranch: null,
    };

    useAppStore.setState({
      wsStatus: 'LIVE',
      workspaces: [sampleWorkspace, secondWorkspace],
      selectedWorkspaceId: 'ws_1',
      rosterAgents: sampleAgents,
      skills: sampleSkills,
      roomTemplates: sampleTemplates,
      runtimeStatus: sampleRuntimeStatus,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [plannerCh, groupCh] },
      selectedChannelId: 'ch_plan_1',
    });
    usePlanStore.setState({
      selectedPlanId: 'plan_ws1',
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(LeftSidebar));
      const text = dom.container.textContent ?? '';

      assert.match(text, /Core Repo/);
      assert.match(text, /Main Planner/);
      assert.match(text, /Architecture Review/);
      assert.match(text, /红蓝辩论/);
      assert.match(text, /已暂停/);
      assert.match(text, /2 \/ 4/);
      assert.match(text, /claude-code: 1/);
      assert.match(text, /codex: 1/);
      assert.match(text, /Codex 额度：74%/);
      assert.match(text, /轮次：9/);
      assert.match(text, /Token：4200/);
      assert.match(text, /LIVE/);

      // Click GroupRoom item -> selects channel
      const roomBtn = Array.from(dom.container.querySelectorAll('button.sidebar-item')).find((b) =>
        b.textContent?.includes('Architecture Review'),
      );
      assert.ok(roomBtn);
      await dom.click(roomBtn);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_group_1');

      // Click Refresh Quota -> calls /api/runtime/status?refreshQuota=1
      const refreshBtn = dom.container.querySelector('button[aria-label="刷新运行时额度"]');
      assert.ok(refreshBtn);
      await dom.click(refreshBtn);
      assert.ok(
        requestedUrls.some((entry) => entry.includes('/api/runtime/status?refreshQuota=1')),
      );
      assert.equal(useAppStore.getState().runtimeStatus?.codexQuota?.primary?.usedPercent, 80);

      // Click Initialize Presets -> calls /api/presets/init
      const presetBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('初始化预置阵容'),
      );
      assert.ok(presetBtn);
      await dom.click(presetBtn);
      assert.ok(requestedUrls.some((entry) => entry.includes('POST') && entry.includes('/api/presets/init')));

      // Switch workspace -> clears selectedChannelId and selectedPlanId; verifies optgroup separation (AUD-P2-08)
      const wsSelect = dom.container.querySelector(
        'select[aria-label="Workspace selector"]',
      ) as HTMLSelectElement | null;
      assert.ok(wsSelect);
      const optgroups = Array.from(wsSelect.querySelectorAll('optgroup'));
      assert.equal(optgroups.length, 2);
      assert.equal(optgroups[0]?.getAttribute('label'), 'Git 仓库空间');
      assert.equal(optgroups[1]?.getAttribute('label'), '无仓库自由空间');
      assert.equal(usePlanStore.getState().selectedPlanId, 'plan_ws1');
      await dom.setSelectValue(wsSelect, 'ws_2');
      assert.equal(useAppStore.getState().selectedWorkspaceId, 'ws_2');
      assert.equal(useChatStore.getState().selectedChannelId, null);
      assert.equal(usePlanStore.getState().selectedPlanId, null);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('CenterStream message stream, approval cards, safety valve & composer', () => {
  it('renders GroupRoom stream, live deltas, permission card, safety valve, @mention, /skill, and director cue', async () => {
    const apiCalls: Array<{ method: string; url: string; body?: unknown }> = [];
    const groupCh: Channel = {
      id: 'ch_g1',
      workspaceId: 'ws_1',
      type: 'group',
      title: 'Design Room',
      roomMode: 'consensus',
      scenarioPrompt: 'Review API',
      maxAutoTurns: 5,
      autoTurnsRemaining: 0,
      isPausedForUser: true,
      templateId: null,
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
        senderType: 'director',
        senderAgentId: null,
        content: 'Focus on 401 expiry.',
        metadata: {},
        createdAt: '2026-11-30T00:00:03.000Z',
      },
      {
        id: 4,
        channelId: 'ch_g1',
        senderType: 'system',
        senderAgentId: null,
        content: 'Paused after 5 turns.',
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
        if (url.endsWith('/api/channels/ch_g1') && (init?.method ?? 'GET') === 'PATCH') {
          return makeJsonResponse(200, { channel: { ...groupCh, roomMode: 'debate' } });
        }
        if (url.endsWith('/api/channels/ch_g1/continue')) {
          return makeJsonResponse(200, {
            channel: { ...groupCh, isPausedForUser: false, autoTurnsRemaining: 5 },
            triggeredTurnLoop: true,
          });
        }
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
            autoTurnsRemaining: 5,
          });
        }
        if (url.endsWith('/api/channels/ch_g1/director')) {
          return makeJsonResponse(201, {
            message: {
              id: 6,
              channelId: 'ch_g1',
              senderType: 'director',
              senderAgentId: null,
              content: (parsedBody as { content: string }).content,
              metadata: {},
              createdAt: '2026-11-30T00:00:07.000Z',
            },
            triggeredTurnLoop: true,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      selectedWorkspaceId: 'ws_1',
      rosterAgents: sampleAgents,
      skills: sampleSkills,
      pendingPermissions: [pendingPerm],
      rightPanelOpen: true,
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

      assert.match(text, /\[用户\]/);
      assert.match(text, /\[智能体\]/);
      assert.match(text, /Red Reviewer/);
      assert.match(text, /\[🎬 导演\]/);
      assert.match(text, /\[系统\]/);
      assert.match(text, /Checking token scrubbing/);
      assert.match(text, /已查看 2 个文件/);
      assert.match(text, /Partial live stream delta\.\.\./);
      assert.match(text, /需要权限审批：bash/);
      assert.match(text, /子任务：st_auth/);
      assert.match(text, /剩余自动轮数：0 \/ 5/);

      // Switch RoomMode
      const modeSelect = dom.container.querySelector('select[aria-label="房间模式"]') as HTMLSelectElement | null;
      assert.ok(modeSelect);
      await dom.setSelectValue(modeSelect, 'debate');
      assert.ok(
        apiCalls.some((c) => c.method === 'PATCH' && c.url.endsWith('/api/channels/ch_g1')),
      );

      // Resolve Permission (Allow Once)
      const allowOnceBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('仅允许本次'),
      );
      assert.ok(allowOnceBtn);
      await dom.click(allowOnceBtn);
      assert.equal(useAppStore.getState().pendingPermissions.length, 0);

      // Safety valve Continue 5 turns
      const continueBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('继续运行 5 轮'),
      );
      assert.ok(continueBtn);
      await dom.click(continueBtn);
      assert.ok(apiCalls.some((c) => c.url.endsWith('/api/channels/ch_g1/continue')));

      // Toggle right workbench
      const toggleWbBtn = dom.container.querySelector('button[aria-label="Hide right workbench"]');
      assert.ok(toggleWbBtn);
      await dom.click(toggleWbBtn);
      assert.equal(useAppStore.getState().rightPanelOpen, false);

      // @mention autocomplete & send
      const textarea = dom.container.querySelector('textarea[aria-label="消息输入框"]') as HTMLTextAreaElement | null;
      assert.ok(textarea);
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

      // Director cue toggle & send
      const directorToggle = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('导演指令'),
      );
      assert.ok(directorToggle);
      await dom.click(directorToggle);
      assert.equal(directorToggle.getAttribute('aria-pressed'), 'true');
      await dom.setInputValue(textarea, 'Introduce latency spike');
      const sendCueBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('发送指令'),
      );
      assert.ok(sendCueBtn);
      await dom.click(sendCueBtn);
      assert.ok(apiCalls.some((c) => c.url.endsWith('/api/channels/ch_g1/director')));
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

    useAppStore.setState({ selectedWorkspaceId: 'ws_1', rosterAgents: sampleAgents });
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
      assert.match(text, /packages\/web\/src\/client\//);

      const approveBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('批准执行计划'),
      );
      assert.ok(approveBtn);
      await dom.click(approveBtn);

      assert.equal(usePlanStore.getState().dirtyTreeConflictPlanId, 'plan_1');
      assert.match(dom.container.textContent ?? '', /409 工作区存在未提交改动（DIRTY_WORKING_TREE）/);
      assert.match(dom.container.textContent ?? '', /clean_head/);
      assert.match(dom.container.textContent ?? '', /dirty_snapshot/);

      const dirtyBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('dirty_snapshot'),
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

  it('renders bidirectional RequirementCard provenance links (Target Planner vs Source Room) and auto-scrolls dirty tree & permission cards (AUD-P1-15, AUD-P2-05)', async () => {
    const groupCh: Channel = {
      id: 'ch_group_src',
      workspaceId: 'ws_1',
      type: 'group',
      title: 'Architecture Arena',
      roomMode: 'consensus',
      scenarioPrompt: 'Align',
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const plannerCh: Channel = {
      id: 'ch_plan_dest',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Implementation Planner',
      plannerAgentId: 'ag_planner',
      activePlanId: 'plan_scroll',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const handedCard: RequirementCard = {
      id: 'card_link_1',
      workspaceId: 'ws_1',
      sourceGroupRoomId: 'ch_group_src',
      targetPlannerChannelId: 'ch_plan_dest',
      sourceMessageIds: [1],
      title: 'Auth Spec Card',
      backgroundGoal: 'Ship auth',
      agreedDecisions: [],
      excludedScope: [],
      relatedCodePaths: [],
      status: 'handed_off',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const unassignedCard: RequirementCard = {
      ...handedCard,
      id: 'card_unassigned',
      targetPlannerChannelId: null,
      status: 'confirmed',
    };
    const groupMsgs: readonly Message[] = [
      {
        id: 1,
        channelId: 'ch_group_src',
        senderType: 'system',
        senderAgentId: null,
        content: 'Handed off to planner.',
        metadata: { requirementCardId: 'card_link_1' },
        createdAt: '2026-11-30T00:00:01.000Z',
      },
      {
        id: 2,
        channelId: 'ch_group_src',
        senderType: 'system',
        senderAgentId: null,
        content: 'Draft card.',
        metadata: { requirementCardId: 'card_unassigned' },
        createdAt: '2026-11-30T00:00:02.000Z',
      },
    ];
    const plannerMsgs: readonly Message[] = [
      {
        id: 3,
        channelId: 'ch_plan_dest',
        senderType: 'system',
        senderAgentId: null,
        content: 'Received handoff.',
        metadata: { requirementCardId: 'card_link_1' },
        createdAt: '2026-11-30T00:00:03.000Z',
      },
    ];
    const awaitingPlan: ExecutionPlan = {
      id: 'plan_scroll',
      workspaceId: 'ws_1',
      plannerChannelId: 'ch_plan_dest',
      requirementCardId: 'card_link_1',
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
        if (url.endsWith('/api/channels/ch_plan_dest')) {
          return makeJsonResponse(200, { channel: plannerCh, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_plan_dest/messages')) {
          return makeJsonResponse(200, { messages: plannerMsgs });
        }
        if (url.endsWith('/api/channels/ch_group_src')) {
          return makeJsonResponse(200, { channel: groupCh, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_group_src/messages')) {
          return makeJsonResponse(200, { messages: groupMsgs });
        }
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
    useAppStore.setState({ selectedWorkspaceId: 'ws_1', rosterAgents: sampleAgents });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [groupCh, plannerCh] },
      selectedChannelId: 'ch_group_src',
      messagesByChannel: { ch_group_src: groupMsgs, ch_plan_dest: plannerMsgs },
      requirementCardsByWorkspace: { ws_1: [handedCard, unassignedCard] },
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

      // Group side: Target Planner button + non-clickable unassigned badge
      const targetBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('目标规划频道：Implementation Planner'),
      );
      assert.ok(targetBtn);
      assert.match(dom.container.textContent ?? '', /目标规划频道：未指定/);
      assert.doesNotMatch(dom.container.textContent ?? '', /来源群聊房间：/);

      // Clicking Target Planner jumps to planner channel
      await dom.click(targetBtn);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_plan_dest');

      // Planner side: Source Room button jumps back to source group room
      const sourceBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('来源群聊房间：Architecture Arena'),
      );
      assert.ok(sourceBtn);
      assert.doesNotMatch(dom.container.textContent ?? '', /目标规划频道：/);

      // Unrelated composer typing must NOT trigger scrollIntoView
      const beforeTypingCount = scrollCalls.length;
      const textarea = dom.container.querySelector('textarea[aria-label="消息输入框"]') as HTMLTextAreaElement | null;
      assert.ok(textarea);
      await dom.setInputValue(textarea, 'Drafting notes...');
      assert.equal(scrollCalls.length, beforeTypingCount);

      // Activating dirtyTreeConflictPlanId triggers scrollIntoView({ block: 'nearest' }) on alert
      await act(async () => {
        usePlanStore.setState({ dirtyTreeConflictPlanId: 'plan_scroll' });
        await flushMicrotasks();
      });
      assert.ok(
        scrollCalls.some((c) => c.role === 'alert' && (c.arg as ScrollIntoViewOptions)?.block === 'nearest'),
      );

      // Receiving a new permission request triggers scrollIntoView({ block: 'nearest' }) on .permission-card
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
            c.className.includes('permission-card') &&
            (c.arg as ScrollIntoViewOptions)?.block === 'nearest',
        ),
      );

      // Clicking Source Room jumps back to group channel
      await dom.click(sourceBtn);
      assert.equal(useChatStore.getState().selectedChannelId, 'ch_group_src');
    } finally {
      dom.window.Element.prototype.scrollIntoView = origScrollIntoView;
      await dom.cleanup();
    }
  });
});

describe('Modals and Drawers (Workspace, Channel, Memory, Roster, Skills/Doctor, Handoff)', () => {
  it('WorkspaceModal supports Git-bound vs Repo-less space creation', async () => {
    const createdBodies: Array<Record<string, unknown>> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/workspaces') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          createdBodies.push(body);
          return makeJsonResponse(201, {
            workspace: {
              ...sampleWorkspace,
              id: 'ws_repoless',
              name: String(body['name']),
              repoPath: null,
              defaultBranch: null,
              worktreeInitHook: null,
              linkedRepoDocPaths: [],
            },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement(WorkspaceModal, { open: true, onClose: () => undefined }),
      );
      const nameInput = dom.container.querySelector('#ws-name-input') as HTMLInputElement | null;
      assert.ok(nameInput);
      await dom.setInputValue(nameInput, 'Free Discussion');

      const repolessBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('无仓库自由空间'),
      );
      assert.ok(repolessBtn);
      await dom.click(repolessBtn);
      assert.equal(dom.container.querySelector('#ws-repo-path-input'), null);

      const form = dom.container.querySelector('#workspace-modal-form') as HTMLFormElement | null;
      assert.ok(form);
      await dom.submitForm(form);

      assert.equal(createdBodies.length, 1);
      assert.equal(createdBodies[0]?.['repoPath'], null);
      assert.equal(createdBodies[0]?.['defaultBranch'], null);
      assert.deepEqual(createdBodies[0]?.['linkedRepoDocPaths'], []);
    } finally {
      await dom.cleanup();
    }
  });

  it('ChannelModal applies GroupRoom templates and excludes pi agents in PlannerChannel mode', async () => {
    const channelBodies: Array<Record<string, unknown>> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/workspaces/ws_1/channels') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          channelBodies.push(body);
          const created: Channel =
            body['type'] === 'planner'
              ? {
                  id: 'ch_p_new',
                  workspaceId: 'ws_1',
                  type: 'planner',
                  title: String(body['title']),
                  plannerAgentId: (body['plannerAgentId'] as string | null) ?? null,
                  activePlanId: null,
                  createdAt: '2026-11-30T00:00:00.000Z',
                  updatedAt: '2026-11-30T00:00:00.000Z',
                }
              : {
                  id: 'ch_g_new',
                  workspaceId: 'ws_1',
                  type: 'group',
                  title: String(body['title']),
                  roomMode: 'debate',
                  scenarioPrompt: 'Attack failure modes before writing code.',
                  maxAutoTurns: 6,
                  autoTurnsRemaining: 6,
                  isPausedForUser: false,
                  templateId: 'tpl_red_blue',
                  createdAt: '2026-11-30T00:00:00.000Z',
                  updatedAt: '2026-11-30T00:00:00.000Z',
                };
          return makeJsonResponse(201, { channel: created });
        }
        if (url.includes('/api/channels/')) {
          if (url.endsWith('/messages')) {
            return makeJsonResponse(200, { messages: [] });
          }
          return makeJsonResponse(200, {
            channel: {
              id: 'ch_g_new',
              workspaceId: 'ws_1',
              type: 'group',
              title: 'Debate Room',
              roomMode: 'debate',
              scenarioPrompt: 'Attack failure modes before writing code.',
              maxAutoTurns: 6,
              autoTurnsRemaining: 6,
              isPausedForUser: false,
              templateId: 'tpl_red_blue',
              createdAt: '2026-11-30T00:00:00.000Z',
              updatedAt: '2026-11-30T00:00:00.000Z',
            },
            members: [],
            sessions: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      rosterAgents: sampleAgents,
      roomTemplates: sampleTemplates,
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement(ChannelModal, {
          open: true,
          onClose: () => undefined,
          workspaceId: 'ws_1',
          initialType: 'planner',
        }),
      );

      // Verify Pi Explorer is excluded from planner agent options
      const plannerSelect = dom.container.querySelector(
        '#ch-planner-agent-select',
      ) as HTMLSelectElement | null;
      assert.ok(plannerSelect);
      const optionTexts = Array.from(plannerSelect.options).map((o) => o.textContent ?? '');
      assert.ok(optionTexts.some((t) => t.includes('Lead Planner')));
      assert.equal(
        optionTexts.some((t) => t.includes('Pi Explorer')),
        false,
      );

      // Switch to Group Room and select template tpl_red_blue
      const groupTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('群聊房间'),
      );
      assert.ok(groupTab);
      await dom.click(groupTab);

      const tplSelect = dom.container.querySelector('#ch-template-select') as HTMLSelectElement | null;
      assert.ok(tplSelect);
      await dom.setSelectValue(tplSelect, 'tpl_red_blue');
      const modeSelect = dom.container.querySelector('#ch-mode-select') as HTMLSelectElement | null;
      assert.equal(modeSelect?.value, 'debate');

      const form = dom.container.querySelector('#channel-modal-form') as HTMLFormElement | null;
      assert.ok(form);
      await dom.submitForm(form);
      assert.equal(channelBodies.length, 1);
      assert.equal(channelBodies[0]?.['templateId'], 'tpl_red_blue');
    } finally {
      await dom.cleanup();
    }
  });

  it('MemoryDrawer loads, saves, and syncs WorkspaceMemory (from_repo/to_repo) and AgentMemo', async () => {
    const syncCalls: string[] = [];
    const wsMemory: WorkspaceMemory = {
      workspaceId: 'ws_1',
      filePath: '/state/memories/workspaces/ws_1.md',
      contentMarkdown: '# Workspace Notes',
      syncedRepoDocPath: 'AGENTS.md',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const agentMemo: AgentMemo = {
      rosterAgentId: 'ag_planner',
      filePath: '/state/memories/agents/ag_planner.md',
      contentMarkdown: '# Planner Memo',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/workspaces/ws_1/memory') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, { memory: wsMemory });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory/sync') && init?.method === 'POST') {
          const body = JSON.parse(String(init.body)) as { direction: string };
          syncCalls.push(body.direction);
          return makeJsonResponse(200, {
            memory: { ...wsMemory, contentMarkdown: `# Synced ${body.direction}` },
            workspace: sampleWorkspace,
            direction: body.direction,
            repoDocPath: 'AGENTS.md',
          });
        }
        if (url.endsWith('/api/roster-agents/ag_planner/memo') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, { memo: agentMemo });
        }
        if (url.endsWith('/api/roster-agents/ag_planner/memo') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { contentMarkdown: string };
          return makeJsonResponse(200, {
            memo: { ...agentMemo, contentMarkdown: body.contentMarkdown },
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

    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement(MemoryDrawer, { open: true, onClose: () => undefined }),
      );
      const wsArea = dom.container.querySelector(
        'textarea[aria-label="工作空间记忆 Markdown"]',
      ) as HTMLTextAreaElement | null;
      assert.ok(wsArea);
      assert.equal(wsArea.value, '# Workspace Notes');

      const pullBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('from_repo'),
      );
      const pushBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('to_repo'),
      );
      assert.ok(pullBtn);
      assert.ok(pushBtn);
      await dom.click(pullBtn);
      await dom.click(pushBtn);
      assert.deepEqual(syncCalls, ['from_repo', 'to_repo']);

      const agentTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('角色个人记忆'),
      );
      assert.ok(agentTab);
      await dom.click(agentTab);
      const memoArea = dom.container.querySelector(
        'textarea[aria-label="角色个人记忆 Markdown"]',
      ) as HTMLTextAreaElement | null;
      assert.ok(memoArea);
      assert.equal(memoArea.value, '# Planner Memo');

      await dom.setInputValue(memoArea, '# Updated Memo');
      const saveMemoBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('保存角色个人记忆'),
      );
      assert.ok(saveMemoBtn);
      await dom.click(saveMemoBtn);
      assert.equal(useAppStore.getState().agentMemos['ag_planner']?.contentMarkdown, '# Updated Memo');
    } finally {
      await dom.cleanup();
    }
  });

  it('MemoryDrawer supports inline two-step Clear for Workspace Memory and Agent Memo (AUD-P2-08)', async () => {
    const savedWsBodies: string[] = [];
    const savedAgentBodies: string[] = [];
    const wsMemory: WorkspaceMemory = {
      workspaceId: 'ws_1',
      filePath: '/state/memories/workspaces/ws_1.md',
      contentMarkdown: '# Non-empty WS Memory',
      syncedRepoDocPath: null,
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const agentMemo: AgentMemo = {
      rosterAgentId: 'ag_planner',
      filePath: '/state/memories/agents/ag_planner.md',
      contentMarkdown: '# Non-empty Agent Memo',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/workspaces/ws_1/memory') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, { memory: wsMemory });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { contentMarkdown: string };
          savedWsBodies.push(body.contentMarkdown);
          return makeJsonResponse(200, {
            memory: { ...wsMemory, contentMarkdown: body.contentMarkdown },
          });
        }
        if (url.endsWith('/api/roster-agents/ag_planner/memo') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, { memo: agentMemo });
        }
        if (url.endsWith('/api/roster-agents/ag_planner/memo') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { contentMarkdown: string };
          savedAgentBodies.push(body.contentMarkdown);
          return makeJsonResponse(200, {
            memo: { ...agentMemo, contentMarkdown: body.contentMarkdown },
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

    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement(MemoryDrawer, { open: true, onClose: () => undefined }),
      );

      // Step 1: Clear -> Confirm Clear clears Workspace Memory
      const clearWsBtn = dom.container.querySelector(
        'button[aria-label="清空工作空间记忆"]',
      ) as HTMLButtonElement | null;
      assert.ok(clearWsBtn);
      assert.equal(clearWsBtn.disabled, false);
      await dom.click(clearWsBtn);

      const confirmClearWsBtn = dom.container.querySelector(
        'button[aria-label="确认清空工作空间记忆"]',
      ) as HTMLButtonElement | null;
      assert.ok(confirmClearWsBtn);
      await dom.click(confirmClearWsBtn);

      assert.deepEqual(savedWsBodies, ['']);
      const wsArea = dom.container.querySelector(
        'textarea[aria-label="工作空间记忆 Markdown"]',
      ) as HTMLTextAreaElement | null;
      assert.equal(wsArea?.value, '');
      assert.match(dom.container.textContent ?? '', /工作空间记忆已清空。/);
      const clearWsAfter = dom.container.querySelector(
        'button[aria-label="清空工作空间记忆"]',
      ) as HTMLButtonElement | null;
      assert.equal(clearWsAfter?.disabled, true);

      // Step 2: Switch to Agent Memo and clear via Clear -> Confirm Clear
      const agentTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('角色个人记忆'),
      );
      assert.ok(agentTab);
      await dom.click(agentTab);

      const clearAgentBtn = dom.container.querySelector(
        'button[aria-label="清空角色个人记忆"]',
      ) as HTMLButtonElement | null;
      assert.ok(clearAgentBtn);
      await dom.click(clearAgentBtn);
      const confirmClearAgentBtn = dom.container.querySelector(
        'button[aria-label="确认清空角色个人记忆"]',
      ) as HTMLButtonElement | null;
      assert.ok(confirmClearAgentBtn);
      await dom.click(confirmClearAgentBtn);

      assert.deepEqual(savedAgentBodies, ['']);
      const memoArea = dom.container.querySelector(
        'textarea[aria-label="角色个人记忆 Markdown"]',
      ) as HTMLTextAreaElement | null;
      assert.equal(memoArea?.value, '');
      assert.match(dom.container.textContent ?? '', /角色个人记忆已清空。/);
    } finally {
      await dom.cleanup();
    }
  });

  it('RosterModal creates/deletes RosterAgents and links to Agent Memo', async () => {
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
            },
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ rosterAgents: [sampleAgents[0]!], skills: sampleSkills });

    const dom = await createDomTestContext();
    try {
      let openedMemoFor: string | null = null;
      await dom.render(
        createElement(RosterModal, {
          open: true,
          onClose: () => undefined,
          onOpenAgentMemo: (id) => {
            openedMemoFor = id;
          },
        }),
      );

      const memoBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '个人记忆',
      );
      assert.ok(memoBtn);
      await dom.click(memoBtn);
      assert.equal(openedMemoFor, 'ag_planner');

      const nameInput = dom.container.querySelector('#roster-name-input') as HTMLInputElement | null;
      const form = dom.container.querySelector('#roster-agent-form') as HTMLFormElement | null;
      assert.ok(nameInput);
      assert.ok(form);
      await dom.setInputValue(nameInput, 'QA Specialist');
      await dom.submitForm(form);
      assert.equal(useAppStore.getState().rosterAgents.length, 2);
    } finally {
      await dom.cleanup();
    }
  });

  it('SkillsDoctorModal handles skill inspection/CRUD, local scan & import, and Doctor scan with includeQuota', async () => {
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
        platform: 'linux',
        arch: 'x64',
        release: '6.6',
        nodeVersion: 'v22.22.1',
        isWsl: true,
      },
      supervisorBackend: 'subreaper',
      sqliteWal: true,
      stateDir: '/state',
      git: { installed: true, executablePath: '/usr/bin/git', version: '2.43.0' },
      adapters: [
        {
          adapterId: 'codex',
          installed: true,
          executablePath: '/usr/bin/codex',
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
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ skills: [...sampleSkills] });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(SkillsDoctorModal, { open: true, onClose: () => undefined }));

      const inspectBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '查看',
      );
      assert.ok(inspectBtn);
      await dom.click(inspectBtn);
      assert.match(dom.container.textContent ?? '', /checklist\.md/);

      // Switch to Scan & Import
      const scanTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('扫描与导入'),
      );
      assert.ok(scanTab);
      await dom.click(scanTab);
      const scanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('扫描本地技能'),
      );
      assert.ok(scanBtn);
      await dom.click(scanBtn);
      assert.match(dom.container.textContent ?? '', /grilling/);

      const importBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '导入',
      );
      assert.ok(importBtn);
      await dom.click(importBtn);
      assert.ok(useAppStore.getState().skills.some((s) => s.id === 'sk_grilling'));

      // Switch to Doctor
      const doctorTab = Array.from(dom.container.querySelectorAll('[role="tab"]')).find((t) =>
        t.textContent?.includes('环境体检'),
      );
      assert.ok(doctorTab);
      await dom.click(doctorTab);
      const runDoctorBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('开始环境体检'),
      );
      assert.ok(runDoctorBtn);
      await dom.click(runDoctorBtn);
      assert.equal(doctorIncludeQuota, true);
      assert.match(dom.container.textContent ?? '', /gpt-5\.3-codex/);
    } finally {
      await dom.cleanup();
    }
  });

  it('HandoffModal extracts RequirementCard, confirms edits, and hands off to explicit targetPlannerChannelId', async () => {
    let handoffBody: Record<string, unknown> | undefined;
    const plannerA: Channel = {
      id: 'ch_planner_a',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner Alpha',
      plannerAgentId: 'ag_planner',
      activePlanId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const plannerB: Channel = {
      id: 'ch_planner_b',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner Beta',
      plannerAgentId: 'ag_planner',
      activePlanId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const extractedCard: RequirementCard = {
      id: 'card_extract_1',
      workspaceId: 'ws_1',
      sourceGroupRoomId: 'ch_g1',
      targetPlannerChannelId: null,
      sourceMessageIds: [1, 2],
      title: 'Initial Card',
      backgroundGoal: 'Deliver M6 UI',
      agreedDecisions: ['Use React 19'],
      excludedScope: ['Tauri desktop'],
      relatedCodePaths: ['packages/web/src/client/'],
      status: 'draft',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/channels/ch_g1/extract-requirement')) {
          return makeJsonResponse(201, { card: extractedCard });
        }
        if (url.endsWith('/api/requirement-cards/card_extract_1') && init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse(200, {
            card: {
              ...extractedCard,
              title: String(patch['title'] ?? extractedCard.title),
              status: 'confirmed',
            },
          });
        }
        if (url.endsWith('/api/requirement-cards/card_extract_1/handoff')) {
          handoffBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return makeJsonResponse(200, {
            card: {
              ...extractedCard,
              title: 'Confirmed M6 Card',
              status: 'handed_off',
              targetPlannerChannelId: 'ch_planner_b',
            },
            plannerChannel: plannerB,
            handoffMessage: {
              id: 50,
              channelId: 'ch_planner_b',
              senderType: 'system',
              senderAgentId: null,
              content: 'Handed off card',
              metadata: { requirementCardId: 'card_extract_1' },
              createdAt: '2026-11-30T00:00:01.000Z',
            },
          });
        }
        if (url.endsWith('/api/channels/ch_planner_b')) {
          return makeJsonResponse(200, { channel: plannerB, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_planner_b/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [plannerA, plannerB] },
    });

    const dom = await createDomTestContext();
    try {
      let handedOffTo: string | null = null;
      await dom.render(
        createElement(HandoffModal, {
          open: true,
          onClose: () => undefined,
          workspaceId: 'ws_1',
          sourceRoomId: 'ch_g1',
          onHandedOff: (chId) => {
            handedOffTo = chId;
          },
        }),
      );

      const extractBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('从群聊房间提炼'),
      );
      assert.ok(extractBtn);
      await dom.click(extractBtn);

      const titleInput = dom.container.querySelector('#card-title-input') as HTMLInputElement | null;
      const targetSelect = dom.container.querySelector(
        '#handoff-target-planner-select',
      ) as HTMLSelectElement | null;
      const form = dom.container.querySelector('#handoff-modal-form') as HTMLFormElement | null;
      assert.ok(titleInput);
      assert.ok(targetSelect);
      assert.ok(form);

      await dom.setInputValue(titleInput, 'Confirmed M6 Card');
      await dom.setSelectValue(targetSelect, 'ch_planner_b');
      await dom.submitForm(form);

      assert.equal(handoffBody?.['targetPlannerChannelId'], 'ch_planner_b');
      assert.equal(handoffBody?.['startPlannerTurn'], true);
      assert.equal(handedOffTo, 'ch_planner_b');
    } finally {
      await dom.cleanup();
    }
  });

  it('HandoffModal supports auto-creating Planner Channel when planners exist, saves conclusions to Workspace Memory, and disables re-handoff on handed_off cards (AUD-P1-15, AUD-P2-08)', async () => {
    let createdChannelBody: Record<string, unknown> | undefined;
    let handoffBody: Record<string, unknown> | undefined;
    let savedMemoryMarkdown: string | undefined;

    const plannerA: Channel = {
      id: 'ch_planner_a',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner Alpha',
      plannerAgentId: 'ag_planner',
      activePlanId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const plannerB: Channel = {
      id: 'ch_planner_b',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner Beta',
      plannerAgentId: 'ag_reviewer',
      activePlanId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    const autoCreatedPlanner: Channel = {
      id: 'ch_planner_auto_3',
      workspaceId: 'ws_1',
      type: 'planner',
      title: 'Planner 3',
      plannerAgentId: 'ag_planner',
      activePlanId: null,
      createdAt: '2026-11-30T00:02:00.000Z',
      updatedAt: '2026-11-30T00:02:00.000Z',
    };
    const handedOffCard: RequirementCard = {
      id: 'card_old_handed',
      workspaceId: 'ws_1',
      sourceGroupRoomId: 'ch_g1',
      targetPlannerChannelId: 'ch_planner_a',
      sourceMessageIds: [1],
      title: 'Older Handed Card',
      backgroundGoal: 'Already handed off',
      agreedDecisions: [],
      excludedScope: [],
      relatedCodePaths: [],
      status: 'handed_off',
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:01.000Z',
    };
    const draftCard: RequirementCard = {
      id: 'card_draft_new',
      workspaceId: 'ws_1',
      sourceGroupRoomId: 'ch_g1',
      targetPlannerChannelId: null,
      sourceMessageIds: [2],
      title: 'New Feature Card',
      backgroundGoal: 'Build feature X',
      agreedDecisions: ['Use pure CSS'],
      excludedScope: [],
      relatedCodePaths: ['packages/web/src/client/App.tsx'],
      status: 'draft',
      createdAt: '2026-11-30T00:01:00.000Z',
      updatedAt: '2026-11-30T00:01:00.000Z',
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_1',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/workspaces/ws_1/channels') && init?.method === 'POST') {
          createdChannelBody = JSON.parse(String(init.body)) as Record<string, unknown>;
          return makeJsonResponse(201, { channel: autoCreatedPlanner });
        }
        if (url.endsWith('/api/requirement-cards/card_draft_new') && init?.method === 'PATCH') {
          return makeJsonResponse(200, {
            card: { ...draftCard, status: 'confirmed' },
          });
        }
        if (url.endsWith('/api/requirement-cards/card_draft_new/handoff')) {
          handoffBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          return makeJsonResponse(200, {
            card: {
              ...draftCard,
              status: 'handed_off',
              targetPlannerChannelId: 'ch_planner_auto_3',
            },
            plannerChannel: autoCreatedPlanner,
            handoffMessage: {
              id: 77,
              channelId: 'ch_planner_auto_3',
              senderType: 'system',
              senderAgentId: null,
              content: 'Handoff',
              metadata: { requirementCardId: 'card_draft_new' },
              createdAt: '2026-11-30T00:02:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory') && (init?.method ?? 'GET') === 'GET') {
          return makeJsonResponse(200, {
            memory: {
              workspaceId: 'ws_1',
              filePath: '/state/memories/workspaces/ws_1.md',
              contentMarkdown: '# Existing Notes',
              syncedRepoDocPath: null,
              updatedAt: '2026-11-30T00:00:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/workspaces/ws_1/memory') && init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { contentMarkdown: string };
          savedMemoryMarkdown = body.contentMarkdown;
          return makeJsonResponse(200, {
            memory: {
              workspaceId: 'ws_1',
              filePath: '/state/memories/workspaces/ws_1.md',
              contentMarkdown: body.contentMarkdown,
              syncedRepoDocPath: null,
              updatedAt: '2026-11-30T00:02:00.000Z',
            },
          });
        }
        if (url.endsWith('/api/channels/ch_planner_auto_3')) {
          return makeJsonResponse(200, { channel: autoCreatedPlanner, members: [], sessions: [] });
        }
        if (url.includes('/api/channels/ch_planner_auto_3/messages')) {
          return makeJsonResponse(200, { messages: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      rosterAgents: sampleAgents,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [plannerA, plannerB] },
      requirementCardsByWorkspace: { ws_1: [draftCard, handedOffCard] },
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(
        createElement(HandoffModal, {
          open: true,
          onClose: () => undefined,
          workspaceId: 'ws_1',
          sourceRoomId: 'ch_g1',
        }),
      );

      // Prefers latest non-handed_off card (draftCard) even though handedOffCard is last
      const titleInput = dom.container.querySelector('#card-title-input') as HTMLInputElement | null;
      assert.equal(titleInput?.value, 'New Feature Card');

      // Select Auto-create new Planner Channel -> reveals planner lead agent selector (excluding pi)
      const targetSelect = dom.container.querySelector(
        '#handoff-target-planner-select',
      ) as HTMLSelectElement | null;
      assert.ok(targetSelect);
      await dom.setSelectValue(targetSelect, '');

      const leadSelect = dom.container.querySelector(
        '#handoff-planner-agent-select',
      ) as HTMLSelectElement | null;
      assert.ok(leadSelect);
      const leadOptionTexts = Array.from(leadSelect.options).map((o) => o.textContent ?? '');
      assert.ok(leadOptionTexts.some((t) => t.includes('Lead Planner')));
      assert.equal(leadOptionTexts.some((t) => t.includes('Pi Explorer')), false);

      // Check Save conclusions to Workspace Memory
      const saveMemLabel = Array.from(dom.container.querySelectorAll('label')).find((l) =>
        l.textContent?.includes('将讨论结论同步保存到工作空间记忆'),
      );
      const saveMemCheckbox = saveMemLabel?.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
      assert.ok(saveMemCheckbox);
      await dom.click(saveMemCheckbox);

      const form = dom.container.querySelector('#handoff-modal-form') as HTMLFormElement | null;
      assert.ok(form);
      await dom.submitForm(form);

      assert.equal(createdChannelBody?.['type'], 'planner');
      assert.equal(createdChannelBody?.['plannerAgentId'], 'ag_planner');
      assert.equal(handoffBody?.['targetPlannerChannelId'], 'ch_planner_auto_3');
      assert.match(savedMemoryMarkdown ?? '', /^# Existing Notes\n\n## 需求结论：New Feature Card/);
      assert.match(savedMemoryMarkdown ?? '', /Use pure CSS/);

      // Re-open with a handed_off card -> shows Open Target Planner and disables submit
      await dom.render(
        createElement(HandoffModal, {
          open: true,
          onClose: () => undefined,
          workspaceId: 'ws_1',
          sourceRoomId: 'ch_g1',
          initialCard: handedOffCard,
        }),
      );
      assert.match(dom.container.textContent ?? '', /前往目标规划频道/);
      const submitBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('确认并转交给规划频道'),
      ) as HTMLButtonElement | undefined;
      assert.equal(submitBtn?.disabled, true);
    } finally {
      await dom.cleanup();
    }
  });

  it('defines responsive wrapping and non-collapsing title CSS rules for .stream-header at narrow desktop widths', async () => {
    const cssPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '..',
      'src',
      'client',
      'styles',
      'workbench.css',
    );
    const css = readFileSync(cssPath, 'utf8');

    const streamHeaderMatch = /\.stream-header\s*\{([^}]+)\}/.exec(css);
    assert.ok(streamHeaderMatch?.[1], 'Expected .stream-header CSS rule');
    const streamHeaderBody = streamHeaderMatch[1];
    assert.match(streamHeaderBody, /flex-wrap:\s*wrap/);
    assert.match(streamHeaderBody, /min-height:\s*var\(--header-height\)/);
    assert.match(streamHeaderBody, /height:\s*auto/);

    const titleMatch = /\.stream-header-title\s*\{([^}]+)\}/.exec(css);
    assert.ok(titleMatch?.[1], 'Expected .stream-header-title CSS rule');
    const titleBody = titleMatch[1];
    assert.match(titleBody, /flex:\s*1\s+1\s+200px/);
    assert.match(titleBody, /min-width:\s*140px/);
    assert.match(titleBody, /overflow:\s*hidden/);

    const strongMatch = /\.stream-header-title\s+strong\s*\{([^}]+)\}/.exec(css);
    assert.ok(strongMatch?.[1], 'Expected .stream-header-title strong CSS rule');
    const strongBody = strongMatch[1];
    assert.match(strongBody, /min-width:\s*0/);
    assert.match(strongBody, /overflow:\s*hidden/);
    assert.match(strongBody, /text-overflow:\s*ellipsis/);
    assert.match(strongBody, /white-space:\s*nowrap/);

    const titleBadgeMatch = /\.stream-header-title\s+\.badge\s*\{([^}]+)\}/.exec(css);
    assert.ok(titleBadgeMatch?.[1], 'Expected .stream-header-title .badge CSS rule');
    assert.match(titleBadgeMatch[1], /flex-shrink:\s*0/);

    const actionsMatch = /\.stream-header-actions\s*\{([^}]+)\}/.exec(css);
    assert.ok(actionsMatch?.[1], 'Expected .stream-header-actions CSS rule');
    assert.match(actionsMatch[1], /flex-wrap:\s*wrap/);
    assert.match(actionsMatch[1], /max-width:\s*100%/);

    // Verify Group Room CenterStream renders expected header structure
    const groupCh: Channel = {
      id: 'ch_g_wrap',
      workspaceId: 'ws_1',
      type: 'group',
      title: 'Architecture Consensus Discussion Room',
      roomMode: 'consensus',
      scenarioPrompt: 'Discuss architecture',
      maxAutoTurns: 5,
      autoTurnsRemaining: 5,
      isPausedForUser: false,
      templateId: null,
      createdAt: '2026-11-30T00:00:00.000Z',
      updatedAt: '2026-11-30T00:00:00.000Z',
    };
    useAppStore.setState({ selectedWorkspaceId: 'ws_1', rosterAgents: sampleAgents, rightPanelOpen: true });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [groupCh] },
      selectedChannelId: 'ch_g_wrap',
      channelMembers: {
        ch_g_wrap: [
          { channelId: 'ch_g_wrap', rosterAgentId: 'ag_planner', roleInRoom: 'Architect', addedAt: '2026-11-30T00:00:00.000Z' },
          { channelId: 'ch_g_wrap', rosterAgentId: 'ag_reviewer', roleInRoom: 'Critic', addedAt: '2026-11-30T00:00:00.000Z' },
        ],
      },
      messagesByChannel: { ch_g_wrap: [] },
    });

    const dom = await createDomTestContext();
    try {
      await dom.render(createElement(CenterStream));
      const header = dom.container.querySelector('.stream-header');
      const titleWrap = dom.container.querySelector('.stream-header-title');
      const titleStrong = dom.container.querySelector('.stream-header-title strong');
      const actions = dom.container.querySelector('.stream-header-actions');
      assert.ok(header);
      assert.ok(titleWrap);
      assert.ok(titleStrong);
      assert.ok(actions);
      assert.equal(titleStrong.textContent, '# Architecture Consensus Discussion Room');
      assert.equal(titleWrap.querySelectorAll('.badge').length, 2);
      assert.ok(actions.querySelector('select[aria-label="房间模式"]'));
    } finally {
      await dom.cleanup();
    }
  });
});
