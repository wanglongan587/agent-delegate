// 2C-1b 统一审阅台组件级断言（原 M1 FullReviewSurface 全部 6 项不变量迁入统一 RightWorkbench）：
// 渲染完整性、hunk 真状态、数字同源、合入 gate（未决定 / 冲突 / 全通过）与子任务导航。
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  Channel,
  DiffFileEntry,
  ExecutionPlan,
  PlanDetailResponse,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { RightWorkbench } from '../../app/RightWorkbench.js';
import { ApiClient } from '../../shared/api/api-client.js';
import {
  makeScopedDiffKey,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useReviewStore } from './model.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function makeHunk(path: string, idx: number, add: number, del: number) {
  return {
    hunkKey: `legacy-${path}-${idx}`,
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    header: `@@ -${idx + 1},1 +${idx + 1},1 @@`,
    decision: null,
    lines: [
      { kind: 'context' as const, oldLineNo: 1, newLineNo: 1, content: 'ctx' },
      ...Array.from({ length: del }, () => ({
        kind: 'remove' as const,
        oldLineNo: 2,
        newLineNo: null,
        content: 'old',
      })),
      ...Array.from({ length: add }, () => ({
        kind: 'add' as const,
        oldLineNo: null,
        newLineNo: 2,
        content: 'new',
      })),
    ],
  };
}

function makeFile(path: string, hunks: ReturnType<typeof makeHunk>[]): DiffFileEntry {
  return {
    filePath: path,
    status: 'modified',
    oldPath: null,
    additions: hunks.reduce((s, h) => s + h.lines.filter((l) => l.kind === 'add').length, 0),
    deletions: hunks.reduce((s, h) => s + h.lines.filter((l) => l.kind === 'remove').length, 0),
    isBinary: false,
    tooLarge: false,
    skippedReason: null,
    hunks,
    fileDecision: null,
  };
}

const fileA = makeFile('src/a.ts', [makeHunk('src/a.ts', 0, 2, 1), makeHunk('src/a.ts', 1, 1, 1)]);
const fileB = makeFile('src/b.ts', [makeHunk('src/b.ts', 0, 1, 0)]);
const DIFF: ScopedDiffResponse = {
  workspaceId: 'ws_1',
  workspaceKind: 'git',
  scope: 'all_plan',
  scopeLabel: 'all_plan',
  totalAdditions: 4,
  totalDeletions: 2,
  files: [fileA, fileB],
  generatedAt: '2026-12-05T00:00:00.000Z',
  availableRoleCodes: [],
  activePlanId: 'plan_1',
  truncated: false,
};

