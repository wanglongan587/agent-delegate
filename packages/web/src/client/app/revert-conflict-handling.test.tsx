// M5 P1-2：把「expectedSha + 409 REVERT_CONFLICT」的**网页侧覆盖**从死代码 DiffReviewPane
// 迁到活路径 RightWorkbench（07 §8.2 #7/#13：计划通道侧栏只做摘要；非计划工作树通道保留还原/撤销）。
// 迁移后删除 DiffReviewPane.tsx 不再掉覆盖。
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  DiffFileEntry,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { CenterStream } from './CenterStream.js';
import { RightWorkbench } from './RightWorkbench.js';
import { ApiClient } from '../shared/api/api-client.js';
import { getSharedWsClient, setSharedApiClient, useAppStore } from '../shared/state/app-store.js';
import { useChatStore } from '../features/thread-stream/model.js';
import { usePlanStore } from '../features/plan-dag/model.js';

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

async function createDomCtx(): Promise<{
  container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
  click(el: Element): Promise<void>;
  cleanup(): Promise<void>;
}> {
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
  for (const key of keys) prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const values: Record<string, unknown> = {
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
    async setSelectValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (desc?.set !== undefined) desc.set.call(el, value);
        else el.value = value;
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
    async cleanup() {
      await act(async () => {
        root.unmount();
      });
      await win.close();
      for (const key of keys) {
        const descriptor = prev.get(key);
        if (descriptor !== undefined) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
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
}

afterEach(() => {
  resetStores();
});

const gitWs: Workspace = {
  id: 'ws_git',
  name: 'Core Repo',
  kind: 'git',
  repoPath: '/repo/core',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
} as Workspace;

const channel: Channel = {
  id: 'ch_m5',
  workspaceId: 'ws_git',
  type: 'planner',
  title: 'M5 Thread',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: null,
  activePlanId: null,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
} as Channel;

function makeDiff(
  fileDecision: 'kept' | 'reverted' | null,
  diskSha256: string,
): ScopedDiffResponse {
  const files: DiffFileEntry[] = [
    {
      filePath: 'src/auth.ts',
      status: 'modified',
      oldPath: null,
      additions: 1,
      deletions: 1,
      isBinary: false,
      tooLarge: false,
      skippedReason: null,
      fileDecision,
      diskSha256,
      hunks: [
        {
          hunkKey: 'hk_auth_1',
          oldStart: 40,
          oldLines: 3,
          newStart: 40,
          newLines: 3,
          header: '@@ -40,3 +40,3 @@',
          decision: null,
          lines: [
            {
              kind: 'context',
              oldLineNo: 40,
              newLineNo: 40,
              content: 'export function verify() {',
            },
            { kind: 'remove', oldLineNo: 41, newLineNo: null, content: '  return false;' },
            { kind: 'add', oldLineNo: null, newLineNo: 41, content: '  return checkToken();' },
          ],
        },
      ],
    } as DiffFileEntry,
  ];
  return {
    workspaceId: 'ws_git',
    workspaceKind: 'git',
    scope: 'working_tree',
    scopeLabel: 'Working Tree',
    totalAdditions: 1,
    totalDeletions: 1,
    files,
    generatedAt: '2026-12-05T00:00:02.000Z',
    targetPath: '/repo/core',
    availableRoleCodes: [],
    truncated: false,
  } as unknown as ScopedDiffResponse;
}

describe('M5 P1-2 · 活路径还原冲突覆盖（expectedSha + 409 REVERT_CONFLICT）', () => {
  it('还原请求带 expectedSha；409 冲突时不翻转 UI、给出冲突说明并刷新差异', async () => {
    const revertBodies: Array<Record<string, unknown>> = [];
    let diffFetches = 0;
    let diskSha = 'sha_baseline';

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_m5',
      fetchImpl: async (url, init) => {
        const method = init?.method ?? 'GET';
        const body =
          typeof init?.body === 'string'
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        if (url.includes('/api/workspaces/ws_git/diff/revert') && method === 'POST') {
          revertBodies.push(body ?? {});
          return makeJsonResponse(409, {
            code: 'REVERT_CONFLICT',
            message: 'External edit mismatch',
            error: 'REVERT_CONFLICT',
          });
        }
        if (url.includes('/api/workspaces/ws_git/diff')) {
          diffFetches += 1;
          return makeJsonResponse(200, makeDiff(null, diskSha));
        }
        return makeJsonResponse(200, {});
      },
    });

    setSharedApiClient(api);
    useAppStore.setState({
      workspaces: [gitWs],
      selectedWorkspaceId: 'ws_git',
      rosterAgents: [],
      diffPaneCollapsed: false,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_git: [channel] },
      selectedChannelId: 'ch_m5',
      messagesByChannel: { ch_m5: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_git: [] },
      selectedPlanId: null,
      planDetailsById: {},
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)),
      );
      const pane = dom.container.querySelector('#diff-pane');
      assert.ok(pane !== null, '活路径侧栏必须渲染');
      const scopeSelect = pane.querySelector('select.wb-scope-select') as HTMLSelectElement | null;
      if (scopeSelect !== null) {
        await dom.setSelectValue(scopeSelect, 'working_tree');
      }
      const fetchesBefore = diffFetches;

      const authBlock = dom.container.querySelector(
        '.diff-file-block[data-diff-path="src/auth.ts"]',
      );
      assert.ok(authBlock !== null, '必须渲染 src/auth.ts 文件块');
      const revertBtn = Array.from(authBlock.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '还原',
      );
      assert.ok(revertBtn !== undefined, '必须存在文件级还原按钮');
      await dom.click(revertBtn);
      const confirmRevertBtn = globalThis.document.querySelector(
        'button[data-act="confirm-revert"]',
      )!;
      await dom.click(confirmRevertBtn);

      // 1) 请求带 expectedSha（来自 diskSha256）
      assert.equal(revertBodies.length, 1);
      assert.equal(revertBodies[0]?.['expectedSha'], 'sha_baseline');
      assert.equal(revertBodies[0]?.['filePath'], 'src/auth.ts');
      assert.equal(revertBodies[0]?.['hunkKey'], '__file__');

      // 2) 409 冲突：UI **不**翻转成「已还原」，给出冲突说明
      const blockAfter = dom.container.querySelector(
        '.diff-file-block[data-diff-path="src/auth.ts"]',
      );
      assert.ok(blockAfter !== null);
      assert.equal(
        blockAfter.classList.contains('is-reverted'),
        false,
        '冲突时不得把文件块标成已还原',
      );
      assert.match(dom.container.textContent ?? '', /冲突/);

      // 3) 冲突后刷新差异（拿最新 diskSha256）
      assert.ok(diffFetches > fetchesBefore, '冲突后必须重新拉取差异');
    } finally {
      await dom.cleanup();
    }
  });
});
