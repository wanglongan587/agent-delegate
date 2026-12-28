import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type {
  Channel,
  ExecutionPlan,
  PlanDetailResponse,
  PlanDiffResponse,
  RosterAgent,
  ScopedDiffResponse,
  Workspace,
} from '@agent-delegate/contracts';
import { parsePlanDiffToScopedDiff } from '@agent-delegate/contracts';
import { Window } from 'happy-dom';
import { act, createElement, type ReactElement } from 'react';
import type { Root } from 'react-dom/client';
import { WorkspaceCommandPalette } from '../../app/WorkspaceCommandPalette.js';
import { LeftSidebar } from '../../app/LeftSidebar.js';
import { RightWorkbench } from '../../app/RightWorkbench.js';
import { MergeReceiptDialog } from './components/MergeReceiptDialog.js';
import { ReviewDialogs } from './index.js';
import { CenterEditorialStream } from '../thread-stream/index.js';
import { ApiClient } from '../../shared/api/api-client.js';
import { SESSION_STORAGE_TOKEN_KEY } from '../../shared/api/auth.js';
import { clearInFlightDiffRequests } from '../../shared/lib/diff-adapter.js';
import type { DeliveryInboxCard } from '../../shared/lib/inbox-model.js';
import { resolveChannelPlan } from '../../shared/lib/plan-selector.js';
import {
  getSharedWsClient,
  setSharedApiClient,
  useAppStore,
} from '../../shared/state/app-store.js';
import { useChatStore } from '../thread-stream/model.js';
import { useInboxStore } from '../../app/inbox/inbox-store.js';
import { usePaletteStore } from '../../shared/state/palette-store.js';
import { usePlanStore } from '../plan-dag/model.js';
import { useReviewStore } from './model.js';
import { useRoomCardsStore } from '../rfc-room/model.js';
import { useSystemLogStore } from '../thread-stream/model.js';
import { useWorkbenchStore } from '../file-workbench/model.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = '2026-12-20T05:00:00.000Z';
const LATER = '2026-12-20T05:05:00.000Z';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

class StubResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

class StubWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly readyState = 3;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: { readonly code?: number; readonly reason?: string }) => void) | null = null;
  constructor(_url: string) {
    globalThis.setTimeout(() => {
      this.onclose?.({ code: 1006, reason: 'stubbed' });
    }, 0);
  }
  send(): void {}
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

interface DomCtx {
  readonly window: Window;
  readonly container: HTMLElement;
  render(el: ReactElement): Promise<void>;
  click(el: Element): Promise<void>;
  cleanup(): Promise<void>;
}

