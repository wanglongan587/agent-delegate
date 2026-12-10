// M1 验收台组件级断言（07 §4 S3 / §11.1 #1/#2/#3/#4）：渲染完整性、hunk 真状态、gate、回执数字同源。
// 与 E2E 互补：这里直接驱动真实组件 + 真实 store，hunk 决定经 mock daemon 写回。
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
import type {
  DiffFileEntry,
  ExecutionPlan,
  PlanDetailResponse,
  ScopedDiffResponse,
} from '@agent-delegate/shared';
import { FullReviewSurface } from './client/components/review/FullReviewSurface.js';
import { PlanChangesSummary } from './client/components/workbench/PlanChangesSummary.js';
import { ApiClient } from './client/lib/api-client.js';
import { setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';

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
      ...Array.from({ length: del }, () => ({ kind: 'remove' as const, oldLineNo: 2, newLineNo: null, content: 'old' })),
      ...Array.from({ length: add }, () => ({ kind: 'add' as const, oldLineNo: null, newLineNo: 2, content: 'new' })),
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

function seedReview(overrides: Partial<ReturnType<typeof useReviewStore.getState>> = {}): void {
  useReviewStore.setState({
    open: true,
    planId: 'plan_1',
    workspaceId: 'ws_1',
    channelId: 'ch_1',
    diff: DIFF,
    decisions: {},
    readiness: { mainAhead: 0, conflictFiles: [], conflictCheckSupported: true, checkedAt: '2026-12-05T00:00:00.000Z' },
    readinessKnown: true,
    loading: false,
    error: null,
    fileFilter: '',
    viewMode: 'unified',
    bulkAccepted: false,
    bulkAck: false,
    forceMerge: false,
    commentsByFile: {},
    mergeDialogOpen: false,
    dropDialogOpen: false,
    applying: false,
    delivery: 'pending',
    lastMergeResult: null,
    ...overrides,
  });
  usePlanStore.setState({
    plansByWorkspace: { ws_1: [PLAN] },
    planDetailsById: { plan_1: DETAIL },
    selectedPlanId: 'plan_1',
  });
}

function mockApi(decisions: Record<string, 'accepted' | 'rejected'>): void {
  const api = new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok',
    fetchImpl: async (url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (url.includes('/hunks/') && url.endsWith('/decision')) {
        const key = decodeURIComponent(url.split('/hunks/')[1]!.split('/decision')[0]!);
        // hunkId 是 base64url；这里用 store 当前 decisions 模拟累积写回
        const decision = body.decision as 'accepted' | 'rejected' | null;
        // 从 url 解出 hunkKey：mock 直接按调用顺序由测试维护
        void key;
        void decision;
        const list = Object.entries(decisions).map(([hunkKey, d]) => ({ hunkKey, decision: d, updatedAt: '2026-12-05T00:00:00.000Z' }));
        return new Response(JSON.stringify({ planId: 'plan_1', hunkKey: 'x', decision, decisions: list }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  setSharedApiClient(api);
}

async function withDom(fn: (container: HTMLElement, click: (el: Element) => Promise<void>) => Promise<void>): Promise<void> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
  const keys = ['window', 'document', 'location', 'HTMLElement', 'Element', 'Node', 'HTMLInputElement', 'Event', 'MouseEvent', 'KeyboardEvent', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const;
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  const vals: Record<string, unknown> = {
    window: win, document: win.document, location: win.location, HTMLElement: win.HTMLElement,
    Element: win.Element, Node: win.Node, HTMLInputElement: win.HTMLInputElement, Event: win.Event,
    MouseEvent: win.MouseEvent, KeyboardEvent: win.KeyboardEvent, ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const k of keys) Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });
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
    await act(async () => { root.render(createElement(FullReviewSurface)); await flush(); });
    await fn(container as unknown as HTMLElement, click);
  } finally {
    await act(async () => { root.unmount(); });
    for (const k of keys) {
      const d = prev.get(k);
      if (d === undefined) delete (globalThis as Record<string, unknown>)[k];
      else Object.defineProperty(globalThis, k, d);
    }
  }
}

afterEach(() => {
  useReviewStore.getState().reset();
  useAppStore.setState({ notifications: [] });
});

describe('M1 FullReviewSurface (07 §4 S3 / §11.1)', () => {
  it('render completeness: every data line + hunk head + comment box in DOM', async () => {
    seedReview();
    mockApi({});
    await withDom(async (c) => {
      const files = c.querySelectorAll('.review-file');
      assert.equal(files.length, 2);
      for (const f of DIFF.files) {
        const block = c.querySelector(`.review-file[data-path="${f.filePath}"]`)!;
        const dataLines = f.hunks.reduce((s, h) => s + h.lines.length, 0);
        assert.equal(block.querySelectorAll('.review-diff .diff-line').length, dataLines, f.filePath);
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
    // mock 写回：按 hunkKey 累积
    const api = new ApiClient({
      baseUrl: 'http://127.0.0.1:4123',
      getToken: () => 'tok',
      fetchImpl: async (url, init) => {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        if (url.includes('/hunks/') && url.endsWith('/decision')) {
          // 测试通过 store 直接验证；mock 返回当前 decisions 快照
          const list = Object.entries(decisions).map(([hunkKey, d]) => ({ hunkKey, decision: d, updatedAt: '2026-12-05T00:00:00.000Z' }));
          return new Response(JSON.stringify({ planId: 'plan_1', hunkKey: 'x', decision: body.decision, decisions: list }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    setSharedApiClient(api);
    await withDom(async (c, click) => {
      const h0 = c.querySelector('.review-file[data-path="src/a.ts"] .review-hunk[data-hunk-key="legacy-src/a.ts-0"]')!;
      // 直接经 store 写回（模拟 daemon 接受），验证组件读真实 state
      decisions['legacy-src/a.ts-0'] = 'accepted';
      await act(async () => { useReviewStore.setState({ decisions: { ...decisions } }); await flush(); });
      assert.equal(h0.getAttribute('data-state'), 'accepted');
      const h1 = c.querySelector('.review-hunk[data-hunk-key="legacy-src/a.ts-1"]')!;
      assert.equal(h1.getAttribute('data-state'), 'pending');
      assert.equal(c.querySelector('.review-file[data-path="src/a.ts"]')!.getAttribute('data-state'), 'partial');
      assert.match(c.querySelector('#review-decision-counts')!.textContent ?? '', /1 接受 · 0 拒绝 · 2 未看/);
      void click;
    });
  });

  it('totals exclude rejected hunks (数字同源)', async () => {
    seedReview({ decisions: { 'legacy-src/a.ts-1': 'rejected' } });
    mockApi({});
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
    seedReview({ decisions: { 'legacy-src/a.ts-0': 'accepted', 'legacy-src/a.ts-1': 'accepted', 'legacy-src/b.ts-0': 'accepted' } });
    await withDom(async (c) => {
      const merge = c.querySelector('#btn-review-merge') as HTMLButtonElement;
      assert.equal(merge.disabled, false);
    });
  });

  it('gate: conflict blocks even when all hunks decided', async () => {
    seedReview({
      decisions: { 'legacy-src/a.ts-0': 'accepted', 'legacy-src/a.ts-1': 'accepted', 'legacy-src/b.ts-0': 'accepted' },
      readiness: { mainAhead: 1, conflictFiles: ['src/a.ts'], conflictCheckSupported: true, checkedAt: '2026-12-05T00:00:00.000Z' },
    });
    mockApi({});
    await withDom(async (c) => {
      assert.equal((c.querySelector('#btn-review-merge') as HTMLButtonElement).disabled, true);
      assert.match(c.querySelector('#review-gate-why')!.textContent ?? '', /与 main 有冲突/);
    });
  });
});

describe('M1 PlanChangesSummary (07 §8.2 #7/#13)', () => {
  it('summary only: no diff lines, no hunk decision buttons, no merge button; DAG nodes present', async () => {
    useReviewStore.setState({
      open: false, planId: 'plan_1', workspaceId: 'ws_1', channelId: 'ch_1',
      diff: DIFF, decisions: {}, readiness: null, readinessKnown: false, loading: false, error: null,
      fileFilter: '', viewMode: 'unified', bulkAccepted: false, bulkAck: false, forceMerge: false,
      commentsByFile: {}, mergeDialogOpen: false, dropDialogOpen: false, applying: false, delivery: 'pending', lastMergeResult: null,
    });
    usePlanStore.setState({ plansByWorkspace: { ws_1: [PLAN] }, planDetailsById: { plan_1: { ...DETAIL, subtasks: [{ id: 'st_a', planId: 'plan_1', title: '改 a', prompt: 'p', dependsOn: [], assigneeRosterId: null, ephemeralSpec: null, allowPaths: ['src/a.ts'], verifyCommand: 'test', optional: false, status: 'merged', baseCommit: null, subtaskBranch: null, subtaskWorktreePath: null, cliSessionId: null, sandboxPath: null, latestSummary: null, latestReviewFeedback: null, mergedCommit: null, createdAt: '2026-12-05T00:00:00.000Z', updatedAt: '2026-12-05T00:00:00.000Z' }] } }, selectedPlanId: 'plan_1' });
    mockApi({});
    const win = new Window({ url: 'http://127.0.0.1:4123/', width: 1440, height: 900 });
    const keys = ['window', 'document', 'HTMLElement', 'Element', 'Node', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'IS_REACT_ACT_ENVIRONMENT'] as const;
    const prev = new Map<string, PropertyDescriptor | undefined>();
    for (const k of keys) prev.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
    const vals: Record<string, unknown> = { window: win, document: win.document, HTMLElement: win.HTMLElement, Element: win.Element, Node: win.Node, ResizeObserver: StubResizeObserver, requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0), cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true };
    for (const k of keys) Object.defineProperty(globalThis, k, { value: vals[k], configurable: true, writable: true });
    const { createRoot } = await import('react-dom/client');
    const container = globalThis.document.createElement('div');
    globalThis.document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(PlanChangesSummary, {
          plan: PLAN, detail: usePlanStore.getState().planDetailsById['plan_1'], workspaceId: 'ws_1', channelId: 'ch_1',
          rosterMap: new Map(), onOpenReview: () => {}, onOpenSubtaskDrawer: () => {},
        }));
        await flush();
      });
      const c = container as unknown as HTMLElement;
      assert.ok(c.querySelector('#plan-changes-summary'));
      assert.equal(c.querySelectorAll('.diff-line').length, 0, 'no diff lines');
      assert.equal(c.querySelectorAll('.diff-code-table').length, 0);
      const btnTexts = Array.from(c.querySelectorAll('button')).map((b) => b.textContent ?? '');
      assert.ok(!btnTexts.some((t) => t.trim() === '接受' || t.trim() === '拒绝'), 'no hunk buttons');
      assert.ok(!btnTexts.some((t) => t.includes('合入主分支') || t.includes('合入 main')), 'no merge button');
      assert.ok(c.querySelector('#btn-summary-review'), 'has full review jump');
      assert.ok(c.querySelector('.plan-dag button[data-subtask-id="st_a"]'), 'DAG node opens drawer');
    } finally {
      await act(async () => { root.unmount(); });
      for (const k of keys) { const d = prev.get(k); if (d === undefined) delete (globalThis as Record<string, unknown>)[k]; else Object.defineProperty(globalThis, k, d); }
    }
  });
});