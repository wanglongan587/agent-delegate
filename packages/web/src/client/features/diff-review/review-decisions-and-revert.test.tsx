import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import type {
  Channel,
  DiffRevertResponse,
  DiffUndoResponse,
  ExecutionPlan,
  PlanDetailResponse,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { RightWorkbench } from '../../app/RightWorkbench.js';
import { ReviewDialogs } from './index.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { clearInFlightDiffRequests } from '../../shared/lib/diff-adapter.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useReviewStore } from './model.js';
import { openFullReview } from '../../app/ui-actions.js';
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
  readonly container: HTMLElement;
  render(el: ReturnType<typeof createElement>): Promise<void>;
  click(el: Element): Promise<void>;
  setInputValue(el: HTMLInputElement, value: string): Promise<void>;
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
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);

  return {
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
      const desc = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value');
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
    async cleanup() {
      await act(async () => {
        root.unmount();
        await flush();
      });
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d !== undefined) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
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
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
}

const sampleWs: Workspace = {
  id: 'ws_2c1b',
  name: 'isolated-review-repo',
  kind: 'git',
  repoPath: '/tmp/isolated-review-repo',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:00:00.000Z',
};

const chWorktree: Channel = {
  id: 'ch_wt',
  workspaceId: 'ws_2c1b',
  type: 'planner',
  title: '工作区块回滚测试',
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

const chPlan: Channel = {
  ...chWorktree,
  id: 'ch_plan_b',
  title: '计划审阅与交付测试',
  activePlanId: 'plan_2c1b',
};

const samplePlan: ExecutionPlan = {
  id: 'plan_2c1b',
  workspaceId: 'ws_2c1b',
  plannerChannelId: 'ch_plan_b',
  requirementCardId: null,
  plannerAgentId: 'ag_1',
  title: '块级审阅交付计划',
  summary: '验证计划接受/拒绝/批量确认/合入回执',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_2c1b',
  integrationWorktreePath: '/tmp/wt/plan_2c1b',
  deliverySummary: '就绪',
  verificationNotes: '通过',
  approvedAt: '2026-12-14T00:00:00.000Z',
  mergedAt: null,
  createdAt: '2026-12-14T00:00:00.000Z',
  updatedAt: '2026-12-14T00:01:00.000Z',
};

const samplePlanDetail: PlanDetailResponse = {
  plan: samplePlan,
  subtasks: [],
  runs: [],
  integrationWorktree: null,
  subtaskWorktrees: [],
};

const sampleSnapshot = {
  id: 'snap_wt_07',
  workspaceId: 'ws_2c1b',
  planId: null,
  channelId: 'ch_wt',
  worktreePath: '/tmp/wt/snap-07',
  baseCommit: '1111111',
  headCommit: '2222222',
  snapshotRef: 'refs/ad/snap/07',
  branchName: 'snap/safe-point-07',
  state: 'active' as const,
  protected: false,
  protectedReason: null,
  changedFilesCount: 1,
  lastUsedAt: '2026-12-14T00:05:00.000Z',
  createdAt: '2026-12-14T00:04:00.000Z',
};

function makeTwoHunkDiff(opts?: {
  readonly hunk1Decision?: 'kept' | 'reverted' | null;
  readonly hunk2Decision?: 'kept' | 'reverted' | null;
  readonly missingKeyOnHunk2?: boolean;
  readonly diskSha256?: string;
}): ScopedDiffResponse {
  return {
    workspaceId: 'ws_2c1b',
    workspaceKind: 'git',
    scope: 'working_tree',
    scopeLabel: 'Working Tree',
    totalAdditions: 2,
    totalDeletions: 2,
    files: [
      {
        filePath: 'src/multi.ts',
        status: 'modified',
        oldPath: null,
        additions: 2,
        deletions: 2,
        isBinary: false,
        tooLarge: false,
        skippedReason: null,
        diskSha256: opts?.diskSha256 ?? 'sha_multi_v1',
        fileDecision: null,
        hunks: [
          {
            hunkKey: 'hk_multi_top',
            oldStart: 2,
            oldLines: 3,
            newStart: 2,
            newLines: 3,
            header: '@@ -2,3 +2,3 @@ top',
            decision: opts?.hunk1Decision ?? null,
            lines: [
              { kind: 'context', oldLineNo: 2, newLineNo: 2, content: 'export const TOP_CTX = 1;' },
              {
                kind: 'remove',
                oldLineNo: 3,
                newLineNo: null,
                content: 'export const topVal = "old";',
              },
              {
                kind: 'add',
                oldLineNo: null,
                newLineNo: 3,
                content: 'export const topVal = "new";',
              },
            ],
          },
          {
            hunkKey: opts?.missingKeyOnHunk2 ? '' : 'hk_multi_bottom',
            oldStart: 25,
            oldLines: 3,
            newStart: 25,
            newLines: 3,
            header: '@@ -25,3 +25,3 @@ bottom',
            decision: opts?.hunk2Decision ?? null,
            lines: [
              {
                kind: 'context',
                oldLineNo: 25,
                newLineNo: 25,
                content: 'export const BOT_CTX = 1;',
              },
              {
                kind: 'remove',
                oldLineNo: 26,
                newLineNo: null,
                content: 'export const botVal = "old";',
              },
              {
                kind: 'add',
                oldLineNo: null,
                newLineNo: 26,
                content: 'export const botVal = "new";',
              },
            ],
          },
        ],
      },
      {
        filePath: 'assets/icon.png',
        status: 'modified',
        oldPath: null,
        additions: 0,
        deletions: 0,
        isBinary: true,
        tooLarge: false,
        skippedReason: 'binary',
        hunks: [],
        fileDecision: null,
      },
    ],
    generatedAt: '2026-12-14T00:05:00.000Z',
    targetPath: '/tmp/isolated-review-repo',
    targetBranch: 'main',
    availableRoleCodes: [],
    truncated: false,
  };
}

afterEach(() => {
  resetStores();
});

describe('2C-1b Review Decisions, Hunk Revert/Undo, Snapshot Restore & Legacy Cleanup', () => {
  it('removes obsolete parallel review surfaces once migrated', () => {
    const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/client');
    assert.equal(
      existsSync(path.join(clientDir, 'components/review/FullReviewSurface.tsx')),
      false,
    );
    assert.equal(existsSync(path.join(clientDir, 'components/review/ReviewFileBlock.tsx')), false);
    assert.equal(existsSync(path.join(clientDir, 'components/review/ReviewDiffLines.tsx')), false);
    assert.equal(
      existsSync(path.join(clientDir, 'components/workbench/PlanChangesSummary.tsx')),
      false,
    );
  });

  it('sends real hunkKey + expectedSha on hunk revert/undo, disables missing-key hunk with zero writes, and handles 409 without auto-retry', async () => {
    const revertReqs: Array<Record<string, unknown>> = [];
    const undoReqs: Array<Record<string, unknown>> = [];
    let diffRefreshCount = 0;
    let triggerConflictOnNextRevert = false;
    let hunk1Reverted = false;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_hunk',
      fetchImpl: async (url, init) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        if (url.includes('/diff/revert')) {
          revertReqs.push(body as Record<string, unknown>);
          if (triggerConflictOnNextRevert) {
            return makeJsonResponse(409, { code: 'REVERT_CONFLICT', message: 'disk sha mismatch' });
          }
          hunk1Reverted = true;
          const res: DiffRevertResponse = {
            workspaceId: 'ws_2c1b',
            mark: {
              id: 'mk_1',
              workspaceId: 'ws_2c1b',
              diffScope: 'working_tree',
              filePath: 'src/multi.ts',
              hunkKey: String(body.hunkKey),
              decision: 'reverted',
              undoPayloadJson: '{}',
              updatedAt: '2026-12-14T00:05:01.000Z',
            },
            revertedPaths: ['src/multi.ts'],
            diff: makeTwoHunkDiff({ hunk1Decision: 'reverted', missingKeyOnHunk2: true }),
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/diff/undo')) {
          undoReqs.push(body as Record<string, unknown>);
          hunk1Reverted = false;
          const res: DiffUndoResponse = {
            workspaceId: 'ws_2c1b',
            clearedMarkId: 'mk_1',
            restoredPaths: ['src/multi.ts'],
            diff: makeTwoHunkDiff({ hunk1Decision: null, missingKeyOnHunk2: true }),
          };
          return makeJsonResponse(200, res);
        }
        if (url.includes('/api/workspaces/ws_2c1b/diff')) {
          diffRefreshCount += 1;
          return makeJsonResponse(
            200,
            makeTwoHunkDiff({
              hunk1Decision: hunk1Reverted ? 'reverted' : null,
              missingKeyOnHunk2: true,
              diskSha256: triggerConflictOnNextRevert ? 'sha_multi_v2' : 'sha_multi_v1',
            }),
          );
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c1b',
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c1b: [chWorktree] },
      selectedChannelId: 'ch_wt',
      messagesByChannel: { ch_wt: [] },
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_wt');

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      await flush(10);

      // Hunk 2 has missing hunkKey -> button MUST be disabled and clicking fires ZERO writes
      const hunkButtons = Array.from(
        dom.container.querySelectorAll(
          '.diff-file-block[data-diff-path="src/multi.ts"] button[data-act="revert-hunk"]',
        ),
      ) as HTMLButtonElement[];
      assert.equal(hunkButtons.length, 2);
      assert.equal(hunkButtons[0]!.disabled, false, 'real hunkKey must be enabled');
      assert.equal(hunkButtons[1]!.disabled, true, 'missing hunkKey must be disabled');
      await dom.click(hunkButtons[1]!);
      assert.equal(revertReqs.length, 0, 'missing hunkKey must emit ZERO write requests');

      // Revert Hunk 1 ONLY -> sends real hunkKey hk_multi_top + expectedSha (NOT __file__)
      await dom.click(hunkButtons[0]!);
      await dom.click(globalThis.document.querySelector('button[data-act="confirm-revert"]')!);
      assert.equal(revertReqs.length, 1);
      assert.equal(revertReqs[0]!['diffScope'], 'working_tree');
      assert.equal(revertReqs[0]!['filePath'], 'src/multi.ts');
      assert.equal(revertReqs[0]!['hunkKey'], 'hk_multi_top');
      assert.equal(revertReqs[0]!['expectedSha'], 'sha_multi_v1');

      // Undo Hunk 1 -> sends real hunkKey hk_multi_top
      const undoHunkBtn = dom.container.querySelector(
        '.diff-hunk-block[data-hunk-key="hk_multi_top"] button[data-act="undo-hunk"]',
      ) as HTMLButtonElement;
      assert.ok(undoHunkBtn);
      await dom.click(undoHunkBtn);
      assert.equal(undoReqs.length, 1);
      assert.equal(undoReqs[0]!['hunkKey'], 'hk_multi_top');
      assert.equal(undoReqs[0]!['diffScope'], 'working_tree');

      // 409 REVERT_CONFLICT refreshes original scope and does NOT auto-retry
      const refreshBefore409 = diffRefreshCount;
      triggerConflictOnNextRevert = true;
      const revertAgainBtn = dom.container.querySelector(
        '.diff-hunk-block[data-hunk-key="hk_multi_top"] button[data-act="revert-hunk"]',
      ) as HTMLButtonElement;
      await dom.click(revertAgainBtn);
      await dom.click(globalThis.document.querySelector('button[data-act="confirm-revert"]')!);
      await flush(10);
      assert.equal(revertReqs.length, 2, 'must NOT auto-retry after 409');
      assert.ok(diffRefreshCount > refreshBefore409, '409 must refresh original diff scope');
      assert.match(dom.container.textContent ?? '', /冲突/);
    } finally {
      await dom.cleanup();
    }
  });

  it('requires explicit snapshot restore confirmation with workspace/snapshot/time/consequence; cancel=0 writes; confirm refreshes; failure stays honest', async () => {
    let restoreCalls = 0;
    let failRestore = false;
    let worktreeLoads = 0;

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_snap',
      fetchImpl: async (url, init) => {
        if (url.includes('/worktrees/snap_wt_07/restore') && init?.method === 'POST') {
          restoreCalls += 1;
          if (failRestore) {
            return makeJsonResponse(500, { message: '快照恢复失败：磁盘忙碌' });
          }
          return makeJsonResponse(200, {
            workspaceId: 'ws_2c1b',
            snapshot: sampleSnapshot,
            worktreePath: '/tmp/wt/snap-07',
            activeCount: 1,
          });
        }
        if (url.includes('/api/workspaces/ws_2c1b/worktrees')) {
          worktreeLoads += 1;
          return makeJsonResponse(200, {
            workspaceId: 'ws_2c1b',
            maxSlots: 8,
            activeCount: 1,
            worktreeInclude: [],
            snapshots: [sampleSnapshot],
          });
        }
        if (url.includes('/api/workspaces/ws_2c1b/diff')) {
          return makeJsonResponse(200, makeTwoHunkDiff());
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c1b',
      diffPaneCollapsed: false,
      activeDiffScope: 'working_tree',
      activeDiffSnapshotId: 'snap_wt_07',
      worktreesByWorkspace: {
        ws_2c1b: {
          workspaceId: 'ws_2c1b',
          maxSlots: 8,
          activeCount: 1,
          worktreeInclude: [],
          snapshots: [sampleSnapshot],
        },
      },
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c1b: [chWorktree] },
      selectedChannelId: 'ch_wt',
      messagesByChannel: { ch_wt: [] },
    });
    useWorkbenchStore.getState().openAllChangesTab('ch_wt');

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(RightWorkbench));
      await flush(10);

      // Open restore confirmation dialog
      const openBtn = dom.container.querySelector(
        '#btn-open-snapshot-restore',
      ) as HTMLButtonElement;
      assert.ok(openBtn);
      await dom.click(openBtn);
      const dialog = dom.container.querySelector('#snapshot-restore-dialog')!;
      assert.ok(dialog);
      const dlgText = dialog.textContent ?? '';
      assert.match(dlgText, /isolated-review-repo/);
      assert.match(dlgText, /snap_wt_07/);
      assert.match(dlgText, /覆盖/);

      // Cancel -> ZERO write requests
      await dom.click(dialog.querySelector('#btn-snapshot-restore-cancel')!);
      assert.equal(restoreCalls, 0, 'cancelling snapshot restore must send ZERO write requests');
      assert.equal(dom.container.querySelector('#snapshot-restore-dialog') !== null, false);

      // Reopen & test failure -> dialog stays open with alert error
      failRestore = true;
      await dom.click(dom.container.querySelector('#btn-open-snapshot-restore')!);
      await dom.click(dom.container.querySelector('#btn-snapshot-restore-confirm')!);
      await flush(10);
      assert.equal(restoreCalls, 1);
      assert.ok(dom.container.querySelector('#snapshot-restore-dialog [role="alert"]'));

      // Retry succeeds -> refreshes worktrees + diff + clears activeDiffSnapshotId
      failRestore = false;
      const prevNonce = useWorkbenchStore.getState().refreshNonce;
      await dom.click(dom.container.querySelector('#btn-snapshot-restore-confirm')!);
      await flush(10);
      assert.equal(restoreCalls, 2);
      assert.equal(dom.container.querySelector('#snapshot-restore-dialog') !== null, false);
      assert.equal(useAppStore.getState().activeDiffSnapshotId, null);
      assert.ok(worktreeLoads >= 1);
      assert.ok(useWorkbenchStore.getState().refreshNonce > prevNonce);
    } finally {
      await dom.cleanup();
    }
  });

  it('handles plan accept/reject/clear via setHunkDecision (0 disk reverts), comments, bulk accept/ack, merge/drop receipt cancel & dedupe, and Mod+Shift+\\ toggle', async () => {
    const decisionCalls: Array<{ hunkKey: string; decision: string | null; viaBulk?: boolean }> =
      [];
    let revertCalls = 0;
    let mergeCalls = 0;
    let cancelCalls = 0;
    let commentPosts = 0;
    const decisionsMap: Record<string, 'accepted' | 'rejected'> = {};
    let bulkAccepted = false;
    let releaseMerge!: () => void;

    const planDiffPayload = {
      planId: 'plan_2c1b',
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: 'integration/plan_2c1b',
      dirtySnapshotCommit: null,
      files: [
        {
          path: 'src/plan-a.ts',
          status: 'modified',
          additions: 2,
          deletions: 0,
          previousPath: null,
        },
      ],
      unifiedDiff: [
        'diff --git a/src/plan-a.ts b/src/plan-a.ts',
        '--- a/src/plan-a.ts',
        '+++ b/src/plan-a.ts',
        '@@ -1,1 +1,2 @@',
        ' ctx1',
        '+lineA',
        '@@ -10,1 +11,2 @@',
        ' ctx2',
        '+lineB',
      ].join('\n'),
      truncated: false,
    };

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_plan_b',
      fetchImpl: async (url, init) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        if (url.includes('/diff/revert')) {
          revertCalls += 1;
          return makeJsonResponse(200, {});
        }
        if (url.includes('/api/plans/plan_2c1b/diff')) {
          return makeJsonResponse(200, planDiffPayload);
        }
        if (url.includes('/api/plans/plan_2c1b/review')) {
          return makeJsonResponse(200, {
            planId: 'plan_2c1b',
            decisions: Object.entries(decisionsMap).map(([hunkKey, decision]) => ({
              hunkKey,
              decision,
              updatedAt: '2026-12-14T00:01:00.000Z',
            })),
            bulkAccepted,
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: [],
              conflictCheckSupported: true,
              checkedAt: '2026-12-14T00:01:00.000Z',
            },
          });
        }
        if (url.includes('/hunks/') && url.endsWith('/decision')) {
          const encodedKey = url.split('/hunks/')[1]!.split('/decision')[0]!;
          const rawKey = Buffer.from(decodeURIComponent(encodedKey), 'base64url').toString('utf8');
          const dec = body.decision as 'accepted' | 'rejected' | null;
          decisionCalls.push({ hunkKey: rawKey, decision: dec, viaBulk: body.viaBulk });
          if (dec === null) delete decisionsMap[rawKey];
          else decisionsMap[rawKey] = dec;
          if (body.viaBulk) bulkAccepted = true;
          return makeJsonResponse(200, {
            planId: 'plan_2c1b',
            hunkKey: rawKey,
            decision: dec,
            decisions: Object.entries(decisionsMap).map(([hunkKey, decision]) => ({
              hunkKey,
              decision,
              updatedAt: '2026-12-14T00:01:00.000Z',
            })),
          });
        }
        if (url.includes('/api/channels/ch_plan_b/messages') && init?.method === 'POST') {
          commentPosts += 1;
          return makeJsonResponse(201, { message: { id: 99, content: body.content } });
        }
        if (url.includes('/api/plans/plan_2c1b/merge') && init?.method === 'POST') {
          mergeCalls += 1;
          await new Promise<void>((r) => {
            releaseMerge = r;
          });
          return makeJsonResponse(200, {
            plan: { ...samplePlan, status: 'merged' },
            mergedCommit: 'abc1234567890',
            targetBranch: 'main',
            skippedHunkCount: 0,
            retainedIntegrationWorktreePath: null,
          });
        }
        if (url.includes('/api/plans/plan_2c1b/cancel') && init?.method === 'POST') {
          cancelCalls += 1;
          return makeJsonResponse(200, { plan: { ...samplePlan, status: 'cancelled' } });
        }
        if (url.endsWith('/api/plans/plan_2c1b')) {
          return makeJsonResponse(200, samplePlanDetail);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c1b',
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c1b: [chPlan] },
      selectedChannelId: 'ch_plan_b',
      messagesByChannel: { ch_plan_b: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2c1b: [samplePlan] },
      selectedPlanId: 'plan_2c1b',
      planDetailsById: { plan_2c1b: samplePlanDetail },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(RightWorkbench), createElement(ReviewDialogs)),
      );

      // 1. Mod+Shift+\ (openFullReview) opens unified maximized RightWorkbench & toggles back
      await act(async () => {
        openFullReview();
        await flush(12);
      });
      assert.equal(useAppStore.getState().diffPaneCollapsed, false);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true);

      // 2. Reject hunk 0 -> calls setHunkDecision('rejected'), NEVER calls disk revertDiff!
      const rejectBtn0 = dom.container.querySelector(
        '.review-hunk button[data-decision="rejected"]',
      ) as HTMLButtonElement;
      assert.ok(rejectBtn0);
      await dom.click(rejectBtn0);
      await flush(6);
      assert.equal(revertCalls, 0, 'plan reject must NEVER invoke disk revertDiff');
      assert.equal(decisionCalls.at(-1)?.decision, 'rejected');

      // Clicking reject again clears decision (null)
      await dom.click(rejectBtn0);
      await flush(6);
      assert.equal(decisionCalls.at(-1)?.decision, null);

      // 3. Add file comment
      const commentInput = dom.container.querySelector('.review-comment-input') as HTMLInputElement;
      await dom.setInputValue(commentInput, '请补充边界断言');
      const commentBtn = Array.from(dom.container.querySelectorAll('.review-comment button')).find(
        (b) => b.textContent?.trim() === '评论',
      )!;
      await dom.click(commentBtn);
      assert.equal(commentPosts, 1);

      // 4. Bulk accept all pending -> requires bulkAck before merge enabled
      await dom.click(dom.container.querySelector('#btn-review-accept-all')!);
      await flush(12);
      const mergeBtn = dom.container.querySelector('#btn-review-merge') as HTMLButtonElement;
      assert.equal(mergeBtn.disabled, true, 'must require bulkAck after bulk accept');
      const bulkAckBox = dom.container.querySelector('#review-bulk-ack') as HTMLInputElement;
      assert.ok(bulkAckBox);
      await dom.click(bulkAckBox);
      assert.equal(mergeBtn.disabled, false);

      // 5. Drop dialog cancel -> 0 cancel writes
      await dom.click(dom.container.querySelector('#btn-review-drop')!);
      assert.ok(dom.container.querySelector('#drop-delivery-dialog'));
      await dom.click(
        Array.from(dom.container.querySelectorAll('#drop-delivery-dialog button')).find(
          (b) => b.textContent?.trim() === '取消',
        )!,
      );
      assert.equal(cancelCalls, 0);

      // 6. Merge receipt dialog cancel -> 0 merge writes; confirm double-click -> 1 merge write
      await dom.click(mergeBtn);
      assert.ok(dom.container.querySelector('#merge-receipt-dialog'));
      await dom.click(
        Array.from(dom.container.querySelectorAll('#merge-receipt-dialog button')).find(
          (b) => b.textContent?.trim() === '再看一遍',
        )!,
      );
      assert.equal(mergeCalls, 0);

      await dom.click(mergeBtn);
      const confirmMergeBtn = dom.container.querySelector(
        '#btn-merge-confirm',
      ) as HTMLButtonElement;
      // Fire two rapid clicks while merge is in-flight
      await act(async () => {
        confirmMergeBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }));
        confirmMergeBtn.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }));
        await flush(4);
      });
      assert.equal(mergeCalls, 1, 'duplicate click on confirm merge must only emit 1 POST');
      releaseMerge();
      await flush(10);
      assert.match(dom.container.textContent ?? '', /已合入 main/);

      // Mod+Shift+\ again exits maximized review cleanly
      await act(async () => {
        openFullReview();
        await flush();
      });
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, false);
    } finally {
      await dom.cleanup();
    }
  });

  it('closes review.open when clicking #btn-wb-maximize, prevents plan review leak onto other channels, and shows merge error inside MergeReceiptDialog', async () => {
    const planDiffPayload = {
      planId: 'plan_2c1b',
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: 'integration/plan_2c1b',
      dirtySnapshotCommit: null,
      files: [
        {
          path: 'src/plan-a.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          previousPath: null,
        },
      ],
      unifiedDiff: [
        'diff --git a/src/plan-a.ts b/src/plan-a.ts',
        '--- a/src/plan-a.ts',
        '+++ b/src/plan-a.ts',
        '@@ -1,1 +1,2 @@',
        ' ctx1',
        '+lineA',
      ].join('\n'),
      truncated: false,
    };

    const realPlanHunkKey = parsePlanDiffToScopedDiff('ws_2c1b', 'git', 'all_plan', {
      ...planDiffPayload,
      files: [
        {
          path: 'src/plan-a.ts',
          status: 'modified' as const,
          additions: 1,
          deletions: 0,
          previousPath: null,
        },
      ],
    }).files[0]!.hunks[0]!.hunkKey;
    let releaseFailingMerge!: () => void;
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_err',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/plans/plan_2c1b/diff')) {
          return makeJsonResponse(200, planDiffPayload);
        }
        if (url.includes('/api/plans/plan_2c1b/review')) {
          return makeJsonResponse(200, {
            planId: 'plan_2c1b',
            decisions: [
              {
                hunkKey: realPlanHunkKey,
                decision: 'accepted',
                updatedAt: '2026-12-14T00:01:00.000Z',
              },
            ],
            bulkAccepted: false,
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: [],
              conflictCheckSupported: true,
              checkedAt: '2026-12-14T00:01:00.000Z',
            },
          });
        }
        if (url.includes('/api/plans/plan_2c1b/merge') && init?.method === 'POST') {
          await new Promise<void>((r) => {
            releaseFailingMerge = r;
          });
          return makeJsonResponse(504, { message: '合入请求超时，请检查集成工作树后重试' });
        }
        if (url.endsWith('/api/plans/plan_2c1b')) {
          return makeJsonResponse(200, samplePlanDetail);
        }
        if (url.includes('/api/workspaces/ws_2c1b/diff')) {
          return makeJsonResponse(200, makeTwoHunkDiff());
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c1b',
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c1b: [chPlan, chWorktree] },
      selectedChannelId: 'ch_plan_b',
      messagesByChannel: { ch_plan_b: [], ch_wt: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2c1b: [samplePlan] },
      selectedPlanId: 'plan_2c1b',
      planDetailsById: { plan_2c1b: samplePlanDetail },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(RightWorkbench), createElement(ReviewDialogs)),
      );

      // Enter maximized review
      await act(async () => {
        openFullReview();
        await flush(12);
      });
      assert.equal(useReviewStore.getState().open, true);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, true);

      // Clicking #btn-wb-maximize with mouse must also close review.open (no ghost Esc layer)
      await dom.click(dom.container.querySelector('#btn-wb-maximize')!);
      assert.equal(useWorkbenchStore.getState().workbenchMaximized, false);
      assert.equal(useReviewStore.getState().open, false);

      // Re-open review on ch_plan_b, then switch to regular ch_wt -> ch_wt must NOT inherit plan_2c1b review!
      await act(async () => {
        openFullReview();
        await flush(12);
      });
      assert.equal(useReviewStore.getState().open, true);

      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_wt' });
        await flush(10);
      });
      assert.equal(
        dom.container.querySelector('.wb-all-changes-pane')?.getAttribute('data-diff-scope'),
        'working_tree',
        'Regular channel ch_wt must not inherit ch_plan_b reviewPlanId',
      );

      // Switch back to ch_plan_b, open MergeReceiptDialog, trigger timeout failure -> alert visible inside modal!
      await act(async () => {
        useChatStore.setState({ selectedChannelId: 'ch_plan_b' });
        await flush(10);
      });
      const hunkKey = useReviewStore.getState().diff?.files[0]?.hunks[0]?.hunkKey;
      assert.ok(hunkKey);
      await act(async () => {
        useReviewStore.setState({ decisions: { [hunkKey]: 'accepted' } });
      });
      await flush(6);
      await dom.click(dom.container.querySelector('#btn-review-merge')!);
      assert.ok(dom.container.querySelector('#merge-receipt-dialog'));

      await act(async () => {
        dom.container
          .querySelector('#btn-merge-confirm')!
          .dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true }));
        await flush(4);
      });
      // Backdrop click mid-flight must NOT close dialog while applying === true
      await dom.click(dom.container.querySelector('.modal-backdrop')!);
      assert.ok(
        dom.container.querySelector('#merge-receipt-dialog'),
        'backdrop click must not close mid-flight merge',
      );

      releaseFailingMerge();
      await flush(10);
      const modalAlert = dom.container.querySelector('#merge-receipt-dialog [role="alert"]');
      assert.ok(modalAlert, 'Merge failure error must be displayed inside MergeReceiptDialog');
      assert.match(modalAlert.textContent ?? '', /合入请求超时/);
    } finally {
      await dom.cleanup();
    }
  });

  it('A4/A5: isolates A->B->A hunkKey races, dedupes in-flight prepare, stops bulk accept on switch, preserves optimistic siblings on 503, and aborts confirmMerge on pre-submit degradation', async () => {
    resetStores();
    const planA: ExecutionPlan = {
      id: 'plan_race_a',
      workspaceId: 'ws_race',
      plannerChannelId: 'ch_race_a',
      requirementCardId: null,
      plannerAgentId: 'ag_1',
      title: 'Race Plan A',
      summary: 'A',
      status: 'ready_to_merge',
      targetBranch: 'main',
      baseRef: 'HEAD',
      baselineMode: 'clean_head',
      dirtySnapshotCommit: null,
      integrationBranch: 'integration/plan_race_a',
      integrationWorktreePath: '/tmp/wt/race_a',
      deliverySummary: null,
      verificationNotes: null,
      approvedAt: '2026-12-19T00:00:00.000Z',
      mergedAt: null,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const planB: ExecutionPlan = {
      ...planA,
      id: 'plan_race_b',
      plannerChannelId: 'ch_race_b',
      title: 'Race Plan B',
      integrationBranch: 'integration/plan_race_b',
      integrationWorktreePath: '/tmp/wt/race_b',
    };
    const twoHunkDiff = (planId: string) => ({
      planId,
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: `integration/${planId}`,
      dirtySnapshotCommit: null,
      files: [
        {
          path: 'src/shared.ts',
          status: 'modified',
          additions: 2,
          deletions: 0,
          previousPath: null,
        },
      ],
      unifiedDiff: [
        'diff --git a/src/shared.ts b/src/shared.ts',
        '--- a/src/shared.ts',
        '+++ b/src/shared.ts',
        '@@ -1,1 +1,2 @@',
        ' ctx1',
        '+lineA',
        '@@ -10,1 +11,2 @@',
        ' ctx2',
        '+lineB',
      ].join('\n'),
      truncated: false,
    });

    let releaseReq1!: () => void;
    let releaseReq2!: () => void;
    const req1Gate = new Promise<void>((r) => {
      releaseReq1 = r;
    });
    const req2Gate = new Promise<void>((r) => {
      releaseReq2 = r;
    });
    let releaseBulkFirst!: () => void;
    const bulkGate = new Promise<void>((r) => {
      releaseBulkFirst = r;
    });
    let releaseLate503!: () => void;
    const lateGate = new Promise<void>((r) => {
      releaseLate503 = r;
    });
    let mode: 'aba' | 'late503' | 'bulk_switch' | 'bulk_partial' | 'degraded_merge' = 'aba';
    const decisionPosts: Array<{ planId: string; hunkKey: string }> = [];
    let reviewLoads = 0;
    let mergePosts = 0;
    let conflictOnMergeVerify = false;
    const serverDecisionsByPlan = new Map<string, Map<string, 'accepted' | 'rejected'>>();

    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_a4_test',
      fetchImpl: async (url, init) => {
        if (url.endsWith('/api/plans/plan_race_a')) {
          return makeJsonResponse(200, {
            plan: planA,
            subtasks: [],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.endsWith('/api/plans/plan_race_b')) {
          return makeJsonResponse(200, {
            plan: planB,
            subtasks: [],
            runs: [],
            integrationWorktree: null,
            subtaskWorktrees: [],
          });
        }
        if (url.includes('/api/plans/plan_race_a/diff')) {
          return makeJsonResponse(200, twoHunkDiff('plan_race_a'));
        }
        if (url.includes('/api/plans/plan_race_b/diff')) {
          return makeJsonResponse(200, twoHunkDiff('plan_race_b'));
        }
        if (url.includes('/review')) {
          reviewLoads += 1;
          const pId = url.includes('plan_race_b') ? 'plan_race_b' : 'plan_race_a';
          const savedMap =
            serverDecisionsByPlan.get(pId) ?? new Map<string, 'accepted' | 'rejected'>();
          return makeJsonResponse(200, {
            planId: pId,
            decisions: Array.from(savedMap.entries()).map(([hunkKey, decision]) => ({
              hunkKey,
              decision,
              updatedAt: '2026-12-19T00:00:00.000Z',
            })),
            bulkAccepted: false,
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: conflictOnMergeVerify ? ['src/shared.ts'] : [],
              conflictCheckSupported: true,
              checkedAt: '2026-12-19T00:00:00.000Z',
            },
          });
        }
        if (url.includes('/decision') && init?.method === 'POST') {
          const m = /\/api\/plans\/([^/]+)\/hunks\/([^/]+)\/decision/.exec(url)!;
          const pId = m[1]!;
          const hk = Buffer.from(decodeURIComponent(m[2]!), 'base64url').toString('utf8');
          const parsedBody =
            typeof init?.body === 'string'
              ? (JSON.parse(init.body) as { decision?: 'accepted' | 'rejected' | null })
              : {};
          decisionPosts.push({ planId: pId, hunkKey: hk });
          const idx = decisionPosts.length;
          const saveDecision = (dec: 'accepted' | 'rejected' | null) => {
            const map =
              serverDecisionsByPlan.get(pId) ?? new Map<string, 'accepted' | 'rejected'>();
            if (dec === null) map.delete(hk);
            else map.set(hk, dec);
            serverDecisionsByPlan.set(pId, map);
            return Array.from(map.entries()).map(([k, v]) => ({
              hunkKey: k,
              decision: v,
              updatedAt: '2026-12-19T00:00:00.000Z',
            }));
          };
          if (mode === 'aba') {
            if (idx === 1) await req1Gate;
            else if (idx === 2) await req2Gate;
            return makeJsonResponse(200, {
              decisions: saveDecision(parsedBody.decision ?? (idx === 1 ? 'accepted' : 'rejected')),
            });
          }
          if (mode === 'late503') {
            if (idx === 1) {
              await lateGate;
              return makeJsonResponse(503, { message: 'Service Unavailable' });
            }
            return makeJsonResponse(200, {
              decisions: saveDecision(parsedBody.decision ?? 'accepted'),
            });
          }
          if (mode === 'bulk_switch') {
            if (idx === 1) await bulkGate;
            return makeJsonResponse(200, {
              decisions: saveDecision(parsedBody.decision ?? 'accepted'),
            });
          }
          if (mode === 'bulk_partial') {
            if (idx === 2) {
              return makeJsonResponse(503, { message: 'Transient 503' });
            }
            return makeJsonResponse(200, {
              decisions: saveDecision(parsedBody.decision ?? 'accepted'),
            });
          }
        }
        if (url.includes('/merge') && init?.method === 'POST') {
          mergePosts += 1;
          return makeJsonResponse(200, {
            plan: { ...planA, status: 'merged' },
            mergedCommit: 'abc1234',
            targetBranch: 'main',
            skippedHunkCount: 0,
            retainedIntegrationWorktreePath: null,
            cleanedWorktreePaths: [],
          });
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    // 1. In-flight prepare deduplication for same planId
    await Promise.all([
      useReviewStore.getState().prepare('plan_race_a', 'ws_race', 'ch_race_a'),
      useReviewStore.getState().prepare('plan_race_a', 'ws_race', 'ch_race_a'),
    ]);
    assert.equal(reviewLoads, 1, 'Concurrent prepare for same planId must deduplicate');
    const hk0 = useReviewStore.getState().diff!.files[0]!.hunks[0]!.hunkKey;
    const hk1 = useReviewStore.getState().diff!.files[0]!.hunks[1]!.hunkKey;

    // 2. A -> B -> A same hunkKey race: stale req1 resolution must NOT clear req2 pendingHunkKeys
    const p1 = useReviewStore.getState().setHunkDecision(hk0, 'accepted');
    await useReviewStore.getState().prepare('plan_race_b', 'ws_race', 'ch_race_b');
    await useReviewStore.getState().prepare('plan_race_a', 'ws_race', 'ch_race_a');
    const p2 = useReviewStore.getState().setHunkDecision(hk0, 'rejected');
    releaseReq1();
    await p1;
    assert.equal(
      useReviewStore.getState().pendingHunkKeys[hk0],
      true,
      'Stale req1 must not clear req2 pending flag',
    );
    releaseReq2();
    await p2;
    assert.equal(useReviewStore.getState().pendingHunkKeys[hk0], undefined);
    assert.equal(useReviewStore.getState().decisions[hk0], 'rejected');

    // 3. Single-key rollback preserves sibling optimistic decision + late 503 never pollutes new plan
    mode = 'late503';
    decisionPosts.length = 0;
    useReviewStore.getState().reset();
    await useReviewStore.getState().prepare('plan_race_a', 'ws_race', 'ch_race_a');
    const pSlow503 = useReviewStore
      .getState()
      .setHunkDecision(hk0, 'accepted')
      .catch(() => 'rejected');
    const pFastOk = useReviewStore.getState().setHunkDecision(hk1, 'accepted');
    await pFastOk;
    await useReviewStore.getState().prepare('plan_race_b', 'ws_race', 'ch_race_b');
    releaseLate503();
    assert.equal(await pSlow503, 'rejected');
    assert.equal(useReviewStore.getState().planId, 'plan_race_b');
    assert.equal(
      useReviewStore.getState().error,
      null,
      'Late 503 from plan_a must not set error on plan_b',
    );

    // 4. acceptAllPending mid-loop plan switch stops submitting remaining hunks
    mode = 'bulk_switch';
    decisionPosts.length = 0;
    serverDecisionsByPlan.clear();
    useReviewStore.getState().reset();
    await useReviewStore.getState().prepare('plan_race_a', 'ws_race', 'ch_race_a');
    const bulkPromise = useReviewStore.getState().acceptAllPending();
    await flush(2);
    await useReviewStore.getState().prepare('plan_race_b', 'ws_race', 'ch_race_b');
    releaseBulkFirst();
    await bulkPromise;
    assert.equal(decisionPosts.length, 1, 'Mid-loop plan switch must abort remaining bulk posts');
    assert.equal(useReviewStore.getState().bulkAccepting, false);

    // 5. Partial bulk failure reports remaining failed count & keeps succeeded decision
    mode = 'bulk_partial';
    decisionPosts.length = 0;
    serverDecisionsByPlan.clear();
    useReviewStore.getState().reset();
    await useReviewStore.getState().prepare('plan_race_a', 'ws_race', 'ch_race_a');
    await useReviewStore.getState().acceptAllPending();
    assert.match(useReviewStore.getState().error ?? '', /1 项已保存，1 项失败/);

    // 6. confirmMerge re-fetches readiness before submitting and aborts with 0 POSTs if conflict appeared
    serverDecisionsByPlan.set(
      'plan_race_a',
      new Map([
        [hk0, 'accepted'],
        [hk1, 'accepted'],
      ]),
    );
    useReviewStore.setState({ decisions: { [hk0]: 'accepted', [hk1]: 'accepted' }, error: null });
    conflictOnMergeVerify = true;
    await assert.rejects(() => useReviewStore.getState().confirmMerge());
    assert.equal(
      mergePosts,
      0,
      'confirmMerge must fire 0 POSTs when pre-submit readiness shows new conflict',
    );

    // 7. C1: confirmMerge fails closed when authoritative server returns decisions: []
    conflictOnMergeVerify = false;
    serverDecisionsByPlan.set('plan_race_a', new Map());
    useReviewStore.setState({ decisions: { [hk0]: 'accepted', [hk1]: 'accepted' }, error: null });
    await assert.rejects(() => useReviewStore.getState().confirmMerge());
    assert.equal(
      mergePosts,
      0,
      'confirmMerge must not trust stale client decisions when server returns []',
    );
  });

  it('refreshes review totals and merge gate immediately after a single hunk accept (no reload) [O-2/CU-10]', async () => {
    const planDiffPayload = {
      planId: 'plan_2c1b',
      subtaskId: null,
      baseRef: 'HEAD',
      headRef: 'integration/plan_2c1b',
      dirtySnapshotCommit: null,
      files: [
        {
          path: 'src/plan-a.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          previousPath: null,
        },
      ],
      unifiedDiff: [
        'diff --git a/src/plan-a.ts b/src/plan-a.ts',
        '--- a/src/plan-a.ts',
        '+++ b/src/plan-a.ts',
        '@@ -1,1 +1,2 @@',
        ' ctx1',
        '+lineA',
      ].join('\n'),
      truncated: false,
    };

    const decisionsMap: Record<string, 'accepted' | 'rejected'> = {};
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok_o2',
      fetchImpl: async (url, init) => {
        if (url.includes('/api/plans/plan_2c1b/diff')) {
          return makeJsonResponse(200, planDiffPayload);
        }
        if (url.includes('/api/plans/plan_2c1b/review')) {
          return makeJsonResponse(200, {
            planId: 'plan_2c1b',
            decisions: Object.entries(decisionsMap).map(([hunkKey, decision]) => ({
              hunkKey,
              decision,
              updatedAt: '2026-12-14T00:01:00.000Z',
            })),
            bulkAccepted: false,
            mergeReadiness: {
              mainAhead: 0,
              conflictFiles: [],
              conflictCheckSupported: true,
              checkedAt: '2026-12-14T00:01:00.000Z',
            },
          });
        }
        if (url.includes('/hunks/') && url.endsWith('/decision')) {
          const encodedKey = url.split('/hunks/')[1]!.split('/decision')[0]!;
          const rawKey = Buffer.from(decodeURIComponent(encodedKey), 'base64url').toString('utf8');
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          const decision = body.decision as 'accepted' | 'rejected' | null;
          if (decision === null) delete decisionsMap[rawKey];
          else decisionsMap[rawKey] = decision;
          return makeJsonResponse(200, {
            planId: 'plan_2c1b',
            hunkKey: rawKey,
            decision,
            decisions: Object.entries(decisionsMap).map(([hunkKey, d]) => ({
              hunkKey,
              decision: d,
              updatedAt: '2026-12-14T00:01:00.000Z',
            })),
          });
        }
        if (url.endsWith('/api/plans/plan_2c1b')) {
          return makeJsonResponse(200, samplePlanDetail);
        }
        return makeJsonResponse(200, {});
      },
    });
    setSharedApiClient(api);

    useAppStore.setState({
      workspaces: [sampleWs],
      selectedWorkspaceId: 'ws_2c1b',
      diffPaneCollapsed: true,
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_2c1b: [chPlan] },
      selectedChannelId: 'ch_plan_b',
      messagesByChannel: { ch_plan_b: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_2c1b: [samplePlan] },
      selectedPlanId: 'plan_2c1b',
      planDetailsById: { plan_2c1b: samplePlanDetail },
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(RightWorkbench), createElement(ReviewDialogs)),
      );

      await act(async () => {
        openFullReview();
        await flush(12);
      });

      const counts = () =>
        dom.container.querySelector('#review-decision-counts')?.textContent ?? '';
      const gateWhy = () => dom.container.querySelector('#review-gate-why')?.textContent ?? '';
      const mergeBtn = () =>
        dom.container.querySelector('#btn-review-merge') as HTMLButtonElement | null;

      assert.match(counts(), /0 接受/);
      assert.match(counts(), /1 未看/);
      assert.equal(
        mergeBtn()?.disabled,
        true,
        'merge button must be disabled before the hunk is decided',
      );
      assert.match(gateWhy(), /还有 1 个 hunk 未决定/);

      const acceptBtn = dom.container.querySelector(
        '.review-hunk button[data-decision="accepted"]',
      ) as HTMLButtonElement;
      assert.ok(acceptBtn, 'accept button must exist');
      await dom.click(acceptBtn);
      await flush(6);

      assert.match(counts(), /1 接受/);
      assert.match(counts(), /0 未看/);
      assert.equal(
        mergeBtn()?.disabled,
        false,
        'merge button must unlock immediately after the single hunk accept',
      );
      assert.equal(gateWhy(), '', 'merge gate reason must clear without reload');
      assert.deepEqual(useReviewStore.getState().decisions, {
        'legacy-src/plan-a.ts-0': 'accepted',
      });
    } finally {
      await dom.cleanup();
    }
  });
});
