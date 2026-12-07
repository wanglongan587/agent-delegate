import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  AssetSyncSettings,
  Channel,
  DriversModelsResponse,
  Message,
  NativeSessionSummary,
  RosterAgent,
  ScopedDiffResponse,
  Skill,
  SkillDetail,
  SkillMatrixRow,
  Workspace,
  WorkspaceWorktreesResponse,
} from '@agent-delegate/shared';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { App } from './client/App.js';
import { DiffReviewPane } from './client/components/diff/DiffReviewPane.js';
import { WorktreeGcDialog } from './client/components/diff/WorktreeGcDialog.js';
import { BriefingHandoffDialog } from './client/components/sessions/BriefingHandoffDialog.js';
import { SkillsMatrixTab } from './client/components/settings/SkillsMatrixTab.js';
import { CenterEditorialStream } from './client/components/stream/CenterEditorialStream.js';
import { WorkTrace } from './client/components/stream/WorkTrace.js';
import { ApiClient } from './client/lib/api-client.js';
import { bootstrapTokenFromLocation } from './client/lib/auth.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { useNativeSessionStore } from './client/stores/native-session-store.js';
import { usePlanStore } from './client/stores/plan-store.js';

const testDir = dirname(fileURLToPath(import.meta.url));
const clientDir = existsSync(resolve(testDir, '../src/client'))
  ? resolve(testDir, '../src/client')
  : resolve(testDir, 'client');

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolveTimer) => {
      setTimeout(resolveTimer, 0);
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
  readyState = StubWebSocket.OPEN;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLDivElement;
  render(element: React.ReactElement): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  submitForm(form: HTMLFormElement): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/' });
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
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (time: number) => void) =>
      globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
    WebSocket: StubWebSocket,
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
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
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

function resetStores(): void {
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useNativeSessionStore.getState().reset();
}