async function createDomCtx(width = 1440, height = 900): Promise<DomCtx> {
  const win = new Window({ url: 'http://127.0.0.1:4123/', width, height });
  Object.defineProperty(win, 'innerWidth', { value: width, writable: true, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: height, writable: true, configurable: true });
  win.matchMedia = ((query: string): MediaQueryList => {
    const matches = query.includes('max-width: 1023px') ? width <= 1023 : false;
    return {
      matches,
      media: query,
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
  }) as unknown as typeof win.matchMedia;

  const keys = [
    'window',
    'document',
    'navigator',
    'HTMLElement',
    'HTMLDialogElement',
    'HTMLButtonElement',
    'HTMLSelectElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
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
    'WebSocket',
    'File',
    'Blob',
  ] as const;

  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const values: Record<(typeof keys)[number], unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    HTMLElement: win.HTMLElement,
    HTMLDialogElement:
      (win as unknown as Record<string, unknown>)['HTMLDialogElement'] ?? win.HTMLElement,
    HTMLButtonElement: win.HTMLButtonElement,
    HTMLSelectElement: win.HTMLSelectElement,
    HTMLInputElement: win.HTMLInputElement,
    HTMLTextAreaElement: win.HTMLTextAreaElement,
    Element: win.Element,
    Node: win.Node,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    Event: win.Event,
    KeyboardEvent: win.KeyboardEvent,
    MouseEvent: win.MouseEvent,
    PointerEvent: (win as unknown as Record<string, unknown>).PointerEvent ?? win.MouseEvent,
    ResizeObserver: StubResizeObserver,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    WebSocket: StubWebSocket,
    File: win.File,
    Blob: win.Blob,
  };

  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      value: values[key],
      configurable: true,
      writable: true,
    });
  }

  win.sessionStorage.setItem(SESSION_STORAGE_TOKEN_KEY, 'tok_audit');
  const container = win.document.createElement('div');
  win.document.body.appendChild(container);
  const { createRoot } = await import('react-dom/client');
  let root: Root | null = null;

  return {
    window: win,
    container: container as unknown as HTMLElement,
    async render(el) {
      await act(async () => {
        if (root === null) root = createRoot(container as unknown as Element);
        root.render(el);
        await flushMicrotasks();
      });
    },
    async click(el) {
      await act(async () => {
        el.dispatchEvent(
          new win.MouseEvent('click', { bubbles: true, cancelable: true }) as unknown as Event,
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
      try {
        getSharedWsClient().close();
      } catch {
        // ignore
      }
      container.replaceChildren();
      (container as unknown as { remove(): void }).remove();
      win.document.body.replaceChildren();
      await win.happyDOM.close();
      for (const key of keys) {
        const d = prev.get(key);
        if (d !== undefined) Object.defineProperty(globalThis, key, d);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

function resetAllStores(): void {
  clearInFlightDiffRequests();
  getSharedWsClient().dispose();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  useChatStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
  useWorkbenchStore.getState().reset();
  useInboxStore.getState().reset();
  usePaletteStore.setState({ open: false, query: '', activeIndex: 0, recentIds: [] });
  useRoomCardsStore.getState().reset();
  useSystemLogStore.getState().reset();
}

function makeWs(id: string, name = 'Audit Repo'): Workspace {
  return {
    id,
    name,
    kind: 'git',
    repoPath: `/repos/${id}`,
    defaultBranch: 'main',
    defaultTrustMode: 'sandbox_smart',
    worktreeInitHook: null,
    worktreeInclude: [],
    memoryPath: `/state/${id}.md`,
    linkedRepoDocPaths: [],
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makePlannerChannel(
  id: string,
  workspaceId: string,
  activePlanId: string | null = null,
  title = `Thread ${id}`,
): Channel {
  return {
    id,
    workspaceId,
    type: 'planner',
    title,
    pinned: false,
    isolationMode: 'worktree',
    defaultRoleId: 'ag_mp',
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    plannerAgentId: 'ag_mp',
    activePlanId,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeGroupChannel(id: string, workspaceId: string, title = `Room ${id}`): Channel {
  return {
    id,
    workspaceId,
    type: 'group',
    title,
    pinned: false,
    isolationMode: 'local',
    defaultRoleId: null,
    sessionModelOverride: null,
    sessionEffortOverride: null,
    autoApprovePlans: false,
    defaultResponderMode: 'auto',
    defaultResponderMemberId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makePlan(
  id: string,
  workspaceId: string,
  plannerChannelId: string,
  status: ExecutionPlan['status'] = 'ready_to_merge',
  overrides: Partial<ExecutionPlan> = {},
): ExecutionPlan {
  return {
    id,
    workspaceId,
    plannerChannelId,
    requirementCardId: null,
    plannerAgentId: 'ag_mp',
    title: `Plan ${id}`,
    summary: 'summary',
    status,
    targetBranch: 'main',
    baseRef: 'HEAD',
    baselineMode: 'clean_head',
    dirtySnapshotCommit: null,
    integrationBranch: `integration/${id}`,
    integrationWorktreePath: `/tmp/wt/${id}`,
    deliverySummary: 'done',
    verificationNotes: null,
    approvedAt: NOW,
    mergedAt: null,
    prUrl: null,
    prNumber: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeDetail(plan: ExecutionPlan): PlanDetailResponse {
  return {
    plan,
    subtasks: [],
    runs: [],
    integrationWorktree: null,
    subtaskWorktrees: [],
  };
}

function makeTwoEqualHunkDiff(planId: string, filePath = 'src/equal.ts'): PlanDiffResponse {
  return {
    planId,
    subtaskId: null,
    baseRef: 'HEAD',
    headRef: `integration/${planId}`,
    dirtySnapshotCommit: null,
    files: [{ path: filePath, status: 'modified', additions: 2, deletions: 2, previousPath: null }],
    unifiedDiff: [
      `diff --git a/${filePath} b/${filePath}`,
      `--- a/${filePath}`,
      `+++ b/${filePath}`,
      '@@ -1,2 +1,2 @@',
      '-export const first = 1;',
      '+export const first = 10;',
      '@@ -20,2 +20,2 @@',
      '-export const second = 2;',
      '+export const second = 20;',
    ].join('\n'),
    truncated: false,
  };
}

const mpAgent: RosterAgent = {
  id: 'ag_mp',
  displayName: 'Main Planner',
  avatar: null,
  monogram: 'MP',
  domain: 'engineering',
  canDelegate: true,
  specialtySummary: 'Architecture',
  adapterId: 'codex',
  model: 'gpt-5.4',
  reasoningEffort: 'medium',
  personaPrompt: '',
  skillIds: [],
  mcpRefs: [],
  defaultTrustMode: 'sandbox_smart',
  memoPath: '/state/ag_mp.md',
  isBuiltinPreset: true,
  enabled: true,
  createdAt: NOW,
  updatedAt: NOW,
};

function makeCleanReadiness() {
  return {
    mainAhead: 0,
    conflictFiles: [] as string[],
    conflictCheckSupported: true,
    checkedAt: NOW,
  };
}

function emptyWorkspaceDiff(wsId: string): ScopedDiffResponse {
  return {
    workspaceId: wsId,
    workspaceKind: 'git',
    scope: 'working_tree',
    scopeLabel: '工作区未提交更改',
    totalAdditions: 0,
    totalDeletions: 0,
    files: [],
    generatedAt: NOW,
    availableRoleCodes: [],
    activePlanId: null,
    truncated: false,
  };
}

function createServerDecisionMock(planId: string) {
  const entries = new Map<
    string,
    { hunkKey: string; decision: 'accepted' | 'rejected'; updatedAt: string; viaBulk: boolean }
  >();
  let bulkAccepted = false;
  let seq = 0;
  return {
    entries,
    get bulkAccepted() {
      return bulkAccepted;
    },
    set bulkAccepted(v: boolean) {
      bulkAccepted = v;
    },
    listForWire() {
      return [...entries.values()]
        .sort((a, b) => (a.hunkKey < b.hunkKey ? -1 : a.hunkKey > b.hunkKey ? 1 : 0))
        .map(({ hunkKey, decision, updatedAt }) => ({ hunkKey, decision, updatedAt }));
    },
    applyWrite(hunkKey: string, decision: 'accepted' | 'rejected' | null, viaBulk: boolean) {
      seq += 1;
      const updatedAt = `2026-12-20T05:00:${String(seq).padStart(2, '0')}.000Z`;
      if (decision === null) {
        entries.delete(hunkKey);
      } else {
        entries.set(hunkKey, { hunkKey, decision, updatedAt, viaBulk });
        if (decision === 'accepted' && viaBulk) {
          bulkAccepted = true;
        }
      }
      return {
        planId,
        hunkKey,
        decision,
        decisions: this.listForWire(),
      };
    },
    reviewResponse() {
      return {
        planId,
        decisions: this.listForWire(),
        bulkAccepted,
        mergeReadiness: makeCleanReadiness(),
      };
    },
  };
}

afterEach(() => {
  resetAllStores();
});

describe('R2 — Bulk acknowledgment decision-set fingerprint binding', () => {
  it('bulk accept → ack → modify hunk (reject and single accept) → merge disabled; receipt also disables', async () => {
    const ws = makeWs('ws_r2');
    const ch = makePlannerChannel('ch_r2', 'ws_r2', 'plan_r2');
    const plan = makePlan('plan_r2', 'ws_r2', 'ch_r2', 'ready_to_merge');
    const diff = makeTwoEqualHunkDiff('plan_r2');
    const server = createServerDecisionMock('plan_r2');
    let mergePosts = 0;

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r2',
        fetchImpl: async (url, init) => {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          if (url.endsWith('/api/plans/plan_r2')) return makeJsonResponse(200, makeDetail(plan));
          if (url.includes('/api/plans/plan_r2/diff')) return makeJsonResponse(200, diff);
          if (url.includes('/api/plans/plan_r2/review'))
            return makeJsonResponse(200, server.reviewResponse());
          if (url.includes('/api/plans/plan_r2/hunks/') && url.endsWith('/decision')) {
            const encoded = url.split('/hunks/')[1]!.split('/decision')[0]!;
            const hunkKey = Buffer.from(decodeURIComponent(encoded), 'base64url').toString('utf8');
            return makeJsonResponse(
              200,
              server.applyWrite(hunkKey, body.decision ?? null, body.viaBulk === true),
            );
          }
          if (url.includes('/api/plans/plan_r2/merge')) {
            mergePosts += 1;
            return makeJsonResponse(200, {
              plan: { ...plan, status: 'merged' },
              mergedCommit: 'abc',
              targetBranch: 'main',
              cleanedWorktreePaths: [],
              skippedHunkCount: 0,
              retainedIntegrationWorktreePath: null,
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      workspaces: [ws],
      selectedWorkspaceId: 'ws_r2',
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_r2: [ch] },
      selectedChannelId: 'ch_r2',
      messagesByChannel: { ch_r2: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_r2: [plan] },
      planDetailsById: { plan_r2: makeDetail(plan) },
      selectedPlanId: 'plan_r2',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(RightWorkbench), createElement(ReviewDialogs)),
      );
      await act(async () => {
        await useReviewStore.getState().openReview('plan_r2', 'ws_r2', 'ch_r2', { maximize: true });
        await flushMicrotasks(12);
      });

      const acceptAllBtn = dom.container.querySelector(
        '#btn-review-accept-all',
      ) as HTMLButtonElement;
      assert.ok(acceptAllBtn);
      await dom.click(acceptAllBtn);
      await flushMicrotasks(12);

      const bulkAckBox = dom.container.querySelector('#review-bulk-ack') as HTMLInputElement;
      const mergeBtn = dom.container.querySelector('#btn-review-merge') as HTMLButtonElement;
      assert.ok(bulkAckBox);
      assert.equal(mergeBtn.disabled, true);

      // Ack binds to current fingerprint and unlocks merge
      await dom.click(bulkAckBox);
      assert.equal(bulkAckBox.checked, true);
      assert.ok(useReviewStore.getState().bulkAckFingerprint !== null);
      assert.equal(
        useReviewStore.getState().bulkAckFingerprint,
        useReviewStore.getState().decisionFingerprint,
      );
      assert.equal(mergeBtn.disabled, false);

      // Modify hunk 0 -> reject must immediately invalidate ack and disable merge
      const rejectBtn0 = dom.container.querySelectorAll(
        '.review-hunk button[data-decision="rejected"]',
      )[0]!;
      await dom.click(rejectBtn0);
      await flushMicrotasks(10);
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
      assert.equal(
        (dom.container.querySelector('#review-bulk-ack') as HTMLInputElement).checked,
        false,
      );
      assert.equal(mergeBtn.disabled, true);

      // Re-ack, then single-accept hunk 0 (viaBulk=false) -> must also invalidate ack & disable merge
      await dom.click(dom.container.querySelector('#review-bulk-ack')!);
      assert.equal(mergeBtn.disabled, false);
      const acceptBtn0 = dom.container.querySelectorAll(
        '.review-hunk button[data-decision="accepted"]',
      )[0]!;
      await dom.click(acceptBtn0);
      await flushMicrotasks(10);
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
      assert.equal(mergeBtn.disabled, true);
      assert.equal(mergePosts, 0);

      // Direct MergeReceiptDialog with mismatched fingerprint must keep #btn-merge-confirm disabled even if bulkAck=true
      await dom.render(
        createElement(MergeReceiptDialog, {
          open: true,
          applying: false,
          targetBranch: 'main',
          integrationBranch: 'integration/plan_r2',
          subtaskCount: 1,
          totals: { add: 2, del: 2, accepted: 2, rejected: 0, pending: 0, all: 2 },
          conflictFiles: [],
          conflictCheckSupported: true,
          readinessKnown: true,
          verifyFailedCount: 0,
          forceMerge: false,
          bulkAccepted: true,
          bulkAck: true,
          decisionFingerprint: 'fp_current',
          bulkAckFingerprint: 'fp_stale',
          onClose: () => {},
          onConfirm: () => {},
        }),
      );
      const receiptConfirm = dom.container.querySelector('#btn-merge-confirm') as HTMLButtonElement;
      assert.equal(receiptConfirm.disabled, true);
      assert.match(dom.container.querySelector('[data-row="bulk"]')?.textContent ?? '', /尚未确认/);
    } finally {
      await dom.cleanup();
    }
  });

  it('bulk accept → ack → clear hunk → merge disabled, and failed single hunk rollback does NOT restore old ack', async () => {
    const ws = makeWs('ws_r2b');
    const ch = makePlannerChannel('ch_r2b', 'ws_r2b', 'plan_r2b');
    const plan = makePlan('plan_r2b', 'ws_r2b', 'ch_r2b', 'ready_to_merge');
    const diff = makeTwoEqualHunkDiff('plan_r2b');
    const parsed = parsePlanDiffToScopedDiff('ws_r2b', 'git', 'all_plan', diff);
    const hk0 = parsed.files[0]!.hunks[0]!.hunkKey;
    const server = createServerDecisionMock('plan_r2b');
    let failNextWrite = false;

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r2b',
        fetchImpl: async (url, init) => {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          if (url.endsWith('/api/plans/plan_r2b')) return makeJsonResponse(200, makeDetail(plan));
          if (url.includes('/api/plans/plan_r2b/diff')) return makeJsonResponse(200, diff);
          if (url.includes('/api/plans/plan_r2b/review'))
            return makeJsonResponse(200, server.reviewResponse());
          if (url.includes('/api/plans/plan_r2b/hunks/') && url.endsWith('/decision')) {
            if (failNextWrite) {
              failNextWrite = false;
              return makeJsonResponse(500, { code: 'WRITE_FAILED', message: 'disk error' });
            }
            const encoded = url.split('/hunks/')[1]!.split('/decision')[0]!;
            const hunkKey = Buffer.from(decodeURIComponent(encoded), 'base64url').toString('utf8');
            return makeJsonResponse(
              200,
              server.applyWrite(hunkKey, body.decision ?? null, body.viaBulk === true),
            );
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      workspaces: [ws],
      selectedWorkspaceId: 'ws_r2b',
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_r2b: [ch] },
      selectedChannelId: 'ch_r2b',
      messagesByChannel: { ch_r2b: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_r2b: [plan] },
      planDetailsById: { plan_r2b: makeDetail(plan) },
      selectedPlanId: 'plan_r2b',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(RightWorkbench), createElement(ReviewDialogs)),
      );
      await act(async () => {
        await useReviewStore
          .getState()
          .openReview('plan_r2b', 'ws_r2b', 'ch_r2b', { maximize: true });
        await useReviewStore.getState().acceptAllPending();
        await flushMicrotasks(8);
      });

      // Ack
      await act(async () => {
        useReviewStore.getState().setBulkAck(true);
        await flushMicrotasks(4);
      });
      const mergeBtn = dom.container.querySelector('#btn-review-merge') as HTMLButtonElement;
      assert.equal(mergeBtn.disabled, false);

      // Failed single-hunk write rolls back decision, yet old ack stays invalidated
      failNextWrite = true;
      await act(async () => {
        await assert.rejects(() =>
          useReviewStore.getState().setHunkDecision(hk0, 'rejected', false),
        );
        await flushMicrotasks(6);
      });
      assert.equal(useReviewStore.getState().decisions[hk0], 'accepted');
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
      assert.equal(mergeBtn.disabled, true);

      // Re-ack, then clear hunk 0 (null) -> merge disabled, and individually re-accepting stays disabled until re-ack
      await act(async () => {
        useReviewStore.getState().setBulkAck(true);
        await flushMicrotasks(4);
      });
      assert.equal(mergeBtn.disabled, false);

      await act(async () => {
        await useReviewStore.getState().setHunkDecision(hk0, null, false);
        await flushMicrotasks(6);
      });
      assert.equal(useReviewStore.getState().decisions[hk0], undefined);
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
      assert.equal(mergeBtn.disabled, true);

      await act(async () => {
        await useReviewStore.getState().setHunkDecision(hk0, 'accepted', false);
        await flushMicrotasks(6);
      });
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(mergeBtn.disabled, true);
    } finally {
      await dom.cleanup();
    }
  });

  it('A → B → A never reuses old bulk ack (both prepare switch and channel switch)', async () => {
    const ws = makeWs('ws_aba');
    const chA = makePlannerChannel('ch_a', 'ws_aba', 'plan_a');
    const chB = makePlannerChannel('ch_b', 'ws_aba', 'plan_b');
    const chPlain = makePlannerChannel('ch_plain', 'ws_aba', null);
    const planA = makePlan('plan_a', 'ws_aba', 'ch_a', 'ready_to_merge');
    const planB = makePlan('plan_b', 'ws_aba', 'ch_b', 'ready_to_merge');
    const diffA = makeTwoEqualHunkDiff('plan_a', 'src/a.ts');
    const diffB = makeTwoEqualHunkDiff('plan_b', 'src/b.ts');
    const serverA = createServerDecisionMock('plan_a');
    const serverB = createServerDecisionMock('plan_b');

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_aba',
        fetchImpl: async (url, init) => {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          if (url.endsWith('/api/plans/plan_a')) return makeJsonResponse(200, makeDetail(planA));
          if (url.endsWith('/api/plans/plan_b')) return makeJsonResponse(200, makeDetail(planB));
          if (url.includes('/api/plans/plan_a/diff')) return makeJsonResponse(200, diffA);
          if (url.includes('/api/plans/plan_b/diff')) return makeJsonResponse(200, diffB);
          if (url.includes('/api/plans/plan_a/review'))
            return makeJsonResponse(200, serverA.reviewResponse());
          if (url.includes('/api/plans/plan_b/review'))
            return makeJsonResponse(200, serverB.reviewResponse());
          if (url.includes('/api/plans/plan_a/hunks/') && url.endsWith('/decision')) {
            const hk = Buffer.from(
              decodeURIComponent(url.split('/hunks/')[1]!.split('/decision')[0]!),
              'base64url',
            ).toString('utf8');
            return makeJsonResponse(
              200,
              serverA.applyWrite(hk, body.decision ?? null, body.viaBulk === true),
            );
          }
          if (url.includes('/api/plans/plan_b/hunks/') && url.endsWith('/decision')) {
            const hk = Buffer.from(
              decodeURIComponent(url.split('/hunks/')[1]!.split('/decision')[0]!),
              'base64url',
            ).toString('utf8');
            return makeJsonResponse(
              200,
              serverB.applyWrite(hk, body.decision ?? null, body.viaBulk === true),
            );
          }
          if (url.includes('/api/channels/') && url.includes('/messages')) {
            return makeJsonResponse(200, { messages: [] });
          }
          if (url.includes('/api/channels/') && url.endsWith('/active-run')) {
            return makeJsonResponse(200, { run: null, queueCount: 0 });
          }
          if (/\/api\/channels\/[^/?]+$/.test(url)) {
            const id = url.split('/').pop()!;
            const found = [chA, chB, chPlain].find((c) => c.id === id);
            return makeJsonResponse(200, { channel: found, members: [], sessions: [] });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_aba' });
    useChatStore.setState({
      channelsByWorkspace: { ws_aba: [chA, chB, chPlain] },
      selectedChannelId: 'ch_a',
      messagesByChannel: { ch_a: [], ch_b: [], ch_plain: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_aba: [planA, planB] },
      planDetailsById: { plan_a: makeDetail(planA), plan_b: makeDetail(planB) },
    });

    // 1. prepare A -> bulk accept -> ack -> prepare B -> prepare A
    await useReviewStore.getState().prepare('plan_a', 'ws_aba', 'ch_a');
    await useReviewStore.getState().acceptAllPending();
    useReviewStore.getState().setBulkAck(true);
    assert.equal(useReviewStore.getState().bulkAck, true);
    assert.ok(useReviewStore.getState().bulkAckFingerprint !== null);

    await useReviewStore.getState().prepare('plan_b', 'ws_aba', 'ch_b');
    assert.equal(useReviewStore.getState().bulkAck, false);
    assert.equal(useReviewStore.getState().bulkAckFingerprint, null);

    await useReviewStore.getState().prepare('plan_a', 'ws_aba', 'ch_a');
    assert.equal(useReviewStore.getState().bulkAccepted, true);
    assert.equal(useReviewStore.getState().bulkAck, false);
    assert.equal(useReviewStore.getState().bulkAckFingerprint, null);

    // 2. Channel switch A -> planless B -> A must also drop old ack
    useReviewStore.getState().setBulkAck(true);
    assert.equal(useReviewStore.getState().bulkAck, true);
    await useChatStore.getState().selectChannel('ch_plain');
    assert.equal(useReviewStore.getState().bulkAck, false);
    assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
    await useChatStore.getState().selectChannel('ch_a');
    assert.equal(useReviewStore.getState().bulkAck, false);
    assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
  });

  it('server decision set changes with equal totals (swapped keys or updatedAt change) blocks refreshReadiness & confirmMerge', async () => {
    const ws = makeWs('ws_eq');
    const ch = makePlannerChannel('ch_eq', 'ws_eq', 'plan_eq');
    const plan = makePlan('plan_eq', 'ws_eq', 'ch_eq', 'ready_to_merge');
    const diff = makeTwoEqualHunkDiff('plan_eq');
    const parsed = parsePlanDiffToScopedDiff('ws_eq', 'git', 'all_plan', diff);
    const hk0 = parsed.files[0]!.hunks[0]!.hunkKey;
    const hk1 = parsed.files[0]!.hunks[1]!.hunkKey;
    let mergePosts = 0;

    let serverDecisions: Array<{
      hunkKey: string;
      decision: 'accepted' | 'rejected';
      updatedAt: string;
    }> = [
      { hunkKey: hk0, decision: 'accepted', updatedAt: NOW },
      { hunkKey: hk1, decision: 'rejected', updatedAt: NOW },
    ];

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_eq',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/plans/plan_eq')) return makeJsonResponse(200, makeDetail(plan));
          if (url.includes('/api/plans/plan_eq/diff')) return makeJsonResponse(200, diff);
          if (url.includes('/api/plans/plan_eq/review')) {
            return makeJsonResponse(200, {
              planId: 'plan_eq',
              decisions: serverDecisions,
              bulkAccepted: true,
              mergeReadiness: makeCleanReadiness(),
            });
          }
          if (url.includes('/api/plans/plan_eq/merge') && init?.method === 'POST') {
            mergePosts += 1;
            return makeJsonResponse(200, {
              plan: { ...plan, status: 'merged' },
              mergedCommit: 'deadbeef',
              targetBranch: 'main',
              cleanedWorktreePaths: [],
              skippedHunkCount: 1,
              retainedIntegrationWorktreePath: null,
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_eq' });
    useChatStore.setState({ channelsByWorkspace: { ws_eq: [ch] }, selectedChannelId: 'ch_eq' });
    usePlanStore.setState({
      plansByWorkspace: { ws_eq: [plan] },
      planDetailsById: { plan_eq: makeDetail(plan) },
    });

    await useReviewStore.getState().prepare('plan_eq', 'ws_eq', 'ch_eq');
    useReviewStore.getState().setBulkAck(true);
    assert.equal(useReviewStore.getState().bulkAck, true);

    // Case 1: Swapped accepted/rejected across equal-sized hunks (identical totals!) -> confirmMerge blocks with 0 POSTs
    serverDecisions = [
      { hunkKey: hk0, decision: 'rejected', updatedAt: NOW },
      { hunkKey: hk1, decision: 'accepted', updatedAt: NOW },
    ];
    await assert.rejects(() => useReviewStore.getState().confirmMerge());
    assert.equal(mergePosts, 0);
    assert.equal(useReviewStore.getState().bulkAck, false);
    assert.equal(useReviewStore.getState().bulkAckFingerprint, null);

    // Re-ack against swapped set; Case 2: timestamp-only change on server -> refreshReadiness invalidates ack
    useReviewStore.getState().setBulkAck(true);
    assert.equal(useReviewStore.getState().bulkAck, true);
    serverDecisions = [
      { hunkKey: hk0, decision: 'rejected', updatedAt: LATER },
      { hunkKey: hk1, decision: 'accepted', updatedAt: NOW },
    ];
    await useReviewStore.getState().refreshReadiness();
    assert.equal(useReviewStore.getState().bulkAck, false);
    assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
    await assert.rejects(() => useReviewStore.getState().confirmMerge());
    assert.equal(mergePosts, 0);
  });

  it('disables #review-bulk-ack while bulk or single hunk writes are pending and fails closed until writes and refresh finish', async () => {
    const ws = makeWs('ws_r2_pend');
    const ch = makePlannerChannel('ch_r2_pend', 'ws_r2_pend', 'plan_r2_pend');
    const plan = makePlan('plan_r2_pend', 'ws_r2_pend', 'ch_r2_pend', 'ready_to_merge');
    const diff = makeTwoEqualHunkDiff('plan_r2_pend');
    const server = createServerDecisionMock('plan_r2_pend');

    const defer = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const write1 = defer();
    const write2 = defer();
    const postBulkReview = defer();
    const singleWrite = defer();
    let writeCount = 0;
    let holdPostBulkReview = false;

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r2_pend',
        fetchImpl: async (url, init) => {
          const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
          if (url.endsWith('/api/plans/plan_r2_pend'))
            return makeJsonResponse(200, makeDetail(plan));
          if (url.includes('/api/plans/plan_r2_pend/diff')) return makeJsonResponse(200, diff);
          if (url.includes('/api/plans/plan_r2_pend/review')) {
            if (holdPostBulkReview) {
              holdPostBulkReview = false;
              await postBulkReview.promise;
            }
            return makeJsonResponse(200, server.reviewResponse());
          }
          if (url.includes('/api/plans/plan_r2_pend/hunks/') && url.endsWith('/decision')) {
            writeCount += 1;
            const currentWrite = writeCount;
            if (currentWrite === 1) await write1.promise;
            else if (currentWrite === 2) {
              holdPostBulkReview = true;
              await write2.promise;
            } else if (currentWrite === 3) {
              await singleWrite.promise;
            }
            const encoded = url.split('/hunks/')[1]!.split('/decision')[0]!;
            const hunkKey = Buffer.from(decodeURIComponent(encoded), 'base64url').toString('utf8');
            return makeJsonResponse(
              200,
              server.applyWrite(hunkKey, body.decision ?? null, body.viaBulk === true),
            );
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      workspaces: [ws],
      selectedWorkspaceId: 'ws_r2_pend',
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_r2_pend: [ch] },
      selectedChannelId: 'ch_r2_pend',
      messagesByChannel: { ch_r2_pend: [] },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_r2_pend: [plan] },
      planDetailsById: { plan_r2_pend: makeDetail(plan) },
      selectedPlanId: 'plan_r2_pend',
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement('div', null, createElement(RightWorkbench), createElement(ReviewDialogs)),
      );
      await act(async () => {
        await useReviewStore
          .getState()
          .openReview('plan_r2_pend', 'ws_r2_pend', 'ch_r2_pend', { maximize: true });
        await flushMicrotasks(12);
      });

      const parsed = parsePlanDiffToScopedDiff('ws_r2_pend', 'git', 'all_plan', diff);
      const hk0 = parsed.files[0]!.hunks[0]!.hunkKey;
      const hk1 = parsed.files[0]!.hunks[1]!.hunkKey;

      const acceptAllBtn = dom.container.querySelector(
        '#btn-review-accept-all',
      ) as HTMLButtonElement;
      assert.ok(acceptAllBtn);
      await dom.click(acceptAllBtn);

      // 1a. Resolve write 1 while write 2 is still in flight (exact C3-44 race window)
      await act(async () => {
        write1.resolve();
        await flushMicrotasks(12);
      });
      assert.equal(useReviewStore.getState().decisions[hk0], 'accepted');
      assert.equal(useReviewStore.getState().decisions[hk1], 'accepted');
      assert.equal(useReviewStore.getState().bulkAccepted, true);
      assert.equal(useReviewStore.getState().bulkAccepting, true);
      assert.equal(Object.keys(useReviewStore.getState().pendingHunkKeys).length, 1);

      let bulkAckBox = dom.container.querySelector('#review-bulk-ack') as HTMLInputElement;
      const mergeBtn = dom.container.querySelector('#btn-review-merge') as HTMLButtonElement;
      assert.ok(bulkAckBox);
      assert.equal(bulkAckBox.disabled, true);
      assert.equal(bulkAckBox.checked, false);
      assert.equal(mergeBtn.disabled, true);

      await dom.click(bulkAckBox);
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
      assert.equal(mergeBtn.disabled, true);

      await act(async () => {
        useReviewStore.getState().setBulkAck(true);
        await flushMicrotasks(4);
      });
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
      assert.equal(
        (dom.container.querySelector('#review-bulk-ack') as HTMLInputElement).checked,
        false,
      );
      assert.equal(mergeBtn.disabled, true);

      // 1b. Resolve write 2 while trailing GET /review refresh is still pending
      await act(async () => {
        write2.resolve();
        await flushMicrotasks(12);
      });
      assert.equal(Object.keys(useReviewStore.getState().pendingHunkKeys).length, 0);
      assert.equal(useReviewStore.getState().bulkAccepting, true);
      bulkAckBox = dom.container.querySelector('#review-bulk-ack') as HTMLInputElement;
      assert.equal(bulkAckBox.disabled, true);
      assert.equal(bulkAckBox.checked, false);

      await act(async () => {
        useReviewStore.getState().setBulkAck(true);
        await flushMicrotasks(4);
      });
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);
      assert.equal(mergeBtn.disabled, true);

      // 1c. Resolve trailing refresh -> bulkAccepting clears and ack becomes interactive
      await act(async () => {
        postBulkReview.resolve();
        await flushMicrotasks(12);
      });
      assert.equal(useReviewStore.getState().bulkAccepting, false);
      assert.equal(Object.keys(useReviewStore.getState().pendingHunkKeys).length, 0);
      bulkAckBox = dom.container.querySelector('#review-bulk-ack') as HTMLInputElement;
      assert.equal(bulkAckBox.disabled, false);

      await dom.click(bulkAckBox);
      assert.equal(bulkAckBox.checked, true);
      assert.equal(useReviewStore.getState().bulkAck, true);
      assert.equal(
        useReviewStore.getState().bulkAckFingerprint,
        useReviewStore.getState().decisionFingerprint,
      );
      assert.equal(mergeBtn.disabled, false);

      // 2. Post-bulk single-hunk pending write disables #review-bulk-ack and fails closed
      const rejectBtn0 = dom.container.querySelectorAll(
        '.review-hunk button[data-decision="rejected"]',
      )[0]!;
      await dom.click(rejectBtn0);
      assert.equal(useReviewStore.getState().bulkAccepting, false);
      assert.equal(Object.keys(useReviewStore.getState().pendingHunkKeys).length, 1);
      bulkAckBox = dom.container.querySelector('#review-bulk-ack') as HTMLInputElement;
      assert.equal(bulkAckBox.checked, false);
      assert.equal(bulkAckBox.disabled, true);
      assert.equal(mergeBtn.disabled, true);

      await act(async () => {
        useReviewStore.getState().setBulkAck(true);
        await flushMicrotasks(4);
      });
      assert.equal(useReviewStore.getState().bulkAck, false);
      assert.equal(useReviewStore.getState().bulkAckFingerprint, null);

      await act(async () => {
        singleWrite.resolve();
        await flushMicrotasks(12);
      });
      assert.equal(Object.keys(useReviewStore.getState().pendingHunkKeys).length, 0);
      bulkAckBox = dom.container.querySelector('#review-bulk-ack') as HTMLInputElement;
      assert.equal(bulkAckBox.disabled, false);

      await dom.click(bulkAckBox);
      assert.equal(bulkAckBox.checked, true);
      assert.equal(useReviewStore.getState().bulkAck, true);
      assert.equal(
        useReviewStore.getState().bulkAckFingerprint,
        useReviewStore.getState().decisionFingerprint,
      );
      assert.equal(mergeBtn.disabled, false);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('R3 — Strict plan ownership closure in resolveChannelPlan and LeftSidebar', () => {
  it('resolveChannelPlan rejects foreign, unknown (loaded & unloaded), unbound, and non-planner channels', () => {
    const wsA = 'ws_a';
    const wsB = 'ws_b';
    const chForeignOwner = makePlannerChannel('ch_owner', wsA, 'plan_foreign');
    const chSameWsForeignRef = makePlannerChannel('ch_same_ws_bad', wsA, 'plan_foreign');
    const chOtherWsForeignRef = makePlannerChannel('ch_other_ws_bad', wsA, 'plan_ws_b');
    const chUnknown = makePlannerChannel('ch_unknown', wsA, 'plan_missing');
    const chUnbound = makePlannerChannel('ch_unbound', wsA, null);
    const chGroup = makeGroupChannel('ch_group', wsA);

    const foreignPlan = makePlan('plan_foreign', wsA, 'ch_owner', 'ready_to_merge');
    const otherWsPlan = makePlan('plan_ws_b', wsB, 'ch_b_owner', 'ready_to_merge');

    const channelsByWorkspace = {
      [wsA]: [
        chForeignOwner,
        chSameWsForeignRef,
        chOtherWsForeignRef,
        chUnknown,
        chUnbound,
        chGroup,
      ],
      [wsB]: [makePlannerChannel('ch_b_owner', wsB, 'plan_ws_b')],
    };
    const plansByWorkspaceLoaded = {
      [wsA]: [foreignPlan],
      [wsB]: [otherWsPlan],
    };
    const planDetailsById = {
      plan_foreign: makeDetail(foreignPlan),
      plan_ws_b: makeDetail(otherWsPlan),
    };

    for (const chId of [
      'ch_same_ws_bad',
      'ch_other_ws_bad',
      'ch_unknown',
      'ch_unbound',
      'ch_group',
    ]) {
      const r = resolveChannelPlan({
        workspaceId: wsA,
        channelId: chId,
        channelsByWorkspace,
        plansByWorkspace: plansByWorkspaceLoaded,
        planDetailsById,
      });
      assert.equal(r.planId, null, `Expected null planId for ${chId}`);
      assert.equal(r.plan, null, `Expected null plan for ${chId}`);
      assert.equal(r.detail, undefined, `Expected undefined detail for ${chId}`);
    }

    // Even when plansByWorkspace is unloaded, unverified activePlanId must NOT bind
    const unloaded = resolveChannelPlan({
      workspaceId: wsA,
      channelId: 'ch_unknown',
      channelsByWorkspace,
      plansByWorkspace: {},
      planDetailsById: {},
    });
    assert.equal(unloaded.planId, null);
    assert.equal(unloaded.plan, null);
    assert.equal(unloaded.detail, undefined);

    // Legitimate owner still resolves cleanly
    const owned = resolveChannelPlan({
      workspaceId: wsA,
      channelId: 'ch_owner',
      channelsByWorkspace,
      plansByWorkspace: plansByWorkspaceLoaded,
      planDetailsById,
    });
    assert.equal(owned.planId, 'plan_foreign');
    assert.equal(owned.plan?.id, 'plan_foreign');
    assert.equal(owned.isPlanReviewable, true);
  });

  it('LeftSidebar clicking foreign/unknown/unbound/group channels never loads foreign plan detail, diff, decisions, or merge CTA', async () => {
    const ws = makeWs('ws_r3', 'Isolation Repo');
    const chOwner = makePlannerChannel('ch_owner', 'ws_r3', 'plan_foreign', 'Owner Thread');
    const chForeign = makePlannerChannel(
      'ch_foreign',
      'ws_r3',
      'plan_foreign',
      'Foreign Spoof Thread',
    );
    const chUnknown = makePlannerChannel(
      'ch_unknown',
      'ws_r3',
      'plan_missing',
      'Unknown Plan Thread',
    );
    const chUnbound = makePlannerChannel('ch_unbound', 'ws_r3', null, 'Unbound Thread');
    const chGroup = makeGroupChannel('ch_group', 'ws_r3', 'Design Roundtable');

    const foreignPlan = makePlan('plan_foreign', 'ws_r3', 'ch_owner', 'ready_to_merge', {
      title: 'SECRET FOREIGN PLAN TITLE',
    });
    const foreignDiff = makeTwoEqualHunkDiff('plan_foreign', 'src/foreign-secret.ts');
    const requestedPlanUrls: string[] = [];

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r3',
        fetchImpl: async (url) => {
          if (url.includes('/api/plans/')) {
            requestedPlanUrls.push(url);
          }
          if (url.endsWith('/api/plans/plan_foreign')) {
            return makeJsonResponse(200, makeDetail(foreignPlan));
          }
          if (url.includes('/api/plans/plan_foreign/diff')) {
            return makeJsonResponse(200, foreignDiff);
          }
          if (url.includes('/api/plans/plan_foreign/review')) {
            return makeJsonResponse(200, {
              planId: 'plan_foreign',
              decisions: [],
              bulkAccepted: false,
              mergeReadiness: makeCleanReadiness(),
            });
          }
          if (url.includes('/api/workspaces/ws_r3/diff')) {
            return makeJsonResponse(200, emptyWorkspaceDiff('ws_r3'));
          }
          if (url.includes('/api/channels/') && url.includes('/messages')) {
            return makeJsonResponse(200, { messages: [] });
          }
          if (url.includes('/api/channels/') && url.endsWith('/active-run')) {
            return makeJsonResponse(200, { run: null, queueCount: 0 });
          }
          if (url.includes('/api/channels/') && url.endsWith('/requirement-cards')) {
            return makeJsonResponse(200, { cards: [] });
          }
          if (/\/api\/channels\/[^/?]+$/.test(url)) {
            const id = url.split('/').pop()!;
            const found = [chOwner, chForeign, chUnknown, chUnbound, chGroup].find(
              (c) => c.id === id,
            );
            return makeJsonResponse(200, { channel: found, members: [], sessions: [] });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      workspaces: [ws],
      selectedWorkspaceId: 'ws_r3',
      activeView: 'workspaces',
      rosterAgents: [mpAgent],
      diffPaneCollapsed: false,
      activeDiffScope: 'all_plan',
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_r3: [chOwner, chForeign, chUnknown, chUnbound, chGroup] },
      selectedChannelId: 'ch_unbound',
      messagesByChannel: {
        ch_owner: [],
        ch_foreign: [],
        ch_unknown: [],
        ch_unbound: [],
        ch_group: [],
      },
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_r3: [foreignPlan] },
      planDetailsById: { plan_foreign: makeDetail(foreignPlan) },
      selectedPlanId: 'plan_foreign',
    });
    useReviewStore.setState({
      open: true,
      planId: 'plan_foreign',
      workspaceId: 'ws_r3',
      channelId: 'ch_owner',
      diff: parsePlanDiffToScopedDiff('ws_r3', 'git', 'all_plan', foreignDiff),
      decisions: {},
      bulkAccepted: false,
      readiness: makeCleanReadiness(),
      readinessKnown: true,
    });

    const dom = await createDomCtx();
    try {
      await dom.render(
        createElement(
          'div',
          null,
          createElement(LeftSidebar),
          createElement(CenterEditorialStream),
          createElement(RightWorkbench),
        ),
      );
      await flushMicrotasks(10);

      for (const label of [
        'Foreign Spoof Thread',
        'Unknown Plan Thread',
        'Unbound Thread',
        'Design Roundtable',
      ]) {
        requestedPlanUrls.length = 0;
        const btn = Array.from(dom.container.querySelectorAll('#left-sidebar .thread-item')).find(
          (el) => el.textContent?.includes(label),
        );
        assert.ok(btn, `Sidebar button for ${label} must exist`);
        await dom.click(btn);
        await flushMicrotasks(10);

        assert.deepEqual(
          requestedPlanUrls,
          [],
          `Clicking ${label} must trigger 0 /api/plans/ requests`,
        );
        const contentText =
          (dom.container.querySelector('#center-stream')?.textContent ?? '') +
          (dom.container.querySelector('#diff-pane')?.textContent ?? '');
        assert.equal(
          contentText.includes('SECRET FOREIGN PLAN TITLE'),
          false,
          `${label} must not show foreign plan title`,
        );
        assert.equal(
          contentText.includes('src/foreign-secret.ts'),
          false,
          `${label} must not show foreign diff file`,
        );
        assert.equal(
          dom.container.querySelectorAll('.review-hunk-actions button').length,
          0,
          `${label} must not show hunk decision buttons`,
        );
        assert.equal(
          dom.container.querySelector('#btn-delivery-merge'),
          null,
          `${label} must not show #btn-delivery-merge`,
        );
        assert.equal(
          dom.container.querySelector('#btn-review-merge'),
          null,
          `${label} must not show #btn-review-merge`,
        );
        assert.equal(
          usePlanStore.getState().selectedPlanId,
          null,
          `${label} must clear selectedPlanId`,
        );
      }
    } finally {
      await dom.cleanup();
    }
  });

  it('inbox.openThread enforces resolveChannelPlan for foreign, unknown, unbound, non-planner, unloaded, and legitimate planner channels', async () => {
    const ws = makeWs('ws_r3_inbox', 'Inbox Ownership Repo');
    const wsOther = makeWs('ws_r3_other', 'Other Repo');
    const chOwner = makePlannerChannel('ch_owner', 'ws_r3_inbox', 'plan_legit', 'Legit Owner');
    const chOtherOwner = makePlannerChannel(
      'ch_other_owner',
      'ws_r3_inbox',
      'plan_foreign',
      'Other Owner',
    );
    const chForeign = makePlannerChannel(
      'ch_foreign',
      'ws_r3_inbox',
      'plan_foreign',
      'Foreign Spoof',
    );
    const chCrossWs = makePlannerChannel(
      'ch_cross_ws',
      'ws_r3_inbox',
      'plan_ws_other',
      'Cross WS Spoof',
    );
    const chUnknown = makePlannerChannel(
      'ch_unknown',
      'ws_r3_inbox',
      'plan_missing',
      'Unknown Plan',
    );
    const chUnbound = makePlannerChannel('ch_unbound', 'ws_r3_inbox', null, 'Unbound Thread');
    const chGroup = makeGroupChannel('ch_group', 'ws_r3_inbox', 'Group Room');

    const legitPlan = makePlan('plan_legit', 'ws_r3_inbox', 'ch_owner', 'ready_to_merge');
    const foreignPlan = makePlan('plan_foreign', 'ws_r3_inbox', 'ch_other_owner', 'ready_to_merge');
    const otherWsPlan = makePlan(
      'plan_ws_other',
      'ws_r3_other',
      'ch_ws_other_owner',
      'ready_to_merge',
    );

    const planRequests: string[] = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r3_inbox',
        fetchImpl: async (url) => {
          if (url.includes('/api/plans/')) {
            planRequests.push(url);
          }
          if (url.endsWith('/api/plans/plan_legit')) {
            return makeJsonResponse(200, makeDetail(legitPlan));
          }
          if (url.endsWith('/api/plans/plan_foreign')) {
            return makeJsonResponse(200, makeDetail(foreignPlan));
          }
          if (url.endsWith('/api/plans/plan_ws_other')) {
            return makeJsonResponse(200, makeDetail(otherWsPlan));
          }
          if (url.includes('/api/channels/') && url.includes('/messages')) {
            return makeJsonResponse(200, { messages: [] });
          }
          if (url.includes('/api/channels/') && url.endsWith('/active-run')) {
            return makeJsonResponse(200, { run: null, queueCount: 0 });
          }
          if (/\/api\/channels\/[^/?]+$/.test(url)) {
            const id = url.split('/').pop()!;
            const found = [
              chOwner,
              chOtherOwner,
              chForeign,
              chCrossWs,
              chUnknown,
              chUnbound,
              chGroup,
            ].find((c) => c.id === id);
            return makeJsonResponse(200, { channel: found, members: [], sessions: [] });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({
      workspaces: [ws, wsOther],
      selectedWorkspaceId: 'ws_r3_inbox',
      activeView: 'inbox',
    });
    useChatStore.setState({
      channelsByWorkspace: {
        ws_r3_inbox: [chOwner, chOtherOwner, chForeign, chCrossWs, chUnknown, chUnbound, chGroup],
        ws_r3_other: [
          makePlannerChannel('ch_ws_other_owner', 'ws_r3_other', 'plan_ws_other', 'WS2 Owner'),
        ],
      },
      selectedChannelId: null,
    });
    usePlanStore.setState({
      plansByWorkspace: {
        ws_r3_inbox: [legitPlan, foreignPlan],
        ws_r3_other: [otherWsPlan],
      },
      planDetailsById: {},
      selectedPlanId: null,
    });

    for (const chId of ['ch_foreign', 'ch_cross_ws', 'ch_unknown', 'ch_unbound', 'ch_group']) {
      planRequests.length = 0;
      usePlanStore.setState({ selectedPlanId: 'plan_stale', planDetailsById: {} });
      useInboxStore.getState().openThread(chId, 'ws_r3_inbox');
      await flushMicrotasks(10);

      assert.deepEqual(planRequests, [], `openThread(${chId}) must trigger 0 /api/plans/ requests`);
      assert.equal(
        usePlanStore.getState().selectedPlanId,
        null,
        `openThread(${chId}) must clear selectedPlanId`,
      );
      assert.deepEqual(
        usePlanStore.getState().planDetailsById,
        {},
        `openThread(${chId}) must not populate planDetailsById`,
      );
    }

    // Data not loaded yet: unverified activePlanId must trigger 0 requests and clear selectedPlanId
    planRequests.length = 0;
    usePlanStore.setState({
      plansByWorkspace: {},
      planDetailsById: {},
      selectedPlanId: 'plan_stale',
    });
    useInboxStore.getState().openThread('ch_owner', 'ws_r3_inbox');
    await flushMicrotasks(10);
    assert.deepEqual(
      planRequests,
      [],
      'openThread with unloaded plansByWorkspace must trigger 0 /api/plans/ requests',
    );
    assert.equal(usePlanStore.getState().selectedPlanId, null);
    assert.equal(usePlanStore.getState().planDetailsById['plan_legit'], undefined);

    // Legitimate planner owner with loaded plansByWorkspace resolves and fetches plan detail once
    planRequests.length = 0;
    usePlanStore.setState({
      plansByWorkspace: { ws_r3_inbox: [legitPlan, foreignPlan], ws_r3_other: [otherWsPlan] },
      planDetailsById: {},
      selectedPlanId: null,
    });
    useInboxStore.getState().openThread('ch_owner', 'ws_r3_inbox');
    await flushMicrotasks(10);
    assert.deepEqual(planRequests, ['http://127.0.0.1:4123/api/plans/plan_legit']);
    assert.equal(usePlanStore.getState().selectedPlanId, 'plan_legit');
    assert.equal(usePlanStore.getState().planDetailsById['plan_legit']?.plan.id, 'plan_legit');
    assert.equal(usePlanStore.getState().planDetailsById['plan_foreign'], undefined);
  });

  it('WorkspaceCommandPalette delivery cards delegate solely to openThread: foreign/mismatched make 0 plan requests and legitimate makes exactly 1', async () => {
    const ws = makeWs('ws_r3_pal', 'Palette Ownership Repo');
    const chOwner = makePlannerChannel('ch_owner', 'ws_r3_pal', 'plan_legit', 'Legit Thread');
    const chOtherOwner = makePlannerChannel(
      'ch_other_owner',
      'ws_r3_pal',
      'plan_foreign',
      'Foreign Owner',
    );
    const chForeign = makePlannerChannel(
      'ch_foreign',
      'ws_r3_pal',
      'plan_foreign',
      'Foreign Spoof',
    );
    const chUnbound = makePlannerChannel('ch_unbound', 'ws_r3_pal', null, 'Unbound Thread');

    const legitPlan = makePlan('plan_legit', 'ws_r3_pal', 'ch_owner', 'ready_to_merge', {
      title: 'LEGIT PALETTE PLAN',
    });
    const foreignPlan = makePlan('plan_foreign', 'ws_r3_pal', 'ch_other_owner', 'ready_to_merge', {
      title: 'FOREIGN PALETTE PLAN',
    });

    const planRequests: string[] = [];
    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r3_pal',
        fetchImpl: async (url) => {
          if (url.includes('/api/plans/')) {
            planRequests.push(url);
          }
          if (url.endsWith('/api/plans/plan_legit')) {
            return makeJsonResponse(200, makeDetail(legitPlan));
          }
          if (url.endsWith('/api/plans/plan_foreign')) {
            return makeJsonResponse(200, makeDetail(foreignPlan));
          }
          if (url.includes('/api/channels/') && url.includes('/messages')) {
            return makeJsonResponse(200, { messages: [] });
          }
          if (url.includes('/api/channels/') && url.endsWith('/active-run')) {
            return makeJsonResponse(200, { run: null, queueCount: 0 });
          }
          if (/\/api\/channels\/[^/?]+$/.test(url)) {
            const id = url.split('/').pop()!;
            const found = [chOwner, chOtherOwner, chForeign, chUnbound].find((c) => c.id === id);
            return makeJsonResponse(200, { channel: found, members: [], sessions: [] });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    const makeDeliveryCard = (
      id: string,
      channelId: string,
      planId: string,
      title: string,
      threadTitle: string,
    ): DeliveryInboxCard => ({
      id,
      kind: 'delivery',
      blocking: true,
      createdAt: NOW,
      workspaceId: 'ws_r3_pal',
      channelId,
      planId,
      subtaskId: null,
      agentLabel: 'Main Planner',
      threadTitle,
      title,
      totals: { add: 1, del: 0, accepted: 0, rejected: 0, pending: 1, all: 1 },
      subtaskDone: 1,
      subtaskTotal: 1,
      verifyLabel: '已通过',
      verifyFailedCount: 0,
      conflictFiles: [],
      calledCount: 0,
      integrationBranch: `integration/${planId}`,
      evidenceReady: true,
    });

    const foreignCard = makeDeliveryCard(
      'delivery:plan_foreign',
      'ch_foreign',
      'plan_foreign',
      'FOREIGN PALETTE PLAN',
      'Foreign Spoof',
    );
    const mismatchedUnboundCard = makeDeliveryCard(
      'delivery:plan_foreign_unbound',
      'ch_unbound',
      'plan_foreign',
      'MISMATCHED UNBOUND PLAN',
      'Unbound Thread',
    );
    const legitCard = makeDeliveryCard(
      'delivery:plan_legit',
      'ch_owner',
      'plan_legit',
      'LEGIT PALETTE PLAN',
      'Legit Thread',
    );

    useAppStore.setState({
      workspaces: [ws],
      selectedWorkspaceId: 'ws_r3_pal',
      activeView: 'inbox',
      rosterAgents: [mpAgent],
    });
    useChatStore.setState({
      channelsByWorkspace: { ws_r3_pal: [chOwner, chOtherOwner, chForeign, chUnbound] },
      selectedChannelId: null,
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_r3_pal: [legitPlan, foreignPlan] },
      planDetailsById: {},
      selectedPlanId: 'plan_stale',
    });
    useInboxStore.setState({
      model: {
        cards: [foreignCard, mismatchedUnboundCard, legitCard],
        blocking: [foreignCard, mismatchedUnboundCard, legitCard],
        later: [],
        running: [],
        presenceByChannelId: {},
        attentionCount: 3,
      },
    });
    usePaletteStore.setState({ open: true, query: '', activeIndex: 0 });

    const dom = await createDomCtx();
    try {
      await dom.render(createElement(WorkspaceCommandPalette));
      await flushMicrotasks(6);

      // 1) Foreign delivery card -> 0 plan requests, selectedPlanId null, no foreign detail cached
      planRequests.length = 0;
      const foreignBtn = Array.from(dom.container.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes('FOREIGN PALETTE PLAN'),
      );
      assert.ok(foreignBtn, 'Foreign delivery card option must render');
      await dom.click(foreignBtn);
      await flushMicrotasks(10);
      assert.deepEqual(
        planRequests,
        [],
        'Foreign delivery card must trigger 0 /api/plans/ requests',
      );
      assert.equal(usePlanStore.getState().selectedPlanId, null);
      assert.equal(usePlanStore.getState().planDetailsById['plan_foreign'], undefined);

      // 2) Mismatched unbound channel carrying foreign card.planId -> 0 plan requests
      planRequests.length = 0;
      usePlanStore.setState({ selectedPlanId: 'plan_stale' });
      await act(async () => {
        usePaletteStore.setState({ open: true, query: '', activeIndex: 0 });
        await flushMicrotasks(6);
      });
      const mismatchedBtn = Array.from(dom.container.querySelectorAll('[role="option"]')).find(
        (el) => el.textContent?.includes('MISMATCHED UNBOUND PLAN'),
      );
      assert.ok(mismatchedBtn, 'Mismatched unbound delivery card option must render');
      await dom.click(mismatchedBtn);
      await flushMicrotasks(10);
      assert.deepEqual(
        planRequests,
        [],
        'Mismatched unbound delivery card must trigger 0 /api/plans/ requests',
      );
      assert.equal(usePlanStore.getState().selectedPlanId, null);
      assert.equal(usePlanStore.getState().planDetailsById['plan_foreign'], undefined);

      // 3) Legitimate delivery card -> exactly 1 GET /api/plans/plan_legit (no duplicate request!)
      planRequests.length = 0;
      await act(async () => {
        usePaletteStore.setState({ open: true, query: '', activeIndex: 0 });
        await flushMicrotasks(6);
      });
      const legitBtn = Array.from(dom.container.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes('LEGIT PALETTE PLAN'),
      );
      assert.ok(legitBtn, 'Legitimate delivery card option must render');
      await dom.click(legitBtn);
      await flushMicrotasks(10);
      assert.deepEqual(planRequests, ['http://127.0.0.1:4123/api/plans/plan_legit']);
      assert.equal(usePlanStore.getState().selectedPlanId, 'plan_legit');
      assert.equal(usePlanStore.getState().planDetailsById['plan_legit']?.plan.id, 'plan_legit');
      assert.equal(usePlanStore.getState().planDetailsById['plan_foreign'], undefined);
    } finally {
      await dom.cleanup();
    }
  });
});

describe('R4 — confirmDrop context-generation & terminal-conflict protection', () => {
  it('late confirmDrop resolution or failure after switching channels or A→B→A never pollutes the new context', async () => {
    const ws = makeWs('ws_r4');
    const chA = makePlannerChannel('ch_a', 'ws_r4', 'plan_a');
    const chB = makePlannerChannel('ch_b', 'ws_r4', 'plan_b');
    const chPlain = makePlannerChannel('ch_plain', 'ws_r4', null);
    const planA = makePlan('plan_a', 'ws_r4', 'ch_a', 'ready_to_merge');
    const planB = makePlan('plan_b', 'ws_r4', 'ch_b', 'ready_to_merge');

    let resolveCancel!: () => void;
    let rejectCancel!: (err: unknown) => void;
    let cancelMode: 'resolve' | 'reject' = 'resolve';
    let cancelPostCount = 0;

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r4',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/plans/plan_a/cancel') && init?.method === 'POST') {
            cancelPostCount += 1;
            await new Promise<void>((resolve, reject) => {
              resolveCancel = resolve;
              rejectCancel = reject;
            });
            if (cancelMode === 'reject') {
              return makeJsonResponse(500, {
                code: 'INTERNAL_ERROR',
                message: 'late cancel failure',
              });
            }
            return makeJsonResponse(200, {
              plan: { ...planA, status: 'cancelled' },
              subtasks: [],
              cleanedWorktreePaths: [],
            });
          }
          if (url.endsWith('/api/plans/plan_b')) return makeJsonResponse(200, makeDetail(planB));
          if (url.endsWith('/api/plans/plan_a')) return makeJsonResponse(200, makeDetail(planA));
          if (url.includes('/diff')) return makeJsonResponse(200, makeTwoEqualHunkDiff('plan_b'));
          if (url.includes('/review'))
            return makeJsonResponse(200, {
              planId: 'plan_b',
              decisions: [],
              bulkAccepted: false,
              mergeReadiness: makeCleanReadiness(),
            });
          if (url.includes('/api/channels/') && url.includes('/messages')) {
            return makeJsonResponse(200, { messages: [] });
          }
          if (url.includes('/api/channels/') && url.endsWith('/active-run')) {
            return makeJsonResponse(200, { run: null, queueCount: 0 });
          }
          if (/\/api\/channels\/[^/?]+$/.test(url)) {
            const id = url.split('/').pop()!;
            const found = [chA, chB, chPlain].find((c) => c.id === id);
            return makeJsonResponse(200, { channel: found, members: [], sessions: [] });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_r4' });
    useChatStore.setState({
      channelsByWorkspace: { ws_r4: [chA, chB, chPlain] },
      selectedChannelId: 'ch_a',
    });
    usePlanStore.setState({
      plansByWorkspace: { ws_r4: [planA, planB] },
      planDetailsById: { plan_a: makeDetail(planA), plan_b: makeDetail(planB) },
    });
    useReviewStore.setState({
      open: true,
      openGeneration: 1,
      planId: 'plan_a',
      workspaceId: 'ws_r4',
      channelId: 'ch_a',
      dropDialogOpen: true,
      delivery: 'pending',
    });

    // Case 1: switch A -> B mid-cancel; late success must NOT touch B
    cancelMode = 'resolve';
    const p1 = useReviewStore.getState().confirmDrop();
    await flushMicrotasks(2);
    assert.equal(cancelPostCount, 1);
    await useChatStore.getState().selectChannel('ch_b');
    await useReviewStore.getState().openReview('plan_b', 'ws_r4', 'ch_b', { maximize: true });
    useReviewStore.setState({ dropDialogOpen: true, error: null });
    resolveCancel();
    await p1;
    await flushMicrotasks(8);
    assert.equal(useReviewStore.getState().planId, 'plan_b');
    assert.equal(useReviewStore.getState().delivery, 'pending');
    assert.equal(useReviewStore.getState().dropDialogOpen, true);
    assert.equal(useReviewStore.getState().error, null);

    // Case 2: switch A -> planless -> A mid-cancel; late error must NOT pollute re-opened A
    usePlanStore.setState({
      plansByWorkspace: { ws_r4: [planA, planB] },
      planDetailsById: { plan_a: makeDetail(planA), plan_b: makeDetail(planB) },
    });
    useReviewStore.setState({
      open: true,
      openGeneration: 10,
      planId: 'plan_a',
      workspaceId: 'ws_r4',
      channelId: 'ch_a',
      dropDialogOpen: true,
      delivery: 'pending',
      error: null,
      applying: false,
    });
    await useChatStore.getState().selectChannel('ch_a');
    cancelMode = 'reject';
    const p2 = useReviewStore.getState().confirmDrop();
    const p2Outcome = p2.then(
      () => null,
      (err: unknown) => err,
    );
    await flushMicrotasks(2);
    assert.equal(cancelPostCount, 2);
    await useChatStore.getState().selectChannel('ch_plain');
    await useChatStore.getState().selectChannel('ch_a');
    useReviewStore.setState({
      openGeneration: 12,
      planId: 'plan_a',
      workspaceId: 'ws_r4',
      channelId: 'ch_a',
      dropDialogOpen: true,
      delivery: 'pending',
      error: null,
      applying: false,
    });
    resolveCancel();
    const p2Err = await p2Outcome;
    assert.ok(p2Err instanceof Error && p2Err.message.includes('late cancel failure'));
    await flushMicrotasks(8);
    assert.equal(useReviewStore.getState().error, null);
    assert.equal(useReviewStore.getState().delivery, 'pending');
    assert.equal(useReviewStore.getState().dropDialogOpen, true);
    // Keep rejectCancel referenced cleanly
    assert.equal(typeof rejectCancel, 'function');
  });

  it('confirmDrop does not overwrite merged terminal state if plan merges mid-request', async () => {
    const ws = makeWs('ws_r4m');
    const ch = makePlannerChannel('ch_r4m', 'ws_r4m', 'plan_r4m');
    const plan = makePlan('plan_r4m', 'ws_r4m', 'ch_r4m', 'ready_to_merge');
    let releaseCancel!: () => void;

    setSharedApiClient(
      new ApiClient({
        baseUrl: 'http://127.0.0.1:4123',
        getToken: () => 'tok_r4m',
        fetchImpl: async (url, init) => {
          if (url.endsWith('/api/plans/plan_r4m/cancel') && init?.method === 'POST') {
            await new Promise<void>((r) => {
              releaseCancel = r;
            });
            return makeJsonResponse(200, {
              plan: { ...plan, status: 'cancelled' },
              subtasks: [],
              cleanedWorktreePaths: [],
            });
          }
          return makeJsonResponse(200, {});
        },
      }),
    );

    useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_r4m' });
    useChatStore.setState({ channelsByWorkspace: { ws_r4m: [ch] }, selectedChannelId: 'ch_r4m' });
    usePlanStore.setState({
      plansByWorkspace: { ws_r4m: [plan] },
      planDetailsById: { plan_r4m: makeDetail(plan) },
    });
    useReviewStore.setState({
      open: true,
      openGeneration: 1,
      planId: 'plan_r4m',
      workspaceId: 'ws_r4m',
      channelId: 'ch_r4m',
      dropDialogOpen: true,
      delivery: 'pending',
    });

    const dropPromise = useReviewStore.getState().confirmDrop();
    await flushMicrotasks(2);
    // Simulate concurrent merge event transitioning plan into merged terminal state
    usePlanStore.setState((s) => ({
      plansByWorkspace: { ws_r4m: [{ ...plan, status: 'merged' }] },
      planDetailsById: {
        ...s.planDetailsById,
        plan_r4m: makeDetail({ ...plan, status: 'merged' }),
      },
    }));
    releaseCancel();
    await dropPromise;
    await flushMicrotasks(8);

    assert.equal(useReviewStore.getState().delivery, 'merged');
    assert.equal(useReviewStore.getState().applying, false);
    assert.equal(useReviewStore.getState().dropDialogOpen, false);
  });

  it('confirmDrop 409 INVALID_PLAN_STATUS preserves real error in store & DropDeliveryDialog and refreshes inbox + plan detail', async () => {
    for (const terminalStatus of ['merged', 'cancelled'] as const) {
      resetAllStores();
      const ws = makeWs('ws_409');
      const ch = makePlannerChannel('ch_409', 'ws_409', 'plan_409');
      const plan = makePlan('plan_409', 'ws_409', 'ch_409', 'ready_to_merge');
      const backendMsg = `Plan "plan_409" cannot be cancelled while in status "${terminalStatus}".`;
      let getPlanCalls = 0;
      let inboxRefreshCalls = 0;

      setSharedApiClient(
        new ApiClient({
          baseUrl: 'http://127.0.0.1:4123',
          getToken: () => 'tok_409',
          fetchImpl: async (url, init) => {
            if (url.endsWith('/api/plans/plan_409/cancel') && init?.method === 'POST') {
              return makeJsonResponse(409, { code: 'INVALID_PLAN_STATUS', message: backendMsg });
            }
            if (url.endsWith('/api/plans/plan_409') && (!init?.method || init.method === 'GET')) {
              getPlanCalls += 1;
              return makeJsonResponse(200, makeDetail({ ...plan, status: terminalStatus }));
            }
            if (url.endsWith('/api/workspaces/ws_409/plans')) {
              return makeJsonResponse(200, { plans: [{ ...plan, status: terminalStatus }] });
            }
            if (url.includes('/api/workspaces/ws_409/channels')) {
              return makeJsonResponse(200, { channels: [ch] });
            }
            if (url.includes('/api/permissions')) {
              inboxRefreshCalls += 1;
              return makeJsonResponse(200, { requests: [] });
            }
            return makeJsonResponse(200, {});
          },
        }),
      );

      useAppStore.setState({ workspaces: [ws], selectedWorkspaceId: 'ws_409' });
      useChatStore.setState({ channelsByWorkspace: { ws_409: [ch] }, selectedChannelId: 'ch_409' });
      usePlanStore.setState({
        plansByWorkspace: { ws_409: [plan] },
        planDetailsById: { plan_409: makeDetail(plan) },
      });
      useReviewStore.setState({
        open: true,
        openGeneration: 1,
        planId: 'plan_409',
        workspaceId: 'ws_409',
        channelId: 'ch_409',
        dropDialogOpen: true,
        delivery: 'pending',
        error: null,
      });

      const dom = await createDomCtx();
      try {
        await dom.render(createElement(ReviewDialogs));
        await act(async () => {
          await assert.rejects(
            () => useReviewStore.getState().confirmDrop(),
            (err: Error) => {
              assert.equal(err.message, backendMsg);
              return true;
            },
          );
          await flushMicrotasks(12);
        });

        assert.equal(useReviewStore.getState().error, backendMsg);
        assert.equal(
          useReviewStore.getState().delivery,
          terminalStatus === 'merged' ? 'merged' : 'dropped',
        );
        assert.equal(useReviewStore.getState().applying, false);
        assert.ok(
          getPlanCalls >= 1,
          `Expected GET /api/plans/plan_409 refresh for ${terminalStatus}`,
        );
        assert.ok(inboxRefreshCalls >= 1, `Expected inbox refresh for ${terminalStatus}`);
        assert.equal(
          dom.container
            .querySelector('#drop-delivery-dialog [role="alert"]')
            ?.textContent?.includes(backendMsg),
          true,
          `DropDeliveryDialog must display real backend conflict error for ${terminalStatus}`,
        );
      } finally {
        await dom.cleanup();
      }
    }
  });
});
