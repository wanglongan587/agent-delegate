import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type {
  Channel,
  DriversModelsResponse,
  ExecutionPlan,
  Message,
  PermissionRequestRecord,
  PlanDetailResponse,
  RosterAgent,
  ScopedDiffResponse,
  Subtask,
  SubtaskRun,
  Workspace,
} from '@agent-delegate/contracts';
import { CenterEditorialStream } from './index.js';
import { ChangedFilesStrip } from './components/ChangedFilesStrip.js';
import { DelegationList } from '../plan-dag/index.js';
import { PlanApprovalCard } from '../plan-dag/index.js';
import { PlanDeliveryCard } from '../plan-dag/index.js';
import { SubtaskDetailDrawer } from '../plan-dag/index.js';
import { TurnThinkingHeader } from './components/TurnThinkingHeader.js';
import { TurnToolGroup } from './components/TurnToolGroup.js';
import { MarkdownView } from '../../shared/ui/MarkdownView.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { classifyInternalText } from '../../shared/lib/internal-text.js';
import { deriveLiveTurnSpine } from '../../shared/lib/stream-model.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from './model.js';
import { useInboxStore } from '../../app/inbox/inbox-store.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useReviewStore } from '../diff-review/model.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

(globalThis as unknown as Record<string, unknown>)['IS_REACT_ACT_ENVIRONMENT'] = true;

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  readonly render: (el: ReactElement) => Promise<void>;
  readonly click: (el: Element) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLFormElement',
    'HTMLDialogElement',
    'Element',
    'Node',
    'localStorage',
    'sessionStorage',
    'Event',
    'KeyboardEvent',
    'MouseEvent',
    'PointerEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) {
    prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  }

  class StubResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLFormElement: win.HTMLFormElement,
    HTMLDialogElement:
      (win as unknown as Record<string, unknown>)['HTMLDialogElement'] ?? win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as Record<string, unknown>)['PointerEvent'] ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => {
      globalThis.clearTimeout(id);
    },
  };

  for (const k of keys) {
    Object.defineProperty(globalThis, k, { value: values[k], configurable: true, writable: true });
  }

  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
    window: win,
    container,
    async render(el: ReactElement): Promise<void> {
      await act(async () => {
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el: Element): Promise<void> {
      await act(async () => {
        (el as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await flushMicrotasks(12);
      });
    },
    async cleanup(): Promise<void> {
      await act(async () => {
        root.unmount();
        await flushMicrotasks();
      });
      await win.close();
      container.remove();
      for (const k of keys) {
        const d = prev.get(k);
        if (d !== undefined) {
          Object.defineProperty(globalThis, k, d);
        } else {
          Reflect.deleteProperty(globalThis, k);
        }
      }
    },
  };
}

function resetStores(): void {
  getSharedWsClient().close();
  setSharedApiClient(
    new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_b3',
      fetchImpl: (async () =>
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    }),
  );
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useInboxStore.getState().reset();
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
}

const ISO = '2026-12-19T00:00:00.000Z';

function makeWorkspace(id = 'ws_1', kind: Workspace['kind'] = 'git'): Workspace {
  return {
    id,
    name: 'Repo',
    kind,
    repoPath: kind === 'virtual' ? null : 'D:\\repo',
    defaultBranch: 'main',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: '/state/memories/ws_1.md',
    linkedRepoDocPaths: [],
    createdAt: ISO,
    updatedAt: ISO,
  };
}

