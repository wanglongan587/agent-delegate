import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  Channel,
  DiffFileEntry,
  Message,
  RosterAgent,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { InboxEmptyState } from './inbox/InboxQueueList.js';
import { InboxView } from './inbox/InboxView.js';
import { RightWorkbench } from './RightWorkbench.js';
import { CenterEditorialStream } from '../features/thread-stream/index.js';
import { EmptyThreadStarter } from '../features/thread-stream/components/EmptyThreadStarter.js';
import { TurnToolGroup } from '../features/thread-stream/components/TurnToolGroup.js';
import { EvidenceArtifactsTab, EvidenceTerminalTab } from '../features/file-workbench/index.js';
import { FileWorkbenchViewer } from '../features/file-workbench/index.js';
import { ApiClient } from '../shared/api/api-client.js';
import { getVocab, resolveWorkspaceHead } from '../shared/lib/vocab.js';
import { setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { useInboxStore } from './inbox/inbox-store.js';
import { usePlanStore } from '../features/plan-dag/model.js';
import { useReviewStore } from '../features/diff-review/model.js';
import { useWorkbenchStore } from '../features/file-workbench/model.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

interface DomCtx {
  readonly win: Window;
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(target: unknown): Promise<void>;
  pressKey(target: EventTarget, key: string): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'Element',
    'Node',
    'Event',
    'MouseEvent',
    'PointerEvent',
    'KeyboardEvent',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = (win as unknown as Record<string, unknown>)[key];
    if (value !== undefined) {
      Object.defineProperty(globalThis, key, {
        value,
        configurable: true,
        writable: true,
      });
    }
  }

  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    win,
    container: container as unknown as HTMLElement,
    async render(el) {
      await act(async () => {
        if (root === null) {
          root = createRoot(container as unknown as Element);
        }
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(target) {
      await act(async () => {
        (target as EventTarget).dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async pressKey(target, key) {
      await act(async () => {
        target.dispatchEvent(
          new win.KeyboardEvent('keydown', {
            key,
            bubbles: true,
            cancelable: true,
          }) as unknown as Event,
        );
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root?.unmount();
        root = null;
        await flushMicrotasks(4);
      });
      container.replaceChildren();
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d !== undefined) {
          Object.defineProperty(globalThis, key, d);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

const ISO = '2026-12-23T08:00:00.000Z';

const gitWorkspace: Workspace = {
  id: 'ws_audit',
  name: 'audit-repo',
  kind: 'git',
  repoPath: '/repo/audit',
  defaultBranch: 'main',
  gitHeadState: 'branch',
  currentBranch: 'feat/live-head',
  gitHeadSha: 'abc1234',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/ws.md',
  linkedRepoDocPaths: [],
  createdAt: ISO,
  updatedAt: ISO,
};

const sampleChannel: Channel = {
  id: 'ch_audit',
  workspaceId: 'ws_audit',
  type: 'planner',
  title: 'Audit Thread',
  defaultRoleId: 'ag_mp',
  plannerAgentId: 'ag_mp',
  activePlanId: null,
  isolationMode: 'local',
  autoApprovePlans: false,
  pinned: false,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  createdAt: ISO,
  updatedAt: ISO,
};

const sampleAgent: RosterAgent = {
  id: 'ag_mp',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: '规划',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
  reasoningEffort: 'medium',
  personaPrompt: 'Plan.',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: '/state/ag.md',
  isBuiltinPreset: true,
  enabled: true,
  defaultStance: 'neutral',
  createdAt: ISO,
  updatedAt: ISO,
};

describe('Audit Parity Regressions (Findings 1–6, HEAD Freshness, Esc & Revert Boundary)', () => {
  it('Finding 1: InboxEmptyState differentiates incomplete scan, failed scan, and verified complete empty', async () => {
    const dom = await createDomCtx();
    try {
      let loadMoreClicks = 0;
      let retryClicks = 0;

      // 1. Incomplete scan must NEVER claim absolute completion
      await dom.render(
        createElement(InboxEmptyState, {
          group: 'now',
          resolvedHistoryCount: 0,
          coverage: {
            complete: false,
            truncatedByWindow: true,
            truncatedByProbeCap: false,
            probeLimit: 12,
            candidateCount: 0,
            probedCount: 0,
            daemonActiveRunCount: null,
            failedProbeCount: 0,
            scannedEvents: 5000,
            earliestScannedAfterSeq: 500,
            canLoadMore: true,
            reason: '事件历史超出单次分页上限（已扫描 5000 条），较早开启的长回合可能未覆盖。',
          },
          onSelectGroup: () => {},
          onLoadMoreCoverage: () => {
            loadMoreClicks += 1;
          },
          onRetry: () => {
            retryClicks += 1;
          },
          onNewThread: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /已扫描范围内无待处理/);
      assert.equal((dom.container.textContent ?? '').includes('需要你的事都处理完了'), false);
      assert.ok(dom.container.querySelector('[data-testid="inbox-empty-coverage-notice"]'));
      await dom.click(dom.container.querySelector('button[data-act="inbox-load-more"]')!);
      await dom.click(dom.container.querySelector('button[data-act="inbox-empty-retry"]')!);
      assert.equal(loadMoreClicks, 1);
      assert.equal(retryClicks, 1);

      // 2. Error state
      await dom.render(
        createElement(InboxEmptyState, {
          group: 'now',
          resolvedHistoryCount: 0,
          error: '加载待办失败：网络超时',
          hasStaleData: false,
          onSelectGroup: () => {},
          onRetry: () => {
            retryClicks += 1;
          },
          onNewThread: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /暂时无法确认待处理事项/);
      assert.ok(dom.container.querySelector('[data-testid="inbox-empty-error-notice"]'));

      // 3. Verified complete empty state
      await dom.render(
        createElement(InboxEmptyState, {
          group: 'now',
          resolvedHistoryCount: 0,
          coverage: {
            complete: true,
            truncatedByWindow: false,
            truncatedByProbeCap: false,
            probeLimit: 12,
            candidateCount: 0,
            probedCount: 0,
            daemonActiveRunCount: 0,
            failedProbeCount: 0,
            scannedEvents: 120,
            earliestScannedAfterSeq: 0,
            canLoadMore: false,
            reason: null,
          },
          onSelectGroup: () => {},
          onNewThread: () => {},
        }),
      );
      assert.match(dom.container.textContent ?? '', /需要你的事都处理完了/);
    } finally {
      await dom.cleanup();
    }
  });

  it('Finding 1 (store): InboxView marks zero badge as 0? when scan is incomplete and daemon reports missing runs', async () => {
    useInboxStore.getState().reset();
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [gitWorkspace],
      selectedWorkspaceId: gitWorkspace.id,
      rosterAgents: [sampleAgent],
    });
    useChatStore.setState({
      channelsByWorkspace: { [gitWorkspace.id]: [sampleChannel] },
      selectedChannelId: sampleChannel.id,
    });
    useInboxStore.setState({
      activeRunsCoverage: {
        complete: false,
        truncatedByWindow: true,
        truncatedByProbeCap: false,
        probeLimit: 12,
        candidateCount: 0,
        probedCount: 0,
        daemonActiveRunCount: 2,
        failedProbeCount: 0,
        scannedEvents: 5000,
        earliestScannedAfterSeq: 1000,
        canLoadMore: true,
        reason: '守护进程报告 2 条活跃运行，当前事件窗口仅定位到 0 条。',
      },
    });
    const dom = await createDomCtx();
    try {
      await dom.render(createElement(InboxView));
      const nowTab = dom.container.querySelector('[data-desk-group="now"]')!;
      assert.match(nowTab.textContent ?? '', /0\?/);
      assert.match(dom.container.textContent ?? '', /已扫描范围内无待处理/);
    } finally {
      await dom.cleanup();
    }
  });

  it('Context freshness: resolveWorkspaceHead & getVocab distinguish live branch, detached HEAD, unborn, not_git, and error', () => {
    assert.equal(resolveWorkspaceHead(gitWorkspace).label, 'feat/live-head');
    assert.match(resolveWorkspaceHead(gitWorkspace).detail, /默认分支：main/);
    assert.equal(getVocab(gitWorkspace).branchBadgeLabel, 'feat/live-head');
    assert.equal(getVocab(gitWorkspace).standaloneTargetLabel, 'main');

    assert.equal(
      resolveWorkspaceHead({
        ...gitWorkspace,
        gitHeadState: 'detached',
        currentBranch: null,
        gitHeadSha: 'deadbeef',
      }).label,
      'HEAD@deadbeef',
    );
    assert.equal(
      resolveWorkspaceHead({
        ...gitWorkspace,
        gitHeadState: 'unborn',
        currentBranch: null,
        gitHeadSha: null,
      }).label,
      '未初始化分支',
    );
    assert.equal(
      resolveWorkspaceHead({
        ...gitWorkspace,
        gitHeadState: 'not_git',
        currentBranch: null,
        gitHeadSha: null,
      }).isError,
      true,
    );
    assert.equal(
      resolveWorkspaceHead({
        ...gitWorkspace,
        gitHeadState: 'error',
        currentBranch: null,
        gitHeadSha: null,
      }).label,
      '分支读取失败',
    );
  });

  it('Finding 3: unified TurnToolGroup merges thinking+tools, shows real Grep query/hits, marks unavailable args, collapses successful Bash, filters >12 items, and handles 410 evicted output', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok',
      fetchImpl: async () => makeJsonResponse(410, { code: 'OUTPUT_EVICTED', message: 'gone' }),
    });
    setSharedApiClient(api);

    const manyItems = [
      {
        toolCallId: 't_grep',
        toolName: 'Grep',
        category: 'search' as const,
        summary: 'normalizeLineEndings · src/parser.ts',
        targetPaths: ['src/parser.ts'],
        outputPreview:
          'src/parser.ts:10:normalizeLineEndings\nsrc/parser.ts:20:normalizeLineEndings',
        outputTruncated: true,
        isError: false,
        status: 'finished' as const,
        runId: 'run_1',
      },
      {
        toolCallId: 't_empty',
        toolName: 'Grep',
        category: 'search' as const,
        summary: 'Grep',
        isError: false,
        status: 'finished' as const,
      },
      {
        toolCallId: 't_bash_ok',
        toolName: 'Bash',
        category: 'bash' as const,
        summary: 'git status',
        command: 'git status',
        outputPreview: 'nothing to commit\n[exit 0]',
        isError: false,
        status: 'finished' as const,
      },
      ...Array.from({ length: 11 }, (_, idx) => ({
        toolCallId: `t_read_${idx}`,
        toolName: 'Read',
        category: 'read' as const,
        summary: `src/file${idx}.ts`,
        targetPaths: [`src/file${idx}.ts`],
        outputPreview: 'line 1\nline 2\nline 3',
        isError: false,
        status: 'finished' as const,
      })),
    ];

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(TurnToolGroup, {
          turnKey: 'audit_tg',
          thinkingText: 'Checking parser normalization paths first.',
          durationMs: 12000,
          items: manyItems,
        }),
      );
      const toggle = dom.container.querySelector('button.turn-tool-group-toggle')!;
      assert.match(toggle.textContent ?? '', /已读取 11 个文件 · 2 次搜索 · 1 条命令 · 用时 12s/);

      await dom.click(toggle);
      // Thinking text lives in same unified drawer
      assert.match(dom.container.textContent ?? '', /Checking parser normalization paths first/);
      // Filter bar appears for >12 items
      assert.ok(dom.container.querySelector('.turn-tool-filter-bar'));
      // Bounded scroll container exists
      assert.ok(dom.container.querySelector('.turn-tool-list-scroll'));
      // Successful single Bash starts collapsed (not expanded card)
      assert.equal(dom.container.querySelector('.codex-shell-card'), null);
      // Grep shows 2 hits; empty Grep shows 参数不可用 (never bare …)
      assert.match(dom.container.textContent ?? '', /2 hits/);
      assert.match(dom.container.textContent ?? '', /参数不可用/);

      // Expand Grep row and trigger 410 OUTPUT_EVICTED fallback
      const grepRow = Array.from(
        dom.container.querySelectorAll('.turn-tool-row--interactive'),
      ).find((el) => (el.textContent ?? '').includes('2 hits'))!;
      await dom.click(grepRow);
      assert.ok(dom.container.querySelector('[data-testid="tool-detail-t_grep"]'));
      const fullBtn = Array.from(dom.container.querySelectorAll('button')).find((b) =>
        (b.textContent ?? '').includes('查看完整输出'),
      )!;
      await dom.click(fullBtn);
      await flushMicrotasks();
      assert.match(dom.container.textContent ?? '', /历史详细日志已过期清理/);
    } finally {
      await dom.cleanup();
    }
  });

  it('Finding 3: EvidenceTerminalTab never equates "已执行" with success and parses [exit N]; EvidenceArtifactsTab states provenance', async () => {
    const messages: Message[] = [
      {
        id: 1,
        channelId: 'ch_audit',
        senderType: 'agent',
        senderAgentId: 'ag_mp',
        content: 'done',
        metadata: {
          timeline: [
            {
              kind: 'tool_call',
              toolCallId: 'b1',
              toolName: 'Bash',
              category: 'bash',
              summary: 'echo ok',
              command: 'echo ok',
              outputPreview: 'ok\n[exit 0]',
              isError: false,
            },
            {
              kind: 'tool_call',
              toolCallId: 'b2',
              toolName: 'Bash',
              category: 'bash',
              summary: 'npm test',
              command: 'npm test',
              outputPreview: 'boom\n[exit 1]',
              isError: true,
            },
            {
              kind: 'tool_call',
              toolCallId: 'b3',
              toolName: 'Bash',
              category: 'bash',
              summary: 'git branch',
              command: 'git branch',
              outputPreview: 'main',
              isError: false,
            },
          ],
        },
        createdAt: ISO,
      },
    ];
    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(EvidenceTerminalTab, { detail: undefined, messages }),
          createElement(EvidenceArtifactsTab, {
            isRoom: false,
            workspaceId: 'ws_audit',
            channelId: 'ch_audit',
            cards: [],
            plan: null,
            detail: undefined,
          }),
        ),
      );
      const txt = dom.container.textContent ?? '';
      assert.match(txt, /exit 0/);
      assert.match(txt, /exit 1/);
      assert.match(txt, /已结束（退出码未采集）/);
      assert.equal(txt.includes('已执行'), false);
      assert.match(txt, /来源：圆桌讨论提炼/);
      assert.match(txt, /验证记录（未绑定计划）/);
    } finally {
      await dom.cleanup();
    }
  });

  it('Finding 4: EmptyThreadStarter shows always-visible non-auto-send hint', async () => {
    const dom = await createDomCtx();
    try {
      let picked = '';
      await dom.render(
        createElement(EmptyThreadStarter, {
          workspace: gitWorkspace,
          channel: sampleChannel,
          creatingChannel: false,
          hasExistingDraft: false,
          onOpenWorkspaceImport: () => {},
          onOpenEnginesSettings: () => {},
          onQuickCreateChannel: () => {},
          onSelectStarterPrompt: (p) => {
            picked = p;
          },
        }),
      );
      const hint = dom.container.querySelector('[data-testid="starter-draft-hint"]');
      assert.ok(hint);
      assert.match(hint.textContent ?? '', /仅填入下方输入框，不会自动发送/);
      await dom.click(dom.container.querySelector('.v6-start-btn')!);
      assert.ok(picked.length > 0);
    } finally {
      await dom.cleanup();
    }
  });

  it('Finding 5: working-tree diff shows provenance notice and requires confirmation modal before revert (cancel = 0 writes)', async () => {
    let revertCalls = 0;
    const sampleFile: DiffFileEntry = {
      filePath: 'src/a.ts',
      oldPath: null,
      status: 'modified',
      isBinary: false,
      tooLarge: false,
      skippedReason: null,
      additions: 1,
      deletions: 1,
      fileDecision: null,
      hunks: [
        {
          hunkKey: 'hk_1',
          header: '@@ -1,1 +1,1 @@',
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 1,
          decision: null,
          lines: [
            { kind: 'remove', oldLineNo: 1, newLineNo: null, content: 'old' },
            { kind: 'add', oldLineNo: null, newLineNo: 1, content: 'new' },
          ],
        },
      ],
    };
    const scopedDiff: ScopedDiffResponse = {
      workspaceId: gitWorkspace.id,
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: '所有更改',
      targetPath: '/repo/audit',
      targetBranch: 'main',
      availableRoleCodes: [],
      files: [sampleFile],
      totalAdditions: 1,
      totalDeletions: 1,
      truncated: false,
      generatedAt: ISO,
    };
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok',
      fetchImpl: async (url, init) => {
        if (url.includes('/diff/revert') && init?.method === 'POST') {
          revertCalls += 1;
          return makeJsonResponse(200, { reverted: true, diff: scopedDiff });
        }
        if (url.includes('/diff')) {
          return makeJsonResponse(200, scopedDiff);
        }
        return makeJsonResponse(200, { snapshots: [], activeCount: 0 });
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [gitWorkspace],
      selectedWorkspaceId: gitWorkspace.id,
      activeDiffScope: 'working_tree',
      diffPaneCollapsed: false,
      rosterAgents: [sampleAgent],
      scopedDiffsByKey: {},
      scopedDiffFullByKey: {},
    });
    useChatStore.setState({
      channelsByWorkspace: { [gitWorkspace.id]: [sampleChannel] },
      selectedChannelId: sampleChannel.id,
    });
    usePlanStore.setState({ plansByWorkspace: { [gitWorkspace.id]: [] }, planDetailsById: {} });
    useReviewStore.getState().closeReview();
    useWorkbenchStore.getState().openAllChangesTab(sampleChannel.id);

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      await flushMicrotasks(10);
      const notice = dom.container.querySelector('[data-testid="wb-workspace-scope-notice"]');
      assert.ok(notice, 'Working-tree diff must display scope provenance notice');
      assert.match(notice.textContent ?? '', /不一定由本对话产生/);
      assert.ok(dom.container.querySelector('button[data-act="workspace-full-review"]'));

      const revertHunkBtn = dom.container.querySelector('button[data-act="revert-hunk"]')!;
      await dom.click(revertHunkBtn);
      // Must open confirmation modal and NOT emit write yet
      assert.equal(revertCalls, 0);
      const confirmBtn = dom.win.document.querySelector('button[data-act="confirm-revert"]');
      assert.ok(confirmBtn, 'Revert must require confirmation modal');

      // Cancel -> 0 writes
      const cancelBtn = Array.from(dom.win.document.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '取消',
      )!;
      await dom.click(cancelBtn);
      assert.equal(revertCalls, 0);

      // Click again and confirm -> 1 write
      await dom.click(revertHunkBtn);
      await dom.click(dom.win.document.querySelector('button[data-act="confirm-revert"]')!);
      await flushMicrotasks(8);
      assert.equal(revertCalls, 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('CenterEditorialStream hides idle 已完成 chip on non-plan threads and TurnCopyButton handles clipboard failure cleanly', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok',
      fetchImpl: async () => makeJsonResponse(200, {}),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [gitWorkspace],
      selectedWorkspaceId: gitWorkspace.id,
      rosterAgents: [sampleAgent],
    });
    useChatStore.setState({
      channelsByWorkspace: { [gitWorkspace.id]: [sampleChannel] },
      selectedChannelId: sampleChannel.id,
      messagesByChannel: {
        [sampleChannel.id]: [
          {
            id: 1,
            channelId: sampleChannel.id,
            senderType: 'user',
            senderAgentId: null,
            content: 'hello',
            metadata: {},
            createdAt: ISO,
          },
          {
            id: 2,
            channelId: sampleChannel.id,
            senderType: 'agent',
            senderAgentId: 'ag_mp',
            content: 'world response',
            metadata: {
              thinking: 'short thought',
              timeline: [
                {
                  kind: 'tool_call',
                  toolCallId: 'r1',
                  toolName: 'Read',
                  category: 'read',
                  summary: 'README.md',
                  targetPaths: ['README.md'],
                  isError: false,
                },
              ],
            },
            createdAt: ISO,
          },
        ],
      },
      liveStreamsByRunId: {},
    });
    usePlanStore.setState({ plansByWorkspace: { [gitWorkspace.id]: [] }, planDetailsById: {} });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      assert.equal(
        dom.container.querySelector('.v6-header-status'),
        null,
        'Idle non-plan thread must hide redundant 已完成 chip',
      );
      const head = dom.container.querySelector('.v6-agent-turn-head')!;
      assert.equal(
        head.querySelector('.turn-thinking-header'),
        null,
        'Thinking + tools must merge into a single trigger',
      );
      assert.equal(head.querySelectorAll('button.turn-tool-group-toggle').length, 1);

      // Copy button failure feedback when clipboard rejects
      Object.defineProperty(dom.win.navigator, 'clipboard', {
        value: {
          writeText: async () => {
            throw new Error('denied');
          },
        },
        configurable: true,
      });
      const copyBtn = dom.container.querySelector('.turn-hover-action')!;
      await dom.click(copyBtn);
      await flushMicrotasks();
      assert.match(copyBtn.textContent ?? '', /复制失败/);
    } finally {
      await dom.cleanup();
    }
  });

  it('Esc layering: FileWorkbenchViewer 打开 & 视图模式 Popovers close on 1st Esc without collapsing workbench', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_esc',
      fetchImpl: async (url) => {
        if (url.includes('/files/content')) {
          return makeJsonResponse(200, {
            kind: 'file',
            exists: true,
            isDeleted: false,
            isExternal: false,
            relativePath: 'README.md',
            displayPath: 'README.md',
            resolvedPath: '/repo/audit/README.md',
            content: '# Audit\n\nline 2\n',
            encoding: 'utf8',
            isBinary: false,
            mimeType: 'text/markdown',
            sizeBytes: 16,
            lineCount: 3,
            truncated: false,
            truncationReason: null,
            diskSha256: 'sha_md',
            sourceOrigin: 'workspace',
            effectiveRoot: '/repo/audit',
            worktreeDegraded: false,
            degradedReason: null,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [gitWorkspace],
      selectedWorkspaceId: gitWorkspace.id,
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(FileWorkbenchViewer, {
          workspace: gitWorkspace,
          channelId: sampleChannel.id,
          vocab: getVocab(gitWorkspace),
          activeTab: {
            id: 'file:README.md',
            kind: 'file',
            path: 'README.md',
            displayPath: 'README.md',
            pinned: true,
            mode: 'source',
            isExternal: false,
          },
          forceEmptyQuickOpen: false,
          recentFiles: [],
          knownFiles: new Set<string>(['README.md']),
          knownTopLevelDirs: new Set<string>(),
          scopedDiff: undefined,
          activeDiffScope: 'working_tree',
          diffViewMode: 'unified',
          focusedDiffFilePath: null,
          loadingDiff: false,
          diffError: null,
          hasActivePlan: false,
          planDiffNotice: null,
          mergeGateReason: null,
          onOpenSystemLog: () => {},
          pendingMarkKey: null,
          activePlanDetail: undefined,
          isWorktreeChannel: false,
          canMergeWorktree: false,
          canDiscardWorktree: false,
          applyingWorktree: false,
          discardingWorktree: false,
          mutatingPlan: false,
          onChangeDiffScope: () => {},
          onChangeDiffViewMode: () => {},
          onRetryLoadDiff: () => {},
          onRevertFile: () => {},
          onUndoFile: () => {},
          onMergeWorktree: () => {},
          onDiscardWorktree: () => {},
          onPauseSubtask: () => {},
          onContinueSubtask: () => {},
          onOpenFilePath: () => {},
          onNotify: () => {},
        }),
      );
      await flushMicrotasks(8);

      // 1) Open "打开" menu -> 1st Esc closes ONLY the menu (workbench stays open) & restores focus
      const openBtn = dom.container.querySelector('button[aria-label="在外部编辑器中打开"]')!;
      assert.ok(openBtn);
      await dom.click(openBtn);
      assert.ok(dom.win.document.querySelector('[role="menu"][aria-label="外部打开菜单"]'));
      await dom.pressKey(dom.win.document as unknown as EventTarget, 'Escape');
      assert.equal(
        dom.win.document.querySelector('[role="menu"][aria-label="外部打开菜单"]'),
        null,
      );
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(dom.win.document.activeElement, openBtn);

      // 2) Open "视图模式" menu on Markdown file -> 1st Esc closes ONLY the menu
      const viewBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.getAttribute('aria-haspopup') === 'menu' && b !== openBtn,
      )!;
      assert.ok(viewBtn);
      await dom.click(viewBtn);
      assert.ok(dom.win.document.querySelector('[role="menu"][aria-label="视图模式"]'));
      await dom.pressKey(dom.win.document as unknown as EventTarget, 'Escape');
      assert.equal(dom.win.document.querySelector('[role="menu"][aria-label="视图模式"]'), null);
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(dom.win.document.activeElement, viewBtn);
    } finally {
      await dom.cleanup();
    }
  });
});
