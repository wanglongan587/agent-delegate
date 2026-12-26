import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Channel, Message, RosterAgent, Workspace } from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, StrictMode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CenterEditorialStream } from './client/components/stream/CenterEditorialStream.js';
import { TurnThinkingHeader } from './client/components/stream/TurnThinkingHeader.js';
import { TurnToolGroup } from './client/components/stream/TurnToolGroup.js';
import {
  codexMarkdownUrlTransform,
  MarkdownView,
  stabilizeStreamingMarkdown,
} from './client/shared/ui/MarkdownView.js';
import { FileWorkbenchViewer } from './client/components/workbench/FileWorkbenchViewer.js';
import { ApiClient } from './client/shared/api/api-client.js';
import { parseFileTarget } from './client/shared/lib/path-linkifier.js';
import { getVocab } from './client/shared/lib/vocab.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';
import { useSystemLogStore } from './client/stores/system-log-store.js';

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
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly OPEN = 1;
  readyState = 1;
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
  click(el: Element): Promise<void>;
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
    window: win,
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
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc !== undefined) {
          Object.defineProperty(globalThis, key, desc);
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
  useWorkbenchStore.getState().reset();
}

const sampleWs: Workspace = {
  id: 'ws_codex',
  name: 'CodexRepo',
  kind: 'git',
  repoPath: 'D:/repo/codex',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: ['AGENTS.md'],
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
};

const samplePlannerCh: Channel = {
  id: 'ch_planner',
  workspaceId: 'ws_codex',
  type: 'planner',
  title: '1v1 Planner',
  pinned: false,
  isolationMode: 'local',
  defaultRoleId: 'ag_codex',
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_codex',
  activePlanId: null,
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
};

const sampleAgent: RosterAgent = {
  id: 'ag_codex',
  displayName: 'Codex Agent',
  avatar: null,
  monogram: 'CX',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Coding',
  adapterId: 'codex',
  model: 'gpt-5.3-codex',
  reasoningEffort: 'medium',
  personaPrompt: 'Be concise.',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: null,
  isBuiltinPreset: true,
  enabled: true,
  createdAt: '2026-12-09T00:00:00.000Z',
  updatedAt: '2026-12-09T00:00:00.000Z',
};

afterEach(() => {
  resetAllStores();
});

