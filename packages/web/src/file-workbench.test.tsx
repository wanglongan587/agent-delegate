import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  DiffFileEntry,
  FileContentResponse,
  FileSearchResponse,
  FileTreeResponse,
  Message,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/shared';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { MarkdownView } from './client/components/ui/MarkdownView.js';
import { ApiClient, clearBlobObjectUrlCache } from './client/lib/api-client.js';
import {
  foldPathToWorkspaceRelative,
  isClickableBacktickPath,
  parseFileTarget,
  resolveRelativeFilePath,
} from './client/lib/path-linkifier.js';
import { tokenizeCodeLine } from './client/lib/syntax-highlight.js';
import {
  makeScopedDiffKey,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  dblclick(el: Element): Promise<void>;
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
    requestAnimationFrame: (cb: (t: number) => void) => globalThis.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(id),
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
    async dblclick(el) {
      await act(async () => {
        el.dispatchEvent(new globalThis.MouseEvent('dblclick', { bubbles: true, cancelable: true }));
        await flushMicrotasks();
      });
    },
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flushMicrotasks();
      });
      await win.happyDOM.close();
      for (const key of keys) {
        const desc = prev.get(key);
        if (desc === undefined) {
          delete (globalThis as Record<string, unknown>)[key];
        } else {
          Object.defineProperty(globalThis, key, desc);
        }
      }
    },
  };
}

afterEach(() => {
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();
  clearBlobObjectUrlCache();
});

describe('File Workbench utilities (path-linkifier & syntax-highlight)', () => {
  it('parses file targets, folds workspace-local absolute paths, and resolves relative paths', () => {
    assert.deepEqual(parseFileTarget('file:///D:/project/app/src/main.ts#L12-L20'), {
      path: 'D:/project/app/src/main.ts',
      lineStart: 12,
      lineEnd: 20,
    });
    assert.deepEqual(parseFileTarget('src/app.ts:42:7'), {
      path: 'src/app.ts',
      lineStart: 42,
      column: 7,
    });
    assert.equal(
      foldPathToWorkspaceRelative('d:\\project\\circus\\AGENTS.md', 'D:/project/circus'),
      'AGENTS.md',
    );
    assert.equal(
      foldPathToWorkspaceRelative('C:/other/spec.md', 'D:/project/circus'),
      'C:/other/spec.md',
    );
    assert.equal(
      resolveRelativeFilePath('docs/design/README.md', '../img/arch.png'),
      'docs/img/arch.png',
    );
  });

  it('distinguishes real file paths from URLs, MIME types, and npm scoped packages', () => {
    const known = new Set(['AGENTS.md', 'agents.md', 'package.json']);
    assert.equal(isClickableBacktickPath('docs/design/SPEC.md', known), true);
    assert.equal(isClickableBacktickPath('src/app.ts:15', known), true);
    assert.equal(isClickableBacktickPath('AGENTS.md', known), true);
    assert.equal(isClickableBacktickPath('AGENTS.md:8', known), true);
    assert.equal(isClickableBacktickPath('https://example.com/foo.ts', known), false);
    assert.equal(isClickableBacktickPath('application/json', known), false);
    assert.equal(isClickableBacktickPath('text/plain', known), false);
    assert.equal(isClickableBacktickPath('image/png', known), false);
    assert.equal(isClickableBacktickPath('@agent-delegate/web', known), false);
    assert.equal(isClickableBacktickPath('random-token', known), false);
  });

  it('tokenizes TypeScript lines and gracefully degrades ultra-long lines', () => {
    const tokens = tokenizeCodeLine('export const count = 42; // ok', 'index.ts');
    assert.ok(tokens.some((t) => t.kind === 'kw' && t.text === 'export'));
    assert.ok(tokens.some((t) => t.kind === 'num' && t.text === '42'));
    assert.ok(tokens.some((t) => t.kind === 'cmt' && t.text.includes('// ok')));

    const huge = 'a'.repeat(1200);
    const degraded = tokenizeCodeLine(huge, 'index.ts');
    assert.deepEqual(degraded, [{ kind: 'plain', text: huge }]);
  });
});