function makePlannerChannel(
  overrides: Partial<Extract<Channel, { type: 'planner' }>> = {},
): Extract<Channel, { type: 'planner' }> {
  return {
    id: 'ch_1',
    workspaceId: 'ws_1',
    type: 'planner',
    title: '主规划室',
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: 'ros_1',
    sessionAdapterOverride: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    plannerAgentId: 'ros_1',
    activePlanId: null,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeGroupChannel(
  overrides: Partial<Extract<Channel, { type: 'group' }>> = {},
): Extract<Channel, { type: 'group' }> {
  return {
    id: 'ch_group',
    workspaceId: 'ws_1',
    type: 'group',
    title: '设计评审组',
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: null,
    sessionAdapterOverride: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    defaultResponderMode: 'auto',
    defaultResponderMemberId: null,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makePlan(overrides: Partial<ExecutionPlan> = {}): ExecutionPlan {
  return {
    id: 'plan_1',
    workspaceId: 'ws_1',
    plannerChannelId: 'ch_1',
    requirementCardId: null,
    plannerAgentId: 'ros_1',
    title: '重构任务流',
    summary: '完成端到端重构',
    status: 'running',
    targetBranch: 'main',
    baseRef: 'main',
    baselineMode: 'clean_head',
    dirtySnapshotCommit: null,
    integrationBranch: 'integration/plan_1',
    integrationWorktreePath: 'D:\\repo\\.worktrees\\plan_1',
    deliverySummary: null,
    verificationNotes: null,
    approvedAt: ISO,
    mergedAt: null,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeSubtask(overrides: Partial<Subtask> = {}): Subtask {
  return {
    id: 'st_1',
    planId: 'plan_1',
    title: '实现核心逻辑',
    prompt: '实现核心逻辑',
    dependsOn: [],
    assigneeRosterId: 'ros_1',
    ephemeralSpec: null,
    allowPaths: ['src/a.ts'],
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
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function makeRun(overrides: Partial<SubtaskRun> = {}): SubtaskRun {
  return {
    id: 'run_1',
    subtaskId: 'st_1',
    processRunId: null,
    attemptNumber: 1,
    adapterId: 'claude-code',
    cliSessionId: null,
    status: 'running',
    summary: null,
    verifyExitCode: null,
    verifyOutputTail: null,
    outOfScopePaths: [],
    reviewerFeedback: null,
    failureReason: null,
    errorMessage: null,
    startedAt: ISO,
    finishedAt: null,
    ...overrides,
  };
}

function makeRoster(overrides: Partial<RosterAgent> = {}): RosterAgent {
  return {
    id: 'ros_1',
    displayName: '架构师',
    avatar: null,
    monogram: '架',
    domain: 'engineering',
    canDelegate: true,
    specialtySummary: '规划与审阅',
    adapterId: 'codex',
    model: 'gpt-5.4',
    reasoningEffort: 'medium',
    personaPrompt: '',
    skillIds: [],
    mcpRefs: [],
    defaultTrustMode: 'sandbox_smart',
    memoPath: null,
    isBuiltinPreset: true,
    enabled: true,
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

const DRIVERS_FIXTURE: DriversModelsResponse = {
  probedAt: ISO,
  cached: true,
  engines: [
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/claude',
      version: '2.1.0',
      authStatus: 'authenticated',
      credentialSource: '~/.claude',
      models: ['claude-sonnet-4-5'],
      defaultModel: 'claude-sonnet-4-5',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: ISO,
      error: null,
    },
    {
      adapterId: 'codex',
      displayName: 'OpenAI Codex',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/codex',
      version: '0.42.0',
      authStatus: 'authenticated',
      credentialSource: '~/.codex/auth.json',
      models: ['gpt-5.4'],
      defaultModel: 'gpt-5.4',
      modelVariants: {},
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsManualModel: true,
      configSources: [],
      quota: null,
      probedAt: ISO,
      error: null,
    },
  ],
  readonlyIntegrations: [],
};

afterEach(() => {
  resetStores();
});

describe('Wave B3 — Thread Stream, Plan Cards & Inline Permissions', () => {
  it('M08-005 / M08-006 / M08-007 / M08-019: TurnToolGroup covers all 6 running labels, dedups paths without inflation, keeps >=3 kinds, and isolates historical errors', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(TurnToolGroup, {
            isRunning: true,
            items: [
              {
                toolCallId: 't1',
                toolName: 'bash',
                category: 'bash',
                summary: 'run',
                command: 'pnpm test',
                isError: false,
                status: 'running',
              },
              {
                toolCallId: 't2',
                toolName: 'read_file',
                category: 'read',
                summary: 'read',
                targetPaths: ['src/a.ts'],
                isError: false,
                status: 'running',
              },
              {
                toolCallId: 't3',
                toolName: 'read_file',
                category: 'read',
                summary: 'read',
                targetPaths: ['src\\a.ts'],
                isError: false,
                status: 'running',
              },
              {
                toolCallId: 't4',
                toolName: 'write_file',
                category: 'edit',
                summary: 'edit',
                targetPaths: ['src/b.ts'],
                isError: false,
                status: 'running',
              },
              {
                toolCallId: 't5',
                toolName: 'grep_search',
                category: 'search',
                summary: 'search',
                command: 'foo',
                isError: false,
                status: 'running',
              },
              {
                toolCallId: 't6',
                toolName: 'web_fetch',
                category: 'other',
                summary: 'web',
                command: 'https://example.com',
                isError: false,
                status: 'running',
              },
              {
                toolCallId: 't7',
                toolName: 'mcp_lookup',
                category: 'mcp',
                summary: 'mcp',
                command: 'q',
                isError: false,
                status: 'running',
              },
            ],
          }),
          createElement(TurnToolGroup, {
            isRunning: false,
            hasError: false,
            hasPendingPermission: false,
            items: [
              {
                toolCallId: 'h1',
                toolName: 'read_file',
                category: 'read',
                summary: 'read',
                targetPaths: ['src/a.ts'],
                isError: false,
                status: 'finished',
              },
              {
                toolCallId: 'h2',
                toolName: 'read_file',
                category: 'read',
                summary: 'read',
                targetPaths: ['src/a.ts'],
                isError: false,
                status: 'finished',
              },
            ],
          }),
        ),
      );

      const groups = dom.container.querySelectorAll('.turn-tool-group');
      assert.equal(groups.length, 2);
      const runningText = groups[0]!.textContent ?? '';
      assert.match(runningText, /正在运行命令/);
      assert.match(runningText, /正在读取 1 个文件/);
      assert.match(runningText, /正在编辑 1 个文件/);
      assert.match(runningText, /正在搜索代码/);
      assert.match(runningText, /正在搜索网页/);
      assert.match(runningText, /正在调用工具/);

      const histText = groups[1]!.textContent ?? '';
      assert.match(histText, /已读取 1 个文件/);
      assert.equal(
        groups[1]!.querySelector('.turn-tool-group-toggle')?.getAttribute('aria-expanded'),
        'false',
      );
      assert.equal(groups[1]!.querySelector('.turn-tool-group-body'), null);
      assert.ok(!histText.includes('失败'));
    } finally {
      await dom.cleanup();
    }
  });

  it('M08-018: deriveLiveTurnSpine maps all 6 tool categories to friendly Chinese labels without raw toolName', () => {
    const baseStream = {
      runId: 'r1',
      sessionId: 's1',
      channelId: 'ch_1',
      workspaceId: 'ws_1',
      adapterId: 'claude-code',
      status: 'running' as const,
      text: '',
      thinking: '',
      inspectedFiles: [],
      usage: null,
      errorMessage: null,
      failureReason: null,
      startedAt: ISO,
      finishedAt: null,
    };
    const cases = [
      { category: 'bash' as const, toolName: 'bash', expected: /正在运行命令/ },
      { category: 'read' as const, toolName: 'read_file', expected: /正在读取文件/ },
      { category: 'edit' as const, toolName: 'edit_file', expected: /正在编辑文件/ },
      { category: 'search' as const, toolName: 'ripgrep', expected: /正在搜索代码/ },
      { category: 'other' as const, toolName: 'web_search', expected: /正在搜索网页/ },
      { category: 'mcp' as const, toolName: 'mcp_tool_xyz', expected: /正在调用工具/ },
    ];
    for (const c of cases) {
      const spine = deriveLiveTurnSpine(
        {
          ...baseStream,
          toolCalls: [
            {
              toolCallId: `tc_${c.category}`,
              toolName: c.toolName,
              category: c.category,
              outputDelta: '',
              isError: false,
              status: 'running',
            },
          ],
        },
        '架构师',
        0,
      );
      assert.match(spine.headline, c.expected);
      assert.ok(!spine.headline.includes(c.toolName), `不应暴露原始 toolName: ${c.toolName}`);
    }
  });

  it('ChangedFilesStrip deduplicates repeated and backslash-normalized file paths', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(ChangedFilesStrip, {
          onSelectFile: () => {},
          files: [
            { path: 'src/foo.ts', status: 'unknown', added: 0, removed: 0 },
            { path: 'src\\foo.ts', status: 'modified', added: 3, removed: 1 },
            { path: 'src/bar.ts', status: 'added', added: 5, removed: 0 },
          ],
        }),
      );
      const rows = dom.container.querySelectorAll('.changed-file-row');
      assert.equal(rows.length, 2);
      assert.match(rows[0]!.textContent ?? '', /src[\\/]foo\.ts/);
      assert.match(rows[0]!.textContent ?? '', /\+3/);
      assert.match(rows[1]!.textContent ?? '', /src\/bar\.ts/);
    } finally {
      await dom.cleanup();
    }
  });

  it('M08-034: TurnThinkingHeader stabilizes elapsed timer when startedAt is omitted', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(TurnThinkingHeader, {
          turnKey: 'turn_1',
          thinkingText: '分析上下文',
          isRunning: true,
        }),
      );
      const firstLabel = dom.container.querySelector('.turn-thinking-toggle')?.textContent ?? '';
      await dom.render(
        createElement(TurnThinkingHeader, {
          turnKey: 'turn_1',
          thinkingText: '分析上下文……继续',
          isRunning: true,
        }),
      );
      const headerBtn = dom.container.querySelector('.turn-thinking-header');
      assert.ok(headerBtn, '应渲染思考折叠按钮');
      assert.equal(headerBtn.getAttribute('data-open'), 'false');
      assert.ok(headerBtn.querySelector('.turn-thinking-chev'), '应渲染左侧折叠箭头');
      assert.ok(firstLabel.includes('思考中') || headerBtn.textContent?.includes('思考中'));
    } finally {
      await dom.cleanup();
    }
  });

  it('M08-020 / M08-021: MarkdownView allows local file paths with spaces and formats line/col dedup with boundaries', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(MarkdownView, {
          content: [
            '[spaced](file:///D:/my%20docs/hello%20world.ts)',
            '[bad](javascript:alert(1))',
            '[查看位置](src/demo.ts:12:40) 与 [src/demo.ts:124](src/demo.ts#L12)',
          ].join('\n\n'),
        }),
      );
      const links = Array.from(dom.container.querySelectorAll('a'));
      assert.ok(links.some((a) => (a.getAttribute('href') ?? '').includes('hello world.ts')));
      assert.ok(!links.some((a) => (a.getAttribute('href') ?? '').startsWith('javascript:')));
      const text = dom.container.textContent ?? '';
      assert.match(text, /line 12, col 40/);
      assert.match(text, /src\/demo\.ts:124 \(line 12\)/);
    } finally {
      await dom.cleanup();
    }
  });

  it('M08-023 / M09-001: internal-text classifies markdown plan headers, indented rebuttal markers, fenced bare JSON, and ignores casual user prose', () => {
    assert.equal(classifyInternalText('```json\n{"a":1}\n```'), 'json_payload');
    assert.equal(classifyInternalText('### Proposed Execution Plan:\n1. step one'), 'plan_receipt');
    assert.equal(classifyInternalText('  [rebuttal:round=2] 反对意见'), 'router_marker');
    assert.equal(
      classifyInternalText('请问 [scenario:demo] 里的 permission_request 参数怎么配置？'),
      null,
    );
  });

  it('M08-003 / M08-004 / M08-013 / M08-023 / M08-025 / M08-050 / M14-015 / M14-038 / M10-015 / M10-035: CenterEditorialStream covers stream fixes, header, roundtable unknown speaker, and layout-flow scroll banner', async () => {
    const dom = await createDomCtx();
    const prevBridge = (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
    (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async () => null,
    };
    try {
      resetStores();
      const ws = makeWorkspace('ws_1', 'git');
      const ch = makeGroupChannel({ id: 'ch_group', title: '设计评审组' });
      const roster = [
        makeRoster({
          id: 'ros_1',
          displayName: '架构师',
          monogram: '架',
          adapterId: 'codex',
          model: 'gpt-5.4',
        }),
      ];
      const msgUser: Message = {
        id: 1,
        channelId: 'ch_group',
        senderType: 'user',
        senderAgentId: null,
        content: '请分析 [scenario:smoke] 中的问题',
        metadata: {},
        createdAt: ISO,
      };
      const msgThinkingOnly: Message = {
        id: 2,
        channelId: 'ch_group',
        senderType: 'agent',
        senderAgentId: 'ros_1',
        content: '<thinking>只有内部思考过程，没有正式正文</thinking>',
        metadata: {
          adapterId: 'claude-code',
          model: 'claude-sonnet-4-5',
          timeline: [{ kind: 'text', text: '[rebuttal:1] internal note' }],
        },
        createdAt: ISO,
      };
      const msgHealthyWithErrorWord: Message = {
        id: 3,
        channelId: 'ch_group',
        senderType: 'agent',
        senderAgentId: 'ros_1',
        content: '已修复错误，当前无失败项，执行完成。',
        metadata: {
          adapterId: 'codex',
          model: 'gpt-5.4',
        },
        createdAt: ISO,
      };
      useAppStore.setState({
        workspaces: [ws],
        selectedWorkspaceId: 'ws_1',
        rosterAgents: roster,
        driversModels: DRIVERS_FIXTURE,
      });
      useChatStore.setState({
        channelsByWorkspace: { ws_1: [ch] },
        selectedChannelId: 'ch_group',
        messagesByChannel: { ch_group: [msgUser, msgThinkingOnly, msgHealthyWithErrorWord] },
        liveStreamsByRunId: {
          run_unknown: {
            runId: 'run_unknown',
            sessionId: 'sess_u',
            channelId: 'ch_group',
            workspaceId: 'ws_1',
            adapterId: 'claude-code',
            status: 'failed',
            text: '已修复错误，当前无失败项，执行完成。',
            thinking: '',
            toolCalls: [],
            inspectedFiles: [],
            usage: null,
            errorMessage: 'Quota exceeded',
            failureReason: 'quota_exceeded',
            startedAt: ISO,
            finishedAt: ISO,
          },
        },
        activeRunIdsByChannel: { ch_group: ['run_unknown'] },
      });

      await dom.render(createElement(CenterEditorialStream));

      // Header & Open in Editor
      const header = dom.container.querySelector('#center-header');
      assert.equal(header?.tagName, 'HEADER');
      assert.ok(dom.container.querySelector('#btn-header-open-editor'));

      // User scenario prompt preserved
      assert.match(dom.container.textContent ?? '', /\[scenario:smoke\]/);

      // M08-003: healthy message with "错误"/"失败" words NOT turned into failure card (only the failed live stream renders 1 failure card)
      const articles = Array.from(dom.container.querySelectorAll('article.turn-entry'));
      const healthyArticle = articles.find((a) =>
        (a.textContent ?? '').includes('已修复错误，当前无失败项'),
      );
      assert.ok(healthyArticle);
      assert.equal(healthyArticle.querySelector('.execution-failure-card'), null);
      assert.equal(dom.container.querySelectorAll('.execution-failure-card').length, 1);

      // M08-004: pure-thinking message does NOT backfill body
      const thinkArticle = articles.find((a) => a.querySelector('.turn-thinking-wrap') !== null);
      assert.ok(thinkArticle);
      assert.equal(thinkArticle.querySelector('.turn-body'), null);

      // M08-013: friendly engine/model moved into timestamp title (DIFF-06), never raw adapterId
      const hoverBars = Array.from(dom.container.querySelectorAll('.turn-hover-toolbar'));
      const hoverTimes = Array.from(
        dom.container.querySelectorAll('.turn-hover-toolbar time[title]'),
      );
      assert.ok(
        hoverTimes.some((t) => (t.getAttribute('title') ?? '').includes('Codex · gpt-5.4')),
      );
      assert.ok(!hoverBars.some((b) => (b.textContent ?? '').includes('claude-code')));

      // M14-015: unknown live roundtable speaker renders '待确认', friendly engine name, never raw adapterId
      const liveArticle = articles.find((a) =>
        a.getAttribute('aria-label')?.includes('run_unknown'),
      );
      assert.ok(liveArticle);
      assert.match(liveArticle.textContent ?? '', /待确认/);
      assert.match(liveArticle.textContent ?? '', /Claude Code/);
      assert.ok(!(liveArticle.textContent ?? '').includes('claude-code'));

      // M08-050: failed live stream offers alternative engine retry
      assert.match(liveArticle.textContent ?? '', /使用 Codex 重试/);

      // Simulate scroll up to trigger #composer-new-messages above composer
      const scrollEl = dom.container.querySelector('.stream-scroll') as HTMLElement;
      assert.ok(scrollEl);
      Object.defineProperty(scrollEl, 'scrollHeight', { value: 1000, configurable: true });
      Object.defineProperty(scrollEl, 'clientHeight', { value: 400, configurable: true });
      Object.defineProperty(scrollEl, 'scrollTop', {
        value: 100,
        writable: true,
        configurable: true,
      });
      await act(async () => {
        scrollEl.dispatchEvent(new dom.window.Event('scroll') as unknown as Event);
        await flushMicrotasks();
      });

      const scrollArea = dom.container.querySelector('.stream-scroll');
      assert.equal(scrollArea?.querySelector('#composer-new-messages'), null);
      assert.equal(scrollArea?.querySelector('.rfc-strip'), null);
      const hintBar = dom.container.querySelector('#composer-new-messages');
      assert.ok(hintBar);
      assert.match(hintBar.textContent ?? '', /回到最新/);
      assert.ok(!(hintBar.textContent ?? '').includes('上面还有内容'));

      // When StageHeader is active (activeView !== 'workspaces'), #center-header omits StageHeader-owned IDs
      // while keeping the underlying toggle/switch buttons mounted in DOM (step2a1 B-08 ref stability)
      const toggleBtn = dom.container.querySelector('#center-header #btn-toggle-sidebar');
      const diffBtn = dom.container.querySelector('#center-header #split-pane-switch button');
      assert.ok(dom.container.querySelector('#center-header #topbar-breadcrumb'));
      assert.ok(toggleBtn);
      assert.ok(diffBtn);
      await act(async () => {
        useAppStore.setState({ activeView: 'settings' });
        await flushMicrotasks();
      });
      assert.equal(dom.container.querySelector('#center-header #topbar-breadcrumb'), null);
      assert.equal(dom.container.querySelector('#center-header #btn-toggle-sidebar'), null);
      assert.equal(dom.container.querySelector('#center-header #split-pane-switch'), null);
      assert.equal(toggleBtn.isConnected, true);
      assert.equal(diffBtn.isConnected, true);
    } finally {
      if (prevBridge === undefined) {
        delete (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'];
      } else {
        (window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = prevBridge;
      }
      await dom.cleanup();
    }
  });

  it('M09-005 / M09-010 / M09-012 / M09-021 / M09-035 / M09-044 / M09-050 / M09-051: Plan cards, autoApprove rollback, and inline permissions work accurately', async () => {
    const dom = await createDomCtx();
    try {
      resetStores();
      const ws = makeWorkspace('ws_1', 'git');
      const ch = makePlannerChannel({
        id: 'ch_1',
        autoApprovePlans: false,
        activePlanId: 'plan_wait',
      });
      const awaitingPlan = makePlan({
        id: 'plan_wait',
        title: '待批计划',
        status: 'awaiting_approval',
        approvedAt: null,
      });
      const readyPlan = makePlan({
        id: 'plan_ready',
        plannerChannelId: 'ch_ready',
        title: '已完成计划',
        status: 'ready_to_merge',
        approvedAt: ISO,
      });
      const subAwait = makeSubtask({ id: 'st_wait', planId: 'plan_wait', status: 'pending' });
      const subReady = makeSubtask({
        id: 'st_ready',
        planId: 'plan_ready',
        status: 'merged',
        title: '子任务A',
      });

      const detailWait: PlanDetailResponse = {
        plan: awaitingPlan,
        subtasks: [subAwait],
        runs: [],
        integrationWorktree: null,
        subtaskWorktrees: [],
      };
      const detailReady: PlanDetailResponse = {
        plan: readyPlan,
        subtasks: [subReady],
        runs: [
          makeRun({ id: 'r_ready', subtaskId: 'st_ready', status: 'completed', finishedAt: ISO }),
        ],
        integrationWorktree: null,
        subtaskWorktrees: [],
      };

      const permReady: PermissionRequestRecord = {
        requestId: 'perm_ready',
        runId: 'r_ready',
        sessionId: 'sess_r',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        subtaskId: 'st_ready',
        agentId: 'ros_1',
        toolName: 'bash',
        category: 'bash',
        description: '读取外部配置',
        command: 'cat D:\\outside\\secret.txt',
        reason: '访问超出工作区边界',
        status: 'pending',
        decision: null,
        createdAt: ISO,
        resolvedAt: null,
      };
      const permAwaitingAnomaly: PermissionRequestRecord = {
        ...permReady,
        requestId: 'perm_await_leak',
        channelId: null,
        subtaskId: 'st_wait',
      };

      setSharedApiClient(
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_b3',
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/api/channels/ch_1')) {
              return new Response(JSON.stringify({ error: 'network failed' }), { status: 500 });
            }
            return new Response(JSON.stringify({}), { status: 200 });
          }) as typeof fetch,
        }),
      );

      const chReady = makePlannerChannel({
        id: 'ch_ready',
        autoApprovePlans: false,
        activePlanId: 'plan_ready',
      });
      useAppStore.setState({
        workspaces: [ws],
        selectedWorkspaceId: 'ws_1',
        rosterAgents: [makeRoster()],
        pendingPermissions: [permReady, permAwaitingAnomaly],
      });
      useChatStore.setState({
        channelsByWorkspace: { ws_1: [ch, chReady] },
        selectedChannelId: 'ch_1',
      });
      usePlanStore.setState({
        plansByWorkspace: { ws_1: [awaitingPlan, readyPlan] },
        planDetailsById: { plan_wait: detailWait, plan_ready: detailReady },
        selectedPlanId: 'plan_wait',
        dirtyTreeConflictPlanId: 'plan_wait',
      });

      await dom.render(createElement(CenterEditorialStream));

      // M09-005: awaiting_approval anomaly permission is isolated from inline surfaces
      const permCards = dom.container.querySelectorAll('.perm-surface');
      assert.equal(permCards.length, 1);
      const permText = permCards[0]!.textContent ?? '';
      assert.match(permText, /影响范围/);
      assert.match(permText, /所属计划/);
      assert.match(permText, /已完成计划/);

      // M09-051: clean_head & dirty_snapshot equal weight (neither primary)
      const cleanBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('使用纯净 HEAD 基线'),
      );
      const snapBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('使用当前改动快照基线'),
      );
      assert.ok(cleanBtn && snapBtn);
      assert.ok(!snapBtn.classList.contains('ui-btn--primary'));

      // M09-044: autoApprove toggle failure rolls back and displays inline alert
      const autoApproveCheckbox = dom.container.querySelector(
        '.plan-approval-card input[type="checkbox"]',
      ) as HTMLInputElement;
      assert.ok(autoApproveCheckbox);
      await dom.click(autoApproveCheckbox);
      assert.equal(
        useChatStore.getState().channelsByWorkspace['ws_1']![0]!.autoApprovePlans,
        false,
      );
      assert.ok(dom.container.querySelector('.plan-approval-card [role="alert"]'));

      // Clear dirty tree conflict so cancel trigger is shown, then test M09-050 cancel confirm copy
      await act(async () => {
        usePlanStore.getState().clearDirtyTreeConflict();
        await flushMicrotasks();
      });
      const cancelTrigger = dom.container.querySelector('.plan-cancel-trigger')!;
      assert.ok(cancelTrigger);
      await dom.click(cancelTrigger);
      assert.match(dom.container.textContent ?? '', /取消后将回收工作树，main 不受影响/);

      // Switch to ch_ready: M09-010 & M09-035 historical ready_to_merge renders read-only PlanApprovalCard and NO duplicate DelegationList
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_ready' });
        await flushMicrotasks();
      });
      assert.equal(dom.container.querySelector('.delegation-list'), null);
      const readonlyCards = dom.container.querySelectorAll('.plan-approval-subtasks');
      assert.equal(readonlyCards.length, 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('M02-006 / M02-009 / M02-039 / M02-047 / M09-018 / M09-026: PlanDeliveryCard truth counts, 20-item ceremony, dynamic reduced-motion, Unicode minus, dropped icon & calledCount', async () => {
    const dom = await createDomCtx();
    let rmListener: ((ev: { matches: boolean }) => void) | null = null;
    const origMatchMedia = dom.window.matchMedia;
    (dom.window as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addEventListener: (_type: string, fn: (ev: { matches: boolean }) => void) => {
        rmListener = fn;
      },
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    });
    try {
      resetStores();
      const plan = makePlan({ id: 'plan_20', status: 'ready_to_merge', approvedAt: ISO });
      const subtasks = Array.from({ length: 20 }, (_, i) =>
        makeSubtask({ id: `st_${i}`, planId: 'plan_20', title: `任务 ${i + 1}`, status: 'merged' }),
      );
      const runs = subtasks.map((st, i) =>
        makeRun({ id: `run_${i}`, subtaskId: st.id, status: 'completed', finishedAt: ISO }),
      );
      const diffFixture: ScopedDiffResponse = {
        workspaceId: 'ws_1',
        workspaceKind: 'git',
        scope: 'all_plan',
        scopeLabel: 'all_plan',
        totalAdditions: 12,
        totalDeletions: 4,
        files: [
          {
            filePath: 'src/x.ts',
            oldPath: null,
            status: 'modified',
            additions: 12,
            deletions: 4,
            isBinary: false,
            tooLarge: false,
            fileDecision: null,
            hunks: [
              {
                hunkKey: 'src/x.ts:1',
                header: '@@ -1,4 +1,12 @@',
                oldStart: 1,
                oldLines: 4,
                newStart: 1,
                newLines: 12,
                decision: null,
                lines: [
                  { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'a' },
                  { kind: 'remove', oldLineNo: 1, newLineNo: null, content: 'b' },
                ],
              },
            ],
          },
        ],
        generatedAt: ISO,
        targetPath: null,
        availableRoleCodes: [],
        truncated: false,
      };
      useAppStore.setState({
        pendingPermissions: [
          {
            requestId: 'p1',
            runId: 'run_0',
            sessionId: 's0',
            workspaceId: 'ws_1',
            channelId: 'ch_1',
            subtaskId: 'st_0',
            agentId: 'ros_1',
            toolName: 'bash',
            category: 'bash',
            description: 'run',
            status: 'pending',
            decision: null,
            createdAt: ISO,
            resolvedAt: null,
          },
        ],
      });
      useReviewStore.setState({
        planId: 'plan_20',
        workspaceId: 'ws_1',
        channelId: 'ch_1',
        loadStatus: 'loaded',
        diff: {
          ...diffFixture,
          files: [
            {
              ...diffFixture.files[0]!,
              hunks: [
                {
                  ...diffFixture.files[0]!.hunks[0]!,
                  lines: [
                    { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'a' },
                    { kind: 'remove', oldLineNo: 1, newLineNo: null, content: 'b1' },
                    { kind: 'remove', oldLineNo: 2, newLineNo: null, content: 'b2' },
                    { kind: 'remove', oldLineNo: 3, newLineNo: null, content: 'b3' },
                    { kind: 'remove', oldLineNo: 4, newLineNo: null, content: 'b4' },
                  ],
                },
              ],
            },
          ],
        },
      });
      setSharedApiClient(
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_b3',
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/api/plans/plan_20/diff')) {
              return new Response(JSON.stringify(diffFixture), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              });
            }
            if (url.includes('/api/plans/plan_20/review')) {
              return new Response(
                JSON.stringify({
                  planId: 'plan_20',
                  decisions: [],
                  bulkAccepted: false,
                  mergeReadiness: {
                    mainAhead: 0,
                    conflictFiles: [],
                    conflictCheckSupported: true,
                    checkedAt: ISO,
                  },
                }),
                { status: 200, headers: { 'content-type': 'application/json' } },
              );
            }
            return new Response(JSON.stringify({}), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }) as typeof fetch,
        }),
      );

      await dom.render(
        createElement(PlanDeliveryCard, {
          plan,
          detail: {
            plan,
            subtasks,
            runs,
            integrationWorktree: null,
            subtaskWorktrees: [],
          },
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );

      // M02-009: truth count immediately visible on first render (no delayed count-up from 0)
      assert.match(dom.container.textContent ?? '', /20\/20/);
      // M02-047: Unicode minus (U+2212) used for deletions
      assert.ok((dom.container.textContent ?? '').includes('−4'));
      // M09-026: calledCount = 1 (pending) + 1 (approvedAt) + 1 = 3
      assert.match(dom.container.textContent ?? '', /本次共叫你 3 次/);
      // M02-006: all 20 subtasks rendered, sessionStorage written after rAF
      assert.equal(dom.container.querySelectorAll('.delivery-subtask-chip').length, 20);
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      assert.equal(dom.window.sessionStorage.getItem('ad:ceremony:plan_20'), '1');

      // M02-039: dynamic prefers-reduced-motion change clears ceremony class immediately
      await act(async () => {
        rmListener?.({ matches: true });
        await flushMicrotasks();
      });
      assert.equal(dom.container.querySelector('.delivery-card--ceremony'), null);

      // M09-018: dropped receipt includes <svg> X icon
      const droppedPlan = makePlan({
        id: 'plan_drop',
        status: 'cancelled',
        approvedAt: null,
        integrationBranch: null,
        integrationWorktreePath: null,
      });
      await dom.render(
        createElement(PlanDeliveryCard, {
          plan: droppedPlan,
          detail: {
            plan: droppedPlan,
            subtasks: [],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          },
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      const dropped = dom.container.querySelector('.delivery-receipt--dropped');
      assert.ok(dropped?.querySelector('svg'));
    } finally {
      dom.window.matchMedia = origMatchMedia;
      await dom.cleanup();
    }
  });

  it('M09-009 & M09-014: DelegationList orders runs by attemptNumber ASC and SubtaskDetailDrawer guards stale logs & renders non-interactive escape notice', async () => {
    const dom = await createDomCtx();
    try {
      resetStores();
      const sub = makeSubtask({ id: 'st_1', status: 'failed' });
      const run1 = makeRun({
        id: 'r1',
        attemptNumber: 1,
        status: 'failed',
        errorMessage: '旧错误',
      });
      const run2 = makeRun({ id: 'r2', attemptNumber: 2, status: 'completed', errorMessage: null });

      await dom.render(
        createElement(DelegationList, {
          plan: makePlan({ id: 'plan_1' }),
          subtasks: [sub],
          runs: [run2, run1],
          rosterMap: new Map([['ros_1', makeRoster()]]),
          selectedSubtaskId: null,
          defaultExpanded: true,
          onPauseSubtask: () => {},
          onContinueSubtask: () => {},
          onFocusSubtaskDiff: () => {},
          onOpenSubtaskDrawer: () => {},
        }),
      );
      assert.ok(
        !(dom.container.textContent ?? '').includes('旧错误'),
        '必须按 attemptNumber ASC 取最新 run2',
      );

      // SubtaskDetailDrawer stale response guard + M09-014 outOfScopePaths
      let resolveSt1!: () => void;
      setSharedApiClient(
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_b3',
          fetchImpl: (async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/api/subtasks/st_1/logs')) {
              return new Promise<Response>((res) => {
                resolveSt1 = () =>
                  res(
                    new Response(
                      JSON.stringify({
                        run: run1,
                        entries: [{ ts: 1, stream: 'stderr', text: 'STALE_ST1_LOG' }],
                      }),
                      { status: 200 },
                    ),
                  );
              });
            }
            if (url.includes('/api/subtasks/st_2/logs')) {
              return new Response(
                JSON.stringify({
                  run: makeRun({
                    id: 'r_st2',
                    subtaskId: 'st_2',
                    status: 'completed',
                    adapterId: 'claude-code',
                    outOfScopePaths: ['outside/leak.ts'],
                  }),
                  entries: [{ ts: 2, stream: 'stdout', text: 'FRESH_ST2_LOG' }],
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({}), { status: 200 });
          }) as typeof fetch,
        }),
      );

      const st2 = makeSubtask({
        id: 'st_2',
        status: 'merged',
        allowPaths: ['src/in-scope.ts'],
        assigneeRosterId: 'ros_nonint',
      });
      const plan1 = makePlan({ id: 'plan_1' });
      const runSt2 = makeRun({
        id: 'r_st2',
        subtaskId: 'st_2',
        status: 'completed',
        adapterId: 'claude-code',
        outOfScopePaths: ['outside/leak.ts'],
      });
      usePlanStore.setState({
        plansByWorkspace: { ws_1: [plan1] },
        planDetailsById: {
          plan_1: {
            plan: plan1,
            subtasks: [sub, st2],
            runs: [run1, runSt2],
            integrationWorktree: null,
            subtaskWorktrees: [],
          },
        },
        selectedPlanId: 'plan_1',
        selectedSubtaskId: 'st_1',
      });
      useAppStore.setState({
        workspaces: [makeWorkspace('ws_1', 'git')],
        selectedWorkspaceId: 'ws_1',
        rosterAgents: [
          makeRoster(),
          makeRoster({ id: 'ros_nonint', displayName: '非交互执行者', adapterId: 'pi' }),
        ],
        doctorReport: {
          ok: true,
          scannedAt: ISO,
          host: {
            platform: 'win32',
            arch: 'x64',
            release: '10',
            nodeVersion: 'v22.19.0',
            isWsl: false,
          },
          supervisorBackend: 'process_group',
          sqliteWal: true,
          stateDir: '/state',
          git: { installed: true, executablePath: 'git', version: '2.47.0' },
          adapters: [
            {
              adapterId: 'pi',
              installed: true,
              executablePath: 'pi',
              version: '0.1.0',
              authStatus: 'authenticated',
              availableModels: ['pi-default'],
              capabilities: {
                interactiveApproval: false,
                mcpStreamableHttp: false,
                mcpStdio: false,
                persistentProcess: false,
              },
            },
          ],
          readyAdapterCount: 1,
          totalAdapterCount: 1,
        },
      });

      await dom.render(
        createElement(SubtaskDetailDrawer, {
          open: true,
          subtaskId: 'st_1',
          planId: 'plan_1',
          onClose: () => {},
        }),
      );
      await dom.render(
        createElement(SubtaskDetailDrawer, {
          open: true,
          subtaskId: 'st_2',
          planId: 'plan_1',
          onClose: () => {},
        }),
      );
      // Now resolve stale st_1
      await act(async () => {
        resolveSt1();
        await flushMicrotasks(15);
      });

      const drawerText = dom.container.textContent ?? '';
      assert.match(drawerText, /FRESH_ST2_LOG/);
      assert.ok(!drawerText.includes('STALE_ST1_LOG'), '旧子任务的慢响应不得覆写当前抽屉');
      assert.match(drawerText, /越界已放行.*不支持运行中挂起/);
      assert.match(drawerText, /查看变更：outside\/leak\.ts/);
    } finally {
      await dom.cleanup();
    }
  });

  it('PlanDeliveryCard failed subtask: 重跑验证 reopens plan via continue API, 换人/看终端 open subtask drawer, and running state replaces delivery card', async () => {
    const dom = await createDomCtx();
    try {
      resetStores();
      const json = (status: number, body: unknown): Response =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      const plan = makePlan({
        id: 'plan_rr',
        status: 'ready_to_merge',
        title: '渲染管线归一化重构',
      });
      const stFail = makeSubtask({
        id: 'st_fail',
        planId: 'plan_rr',
        title: '验证失败的任务',
        status: 'failed',
      });
      const stOk = makeSubtask({
        id: 'st_ok',
        planId: 'plan_rr',
        title: '已完成的任务',
        status: 'merged',
      });
      const runFail = makeRun({
        id: 'run_fail',
        subtaskId: 'st_fail',
        status: 'completed',
        verifyExitCode: 1,
      });
      const runOk = makeRun({
        id: 'run_ok',
        subtaskId: 'st_ok',
        status: 'completed',
        verifyExitCode: 0,
      });
      const detail: PlanDetailResponse = {
        plan,
        subtasks: [stFail, stOk],
        runs: [runFail, runOk],
        integrationWorktree: null,
        subtaskWorktrees: [],
      };
      const calls: Array<{ method: string; url: string; body?: unknown }> = [];
      setSharedApiClient(
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_rr',
          fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
            calls.push({ method, url, body });
            if (url.includes('/api/subtasks/st_fail/continue')) {
              return json(200, {
                subtask: { ...stFail, status: 'running' },
                run: {
                  ...runFail,
                  id: 'run_fail_2',
                  attemptNumber: 2,
                  status: 'running',
                  verifyExitCode: null,
                },
              });
            }
            if (url.includes('/api/plans/plan_rr/diff')) {
              return json(200, {
                workspaceId: 'ws_1',
                workspaceKind: 'git',
                scope: 'all_plan',
                scopeLabel: 'all_plan',
                totalAdditions: 0,
                totalDeletions: 0,
                files: [],
                generatedAt: ISO,
                targetPath: null,
                availableRoleCodes: [],
                truncated: false,
              });
            }
            if (url.includes('/api/plans/plan_rr/review')) {
              return json(200, {
                planId: 'plan_rr',
                decisions: [],
                bulkAccepted: false,
                mergeReadiness: {
                  mainAhead: 0,
                  conflictFiles: [],
                  conflictCheckSupported: true,
                  checkedAt: ISO,
                },
              });
            }
            return json(200, {});
          }) as typeof fetch,
        }),
      );
      usePlanStore.setState({
        plansByWorkspace: { ws_1: [plan] },
        planDetailsById: { plan_rr: detail },
        selectedPlanId: 'plan_rr',
      });

      const openedSubtaskIds: string[] = [];
      function DeliveryHost() {
        const livePlan = usePlanStore(
          (s) => s.plansByWorkspace['ws_1']?.find((p) => p.id === 'plan_rr') ?? null,
        );
        const liveDetail = usePlanStore((s) => s.planDetailsById['plan_rr']);
        if (livePlan === null || liveDetail === undefined) {
          return createElement('div', null, 'missing-plan');
        }
        if (livePlan.status !== 'ready_to_merge') {
          const runningCount = liveDetail.subtasks.filter((s) => s.status === 'running').length;
          return createElement(
            'div',
            { 'data-testid': 'running-state' },
            `计划进行中: ${runningCount} 个执行中`,
          );
        }
        return createElement(PlanDeliveryCard, {
          plan: livePlan,
          detail: liveDetail,
          workspaceId: 'ws_1',
          channelId: 'ch_1',
          onOpenReview: () => {},
          onOpenSubtaskDrawer: (subId: string) => {
            openedSubtaskIds.push(subId);
          },
        });
      }

      await dom.render(createElement(DeliveryHost));
      assert.match(dom.container.textContent ?? '', /1 个子任务验证失败/);

      const buttons = Array.from(dom.container.querySelectorAll('button'));
      const reassignOpenBtn = buttons.find((b) => b.textContent?.trim() === '换人');
      const terminalOpenBtn = buttons.find((b) => b.textContent?.trim() === '看终端');
      assert.ok(reassignOpenBtn);
      assert.ok(terminalOpenBtn);
      await dom.click(reassignOpenBtn);
      await dom.click(terminalOpenBtn);
      assert.deepEqual(openedSubtaskIds, ['st_fail', 'st_fail']);

      const rerunBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '重跑验证',
      );
      assert.ok(rerunBtn);
      await dom.click(rerunBtn);
      assert.equal(
        calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/subtasks/st_fail/continue')),
        true,
        '重跑验证必须调用 continue API',
      );
      const planAfter = usePlanStore.getState().plansByWorkspace['ws_1']?.[0];
      assert.equal(planAfter?.status, 'running');
      const freshSubtask = usePlanStore
        .getState()
        .planDetailsById['plan_rr']?.subtasks.find((s) => s.id === 'st_fail');
      assert.equal(freshSubtask?.status, 'running');
      assert.ok(dom.container.querySelector('[data-testid="running-state"]'));
      assert.match(dom.container.textContent ?? '', /计划进行中: 1 个执行中/);
      assert.equal(dom.container.querySelector('#plan-delivery-card'), null);
      assert.ok(!(dom.container.textContent ?? '').includes('Cannot continue subtask'));
    } finally {
      await dom.cleanup();
    }
  });

  it('SubtaskDetailDrawer in ready_to_merge allows 继续执行/改派角色; merged/cancelled plans disable both with explicit reason', async () => {
    const dom = await createDomCtx();
    try {
      resetStores();
      const json = (status: number, body: unknown): Response =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      const plan = makePlan({ id: 'plan_rr2', status: 'ready_to_merge' });
      const stFail = makeSubtask({
        id: 'st_fail',
        planId: 'plan_rr2',
        title: '验证失败任务',
        status: 'failed',
        assigneeRosterId: 'ros_1',
      });
      const runFail = makeRun({
        id: 'run_fail',
        subtaskId: 'st_fail',
        status: 'completed',
        verifyExitCode: 1,
      });
      const detail: PlanDetailResponse = {
        plan,
        subtasks: [stFail],
        runs: [runFail],
        integrationWorktree: null,
        subtaskWorktrees: [],
      };
      const calls: Array<{ method: string; url: string; body?: unknown }> = [];
      setSharedApiClient(
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_rr2',
          fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const method = init?.method ?? 'GET';
            const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
            calls.push({ method, url, body });
            if (url.includes('/api/subtasks/st_fail/logs')) {
              return json(200, {
                subtaskId: 'st_fail',
                run: runFail,
                entries: [
                  {
                    seq: 1,
                    ts: ISO,
                    stream: 'stdout',
                    text: 'VERIFY_FAIL_LOG',
                  },
                ],
                verifyOutputTail: 'FAIL 1/1',
              });
            }
            if (url.includes('/api/subtasks/st_fail/continue')) {
              return json(200, {
                subtask: { ...stFail, status: 'running' },
                run: {
                  ...runFail,
                  id: 'run_fail_2',
                  attemptNumber: 2,
                  status: 'running',
                  verifyExitCode: null,
                },
              });
            }
            if (url.includes('/api/subtasks/st_fail/reassign')) {
              return json(200, {
                subtask: { ...stFail, assigneeRosterId: 'ros_2', status: 'running' },
                run: {
                  ...runFail,
                  id: 'run_fail_3',
                  attemptNumber: 3,
                  status: 'running',
                  verifyExitCode: null,
                },
              });
            }
            return json(200, {});
          }) as typeof fetch,
        }),
      );
      useAppStore.setState({
        workspaces: [makeWorkspace()],
        selectedWorkspaceId: 'ws_1',
        rosterAgents: [
          makeRoster({ id: 'ros_1', displayName: '一号' }),
          makeRoster({ id: 'ros_2', displayName: '二号' }),
        ],
      });
      usePlanStore.setState({
        plansByWorkspace: { ws_1: [plan] },
        planDetailsById: { plan_rr2: detail },
        selectedPlanId: 'plan_rr2',
      });

      await dom.render(
        createElement(SubtaskDetailDrawer, {
          open: true,
          subtaskId: 'st_fail',
          planId: 'plan_rr2',
          onClose: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /VERIFY_FAIL_LOG/);
      const findBtn = (label: string): HTMLButtonElement | undefined =>
        Array.from(dom.container.querySelectorAll('button')).find(
          (b) => b.textContent?.trim() === label,
        ) as HTMLButtonElement | undefined;
      const continueBtn = findBtn('继续执行');
      const reassignBtn = findBtn('改派角色');
      assert.ok(continueBtn);
      assert.ok(reassignBtn);
      assert.equal(continueBtn.disabled, false);
      assert.equal(reassignBtn.disabled, false);

      await dom.click(continueBtn);
      assert.equal(
        calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/subtasks/st_fail/continue')),
        true,
      );
      assert.equal(usePlanStore.getState().plansByWorkspace['ws_1']?.[0]?.status, 'running');

      const select = dom.container.querySelector(
        'select[aria-label="改派执行角色"]',
      ) as HTMLSelectElement | null;
      assert.ok(select);
      await act(async () => {
        select.value = 'ros_2';
        (select as unknown as { dispatchEvent(ev: unknown): boolean }).dispatchEvent(
          new dom.window.Event('change', { bubbles: true }),
        );
        await flushMicrotasks();
      });
      const reassignBtnAfter = findBtn('改派角色');
      assert.ok(reassignBtnAfter);
      await dom.click(reassignBtnAfter);
      assert.equal(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith('/api/subtasks/st_fail/reassign') &&
            (c.body as { assigneeRosterId?: string } | undefined)?.assigneeRosterId === 'ros_2',
        ),
        true,
      );

      for (const [status, expectedNotice] of [
        ['merged', '计划已合入'],
        ['cancelled', '计划已取消'],
      ] as const) {
        const terminalPlan = makePlan({ id: `plan_${status}`, status });
        const terminalDetail: PlanDetailResponse = {
          plan: terminalPlan,
          subtasks: [{ ...stFail, planId: terminalPlan.id }],
          runs: [runFail],
          integrationWorktree: null,
          subtaskWorktrees: [],
        };
        await act(async () => {
          usePlanStore.setState({
            plansByWorkspace: { ws_1: [terminalPlan] },
            planDetailsById: { [terminalPlan.id]: terminalDetail },
            selectedPlanId: terminalPlan.id,
          });
        });
        await dom.render(
          createElement(SubtaskDetailDrawer, {
            open: true,
            subtaskId: 'st_fail',
            planId: terminalPlan.id,
            onClose: () => {},
          }),
        );
        assert.match(dom.container.textContent ?? '', new RegExp(expectedNotice));
        const blockedContinue = findBtn('继续执行');
        const blockedReassign = findBtn('改派角色');
        assert.ok(blockedContinue);
        assert.ok(blockedReassign);
        assert.equal(blockedContinue.disabled, true);
        assert.equal(blockedReassign.disabled, true);
        const callsBefore = calls.length;
        await dom.click(blockedContinue);
        await dom.click(blockedReassign);
        assert.equal(calls.length, callsBefore, `${status} 计划下不得发出可变 API 请求`);
      }
    } finally {
      await dom.cleanup();
    }
  });

  it('PlanApprovalCard readOnly mode renders read-only status without approval controls', async () => {
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(PlanApprovalCard, {
          plan: makePlan({ id: 'plan_done', status: 'merged', approvedAt: ISO }),
          subtasks: [makeSubtask({ planId: 'plan_done', status: 'merged' })],
          rosterMap: new Map([['ros_1', makeRoster()]]),
          autoApprovePlans: false,
          isDirtyTreeConflict: false,
          mutating: false,
          readOnly: true,
          onToggleAutoApprove: () => {},
          onApprove: () => {},
          onRequestAdjust: () => {},
          onCancel: () => {},
          onClearDirtyConflict: () => {},
          onInspectRight: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /已批准/);
      assert.equal(dom.container.querySelector('.plan-approval-footer'), null);
      assert.ok(dom.container.querySelector('.plan-approval-readonly-foot'));
    } finally {
      await dom.cleanup();
    }
  });

  it('TurnToolGroup /poteto-mode collapses routine tools, expands on permission, and toggles', async () => {
    const dom = await createDomCtx();
    const exp = () =>
      dom.container.querySelector('.turn-tool-group-toggle')?.getAttribute('aria-expanded');
    const items = [
      {
        toolCallId: 't1',
        toolName: 'read_file',
        category: 'read' as const,
        summary: 'r',
        targetPaths: ['a.ts'],
        isError: false,
        status: 'running' as const,
      },
    ];
    try {
      await dom.render(
        createElement(TurnToolGroup, { turnKey: 'p1', isRunning: true, potetoMode: true, items }),
      );
      assert.equal(exp(), 'false');
      await dom.click(
        dom.container.querySelector('button.turn-tool-group-toggle') as HTMLButtonElement,
      );
      assert.equal(exp(), 'true');
      await dom.render(
        createElement(TurnToolGroup, {
          turnKey: 'p2',
          isRunning: true,
          potetoMode: true,
          hasPendingPermission: true,
          items,
        }),
      );
      assert.equal(exp(), 'true');
    } finally {
      await dom.cleanup();
    }
  });
});