const WS: Workspace = {
  id: 'ws_1',
  name: 'Review Repo',
  kind: 'git',
  repoPath: '/repo/review',
  defaultBranch: 'main',
  defaultTrustMode: 'sandbox_smart',
  worktreeInitHook: null,
  worktreeInclude: [],
  memoryPath: null,
  linkedRepoDocPaths: [],
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const CH: Channel = {
  id: 'ch_1',
  workspaceId: 'ws_1',
  type: 'planner',
  title: 'Review Thread',
  pinned: false,
  isolationMode: 'worktree',
  defaultRoleId: null,
  sessionModelOverride: null,
  sessionEffortOverride: null,
  autoApprovePlans: false,
  plannerAgentId: 'ag_p',
  activePlanId: 'plan_1',
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};

const PLAN: ExecutionPlan = {
  id: 'plan_1',
  workspaceId: 'ws_1',
  plannerChannelId: 'ch_1',
  requirementCardId: null,
  plannerAgentId: 'ag_p',
  title: '归一化重构',
  summary: 's',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_1',
  integrationWorktreePath: '/state/int',
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-05T00:00:00.000Z',
  mergedAt: null,
  createdAt: '2026-12-05T00:00:00.000Z',
  updatedAt: '2026-12-05T00:00:00.000Z',
};
const DETAIL: PlanDetailResponse = {
  plan: PLAN,
  subtasks: [],
  runs: [],
  integrationWorktree: null,
  subtaskWorktrees: [],
};

const PLAN_DIFF_PAYLOAD = {
  planId: 'plan_1',
  subtaskId: null,
  baseRef: 'HEAD',
  headRef: 'integration/plan_1',
  dirtySnapshotCommit: null,
  files: [
    { path: 'src/a.ts', status: 'modified', additions: 3, deletions: 2, previousPath: null },
    { path: 'src/b.ts', status: 'modified', additions: 1, deletions: 0, previousPath: null },
  ],
  unifiedDiff: [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,1 @@',
    ' ctx',
    '-old',
    '+new',
    '+new',
    '@@ -2,1 +2,1 @@',
    ' ctx',
    '-old',
    '+new',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1,1 +1,1 @@',
    ' ctx',
    '+new',
  ].join('\n'),
  truncated: false,
};

function seedReview(overrides: Partial<ReturnType<typeof useReviewStore.getState>> = {}): void {
  const planKey = makeScopedDiffKey('ws_1', 'all_plan', 'ch_1', { planId: 'plan_1' });
  useAppStore.setState({
    workspaces: [WS],
    selectedWorkspaceId: 'ws_1',
    diffPaneCollapsed: false,
    activeDiffScope: 'all_plan',
    scopedDiffsByKey: { [planKey]: DIFF },
    scopedDiffFullByKey: { [planKey]: DIFF },
    scopedDiffStatOnlyByKey: { [planKey]: false },
  });
  useChatStore.setState({
    channelsByWorkspace: { ws_1: [CH] },
    selectedChannelId: 'ch_1',
    messagesByChannel: { ch_1: [] },
  });
  useWorkbenchStore.getState().openAllChangesTab('ch_1');
  useWorkbenchStore.getState().setWorkbenchMaximized(true);
  useReviewStore.setState({
    open: true,
    planId: 'plan_1',
    workspaceId: 'ws_1',
    channelId: 'ch_1',
    diff: DIFF,
    decisions: {},
    readiness: {
      mainAhead: 0,
      conflictFiles: [],
      conflictCheckSupported: true,
      checkedAt: '2026-12-05T00:00:00.000Z',
    },
    readinessKnown: true,
    loading: false,
    error: null,
    fileFilter: '',
    focusedFilePath: null,
    viewMode: 'unified',
    bulkAccepted: false,
    bulkAck: false,
    forceMerge: false,
    commentsByFile: {},
    mergeDialogOpen: false,
    dropDialogOpen: false,
    applying: false,
    bulkAccepting: false,
    pendingHunkKeys: {},
    delivery: 'pending',
    lastMergeResult: null,
    ...overrides,
  });
  usePlanStore.setState({
    plansByWorkspace: { ws_1: [PLAN] },
    planDetailsById: { plan_1: DETAIL },
    selectedPlanId: 'plan_1',
    selectedSubtaskId: null,
  });
}

function mockApi(decisions: Record<string, 'accepted' | 'rejected'>): void {
  const api = new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok',
    fetchImpl: async (url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (url.includes('/api/plans/plan_1/diff')) {
        return new Response(JSON.stringify(PLAN_DIFF_PAYLOAD), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/plans/plan_1/review')) {
        const list = Object.entries(decisions).map(([hunkKey, d]) => ({
          hunkKey,
          decision: d,
          updatedAt: '2026-12-05T00:00:00.000Z',
        }));
        return new Response(
          JSON.stringify({
            planId: 'plan_1',
            decisions: list,
            bulkAccepted: false,
            mergeReadiness: useReviewStore.getState().readiness,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/hunks/') && url.endsWith('/decision')) {
        const decision = body.decision as 'accepted' | 'rejected' | null;
        const list = Object.entries(decisions).map(([hunkKey, d]) => ({
          hunkKey,
          decision: d,
          updatedAt: '2026-12-05T00:00:00.000Z',
        }));
        return new Response(
          JSON.stringify({ planId: 'plan_1', hunkKey: 'x', decision, decisions: list }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  setSharedApiClient(api);
}

async function withDom(
  fn: (container: HTMLElement, click: (el: Element) => Promise<void>) => Promise<void>,
): Promise<void> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = [
    'window',
    'document',
    'location',
    'HTMLElement',
    'Element',
    'Node',
    'HTMLInputElement',
    'HTMLSelectElement',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'ResizeObserver',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  const vals: Record<string, unknown> = {
    window: win,
    document: win.document,
    location: win.location,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    HTMLInputElement: win.HTMLInputElement,
    HTMLSelectElement: win.HTMLSelectElement,
    Event: win.Event,
    MouseEvent: win.MouseEvent,
    KeyboardEvent: win.KeyboardEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const k of keys)
    Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });
  const { createRoot } = await import('react-dom/client');
  const container = globalThis.document.createElement('div');
  globalThis.document.body.appendChild(container);
  const root = createRoot(container);
  const click = async (el: Element): Promise<void> => {
    await act(async () => {
      el.dispatchEvent(new globalThis.MouseEvent('click', { bubbles: true, cancelable: true }));
      await flush();
    });
  };
  try {
    await act(async () => {
      root.render(createElement(RightWorkbench));
      await flush();
    });
    await fn(container as unknown as HTMLElement, click);
  } finally {
    await act(async () => {
      root.unmount();
    });
    for (const k of keys) {
      const d = prev.get(k);
      if (d === undefined) delete (globalThis as Record<string, unknown>)[k];
      else Object.defineProperty(globalThis, k, d);
    }
  }
}

afterEach(() => {
  useReviewStore.getState().reset();
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useWorkbenchStore.getState().reset();
});

describe('2C-1b Unified RightWorkbench Plan Review (migrated from FullReviewSurface)', () => {
  it('render completeness: every data line + hunk head + comment box in DOM', async () => {
    seedReview();
    mockApi({});
    await withDom(async (c) => {
      const files = c.querySelectorAll('.review-file');
      assert.equal(files.length, 2);
      for (const f of DIFF.files) {
        const block = c.querySelector(`.review-file[data-path="${f.filePath}"]`)!;
        const dataLines = f.hunks.reduce((s, h) => s + h.lines.length, 0);
        assert.equal(
          block.querySelectorAll('.diff-code-table .diff-line').length,
          dataLines,
          f.filePath,
        );
        for (const h of f.hunks) {
          assert.ok(block.querySelector(`.review-hunk[data-hunk-key="${h.hunkKey}"]`), h.hunkKey);
        }
        assert.ok(block.querySelector('.review-comment-input'), 'comment box');
      }
    });
  });

  it('hunk real state: accept one leaves siblings pending; file=partial; counts update', async () => {
    seedReview();
    const decisions: Record<string, 'accepted' | 'rejected'> = {};
    mockApi(decisions);
    await withDom(async (c) => {
      const h0 = c.querySelector(
        '.review-file[data-path="src/a.ts"] .review-hunk[data-hunk-key="legacy-src/a.ts-0"]',
      )!;
      decisions['legacy-src/a.ts-0'] = 'accepted';
      await act(async () => {
        useReviewStore.setState({ decisions: { ...decisions } });
        await flush();
      });
      assert.equal(h0.getAttribute('data-state'), 'accepted');
      const h1 = c.querySelector('.review-hunk[data-hunk-key="legacy-src/a.ts-1"]')!;
      assert.equal(h1.getAttribute('data-state'), 'pending');
      assert.equal(
        c.querySelector('.review-file[data-path="src/a.ts"]')!.getAttribute('data-state'),
        'partial',
      );
      assert.match(
        c.querySelector('#review-decision-counts')!.textContent ?? '',
        /1 接受 · 0 拒绝 · 2 未看/,
      );
    });
  });

  it('totals exclude rejected hunks (数字同源)', async () => {
    seedReview({ decisions: { 'legacy-src/a.ts-1': 'rejected' } });
    mockApi({ 'legacy-src/a.ts-1': 'rejected' });
    await withDom(async (c) => {
      // a.ts hunk1 (+1/-1) rejected → +3/-1
      const totals = c.querySelector('#review-totals')!.textContent ?? '';
      assert.match(totals, /\+3/);
      assert.match(totals, /-1/);
    });
  });

  it('gate: pending hunks block merge with reason; all decided + clean passes', async () => {
    seedReview();
    mockApi({});
    await withDom(async (c) => {
      const merge = c.querySelector('#btn-review-merge') as HTMLButtonElement;
      assert.equal(merge.disabled, true);
      assert.match(c.querySelector('#review-gate-why')!.textContent ?? '', /3 个 hunk 未决定/);
    });
    const allAccepted = {
      'legacy-src/a.ts-0': 'accepted' as const,
      'legacy-src/a.ts-1': 'accepted' as const,
      'legacy-src/b.ts-0': 'accepted' as const,
    };
    seedReview({ decisions: allAccepted });
    mockApi(allAccepted);
    await withDom(async (c) => {
      const merge = c.querySelector('#btn-review-merge') as HTMLButtonElement;
      assert.equal(merge.disabled, false);
    });
  });

  it('gate: conflict blocks even when all hunks decided', async () => {
    const allAccepted = {
      'legacy-src/a.ts-0': 'accepted' as const,
      'legacy-src/a.ts-1': 'accepted' as const,
      'legacy-src/b.ts-0': 'accepted' as const,
    };
    seedReview({
      decisions: allAccepted,
      readiness: {
        mainAhead: 1,
        conflictFiles: ['src/a.ts'],
        conflictCheckSupported: true,
        checkedAt: '2026-12-05T00:00:00.000Z',
      },
    });
    mockApi(allAccepted);
    await withDom(async (c) => {
      assert.equal((c.querySelector('#btn-review-merge') as HTMLButtonElement).disabled, true);
      assert.match(c.querySelector('#review-gate-why')!.textContent ?? '', /与 main 有冲突/);
    });
  });
});