describe('Workbench store state machine (Preview vs Pinned, secondary click, worktree merge)', () => {
  it('enforces click-source tab lifecycle, secondary-click transitions, and last-tab collapse', () => {
    const wb = useWorkbenchStore.getState();

    // 1. Tree single-click opens PreviewTab; second tree single-click reuses same slot
    const t1 = wb.openFileTab({
      channelId: 'ch_1',
      path: 'docs/a.md',
      intent: 'content',
      source: 'tree',
    });
    assert.equal(useWorkbenchStore.getState().getChannelState('ch_1').tabs.length, 1);
    assert.equal(useWorkbenchStore.getState().getChannelState('ch_1').tabs[0]?.pinned, false);

    const t2 = wb.openFileTab({
      channelId: 'ch_1',
      path: 'docs/b.md',
      intent: 'content',
      source: 'tree',
    });
    assert.notEqual(t1, t2);
    assert.equal(useWorkbenchStore.getState().getChannelState('ch_1').tabs.length, 1);
    assert.equal(useWorkbenchStore.getState().getChannelState('ch_1').activeTabId, t2);

    // 2. Chat click opens PinnedTab without replacing other tabs
    const t3 = wb.openFileTab({
      channelId: 'ch_1',
      path: 'docs/delivery.md',
      intent: 'content',
      source: 'chat',
    });
    assert.equal(useWorkbenchStore.getState().getChannelState('ch_1').tabs.length, 2);
    const deliveryTab = useWorkbenchStore
      .getState()
      .getChannelState('ch_1')
      .tabs.find((t) => t.id === t3);
    assert.ok(deliveryTab && deliveryTab.kind === 'file');
    assert.equal(deliveryTab.pinned, true);
    assert.equal(deliveryTab.mode, 'rendered');

    // 3. Cross-intent secondary click transitions (Section 3.3)
    // rendered -> diff
    wb.openFileTab({
      channelId: 'ch_1',
      path: 'docs/delivery.md',
      intent: 'diff',
      source: 'chat',
    });
    let cur = useWorkbenchStore
      .getState()
      .getChannelState('ch_1')
      .tabs.find((t) => t.id === t3);
    assert.ok(cur && cur.kind === 'file');
    assert.equal(cur.mode, 'diff');

    // diff -> rendered on anchorless content click
    wb.openFileTab({
      channelId: 'ch_1',
      path: 'docs/delivery.md',
      intent: 'content',
      source: 'chat',
    });
    cur = useWorkbenchStore
      .getState()
      .getChannelState('ch_1')
      .tabs.find((t) => t.id === t3);
    assert.ok(cur && cur.kind === 'file');
    assert.equal(cur.mode, 'rendered');

    // rendered -> source with lineAnchor
    wb.openFileTab({
      channelId: 'ch_1',
      path: 'docs/delivery.md:25',
      intent: 'content',
      source: 'chat',
    });
    cur = useWorkbenchStore
      .getState()
      .getChannelState('ch_1')
      .tabs.find((t) => t.id === t3);
    assert.ok(cur && cur.kind === 'file');
    assert.equal(cur.mode, 'source');
    assert.equal(cur.lineStart, 25);

    // manual source preserved on repeated anchorless content click
    wb.openFileTab({
      channelId: 'ch_1',
      path: 'docs/delivery.md',
      intent: 'content',
      source: 'chat',
    });
    cur = useWorkbenchStore
      .getState()
      .getChannelState('ch_1')
      .tabs.find((t) => t.id === t3);
    assert.ok(cur && cur.kind === 'file');
    assert.equal(cur.mode, 'source');

    // 4. Worktree merge transitions diff tab smoothly to content with notice
    wb.setTabMode('ch_1', t3, 'diff');
    wb.migrateTabsAfterWorktreeMerge('ch_1');
    cur = useWorkbenchStore
      .getState()
      .getChannelState('ch_1')
      .tabs.find((t) => t.id === t3);
    assert.ok(cur && cur.kind === 'file');
    assert.equal(cur.mode, 'rendered');
    assert.match(cur.notice ?? '', /合入主分支/);

    // 5. Closing last tab collapses entire RightWorkbench
    wb.closeTab('ch_1', t2);
    assert.equal(useAppStore.getState().diffPaneCollapsed, false);
    wb.closeTab('ch_1', t3);
    assert.equal(useAppStore.getState().diffPaneCollapsed, true);
    assert.equal(useWorkbenchStore.getState().getChannelState('ch_1').open, false);
  });
});