describe('Phase 7 Codex MarkdownView Security, 5-branch Links & Streaming Stabilizer (§5.2(4))', () => {
  it('blocks pre-encoded dangerous URLs dual-path and renders unknown schemes as <span>', () => {
    assert.equal(codexMarkdownUrlTransform('javascript:alert(1)#L10'), '');
    assert.equal(codexMarkdownUrlTransform('java%09script:alert(1)'), '');
    assert.equal(codexMarkdownUrlTransform('data:text/html,<script>:1'), '');
    assert.equal(codexMarkdownUrlTransform('vbscript:msgbox(1)'), '');
    assert.equal(codexMarkdownUrlTransform('//evil.com/a.ts'), '');
    assert.equal(codexMarkdownUrlTransform('/%5Cevil.com'), '');
    assert.equal(codexMarkdownUrlTransform('%5C%5Cevil.com'), '');
    assert.equal(codexMarkdownUrlTransform('ftp://files.example.com/a'), '');

    const md = [
      '[js](javascript:alert(1)#L10)',
      '[tab](java%09script:alert(1))',
      '[data](data:text/html,<script>:1)',
      '[vbs](vbscript:msgbox(1))',
      '[proto](//evil.com/a.ts)',
      '[bs1](/\\evil.com)',
      '[bs2](\\\\evil.com)',
      '[ftp](ftp://example.com/x)',
    ].join(' ');

    const html = renderToStaticMarkup(createElement(MarkdownView, { content: md }));
    assert.doesNotMatch(html, /<a\b/);
    assert.doesNotMatch(html, /javascript:/i);
    assert.doesNotMatch(html, /vbscript:/i);
    assert.doesNotMatch(html, /evil\.com/i);
    assert.match(html, /<span>js<\/span>/);
    assert.match(html, /<span>bs1<\/span>/);
    assert.match(html, /<span>bs2<\/span>/);
    assert.match(html, /<span>ftp<\/span>/);
  });

  it('handles %20 vs %2520 without double-decoding, Unicode paths, #anchor scrollIntoView, and StrictMode idempotent heading IDs', async () => {
    const clicked: string[] = [];
    const scrolledIds: string[] = [];
    const dom = await createDomCtx();
    const origScroll = dom.window.Element.prototype.scrollIntoView;
    dom.window.Element.prototype.scrollIntoView = function (this: Element): void {
      scrolledIds.push(this.id);
    };

    try {
      const md = [
        '# Some Heading',
        '',
        '## Some Heading',
        '',
        '## Some Heading',
        '',
        '[跳转](#some-heading)',
        '[空格文件](docs/my%20file.md#L3)',
        '[字面百分号](docs/my%2520file.md)',
        '[中文方案](docs/设计方案.md#L12)',
        '[Win文件](file:///D:/a.ts#L10)',
        '[括号文件](D:/repo/oauth(1).html#L426)',
        '[行列](packages/web/src/App.tsx:46)',
        '',
        '`/saaslogin/oauth2/v1/token` `application/json` `invalid_client` `idaas.token_url` `AGENTS.md` `docs/设计方案.md#L12`',
        '',
        '```ts',
        'const x = 1;',
        '```',
      ].join('\n');

      // Render inside StrictMode to prove per-render usedSlugs has zero drift
      await dom.render(
        createElement(
          StrictMode,
          null,
          createElement(MarkdownView, {
            content: md,
            knownFiles: new Set(['AGENTS.md', 'agents.md']),
            onOpenFilePath: (p) => clicked.push(p),
          }),
        ),
      );

      assert.ok(dom.container.querySelector('h1#some-heading'));
      const h2s = [...dom.container.querySelectorAll('h2')];
      assert.equal(h2s[0]?.id, 'some-heading-1');
      assert.equal(h2s[1]?.id, 'some-heading-2');

      const anchorLink = dom.container.querySelector('a.md-anchor-link');
      assert.ok(anchorLink);
      await dom.click(anchorLink);
      assert.deepEqual(scrolledIds, ['some-heading']);

      const localLinks = [...dom.container.querySelectorAll('a.md-local-file-link')];
      assert.equal(localLinks.length, 6);
      assert.ok(localLinks[0]?.querySelector('.codex-file-glyph'));
      assert.match(localLinks[0]?.textContent ?? '', /\(line 3\)/);

      for (const link of localLinks) {
        await dom.click(link);
      }

      assert.deepEqual(clicked, [
        'docs/my file.md#L3',
        'docs/my%20file.md',
        'docs/设计方案.md#L12',
        'file:///D:/a.ts#L10',
        'D:/repo/oauth(1).html#L426',
        'packages/web/src/App.tsx:46',
      ]);

      const parsedSpace = parseFileTarget(clicked[0]!);
      assert.equal(parsedSpace.path, 'docs/my file.md');
      assert.equal(parsedSpace.lineStart, 3);

      const chips = [...dom.container.querySelectorAll('button.md-file-chip')].map(
        (c) => c.textContent,
      );
      assert.deepEqual(chips, ['AGENTS.md', 'docs/设计方案.md#L12']);

      const codeTexts = [...dom.container.querySelectorAll('code')].map((c) => c.textContent);
      for (const nonFile of [
        '/saaslogin/oauth2/v1/token',
        'application/json',
        'invalid_client',
        'idaas.token_url',
      ]) {
        assert.ok(codeTexts.includes(nonFile));
      }

      assert.ok(dom.container.querySelector('.md-code-card .md-code-card-header'));
      assert.ok(dom.container.querySelector('.md-code-card .md-code-card-copy'));
      assert.ok(dom.container.querySelector('.md-code-card .tok-kw'));
    } finally {
      dom.window.Element.prototype.scrollIntoView = origScroll;
      await dom.cleanup();
    }
  });

  it('stabilizeStreamingMarkdown closes unclosed fences, backticks, bold, and trailing partial links', () => {
    assert.equal(
      stabilizeStreamingMarkdown('```ts\nconst a = 1', true),
      '```ts\nconst a = 1\n```',
    );
    assert.equal(stabilizeStreamingMarkdown('Check `code', true), 'Check `code`');
    assert.equal(stabilizeStreamingMarkdown('Check **bold', true), 'Check **bold**');
    assert.equal(
      stabilizeStreamingMarkdown('See [Design Doc](docs/SPEC.md#L1', true),
      'See Design Doc',
    );
    assert.equal(
      stabilizeStreamingMarkdown('See [Design Doc](docs/SPEC.md#L1', false),
      'See [Design Doc](docs/SPEC.md#L1',
    );
  });
});

