import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  ExecutionPlan,
  PlanDetailResponse,
  PlanDiffResponse,
  ScopedDiffResponse,
  Subtask,
  Workspace,
  WorktreeSnapshot,
} from '@agent-delegate/contracts';
import { WorkspaceCommandPalette } from './client/components/command/WorkspaceCommandPalette.js';
import { CenterStream } from './client/components/layout/CenterStream.js';
import { RightWorkbench } from './client/components/layout/RightWorkbench.js';
import { ApiClient } from './client/shared/api/api-client.js';
import {
  clearInFlightDiffRequests,
  disambiguateFileTabLabels,
  formatScopeTabTitle,
} from './client/shared/lib/diff-adapter.js';
import {
  getSharedWsClient,
  makeScopedDiffKey,
  setSharedApiClient,
  useAppStore,
} from './client/stores/app-store.js';
import { useChatStore } from './client/stores/chat-store.js';
import { usePaletteStore } from './client/stores/palette-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { useWorkbenchStore } from './client/stores/workbench-store.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function flushMicrotasks(ticks = 8): Promise<void> {
  const drain = async (): Promise<void> => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
  };
  if ((globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT === true) {
    await act(drain);
  } else {
    await drain();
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

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void>;
  setSelectValue(el: HTMLSelectElement, value: string): Promise<void>;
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
    async setInputValue(el, value) {
      const proto =
        el instanceof win.HTMLTextAreaElement
          ? win.HTMLTextAreaElement.prototype
          : win.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new globalThis.Event('input', { bubbles: true }));
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
        await flushMicrotasks();
      });
    },
    async setSelectValue(el, value) {
      const desc = Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, 'value');
      await act(async () => {
        if (desc?.set !== undefined) {
          desc.set.call(el, value);
        } else {
          el.value = value;
        }
        el.dispatchEvent(new globalThis.Event('change', { bubbles: true }));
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
        if (desc !== undefined) {
          Object.defineProperty(globalThis, key, desc);
        } else {
          Reflect.deleteProperty(globalThis, key);
        }
      }
    },
  };
}

function resetStores(): void {
  clearInFlightDiffRequests();
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0 });
  useReviewStore.getState().reset();
}