describe('MarkdownView GFM rendering & RightWorkbench end-to-end DOM integration', () => {
  it('renders GFM tables, task lists, heading anchors, local file links, and clickable backtick chips', async () => {
    const clicked: string[] = [];
    const dom = await createDomCtx();
    try {
      const md = [
        '# 交付报告',
        '',
        '| 模块 | 状态 |',
        '| :--- | :---: |',
        '| `AGENTS.md` | 已验收 |',
        '| MIME `application/json` | 保留原样 |',
        '',
        '- [x] 完成表格解析',
        '- [ ] 待办项',
        '',
        '查看 [设计文档](./design/SPEC.md#L10) 与 `src/app.ts:42`。',
      ].join('\n');

      await dom.render(
        createElement(MarkdownView, {
          content: md,
          baseFilePath: 'docs/REPORT.md',
          knownFiles: new Set(['AGENTS.md', 'agents.md']),
          onOpenFilePath: (p) => clicked.push(p),
        }),
      );

      assert.ok(dom.container.querySelector('h1#交付报告'));
      const table = dom.container.querySelector('.md-table-wrapper table.md-table');
      assert.ok(table, 'GFM table must render');
      assert.equal(table.querySelectorAll('tbody tr').length, 2);

      const checkboxes = dom.container.querySelectorAll('input[type="checkbox"].md-task-checkbox');
      assert.equal(checkboxes.length, 2);
      assert.equal((checkboxes[0] as HTMLInputElement).checked, true);
      assert.equal((checkboxes[1] as HTMLInputElement).checked, false);

      const chips = [...dom.container.querySelectorAll('button.md-file-chip')];
      assert.equal(chips.length, 2);
      assert.equal(chips[0]?.textContent, 'AGENTS.md');
      assert.equal(chips[1]?.textContent, 'src/app.ts:42');

      // application/json must remain plain <code>, not a clickable chip
      const plainCodes = [...dom.container.querySelectorAll('code')].map((c) => c.textContent);
      assert.ok(plainCodes.includes('application/json'));

      await dom.click(chips[0]!);
      const localLink = dom.container.querySelector('a.md-local-file-link');
      assert.ok(localLink);
      await dom.click(localLink);

      assert.deepEqual(clicked, ['docs/AGENTS.md', 'docs/design/SPEC.md#L10']);
    } finally {
      await dom.cleanup();
    }
  });

  it('wires CenterStream + RightWorkbench: intent routing, File Explorer, Quick Open, and directory fallback', async () => {
    const ws: Workspace = {
      id: 'ws_1',
      name: 'agent-delegate',
      kind: 'git',
      repoPath: 'D:/project/agent-delegate',
      defaultBranch: 'main',
      defaultTrustMode: 'sandbox_smart',
      worktreeInitHook: null,
      worktreeInclude: [],
      memoryPath: null,
      linkedRepoDocPaths: [],
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    const ch: Channel = {
      id: 'ch_1',
      workspaceId: 'ws_1',
      type: 'planner',
      title: '文件工作台验收',
      plannerAgentId: null,
      activePlanId: null,
      pinned: false,
      isolationMode: 'local',
      defaultRoleId: null,
      sessionModelOverride: null,
      sessionEffortOverride: null,
      autoApprovePlans: false,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    const msg: Message = {
      id: 1,
      channelId: 'ch_1',
      senderType: 'agent',
      senderAgentId: 'ag_1',
      content: '请查看 `docs/GUIDE.md` 以及目录 [docs](./docs)。',
      metadata: {
        inspectedFiles: ['docs/GUIDE.md'],
        changedFiles: [{ path: 'docs/GUIDE.md', status: 'modified', added: 2, removed: 0 }],
      },
      createdAt: '2026-12-08T00:01:00.000Z',
    };
    const diffEntry: DiffFileEntry = {
      filePath: 'docs/GUIDE.md',
      status: 'modified',
      oldPath: null,
      additions: 2,
      deletions: 0,
      isBinary: false,
      tooLarge: false,
      skippedReason: null,
      diskSha256: 'abc123',
      hunks: [
        {
          hunkKey: 'h1',
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 3,
          header: '@@ -1,1 +1,3 @@',
          decision: null,
          lines: [
            { kind: 'context', oldLineNo: 1, newLineNo: 1, content: '# Guide' },
            { kind: 'add', oldLineNo: null, newLineNo: 2, content: '' },
            { kind: 'add', oldLineNo: null, newLineNo: 3, content: '| A | B |' },
          ],
        },
      ],
      fileDecision: null,
    };
    const scopedDiff: ScopedDiffResponse = {
      workspaceId: 'ws_1',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: 'Working Tree',
      totalAdditions: 2,
      totalDeletions: 0,
      files: [diffEntry],
      generatedAt: '2026-12-08T00:01:00.000Z',
      targetPath: 'D:/project/agent-delegate',
      availableRoleCodes: [],
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_test',
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/diff')) {
          return makeJsonResponse(200, scopedDiff);
        }
        if (url.pathname.endsWith('/files/tree')) {
          const dirPath = url.searchParams.get('dirPath') ?? '';
          const payload: FileTreeResponse =
            dirPath === 'docs'
              ? {
                  effectiveRoot: 'D:/project/agent-delegate',
                  workspaceKind: 'git',
                  dirPath: 'docs',
                  entries: [
                    {
                      name: 'GUIDE.md',
                      relativePath: 'docs/GUIDE.md',
                      kind: 'file',
                      sizeBytes: 42,
                      gitStatus: 'modified',
                      isIgnored: false,
                    },
                  ],
                }
              : {
                  effectiveRoot: 'D:/project/agent-delegate',
                  workspaceKind: 'git',
                  dirPath: '',
                  entries: [
                    {
                      name: 'docs',
                      relativePath: 'docs',
                      kind: 'directory',
                      gitStatus: null,
                      hasModifiedDescendant: true,
                      isIgnored: false,
                    },
                  ],
                };
          return makeJsonResponse(200, payload);
        }
        if (url.pathname.endsWith('/files/search')) {
          const payload: FileSearchResponse = {
            effectiveRoot: 'D:/project/agent-delegate',
            workspaceKind: 'git',
            query: url.searchParams.get('q') ?? '',
            truncated: false,
            entries: [
              {
                name: 'GUIDE.md',
                relativePath: 'docs/GUIDE.md',
                kind: 'file',
                gitStatus: 'modified',
              },
            ],
          };
          return makeJsonResponse(200, payload);
        }
        if (url.pathname.endsWith('/files/content')) {
          const p = url.searchParams.get('path') ?? '';
          if (p === 'docs') {
            const dirResp: FileContentResponse = {
              kind: 'directory',
              relativePath: 'docs',
              resolvedPath: 'D:/project/agent-delegate/docs',
              isExternal: false,
            };
            return makeJsonResponse(200, dirResp);
          }
          const fileResp: FileContentResponse = {
            kind: 'file',
            relativePath: 'docs/GUIDE.md',
            displayPath: 'docs/GUIDE.md',
            resolvedPath: 'D:/project/agent-delegate/docs/GUIDE.md',
            isExternal: false,
            exists: true,
            isDeleted: false,
            isBinary: false,
            mimeType: 'text/markdown; charset=utf-8',
            sizeBytes: 42,
            truncated: false,
            content: '# Guide\n\n| Col1 | Col2 |\n| :--- | :--- |\n| X | Y |\n',
            diskSha256: 'abc123',
            gitStatus: 'modified',
          };
          return makeJsonResponse(200, fileResp);
        }
        return makeJsonResponse(404, { code: 'NOT_FOUND', message: 'not found' });
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [ws],
      selectedWorkspaceId: 'ws_1',
      diffPaneCollapsed: true,
      scopedDiffsByKey: {
        [makeScopedDiffKey('ws_1', 'working_tree', 'ch_1')]: scopedDiff,
      },
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_1: [ch] },
      selectedChannelId: 'ch_1',
      messagesByChannel: { ch_1: [msg] },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', { className: 'view-panel' }, createElement(CenterStream), createElement(RightWorkbench)),
      );

      // 1. Click backtick file chip `docs/GUIDE.md` in chat -> opens pinned rendered Markdown tab
      const chip = dom.container.querySelector('button.md-file-chip');
      assert.ok(chip, 'Expected clickable chip for docs/GUIDE.md');
      await dom.click(chip);
      await flushMicrotasks(12);

      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      const wbPane = dom.container.querySelector('#diff-pane');
      assert.ok(wbPane);
      assert.ok(wbPane.querySelector('.wb-markdown-article table.md-table'), 'Markdown table rendered in viewer');
      assert.ok(wbPane.querySelector('.wb-floating-copy-btn'), 'Floating copy full text button rendered');

      // 2. Click "显示更改" in toolbar -> switches single-file tab to diff view
      const showDiffBtn = [...wbPane.querySelectorAll('button')].find((b) =>
        (b.textContent ?? '').includes('显示更改'),
      );
      assert.ok(showDiffBtn, 'Expected 显示更改 button for modified file');
      await dom.click(showDiffBtn);
      assert.ok(wbPane.querySelector('[data-diff-path="docs/GUIDE.md"]'), 'Single-file diff block visible');

      // 3. Click directory link [docs](./docs) -> reveals dir in FileExplorerSidebar without error tab
      const dirLink = dom.container.querySelector('a.md-local-file-link');
      assert.ok(dirLink);
      await dom.click(dirLink);
      await flushMicrotasks(12);
      assert.ok(wbPane.querySelector('[data-tree-dir="docs"].is-highlighted-dir'), 'Directory highlighted in explorer');

      // 4. Maximize button toggles workbenchMaximized
      const maxBtn = wbPane.querySelector('#btn-wb-maximize');
      assert.ok(maxBtn);
      await dom.click(maxBtn);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true);
    } finally {
      await dom.cleanup();
    }
  });
});