describe('Phase 7 Stream State Machine UI, Steer Split, Shell Eviction & Tauri Error Normalization (§5.2(3))', () => {
  it('retains completed_pending_persist in DOM as settling without pulse, renders not_persisted warning banner, and splits on steer', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p7',
      fetchImpl: async () => makeJsonResponse(200, {}),
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_codex',
      rosterAgents: [sampleAgent],
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_codex: [samplePlannerCh] },
      selectedChannelId: 'ch_planner',
      messagesByChannel: {
        ch_planner: [
          {
            id: 10,
            channelId: 'ch_planner',
            senderType: 'user',
            senderAgentId: null,
            content: 'Initial prompt',
            metadata: {},
            createdAt: '2026-12-09T00:00:00.000Z',
          },
          {
            id: 11,
            channelId: 'ch_planner',
            senderType: 'user',
            senderAgentId: null,
            content: 'Mid-turn steer instruction',
            metadata: { steered: true },
            createdAt: '2026-12-09T00:00:02.000Z',
          },
        ],
      },
      liveStreamsByRunId: {
        run_settling: {
          runId: 'run_settling',
          sessionId: 'sess_1',
          adapterId: 'codex',
          channelId: 'ch_planner',
          workspaceId: 'ws_codex',
          status: 'completed_pending_persist',
          text: 'Before steer output.After steer continuation.',
          thinking: 'Thinking note',
          toolCalls: [
            {
              toolCallId: 'tc_1',
              toolName: 'bash',
              category: 'bash',
              input: { command: 'echo ok' },
              outputDelta: 'ok',
              isError: false,
              status: 'finished',
            },
          ],
          markers: [
            { kind: 'tool', atTextOffset: 20, toolCallId: 'tc_1' },
            { kind: 'steer', atTextOffset: 20, messageId: 11 },
          ],
          inspectedFiles: [],
          usage: null,
          errorMessage: null,
          failureReason: null,
          startedAt: '2026-12-09T00:00:01.000Z',
          finishedAt: '2026-12-09T00:00:04.000Z',
        },
      },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));

      // 1v1 planner hides .turn-header
      assert.equal(dom.container.querySelector('.turn-header'), null);
      // .inspected-files-bar is permanently removed
      assert.equal(dom.container.querySelector('.inspected-files-bar'), null);

      const settlingArticle = dom.container.querySelector('[data-stream-phase="settling"]');
      assert.ok(settlingArticle);
      assert.match(settlingArticle.textContent ?? '', /正在保存/);
      assert.ok(settlingArticle.querySelector('.status-dot--idle'));
      assert.equal(settlingArticle.querySelector('.status-dot--pulse'), null);

      // Composer is NOT locked as running while settling (shows 发送 instead of 停止)
      const sendBtn = [...dom.container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === '发送',
      );
      assert.ok(sendBtn);

      // Steer split order: Before steer -> Mid-turn steer instruction -> After steer continuation
      const streamText = dom.container.querySelector('#center-stream')?.textContent ?? '';
      const idxBefore = streamText.indexOf('Before steer output.');
      const idxSteer = streamText.indexOf('Mid-turn steer instruction');
      const idxAfter = streamText.indexOf('After steer continuation.');
      assert.ok(idxBefore >= 0 && idxSteer > idxBefore && idxAfter > idxSteer);

      // Tool group is collapsed during completed_pending_persist
      const tg = dom.container.querySelector('button.turn-tool-group-toggle');
      assert.ok(tg);
      assert.equal(tg.getAttribute('aria-expanded'), 'false');

      // Transition to not_persisted failed while keeping streamed text -> .stream-settle-warning above .turn-body
      await act(async () => {
        useChatStore.setState({
          liveStreamsByRunId: {
            run_settling: {
              ...useChatStore.getState().liveStreamsByRunId['run_settling']!,
              status: 'failed',
              failureReason: 'not_persisted',
              errorMessage: '本轮响应未能完成落库，已保留当前输出供复制或重试。',
            },
          },
        });
        await flushMicrotasks();
      });

      const failedArticle = dom.container.querySelector('[data-stream-phase="failed"]');
      assert.ok(failedArticle);
      const alertBanner = failedArticle.querySelector('.stream-settle-warning[role="alert"]');
      assert.ok(alertBanner);
      assert.match(alertBanner.textContent ?? '', /本轮响应未能完成落库/);
      assert.match(failedArticle.textContent ?? '', /Before steer output\./);
    } finally {
      await dom.cleanup();
    }
  });

  it('hides synthetic content for toolOnlyTurn, keeps .turn-header--group in group channels, and populates timeline targetPaths in knownFiles', async () => {
    const groupCh: Channel = {
      id: 'ch_grp_tl',
      workspaceId: 'ws_codex',
      type: 'group',
      title: 'Group Timeline',
      pinned: false,
      isolationMode: 'local',
      defaultResponderMode: 'auto',
      defaultResponderMemberId: null,
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      createdAt: '2026-12-09T00:00:00.000Z',
      updatedAt: '2026-12-09T00:00:00.000Z',
    };
    const toolOnlyMsg: Message = {
      id: 21,
      channelId: 'ch_grp_tl',
      senderType: 'agent',
      senderAgentId: 'ag_codex',
      content: '已完成 1 项工具操作。',
      metadata: {
        toolOnlyTurn: true,
        adapterId: 'codex',
        durationMs: 1500,
        timeline: [
          {
            kind: 'tool_call',
            toolCallId: 'tc_r1',
            toolName: 'read_file',
            category: 'read',
            summary: 'README.md',
            targetPaths: ['README.md'],
            isError: false,
          },
        ],
      },
      createdAt: '2026-12-09T00:00:05.000Z',
    };

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_codex',
      rosterAgents: [sampleAgent],
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_codex: [groupCh] },
      selectedChannelId: 'ch_grp_tl',
      messagesByChannel: { ch_grp_tl: [toolOnlyMsg] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      const grpHeader = dom.container.querySelector('.turn-header.turn-header--group');
      assert.ok(grpHeader);
      assert.match(grpHeader.textContent ?? '', /Codex Agent/);
      const bodyText = dom.container.querySelector('#center-stream')?.textContent ?? '';
      assert.equal(bodyText.includes('已完成 1 项工具操作。'), false);
      assert.match(bodyText, /用时 1s/);
      assert.match(bodyText, /已读取 1 个文件/);
    } finally {
      await dom.cleanup();
    }
  });

  it('Shell card handles 410 OUTPUT_EVICTED fallback cleanly and TurnThinkingHeader formats durations', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p7',
      fetchImpl: async (url) => {
        if (url.includes('/tool-calls/tc_bash/output')) {
          return makeJsonResponse(410, {
            code: 'OUTPUT_EVICTED',
            message: 'Output evicted',
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(TurnThinkingHeader, {
            turnKey: 'th-10m',
            isRunning: false,
            hasToolCalls: true,
            durationMs: 600_000,
          }),
          createElement(TurnToolGroup, {
            turnKey: 'tg-evict',
            isRunning: false,
            runId: 'run_evict',
            messageId: 99,
            items: [
              {
                toolCallId: 'tc_bash',
                toolName: 'bash',
                category: 'bash',
                summary: 'pnpm test',
                command: 'pnpm test',
                outputPreview: 'inline summary...',
                outputTruncated: true,
                inputTruncated: true,
                isError: false,
                status: 'finished',
              },
            ],
          }),
        ),
      );

      assert.match(dom.container.textContent ?? '', /用时 10m/);

      const groupToggle = dom.container.querySelector('button.turn-tool-group-toggle')!;
      await dom.click(groupToggle);
      // Successful single Bash row starts collapsed; click it to inspect full .codex-shell-card
      const bashRow = dom.container.querySelector('.turn-tool-row--interactive')!;
      await dom.click(bashRow);

      assert.match(dom.container.textContent ?? '', /参数过长已省略/);
      assert.match(dom.container.textContent ?? '', /\$ pnpm test/);
      assert.match(dom.container.textContent ?? '', /完成/);

      const loadFullBtn = [...dom.container.querySelectorAll('button')].find((b) =>
        b.textContent?.includes('查看完整输出'),
      );
      assert.ok(loadFullBtn);
      await dom.click(loadFullBtn);

      assert.match(
        dom.container.textContent ?? '',
        /历史详细日志已过期清理，当前展示内联摘要/,
      );
    } finally {
      await dom.cleanup();
    }
  });

  it('FileWorkbenchViewer shows degraded banner, passes subtaskId/runId, hides agy line-jump, and handles string TARGET_NOT_FOUND rejection', async () => {
    const requestedUrls: string[] = [];
    const notifications: Array<{ level: string; title: string; message: string }> = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_p7',
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.includes('/files/content')) {
          return makeJsonResponse(200, {
            kind: 'file',
            exists: true,
            isDeleted: false,
            isExternal: false,
            relativePath: 'src/demo.ts',
            displayPath: 'src/demo.ts',
            resolvedPath: 'D:/repo/codex/src/demo.ts',
            content: 'const a = 1;\nconst b = 2;',
            encoding: 'utf8',
            isBinary: false,
            mimeType: 'text/plain',
            sizeBytes: 25,
            truncated: false,
            diskSha256: 'sha_1',
            gitStatus: null,
            sourceRoot: 'workspace_repo',
            degraded: true,
            totalLines: 2,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    const dom = await createDomCtx();
    // Simulate Tauri desktop IPC rejecting with a raw string 'TARGET_NOT_FOUND: missing'
    (dom.window as unknown as Record<string, unknown>)['__TAURI_INTERNALS__'] = {
      invoke: async (cmd: string) => {
        if (cmd === 'open_external_editor') {
          throw 'TARGET_NOT_FOUND: D:/repo/codex/src/demo.ts';
        }
        return null;
      },
    };

    try {
      await dom.render(
        createElement(FileWorkbenchViewer, {
          workspace: sampleWs,
          channelId: 'ch_planner',
          vocab: getVocab(sampleWs),
          activeTab: {
            id: 'file:src/demo.ts',
            kind: 'file',
            path: 'src/demo.ts',
            displayPath: 'src/demo.ts',
            pinned: true,
            mode: 'source',
            isExternal: false,
            lineStart: 2,
            subtaskId: 'st_1',
            runId: 'run_1',
          },
          forceEmptyQuickOpen: false,
          recentFiles: [],
          knownFiles: new Set<string>(),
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
          onNotify: (level, title, message) => {
            notifications.push({ level, title, message });
          },
        }),
      );

      assert.ok(
        requestedUrls.some(
          (u) => u.includes('subtaskId=st_1') && u.includes('runId=run_1'),
        ),
      );
      assert.match(
        dom.container.textContent ?? '',
        /原隔离工作树已清理，当前展示主工作区文件/,
      );

      // Open external menu, verify agy omits line-jump subtitle while cursor shows 跳转 L2
      const openBtn = [...dom.container.querySelectorAll('button')].find(
        (b) => b.textContent?.trim() === '打开',
      );
      assert.ok(openBtn);
      await dom.click(openBtn);

      const menuItems = [...globalThis.document.querySelectorAll('[role="menuitem"]')];
      const agyItem = menuItems.find((m) => m.textContent?.includes('Antigravity'));
      const cursorItem = menuItems.find((m) => m.textContent?.includes('Cursor IDE'));
      assert.ok(agyItem);
      assert.ok(cursorItem);
      assert.equal(agyItem.textContent?.includes('跳转 L2'), false);
      assert.equal(cursorItem.textContent?.includes('跳转 L2'), true);

      // Click agy -> Tauri rejects with string 'TARGET_NOT_FOUND: ...' -> handled cleanly
      await dom.click(agyItem);
      assert.ok(notifications.some((n) => n.title === '目标文件不存在'));
    } finally {
      await dom.cleanup();
    }
  });

  it('enforces all 6 Red Lines across Stage C TSX files', () => {
    const stageCFiles = [
      'shared/ui/MarkdownView.tsx',
      'components/stream/TurnThinkingHeader.tsx',
      'components/stream/TurnToolGroup.tsx',
      'components/stream/CenterEditorialStream.tsx',
      'components/stream/UnifiedComposer.tsx',
      'components/workbench/FileWorkbenchViewer.tsx',
      'components/layout/RightWorkbench.tsx',
      'App.tsx',
    ];
    for (const rel of stageCFiles) {
      const text = readFileSync(resolve(clientDir, rel), 'utf8');
      assert.equal(text.includes('沙箱'), false, `${rel} must not contain "沙箱"`);
      assert.equal(text.includes('font-smoothing'), false, `${rel} must not contain font-smoothing`);
      assert.equal(
        /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u.test(text),
        false,
        `${rel} must not contain Emoji characters`,
      );
      for (const m of text.matchAll(/fontSize:\s*['"]?(\d+(?:\.\d+)?)px/g)) {
        assert.ok(Number(m[1]) >= 13, `${rel} has inline fontSize < 13px`);
      }
    }
  });
});

describe('M0 internal-text routing wiring (review N2: thinking suppression component-level)', () => {
  it('routes internal thinking out of the turn header into the system log store', async () => {
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m0',
      fetchImpl: async () => makeJsonResponse(200, {}),
    });
    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_codex',
      rosterAgents: [sampleAgent],
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_codex: [samplePlannerCh] },
      selectedChannelId: 'ch_planner',
      messagesByChannel: {
        ch_planner: [
          {
            id: 20,
            channelId: 'ch_planner',
            senderType: 'user',
            senderAgentId: null,
            content: '请规划',
            metadata: {},
            createdAt: '2026-12-09T00:00:00.000Z',
          },
          {
            id: 21,
            channelId: 'ch_planner',
            senderType: 'agent',
            senderAgentId: sampleAgent.id,
            content: '已完成本轮规划。',
            metadata: { thinking: 'Planner MCP phase complete (propose_plan:ok).' },
            createdAt: '2026-12-09T00:00:02.000Z',
          },
        ],
      },
      liveStreamsByRunId: {},
    });
    useSystemLogStore.getState().reset();

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(CenterEditorialStream));
      const text = dom.container.textContent ?? '';
      assert.ok(text.includes('已完成本轮规划。'), 'visible body stays');
      assert.equal(text.includes('Planner MCP phase complete'), false, 'thinking receipt not on screen');
      // 展开思考折叠头后仍不得出现原文
      const header = dom.container.querySelector('button.turn-thinking-header');
      if (header) {
        await dom.click(header);
        assert.equal(
          (dom.container.textContent ?? '').includes('Planner MCP phase complete'),
          false,
          'expanded thinking must not leak receipt',
        );
      }
      const entries = useSystemLogStore.getState().entriesByChannel['ch_planner'] ?? [];
      assert.ok(
        entries.some((e) => e.id === 'thinking:msg:21' && e.kind === 'mcp_receipt'),
        'thinking receipt lands in system log store',
      );
    } finally {
      await dom.cleanup();
      useSystemLogStore.getState().reset();
    }
  });
});
