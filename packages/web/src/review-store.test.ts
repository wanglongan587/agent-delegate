import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import type { ExecutionPlan } from '@agent-delegate/shared';
import { ApiClient, ApiClientError } from './client/lib/api-client.js';
import { clearInFlightDiffRequests } from './client/lib/diff-adapter.js';
import { setSharedApiClient, useAppStore } from './client/stores/app-store.js';
import { usePlanStore } from './client/stores/plan-store.js';
import { useReviewStore } from './client/stores/review-store.js';
import { resolveFullMergeGate } from './client/lib/merge-gate.js';

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const planId = 'plan_o2';
const workspaceId = 'ws_o2';
const hunkKey = 'legacy-src/o2.ts-0';

const plan: ExecutionPlan = {
  id: planId,
  workspaceId,
  plannerChannelId: 'ch_o2',
  requirementCardId: null,
  plannerAgentId: 'ag_o2',
  title: 'O-2 review refresh',
  summary: 'refresh totals + gate after hunk decision',
  status: 'ready_to_merge',
  targetBranch: 'main',
  baseRef: 'HEAD',
  baselineMode: 'clean_head',
  dirtySnapshotCommit: null,
  integrationBranch: 'integration/plan_o2',
  integrationWorktreePath: '/tmp/wt/plan_o2',
  deliverySummary: null,
  verificationNotes: null,
  approvedAt: '2026-12-17T00:00:00.000Z',
  mergedAt: null,
  createdAt: '2026-12-17T00:00:00.000Z',
  updatedAt: '2026-12-17T00:00:00.000Z',
};

const planDetail = {
  plan,
  subtasks: [],
  runs: [],
  integrationWorktree: null,
  subtaskWorktrees: [],
};

const planDiff = {
  planId,
  subtaskId: null,
  baseRef: 'HEAD',
  headRef: 'integration/plan_o2',
  dirtySnapshotCommit: null,
  files: [{ path: 'src/o2.ts', status: 'added', additions: 2, deletions: 0, previousPath: null }],
  unifiedDiff: [
    'diff --git a/src/o2.ts b/src/o2.ts',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/src/o2.ts',
    '@@ -0,0 +1,2 @@',
    '+export const a = 1;',
    '+export const b = 2;',
  ].join('\n'),
  truncated: false,
};

const readiness = {
  mainAhead: 0,
  conflictFiles: [],
  conflictCheckSupported: true,
  checkedAt: '2026-12-17T00:00:00.000Z',
};

const reviewState = (decisions: Record<string, 'accepted' | 'rejected'>) => ({
  planId,
  decisions: Object.entries(decisions).map(([k, decision]) => ({
    hunkKey: k,
    decision,
    updatedAt: '2026-12-17T00:00:00.000Z',
  })),
  bulkAccepted: false,
  mergeReadiness: readiness,
});

interface Harness {
  decisions: Record<string, 'accepted' | 'rejected'>;
  setHunkDecisionBody: { hunkKey: string; decision: 'accepted' | 'rejected' | null };
}

function makeApi(
  server: Harness,
  opts?: { failNextDecision?: boolean; holdDecision?: () => Promise<void> },
): ApiClient {
  return new ApiClient({
    baseUrl: 'http://127.0.0.1:4123',
    getToken: () => 'tok_o2',
    fetchImpl: async (url, init) => {
      if (url.includes(`/api/plans/${planId}/diff`)) {
        return makeJsonResponse(200, planDiff);
      }
      if (url.includes(`/api/plans/${planId}/review`)) {
        return makeJsonResponse(200, reviewState(server.decisions));
      }
      if (url.includes('/hunks/') && url.endsWith('/decision')) {
        if (opts?.holdDecision !== undefined) {
          await opts.holdDecision();
        }
        if (opts?.failNextDecision === true) {
          return makeJsonResponse(500, { code: 'WRITE_FAILED', message: 'hunk decision write failed' });
        }
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const decision = body.decision as 'accepted' | 'rejected' | null;
        const rawKey = hunkKey;
        if (decision === null) delete server.decisions[rawKey];
        else server.decisions[rawKey] = decision;
        server.setHunkDecisionBody = { hunkKey: rawKey, decision };
        return makeJsonResponse(200, {
          planId,
          hunkKey: rawKey,
          decision,
          decisions: Object.entries(server.decisions).map(([k, d]) => ({
            hunkKey: k,
            decision: d,
            updatedAt: '2026-12-17T00:00:00.000Z',
          })),
        });
      }
      if (url.endsWith(`/api/plans/${planId}`)) {
        return makeJsonResponse(200, planDetail);
      }
      return makeJsonResponse(200, {});
    },
  });
}