const sampleWs: Workspace = {
  id: 'ws_2c1a',
  name: 'aurora-notes',
  kind: 'git',
  repoPath: '/repo/aurora-notes',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const chRegular: Channel = {
  id: 'ch_reg',
  workspaceId: 'ws_2c1a',
  type: 'planner',
  title: '普通会话',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: null,
  activePlanId: null,
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const chOther: Channel = {
  ...chRegular,
  id: 'ch_other',
  title: '另一会话',
};

const chPlan: Channel = {
  ...chRegular,
  id: 'ch_plan',
  title: '计划会话',
  activePlanId: 'plan_2c1a',
};

const samplePlan: ExecutionPlan = {
  id: 'plan_2c1a',
  workspaceId: 'ws_2c1a',
  plannerChannelId: 'ch_plan',
  requirementCardId: null,
  plannerAgentId: 'ag_1',
  title: '解析管线重构',
  summary: '拆分解析与边界测试',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_2c1a',
  integrationWorktreePath: '/state/wt/int-2c1a',
  deliverySummary: '已完成',
  verificationNotes: '通过',
  approvedAt: '2026-12-14T00:01:00.000Z',
  mergedAt: null,
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:02:00.000Z',
};

const subAlpha: Subtask = {
  id: 'st_alpha',
  planId: 'plan_2c1a',
  title: '拆分解析模块',
  prompt: '拆 parser',
  dependsOn: [],
  assigneeRosterId: null,
  ephemeralSpec: null,
  allowPaths: ['packages/a/index.ts'],
  verifyCommand: 'pnpm test',
  optional: false,
  status: 'merged',
  baseCommit: '1111111',
  subtaskBranch: 'subtask/st_alpha',
  subtaskWorktreePath: '/state/wt/st_alpha',
  cliSessionId: null,
  sandboxPath: null,
  latestSummary: 'done',
  latestReviewFeedback: null,
  mergedCommit: '2222222',
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:01:00.000Z',
};

const subBeta: Subtask = {
  ...subAlpha,
  id: 'st_beta',
  title: '补齐渲染模块',
  allowPaths: ['packages/b/index.ts'],
  subtaskBranch: 'subtask/st_beta',
  subtaskWorktreePath: '/state/wt/st_beta',
};

const samplePlanDetail: PlanDetailResponse = {
  plan: samplePlan,
  subtasks: [subAlpha, subBeta],
  runs: [],
  integrationWorktree: null,
  subtaskWorktrees: [],
};

const sampleSnapshot = {
  id: 'snap_04',
  workspaceId: 'ws_2c1a',
  planId: null,
  channelId: 'ch_reg',
  worktreePath: '/state/wt/snap-04',
  baseCommit: 'aaaa111',
  headCommit: 'bbbb222',
  snapshotRef: 'refs/ad/snap/04',
  branchName: 'snap/parser-04',
  state: 'active' as const,
  protected: false,
  protectedReason: null,
  changedFilesCount: 1,
  lastUsedAt: '2026-12-14T00:03:00.000Z',
  createdAt: '2026-12-14T00:02:00.000Z',
};

function makeScopedDiff(
  scope: ScopedDiffResponse['scope'],
  filePath: string,
  addLine: string,
  opts?: { readonly statOnly?: boolean; readonly snapshotId?: string | null; readonly additions?: number },
): ScopedDiffResponse {
  const additions = opts?.additions ?? 1;
  return {
    workspaceId: 'ws_2c1a',
    workspaceKind: 'git',
    scope,
    scopeLabel: scope,
    totalAdditions: additions,
    totalDeletions: 0,
    files: [
      {
        filePath,
        status: 'modified',
        oldPath: null,
        additions,
        deletions: 0,
        isBinary: false,
        tooLarge: false,
        skippedReason: null,
        fileDecision: null,
        hunks: opts?.statOnly
          ? []
          : [
              {
                hunkKey: `hk_${filePath}`,
                oldStart: 1,
                oldLines: 1,
                newStart: 1,
                newLines: 2,
                header: '@@ -1,1 +1,2 @@',
                decision: null,
                lines: [
                  { kind: 'context', oldLineNo: 1, newLineNo: 1, content: 'export const base = 1;' },
                  { kind: 'add', oldLineNo: null, newLineNo: 2, content: addLine },
                ],
              },
            ],
      },
    ],
    generatedAt: '2026-12-14T00:03:00.000Z',
    targetPath: '/repo/aurora-notes',
    targetBranch: 'main',
    availableRoleCodes: [],
    snapshotId: opts?.snapshotId ?? null,
    truncated: false,
  };
}

function makePlanDiff(planId: string, subtaskId: string | null, filePath: string, addLine: string): PlanDiffResponse {
  return {
    planId,
    subtaskId,
    baseRef: 'HEAD',
    headRef: subtaskId ? `subtask/${subtaskId}` : `integration/${planId}`,
    dirtySnapshotCommit: null,
    files: [{ path: filePath, status: 'modified', additions: 1, deletions: 0, previousPath: null }],
    unifiedDiff: [
      `diff --git a/${filePath} b/${filePath}`,
      `--- a/${filePath}`,
      `+++ b/${filePath}`,
      '@@ -1,1 +1,2 @@',
      ' export const ok = 1;',
      `+${addLine}`,
    ].join('\n'),
    truncated: false,
  };
}

afterEach(() => {
  resetStores();
});

describe('2C-1a Diff Reading, Scope Isolation, Deduplication & File Navigation', () => {
  it('removes global monkey-patch from RightWorkbench and migrates FileWorkbenchViewer image dependency', () => {
    const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
    const rwSrc = readFileSync(path.join(srcDir, 'client/components/layout/RightWorkbench.tsx'), 'utf8');
    const fwvSrc = readFileSync(path.join(srcDir, 'client/components/workbench/FileWorkbenchViewer.tsx'), 'utf8');
    const palSrc = readFileSync(path.join(srcDir, 'client/components/command/WorkspaceCommandPalette.tsx'), 'utf8');

    assert.equal(rwSrc.includes('ensureSafeLoadWorkspaceDiff'), false, 'global monkey-patch must be removed');
    assert.equal(rwSrc.includes('useAppStore.subscribe'), false, 'store subscribe monkey-patch must be removed');
    assert.equal(fwvSrc.includes('AuthenticatedWorkspaceImage'), false, 'FileWorkbenchViewer must migrate off legacy image shim');
    assert.ok(fwvSrc.includes('WorkspaceMarkdownImage'), 'FileWorkbenchViewer must use WorkspaceMarkdownImage');
    assert.equal(palSrc.includes('.review-outline-item'), false, 'Command palette must not simulate clicks on legacy review DOM');
  });

  it('separates statOnly vs full caches, deduplicates concurrent same-scope reads, and blocks stale A->B overwrite', async () => {
    let fullCalls = 0;
    let statCalls = 0;
    let resolveFullA!: () => void;
    let resolveStatLate!: () => void;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_2c1a',
      fetchImpl: async (url) => {
        const parsed = new URL(url);
        const statOnly = parsed.searchParams.get('statOnly') === 'true';
        const ch = parsed.searchParams.get('channelId') ?? '';
        const snap = parsed.searchParams.get('snapshotId');
        if (statOnly) {
          statCalls += 1;
          await new Promise<void>((r) => {
            resolveStatLate = r;
          });
          return makeJsonResponse(
            200,
            makeScopedDiff('working_tree', 'src/stat-only.ts', '', { statOnly: true, additions: 9 }),
          );
        }
        fullCalls += 1;
        if (ch === 'ch_reg' && snap === 'snap_04') {
          await new Promise<void>((r) => {
            resolveFullA = r;
          });
          return makeJsonResponse(
            200,
            makeScopedDiff('working_tree', 'src/snap.ts', 'export const snap = 4;', { snapshotId: 'snap_04' }),
          );
        }
        return makeJsonResponse(
          200,
          makeScopedDiff('working_tree', `src/${ch}.ts`, `export const ch = "${ch}";`),
        );
      },
    });
    setSharedApiClient(api);
    useAppStore.setState({ workspaces: [sampleWs], selectedWorkspaceId: 'ws_2c1a' });

    // 1. Concurrent identical full reads deduplicate to 1 HTTP request
    const [d1, d2] = await Promise.all([
      useAppStore.getState().loadWorkspaceDiff('ws_2c1a', { scope: 'working_tree', channelId: 'ch_reg', statOnly: false }),
      useAppStore.getState().loadWorkspaceDiff('ws_2c1a', { scope: 'working_tree', channelId: 'ch_reg', statOnly: false }),
    ]);
    assert.equal(fullCalls, 1, 'identical concurrent full reads must deduplicate');
    assert.equal(d1.files[0]?.hunks.length, 1);
    assert.equal(d2.files[0]?.hunks.length, 1);

    // 2. Late statOnly response must NEVER overwrite full diff hunks in scopedDiffFullByKey or scopedDiffsByKey
    const statPromise = useAppStore.getState().loadWorkspaceDiff('ws_2c1a', {
      scope: 'working_tree',
      channelId: 'ch_reg',
      statOnly: true,
    });
    assert.equal(statCalls, 1, 'statOnly must not coalesce into completed full read');
    resolveStatLate();
    await statPromise;
    const keyReg = makeScopedDiffKey('ws_2c1a', 'working_tree', 'ch_reg');
    assert.equal(useAppStore.getState().scopedDiffFullByKey[keyReg]?.files[0]?.hunks.length, 1);
    assert.equal(useAppStore.getState().scopedDiffsByKey[keyReg]?.files[0]?.hunks.length, 1);
    assert.equal(useAppStore.getState().scopedDiffStatsByKey[keyReg]?.totalAdditions, 9);

    // 3. Slow snapshot request from workspace A resolves after user switched to workspace B -> must NOT pollute B's activeDiffSnapshotId
    const slowSnapPromise = useAppStore.getState().loadWorkspaceDiff('ws_2c1a', {
      scope: 'working_tree',
      channelId: 'ch_reg',
      snapshotId: 'snap_04',
      statOnly: false,
    });
    useAppStore.getState().selectWorkspace('ws_other');
    resolveFullA();
    await slowSnapPromise;
    assert.equal(useAppStore.getState().activeDiffSnapshotId, null, 'late snapshot from ws A must not activate in ws B');
  });

  it('handles plan scope header stats, subtask filter + clear, cleaned 409 notice, and snapshot read-only preview', async () => {
    const requestedUrls: string[] = [];
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_plan',
      fetchImpl: async (url) => {
        requestedUrls.push(url);
        if (url.includes('/api/plans/plan_2c1a/diff')) {
          return makeJsonResponse(200, makePlanDiff('plan_2c1a', null, 'packages/a/index.ts', 'export const planAll = true;'));
        }
        if (url.includes('/api/subtasks/st_beta/diff')) {
          return makeJsonResponse(200, makePlanDiff('plan_2c1a', 'st_beta', 'packages/b/index.ts', 'export const betaOnly = true;'));
        }
        if (url.includes('/api/plans/plan_cleaned/diff')) {
          return makeJsonResponse(409, { code: 'WORKTREE_CLEANED', message: 'worktree cleaned' });
        }
        if (url.includes('/api/workspaces/ws_2c1a/diff')) {
          const parsed = new URL(url);
          const snapId = parsed.searchParams.get('snapshotId');
          if (snapId === 'snap_04') {
            return makeJsonResponse(200, makeScopedDiff('working_tree', 'src/snapshot-file.ts', 'export const fromSnap = 4;', { snapshotId: 'snap_04' }));
          }
          return makeJsonResponse(200, makeScopedDiff('working_tree', 'src/wt-file.ts', 'export const fromWt = 1;'));
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c1a',
      diffPaneCollapsed: true,
      worktreesByWorkspace: {
        ws_2c1a: {
          workspaceId: 'ws_2c1a',
          maxSlots: 8,
          activeCount: 1,
          worktreeInclude: [],
          snapshots: [sampleSnapshot],
        },
      },
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c1a: [chPlan, chRegular] },
      selectedChannelId: 'ch_plan',
      messagesByChannel: { ch_plan: [], ch_reg: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2c1a: [samplePlan] },
      selectedPlanId: 'plan_2c1a',
      planDetailsById: { plan_2c1a: samplePlanDetail },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement('div', null, createElement(CenterStream), createElement(RightWorkbench)));
      await flushMicrotasks(12);

      // Header stat button should reflect plan diff (+1 -0 · 1) and open all_plan full diff
      const headerDiffBtn = dom.container.querySelector('#btn-toggle-diff') as HTMLButtonElement;
      assert.ok(headerDiffBtn, 'header diff stat button must appear for plan changes');
      assert.match(headerDiffBtn.textContent ?? '', /\+1/);
      await dom.click(headerDiffBtn);
      await flushMicrotasks(12);

      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      const pane = dom.container.querySelector('#diff-pane')!;
      assert.equal(useWorkbenchStore.getState().explorerOpen, false, 'file explorer must default collapsed at 1440px');
      assert.match(pane.textContent ?? '', /计划变更 \(\+1 -0\)/);
      assert.match(pane.textContent ?? '', /packages\/a\/index\.ts/);
      // D2-A / M11-008: compact sidebar omits merge footer and exposes full-review CTA; full-width review hosts #btn-review-merge
      assert.equal(pane.querySelector('#btn-review-merge'), null, 'compact sidebar omits merge footer per D2-A');
      const fullReviewBtn = pane.querySelector('.v6-ev-full-review-btn') as HTMLButtonElement | null;
      assert.ok(fullReviewBtn, 'compact sidebar exposes full-width review CTA');
      await dom.click(fullReviewBtn);
      await flushMicrotasks(12);
      assert.ok(pane.querySelector('#btn-review-merge'), 'unified plan review footer is active in full-width review after D2-A');
      const exitMaxBtn = pane.querySelector('#btn-wb-maximize') as HTMLButtonElement | null;
      if (exitMaxBtn !== null) {
        await dom.click(exitMaxBtn);
        await flushMicrotasks(12);
      }

      // Select subtask st_beta via subtask filter dropdown -> loads /api/subtasks/st_beta/diff & updates tab label
      const subtaskSelect = pane.querySelector('select.wb-subtask-select') as HTMLSelectElement;
      assert.ok(subtaskSelect);
      await dom.setSelectValue(subtaskSelect, 'st_beta');
      await flushMicrotasks(12);

      assert.equal(usePlanStore.getState().selectedSubtaskId, 'st_beta');
      assert.ok(requestedUrls.some((u) => u.includes('/api/subtasks/st_beta/diff')));
      assert.match(pane.textContent ?? '', /子任务变更 \(\+1 -0\)/);
      assert.match(pane.textContent ?? '', /packages\/b\/index\.ts/);
      assert.equal((pane.textContent ?? '').includes('packages/a/index.ts'), false);

      // Clear subtask filter -> returns to plan total
      const backBtn = Array.from(pane.querySelectorAll('.wb-subtask-scope-bar button')).find(
        (b) => b.textContent?.trim() === '返回计划总计',
      )!;
      assert.ok(backBtn);
      await dom.click(backBtn);
      await flushMicrotasks(12);
      assert.equal(usePlanStore.getState().selectedSubtaskId, null);
      assert.match(pane.textContent ?? '', /计划变更 \(\+1 -0\)/);
      assert.match(pane.textContent ?? '', /packages\/a\/index\.ts/);

      // File filter inside diff view
      const filterInput = pane.querySelector('input.wb-diff-filter-input') as HTMLInputElement;
      assert.ok(filterInput);
      await dom.setInputValue(filterInput, 'nonexistent-xyz');
      assert.match(pane.textContent ?? '', /清空筛选/);
      await dom.setInputValue(filterInput, '');
      assert.match(pane.textContent ?? '', /packages\/a\/index\.ts/);

      // Switch to regular channel -> test snapshot selector (read-only preview)
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_reg' });
        useWorkbenchStore.getState().openAllChangesTab('ch_reg');
        await flushMicrotasks(12);
      });
      const snapSelect = pane.querySelector('select.wb-snapshot-select') as HTMLSelectElement;
      assert.ok(snapSelect, 'snapshot selector must appear for git workspace with snapshots');
      await dom.setSelectValue(snapSelect, 'snap_04');
      await flushMicrotasks(12);
      assert.ok(requestedUrls.some((u) => u.includes('snapshotId=snap_04')));
      assert.match(pane.textContent ?? '', /快照变更 \(\+1 -0\)/);
      assert.match(pane.textContent ?? '', /src\/snapshot-file\.ts/);
      assert.match(pane.textContent ?? '', /只读差异预览/);
    } finally {
      await dom.cleanup();
    }
  });

  it('locates same-basename files in different directories via command palette without DOM clicks and preserves draft across maximize/return', async () => {
    const dupDiff: ScopedDiffResponse = {
      workspaceId: 'ws_2c1a',
      workspaceKind: 'git',
      scope: 'working_tree',
      scopeLabel: 'Working Tree',
      totalAdditions: 2,
      totalDeletions: 0,
      files: [
        ...makeScopedDiff('working_tree', 'packages/a/index.ts', 'export const a = 1;').files,
        ...makeScopedDiff('working_tree', 'packages/b/index.ts', 'export const b = 2;').files,
      ],
      generatedAt: '2026-12-14T00:03:00.000Z',
      targetPath: '/repo/aurora-notes',
      targetBranch: 'main',
      availableRoleCodes: [],
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_dup',
      fetchImpl: async (url) => {
        if (url.includes('/api/workspaces/ws_2c1a/diff')) {
          return makeJsonResponse(200, dupDiff);
        }
        if (url.includes('/api/workspaces/ws_2c1a/files/content')) {
          const p = new URL(url).searchParams.get('path') ?? '';
          return makeJsonResponse(200, {
            kind: 'file',
            exists: true,
            path: p,
            relativePath: p,
            displayPath: p,
            resolvedPath: `/repo/aurora-notes/${p}`,
            content: `// file: ${p}\nexport const v = 1;\n`,
            sizeBytes: 32,
            isBinary: false,
            isExternal: false,
            isDeleted: false,
            truncated: false,
            degraded: false,
            mimeType: 'text/typescript',
            diskSha256: `sha_${p}`,
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      authStatus: 'authenticated',
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c1a',
      diffPaneCollapsed: true,
      scopedDiffsByKey: {
        [makeScopedDiffKey('ws_2c1a', 'working_tree', 'ch_reg')]: dupDiff,
      },
      scopedDiffFullByKey: {
        [makeScopedDiffKey('ws_2c1a', 'working_tree', 'ch_reg')]: dupDiff,
      },
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c1a: [chRegular, chOther] },
      selectedChannelId: 'ch_reg',
      messagesByChannel: { ch_reg: [], ch_other: [] },
      draftByChannelId: { ch_reg: '保留草稿：不要因最大化丢失' },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          { className: 'view-panel' },
          createElement(CenterStream),
          createElement(RightWorkbench),
          createElement(WorkspaceCommandPalette),
        ),
      );

      // Open command palette and pick packages/a/index.ts then packages/b/index.ts
      await act(async () => {
        usePaletteStore.getState().openPalette();
        await flushMicrotasks();
      });
      const itemA = Array.from(dom.container.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? '').includes('packages/a/index.ts'),
      );
      assert.ok(itemA, 'command palette must list packages/a/index.ts');
      await dom.click(itemA);
      await flushMicrotasks(10);

      await act(async () => {
        usePaletteStore.getState().openPalette();
        await flushMicrotasks();
      });
      const itemB = Array.from(dom.container.querySelectorAll('[role="option"]')).find((el) =>
        (el.textContent ?? '').includes('packages/b/index.ts'),
      );
      assert.ok(itemB, 'command palette must list packages/b/index.ts');
      await dom.click(itemB);
      await flushMicrotasks(10);

      // Both tabs open and disambiguated (a/index.ts vs b/index.ts)
      const tabs = useWorkbenchStore.getState().getChannelState('ch_reg').tabs;
      const labels = disambiguateFileTabLabels(tabs);
      const tabA = tabs.find((t) => t.kind === 'file' && t.path === 'packages/a/index.ts');
      const tabB = tabs.find((t) => t.kind === 'file' && t.path === 'packages/b/index.ts');
      assert.ok(tabA && tabB);
      assert.equal(labels.get(tabA.id), 'a/index.ts');
      assert.equal(labels.get(tabB.id), 'b/index.ts');

      const tabButtons = Array.from(dom.container.querySelectorAll('.wb-tab-btn'));
      assert.ok(tabButtons.some((b) => b.textContent?.includes('a/index.ts')));
      assert.ok(tabButtons.some((b) => b.textContent?.includes('b/index.ts')));

      // Maximize -> center-pane marked inert & aria-hidden; return -> draft preserved
      const maxBtn = dom.container.querySelector('#btn-wb-maximize') as HTMLButtonElement;
      assert.ok(maxBtn);
      await dom.click(maxBtn);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true);
      const centerPane = dom.container.querySelector('#center-pane')!;
      assert.equal(centerPane.getAttribute('aria-hidden'), 'true');
      assert.equal(centerPane.hasAttribute('inert'), true);

      await dom.click(maxBtn);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, false);
      assert.equal(centerPane.getAttribute('aria-hidden'), null);
      assert.equal(centerPane.hasAttribute('inert'), false);
      assert.equal(useChatStore.getState().draftByChannelId['ch_reg'], '保留草稿：不要因最大化丢失');
    } finally {
      await dom.cleanup();
    }
  });

  it('formats scope-aware tab labels accurately', () => {
    assert.equal(
      formatScopeTabTitle({ scope: 'working_tree', totalAdditions: 3, totalDeletions: 1 }).label,
      '全部更改 (+3 -1)',
    );
    assert.equal(
      formatScopeTabTitle({ scope: 'last_turn', totalAdditions: 2, totalDeletions: 0 }).label,
      '本轮变更 (+2 -0)',
    );
    assert.equal(
      formatScopeTabTitle({ scope: 'all_plan', totalAdditions: 9, totalDeletions: 1 }).label,
      '计划变更 (+9 -1)',
    );
    assert.equal(
      formatScopeTabTitle({
        scope: 'all_plan',
        totalAdditions: 5,
        totalDeletions: 2,
        subtaskTitle: '拆分解析',
      }).label,
      '子任务变更 (+5 -2)',
    );
    assert.equal(
      formatScopeTabTitle({
        scope: 'working_tree',
        totalAdditions: 4,
        totalDeletions: 0,
        snapshotId: 'snap_04',
      }).label,
      '快照变更 (+4 -0)',
    );
  });
});