const sampleWs: Workspace = {
  id: 'ws_m4_ux',
  name: 'UX Repo',
  kind: 'git',
  repoPath: '/repo/ux',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: '/state/ws_m4_ux.md',
  linkedRepoDocPaths: [],
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const plannerAgent: RosterAgent = {
  id: 'ag_orch',
  displayName: 'Lead Planner',
  avatar: null,
  monogram: 'LP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Orchestration',
  adapterId: 'claude-code',
  model: 'claude-sonnet-4-5',
  reasoningEffort: 'medium',
  personaPrompt: 'Plan cleanly.',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-06T00:00:00.000Z',
  updatedAt: '2026-12-06T00:00:00.000Z',
};

const specialistAgent: RosterAgent = {
  ...plannerAgent,
  id: 'ag_spec',
  displayName: 'Fast Reader',
  monogram: 'FR',
  canDelegate: false,
  adapterId: 'pi',
};

function makeChannel(id: string, title: string): Channel {
  return {
    id,
    workspaceId: 'ws_m4_ux',
    type: 'planner',
    title,
    pinned: false,
    activeScenarioId: null,
    isolationMode: 'worktree',
    rfcRule: 'debate',
    defaultRoleId: 'ag_orch',
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    plannerAgentId: 'ag_orch',
    activePlanId: null,
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
  };
}

const sampleDrivers: DriversModelsResponse = {
  probedAt: '2026-12-06T00:00:00.000Z',
  cached: true,
  readonlyIntegrations: [],
  engines: [
    {
      adapterId: 'claude-code',
      displayName: 'Claude Code',
      executable: true,
      installed: true,
      executablePath: '/usr/bin/claude',
      version: '1.0.0',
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
      probedAt: '2026-12-06T00:00:00.000Z',
      error: null,
    },
  ],
};

afterEach(() => {
  resetStores();
});

describe('M4 UX Remediation Regressions (AD-04, AD-06, AD-18, AD-22, AD-23, AD-30, AD-31)', () => {
  it('AD-06: scrubs #token= on hashchange even when authenticated and handles empty #token=', async () => {
    const replacedUrls: string[] = [];
    const storageMap = new Map<string, string>([['agent_delegate_daemon_token', 'tok_existing']]);
    const fakeStorage = {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    };
    const emptyResult = bootstrapTokenFromLocation(
      fakeStorage,
      { pathname: '/studio', search: '', hash: '#token=' },
      { replaceState: (_d, _u, url) => replacedUrls.push(String(url)) },
    );
    assert.equal(emptyResult, 'tok_existing');
    assert.deepEqual(replacedUrls, ['/studio']);

    const dom = await createDomCtx();
    try {
      const api = new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_existing',
        fetchImpl: async (url) => {
          if (url.endsWith('/api/health')) {
            return makeJsonResponse(200, {
              ok: true,
              status: 'ok',
              version: '0.1.0',
              pid: 1,
              uptimeMs: 10,
              sqliteWal: true,
              supervisorBackend: 'node',
              latestSeqId: 0,
              daemonInstanceId: 'inst_ad06',
            });
          }
          if (url.includes('/api/runtime/status')) {
            return makeJsonResponse(200, {
              activeRuns: 0,
              globalMaxParallel: 4,
              perAdapterActive: {},
              codexQuota: null,
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, turns: 0 },
              latestSeqId: 0,
            });
          }
          if (url.includes('/api/drivers/models')) {
            return makeJsonResponse(200, {
              probedAt: '2026-12-06T00:00:00.000Z',
              cached: true,
              engines: [],
              readonlyIntegrations: [],
            });
          }
          if (url.includes('/api/events')) {
            return makeJsonResponse(200, { events: [], latestSeqId: 0 });
          }
          if (url.endsWith('/cards')) {
            return makeJsonResponse(200, { cards: [] });
          }
          if (url.includes('/api/doctor')) {
            return makeJsonResponse(200, {
              probedAt: '2026-12-06T00:00:00.000Z',
              adapters: [],
              readyAdapterCount: 0,
              totalAdapterCount: 0,
              warnings: [],
            });
          }
          if (url.endsWith('/channels')) {
            return makeJsonResponse(200, { channels: [] });
          }
          if (url.endsWith('/plans')) {
            return makeJsonResponse(200, { plans: [] });
          }
          if (url.endsWith('/worktrees')) {
            return makeJsonResponse(200, {
              workspaceId: 'ws_m4_ux',
              maxSlots: 15,
              activeCount: 0,
              protectedCount: 0,
              reclaimableCount: 0,
              worktreeInclude: [],
              snapshots: [],
            });
          }
          return makeJsonResponse(200, {
            workspaces: [sampleWs],
            agents: [plannerAgent],
            skills: [],
            templates: [],
            requests: [],
            scenarios: [],
          });
        },
      });
      setSharedApiClient(api);
      dom.window.sessionStorage.setItem('agent_delegate_daemon_token', 'tok_existing');

      await dom.render(createElement(App));
      assert.equal(useAppStore.getState().authStatus, 'authenticated');

      await act(async () => {
        dom.window.location.hash = '#token=tok_same_doc_leak&panel=diff';
        dom.window.dispatchEvent(new dom.window.Event('hashchange'));
        await flushMicrotasks();
      });

      assert.equal(dom.window.location.hash.includes('token='), false);
      assert.equal(dom.window.sessionStorage.getItem('agent_delegate_daemon_token'), 'tok_same_doc_leak');
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-18 & AD-30 (F03): blocks optimistic Revert flip on API error, renders accurate truncated badge + hunk fold/context toggles, and writes line comment into both anchors & textarea without duplicate on send', async () => {
    let failRevert = true;
    const sentMessages: string[] = [];
    const scopedDiff: ScopedDiffResponse = {
      workspaceId: 'ws_m4_ux',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: 'Working Tree',
      totalAdditions: 3,
      totalDeletions: 1,
      truncated: true,
      canApply: true,
      availableRoleCodes: [],
      generatedAt: '2026-12-06T00:00:00.000Z',
      files: [
        {
          filePath: 'src/auth.ts',
          status: 'modified',
          oldPath: null,
          additions: 2,
          deletions: 1,
          isBinary: false,
          tooLarge: false,
          skippedReason: null,
          fileDecision: null,
          hunks: [
            {
              hunkKey: 'hk_1',
              header: '@@ -10,4 +10,5 @@',
              oldStart: 10,
              oldLines: 4,
              newStart: 10,
              newLines: 5,
              decision: null,
              lines: [
                { kind: 'context', oldLineNo: 10, newLineNo: 10, content: 'const ok = true;' },
                { kind: 'remove', oldLineNo: 11, newLineNo: null, content: 'return false;' },
                { kind: 'add', oldLineNo: null, newLineNo: 11, content: 'return ok;' },
              ],
            },
          ],
        },
        {
          filePath: 'src/small-truncated.ts',
          status: 'modified',
          oldPath: null,
          additions: 1,
          deletions: 0,
          isBinary: false,
          tooLarge: true,
          skippedReason: 'truncated',
          fileDecision: null,
          hunks: [],
        },
      ],
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_ad18',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.includes('/diff/revert')) {
          if (failRevert) {
            return makeJsonResponse(500, { code: 'INTERNAL_ERROR', message: 'Disk write failed' });
          }
          return makeJsonResponse(200, { workspaceId: 'ws_m4_ux', diff: scopedDiff });
        }
        if (url.includes('/api/workspaces/ws_m4_ux/diff')) {
          return makeJsonResponse(200, scopedDiff);
        }
        if (url.endsWith('/api/channels/ch_ad18/messages') && method === 'POST') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { content: string };
          sentMessages.push(parsed.content);
          return makeJsonResponse(201, {
            message: {
              id: 1,
              channelId: 'ch_ad18',
              senderType: 'user',
              senderAgentId: null,
              content: parsed.content,
              metadata: {},
              createdAt: '2026-12-06T00:00:00.000Z',
            } satisfies Message,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    const ch = makeChannel('ch_ad18', 'Diff Parity');
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_m4_ux',
      rosterAgents: [plannerAgent],
      driversModels: sampleDrivers,
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_m4_ux: [ch] },
      selectedChannelId: 'ch_ad18',
      messagesByChannel: { ch_ad18: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(CenterEditorialStream),
          createElement(DiffReviewPane),
        ),
      );

      // F03: aggregate scopedDiff.truncated banner + truncated small file badge never claim > 2 MiB
      assert.match(dom.container.textContent ?? '', /变更内容较多，已按总预算截断部分行/);
      assert.equal((dom.container.textContent ?? '').includes('超过 2 MiB'), false);
      const truncatedBlock = dom.container.querySelector(
        '.diff-file-block[data-diff-path="src/small-truncated.ts"]',
      )!;
      assert.ok(truncatedBlock);
      assert.match(truncatedBlock.textContent ?? '', /已截断/);
      assert.equal((truncatedBlock.textContent ?? '').includes('> 2 MiB 已跳过正文'), false);

      // F03: hunk expand/collapse & context toggle
      const authBlock = dom.container.querySelector('.diff-file-block[data-diff-path="src/auth.ts"]')!;
      const contextToggleBtn = Array.from(authBlock.querySelectorAll('.diff-hunk-bar button')).find((b) =>
        b.textContent?.includes('折叠上下文'),
      ) as HTMLButtonElement | undefined;
      assert.ok(contextToggleBtn);
      assert.equal(contextToggleBtn.getAttribute('aria-expanded'), 'true');
      await dom.click(contextToggleBtn);
      assert.equal(contextToggleBtn.getAttribute('aria-expanded'), 'false');

      const hunkToggleBtn = authBlock.querySelector('button.diff-hunk-toggle') as HTMLButtonElement;
      assert.equal(hunkToggleBtn.getAttribute('aria-expanded'), 'true');
      await dom.click(hunkToggleBtn);
      assert.equal(hunkToggleBtn.getAttribute('aria-expanded'), 'false');
      assert.equal(authBlock.querySelector('table.diff-code-table'), null);
      await dom.click(hunkToggleBtn);
      assert.ok(authBlock.querySelector('table.diff-code-table'));

      // AD-18: Failed revert must NOT flip UI to 已Revert
      const fileHeadRevertBtn = Array.from(
        authBlock.querySelectorAll('.diff-file-head button'),
      ).find((b) => b.textContent?.trim() === 'Revert')!;
      await dom.click(fileHeadRevertBtn);
      assert.equal((authBlock.textContent ?? '').includes('已Revert'), false);
      assert.equal(authBlock.classList.contains('is-reverted'), false);
      assert.match(dom.container.querySelector('[role="alert"]')?.textContent ?? '', /Disk write failed/);

      // AD-18: Line comment inserts into both .composer-anchors AND #composer-input textarea without duplicate on send
      const addCommentBtn = authBlock.querySelector('.diff-line-add-btn')!;
      await dom.click(addCommentBtn);
      const commentInput = authBlock.querySelector('#inline-comment-input') as HTMLInputElement;
      await dom.setInputValue(commentInput, 'Guard token expiry');
      await dom.submitForm(commentInput.closest('form')!);

      const composerInput = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      assert.match(composerInput.value, /src\/auth\.ts:L11/);
      assert.match(composerInput.value, /Guard token expiry/);
      assert.match(dom.container.querySelector('.composer-anchors')?.textContent ?? '', /auth\.ts:L11/);

      const sendBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发送',
      )!;
      await dom.click(sendBtn);
      assert.equal(sentMessages.length, 1);
      const matchCount = sentMessages[0]!.match(/Guard token expiry/g)?.length ?? 0;
      assert.equal(matchCount, 1);
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-22, AD-23, AD-30 (G03), AD-31 (R06): isolates per-channel drafts, renders persisted metadata trace/inspected/changed files with clickable focus, folds WorkTrace, warns on 0 planners, and retries failed turn', async () => {
    const chA = makeChannel('ch_a', 'Channel A');
    const chB = makeChannel('ch_b', 'Channel B');
    const postedPrompts: Array<{ channelId: string; content: string }> = [];

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_ad23',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.includes('/messages') && method === 'POST') {
          const m = url.match(/\/api\/channels\/([^/]+)\/messages/);
          const body = JSON.parse(String(init?.body ?? '{}')) as { content: string };
          postedPrompts.push({ channelId: m?.[1] ?? '', content: body.content });
          return makeJsonResponse(201, {
            message: {
              id: 99,
              channelId: m?.[1] ?? '',
              senderType: 'user',
              senderAgentId: null,
              content: body.content,
              metadata: {},
              createdAt: '2026-12-06T00:05:00.000Z',
            } satisfies Message,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const persistedMessages: Message[] = [
      {
        id: 1,
        channelId: 'ch_a',
        senderType: 'user',
        senderAgentId: null,
        content: 'Inspect auth.ts and summarize findings',
        metadata: {},
        createdAt: '2026-12-06T00:00:00.000Z',
      },
      {
        id: 2,
        channelId: 'ch_a',
        senderType: 'agent',
        senderAgentId: 'ag_spec',
        content: 'Completed read-only inspection.',
        metadata: {
          workTraceSteps: [{ kind: 'read', text: 'read_file src/auth.ts' }],
          inspectedFiles: ['src/auth.ts'],
          changedFiles: [],
        },
        createdAt: '2026-12-06T00:01:00.000Z',
      },
      {
        id: 3,
        channelId: 'ch_a',
        senderType: 'system',
        senderAgentId: null,
        content: '运行失败：进程异常退出 (exit 1)',
        metadata: {},
        createdAt: '2026-12-06T00:02:00.000Z',
      },
    ];

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_m4_ux',
      rosterAgents: [specialistAgent], // Zero planner-capable agents -> triggers G03 warning!
      driversModels: sampleDrivers,
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_m4_ux: [chA, chB] },
      selectedChannelId: 'ch_a',
      messagesByChannel: { ch_a: persistedMessages, ch_b: [] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));

      // G03: zero planner warning
      assert.match(dom.container.textContent ?? '', /当前无可用的主策划智能体/);

      // AD-23: persisted trace & WorkTrace aria-expanded toggle button
      const toggleBtn = dom.container.querySelector('button.work-trace-toggle') as HTMLButtonElement;
      assert.ok(toggleBtn);
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
      await dom.click(toggleBtn);
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
      assert.match(dom.container.textContent ?? '', /read_file src\/auth\.ts/);

      // AD-23: clickable .inspected-file-row focuses file in RightWorkbench / DiffReviewPane
      const inspectedBtn = dom.container.querySelector('button.inspected-file-row') as HTMLButtonElement;
      assert.ok(inspectedBtn);
      await dom.click(inspectedBtn);
      assert.equal(useAppStore.getState().focusedDiffFilePath, 'src/auth.ts');
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);

      // AD-31 (R06): retry button on failed turn card re-submits preceding user prompt
      const retryBtn = Array.from(dom.container.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '重试',
      );
      assert.ok(retryBtn);
      await dom.click(retryBtn);
      assert.equal(postedPrompts.length, 1);
      assert.equal(postedPrompts[0]?.content, 'Inspect auth.ts and summarize findings');

      // AD-22: per-channel draft isolation
      const composer = dom.container.querySelector('#composer-input') as HTMLTextAreaElement;
      await dom.setInputValue(composer, 'Channel A draft text');
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_b' });
        await flushMicrotasks();
      });
      assert.equal((dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value, '');
      await dom.setInputValue(
        dom.container.querySelector('#composer-input') as HTMLTextAreaElement,
        'Channel B draft text',
      );
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_a' });
        await flushMicrotasks();
      });
      assert.equal(
        (dom.container.querySelector('#composer-input') as HTMLTextAreaElement).value,
        'Channel A draft text',
      );

      // WorkTrace standalone live -> completed fold button check
      await dom.render(
        createElement(WorkTrace, {
          turnKey: 'live-t1',
          isRunning: true,
          steps: [{ kind: 'search', text: 'grep token', status: 'running' }],
        }),
      );
      const liveToggle = dom.container.querySelector('button.work-trace-toggle') as HTMLButtonElement;
      assert.equal(liveToggle.getAttribute('aria-expanded'), 'true');
      await dom.click(liveToggle);
      assert.equal(liveToggle.getAttribute('aria-expanded'), 'false');
    } finally {
      await dom.cleanup();
    }
  });

  it('AD-30 (F08), AD-31 (A01 & S05): shows 16/15 all-protected GC banner, toggles skill enabled via PATCH, and supports existing planner channel handoff', async () => {
    const patchCalls: Array<{ id: string; body: unknown }> = [];
    const handoffBodies: Array<Record<string, unknown>> = [];

    const skillItem: Skill = {
      id: 'sk_tdd',
      name: 'tdd-workflow',
      description: 'Test-driven workflow',
      skillMdPath: '/skills/tdd/SKILL.md',
      source: 'user',
      originPath: null,
      hasTemplates: false,
      enabled: true,
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };
    const skillRow: SkillMatrixRow = {
      skillId: 'sk_tdd',
      name: 'tdd-workflow',
      description: 'Test-driven workflow',
      sourceSha256: 'abc',
      frontmatterFields: [],
      cells: [],
    };
    const worktreesPayload: WorkspaceWorktreesResponse = {
      workspaceId: 'ws_m4_ux',
      maxSlots: 15,
      activeCount: 16,
      protectedCount: 16,
      reclaimableCount: 0,
      worktreeInclude: [],
      snapshots: [],
    };
    const existingPlanner = makeChannel('ch_existing_plan', 'Existing Plan Channel');
    const sessionItem: NativeSessionSummary = {
      id: 'ns_1',
      source: 'codex',
      nativeSessionId: 'cx_1',
      title: 'Session 1',
      cwd: '/repo/ux',
      projectName: 'ux',
      branch: 'main',
      model: 'gpt-5.3-codex',
      turnCount: 2,
      endReason: 'completed',
      supportsNativeResume: true,
      resumeDisabledReason: null,
      transcriptExcerpt: 'Done',
      filePath: '/tmp/cx.jsonl',
      fileMtimeMs: 1000,
      indexedAt: '2026-12-06T00:00:00.000Z',
      storageKind: 'jsonl_zst',
      resumeCommandHint: null,
      hasEncryptedReasoning: false,
      compactionFilteredCount: 0,
      hasBranching: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_ad31',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        if (url.endsWith('/api/workspaces/ws_m4_ux/worktrees')) {
          return makeJsonResponse(200, worktreesPayload);
        }
        if (url.endsWith('/api/skills/sk_tdd') && method === 'PATCH') {
          const body = JSON.parse(String(init?.body ?? '{}')) as { enabled?: boolean };
          patchCalls.push({ id: 'sk_tdd', body });
          return makeJsonResponse(200, { skill: { ...skillItem, enabled: body.enabled ?? false } });
        }
        if (url.includes('/briefing')) {
          return makeJsonResponse(200, {
            briefing: {
              sourceSessionId: 'ns_1',
              source: 'codex',
              title: 'Session 1',
              goalSummary: 'Goal',
              modifiedFiles: [],
              inspectedFiles: [],
              keyConclusions: [],
              stopReason: 'completed',
              stopReasonDetail: null,
              gitStatusHint: null,
              byteLength: 100,
              markdown: '# Briefing\nContent',
              generatedAt: '2026-12-06T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/handoff') && method === 'POST') {
          const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          handoffBodies.push(body);
          return makeJsonResponse(200, {
            channel: existingPlanner,
            message: {
              id: 1,
              channelId: existingPlanner.id,
              senderType: 'user',
              senderAgentId: null,
              content: 'Briefing',
              metadata: {},
              createdAt: '2026-12-06T00:00:00.000Z',
            },
            briefing: {
              sourceSessionId: 'ns_1',
              source: 'codex',
              title: 'Session 1',
              goalSummary: 'Goal',
              modifiedFiles: [],
              inspectedFiles: [],
              keyConclusions: [],
              stopReason: 'completed',
              stopReasonDetail: null,
              gitStatusHint: null,
              byteLength: 100,
              markdown: '# Briefing\nContent',
              generatedAt: '2026-12-06T00:00:00.000Z',
            },
            runTriggered: true,
          });
        }
        if (url.endsWith('/api/workspaces/ws_m4_ux/channels')) {
          return makeJsonResponse(200, { channels: [existingPlanner] });
        }
        if (url.endsWith(`/api/channels/${existingPlanner.id}`)) {
          return makeJsonResponse(200, {
            channel: existingPlanner,
            members: [],
            sessions: [],
          });
        }
        if (url.includes(`/api/channels/${existingPlanner.id}/messages`)) {
          return makeJsonResponse(200, { messages: [] });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_m4_ux',
      rosterAgents: [plannerAgent],
      skills: [skillItem],
      worktreeGcOpen: true,
      worktreesByWorkspace: { ws_m4_ux: worktreesPayload },
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_m4_ux: [existingPlanner] },
    });

    const dom = await createDomCtx();
    try {
      // 1. WorktreeGcDialog F08 16/15 all-protected banner
      await dom.render(createElement(WorktreeGcDialog));
      assert.match(dom.container.textContent ?? '', /16 \/ 15/);
      assert.match(dom.container.textContent ?? '', /全部槽位受保护 · 无可回收工作树/);

      // 2. SkillsMatrixTab A01 enabled switch
      const emptySync: readonly AssetSyncSettings[] = [];
      const emptyDetails: Readonly<Record<string, SkillDetail>> = {};
      await dom.render(
        createElement(SkillsMatrixTab, {
          rows: [skillRow],
          skills: [skillItem],
          skillDetails: emptyDetails,
          scannedSkills: [],
          toolSyncSettings: emptySync,
          guardrails: [],
          loading: false,
          syncing: false,
          mutating: false,
          onSyncSkills: async () => {},
          onToggleAutoReceive: async () => {},
          onAbsorbSkill: async () => {},
          onInspectSkill: async () => {},
          onCreateSkill: async () => {},
          onDeleteSkill: async () => {},
          onScanLocalSkills: async () => {},
          onImportSkill: async () => {},
        }),
      );
      const toggleSwitch = dom.container.querySelector(
        'input[type="checkbox"][role="switch"]',
      ) as HTMLInputElement | null;
      assert.ok(toggleSwitch);
      assert.equal(toggleSwitch.checked, true);
      await dom.click(toggleSwitch);
      assert.equal(patchCalls.length, 1);
      assert.deepEqual(patchCalls[0], { id: 'sk_tdd', body: { enabled: false } });

      // 3. BriefingHandoffDialog S05 existing planner channel handoff
      await dom.render(
        createElement(BriefingHandoffDialog, {
          open: true,
          onClose: () => {},
          session: sessionItem,
          initialTargetWorkspaceId: 'ws_m4_ux',
          initialIsolationMode: 'worktree',
        }),
      );
      const existingRadio = dom.container.querySelector(
        'input[name="handoff-target-mode"][value="existing_channel"]',
      ) as HTMLInputElement | null;
      assert.ok(existingRadio);
      await dom.click(existingRadio);

      const channelSelect = dom.container.querySelector(
        '#handoff-target-channel',
      ) as HTMLSelectElement | null;
      assert.ok(channelSelect);
      assert.equal(channelSelect.value, existingPlanner.id);

      const form = dom.container.querySelector('#briefing-handoff-form') as HTMLFormElement;
      await dom.submitForm(form);
      assert.equal(handoffBodies.length, 1);
      assert.equal(handoffBodies[0]?.['targetChannelId'], existingPlanner.id);
    } finally {
      await dom.cleanup();
    }
  });

  it('enforces zero "沙箱" wording and zero <13px inline fontSize across modified TSX files', () => {
    const files = [
      resolve(clientDir, 'App.tsx'),
      resolve(clientDir, 'components/diff/DiffFileBlock.tsx'),
      resolve(clientDir, 'components/diff/DiffReviewPane.tsx'),
      resolve(clientDir, 'components/diff/WorktreeGcDialog.tsx'),
      resolve(clientDir, 'components/stream/WorkTrace.tsx'),
      resolve(clientDir, 'components/stream/CenterEditorialStream.tsx'),
      resolve(clientDir, 'components/stream/UnifiedComposer.tsx'),
      resolve(clientDir, 'components/sessions/BriefingHandoffDialog.tsx'),
      resolve(clientDir, 'components/settings/SkillsMatrixTab.tsx'),
    ];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      assert.equal(text.includes('沙箱'), false, `${f} must not contain "沙箱"`);
      for (const m of text.matchAll(/fontSize:\s*['"](\d+(?:\.\d+)?)px['"]/g)) {
        assert.ok(Number(m[1]) >= 13, `${f} has inline fontSize < 13px`);
      }
    }
  });
});