async function loadReview(): Promise<void> {
  await useReviewStore.getState().prepare(planId, workspaceId, null);
}

function mergeGate() {
  const s = useReviewStore.getState();
  return resolveFullMergeGate({
    delivery: s.delivery,
    planStatus: plan.status,
    readinessKnown: s.readinessKnown,
    conflictCheckSupported: s.readiness?.conflictCheckSupported ?? false,
    conflictFiles: s.readiness?.conflictFiles ?? [],
    totals: s.totals(),
    verifyFailedCount: 0,
    forceMerge: false,
    bulkAccepted: s.bulkAccepted,
    bulkAck: s.bulkAck,
    truncated: s.diff?.truncated === true,
  });
}

function reset(): void {
  clearInFlightDiffRequests();
  setSharedApiClient(null);
  useAppStore.getState().reset();
  usePlanStore.getState().reset();
  useReviewStore.getState().reset();
}

afterEach(() => {
  reset();
});

describe('review-store setHunkDecision (O-2/CU-10 immediate refresh)', () => {
  it('updates decisions + totals immediately, and flips the merge gate without reload', async () => {
    const server: Harness = { decisions: {}, setHunkDecisionBody: { hunkKey: '', decision: null } };
    setSharedApiClient(makeApi(server));
    await loadReview();

    assert.deepEqual(useReviewStore.getState().totals(), {
      add: 2,
      del: 0,
      accepted: 0,
      rejected: 0,
      pending: 1,
      all: 1,
    });
    assert.equal(mergeGate().canMerge, false);
    assert.match(mergeGate().reason ?? '', /还有 1 个 hunk 未决定/);

    await useReviewStore.getState().setHunkDecision(hunkKey, 'accepted');

    assert.equal(server.setHunkDecisionBody.decision, 'accepted');
    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'accepted' });
    assert.deepEqual(useReviewStore.getState().totals(), {
      add: 2,
      del: 0,
      accepted: 1,
      rejected: 0,
      pending: 0,
      all: 1,
    });
    assert.equal(mergeGate().canMerge, true, 'merge gate must unlock immediately after the accept');
    assert.equal(mergeGate().reason, null);
  });

  it('applies the decision optimistically before the network round-trip resolves', async () => {
    const server: Harness = { decisions: {}, setHunkDecisionBody: { hunkKey: '', decision: null } };
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    setSharedApiClient(makeApi(server, { holdDecision: () => gate }));
    await loadReview();

    let settled = false;
    const pending = useReviewStore.getState().setHunkDecision(hunkKey, 'accepted').finally(() => {
      settled = true;
    });

    // 让乐观 set 先落地（不等待网络往返）。
    await new Promise<void>((r) => setTimeout(r, 0));
    assert.equal(settled, false);
    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'accepted' });
    assert.equal(useReviewStore.getState().totals().pending, 0);

    release();
    await pending;
    assert.equal(settled, true);
    assert.deepEqual(useReviewStore.getState().decisions, { [hunkKey]: 'accepted' });
  });

  it('rolls back the optimistic decision and surfaces the error on failure', async () => {
    const server: Harness = { decisions: {}, setHunkDecisionBody: { hunkKey: '', decision: null } };
    setSharedApiClient(makeApi(server, { failNextDecision: true }));
    await loadReview();

    await assert.rejects(
      () => useReviewStore.getState().setHunkDecision(hunkKey, 'accepted'),
      ApiClientError,
    );

    // 回滚到提交前（未决定），门禁保持「还有 1 个 hunk 未决定」。
    assert.deepEqual(useReviewStore.getState().decisions, {});
    assert.equal(useReviewStore.getState().totals().pending, 1);
    assert.equal(mergeGate().canMerge, false);
    assert.match(useReviewStore.getState().error ?? '', /hunk decision write failed/);
  });
});